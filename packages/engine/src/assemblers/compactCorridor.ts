import type { BlockPort, CardinalDir, IGameDataCatalog, OptimizationProfile, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { buildBeltNetwork } from '../grid/beltNetwork.js';
import { getActiveFluidPorts, getRotatedFluidBox, oppositeDirection } from '../grid/fluidGeometry.js';
import { isBelt, isPipe, isUndergroundBelt, isUndergroundPipe } from '../grid/entityRoles.js';
import { buildFluidNetwork } from '../grid/fluidNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import type { Floorplan, PlacedBlock, Point } from './compactFloorplan.js';
import { CompactRoutingError, dirIndex, directionTo, directions, distance, findRoute, move, SearchArena, stepX, stepY, Tunnel } from './compactSearch.js';
import type { SearchBudget, SearchEnd, SearchResult, SearchRules } from './compactSearch.js';
import { CorridorKernelState, Output, routeOutput, StateArray, Status } from './routeKernel.js';
import type { RouteCosts, RouteKernelFactory } from './routeKernel.js';

export interface Mouth extends Point { direction: CardinalDir }
export type Entity = Omit<PlacedEntity, 'id'>;
type Kind = BlockPort['kind'];

export interface CorridorTile {
  kind: Kind;
  resource: string;
  faces: readonly CardinalDir[];
  beltOutput?: CardinalDir;
}

/** A point-to-point or tree-joining connection that the router places as one removable unit. */
export interface NetRequest {
  /** Stable order key; also the tie-breaker of every deterministic ordering in the router. */
  readonly order: number;
  readonly kind: Kind;
  readonly resource: string;
  readonly sources: readonly Mouth[];
  readonly targets: readonly Mouth[];
  readonly owners: readonly object[];
  /** Shared by the branches of one fluid tree; point-to-point routes use the request itself. */
  readonly escapeOwner?: object;
  /** Bundle key: lanes with one key are routed next to each other. */
  readonly group?: string;
  /** Rip-up may remove and reroute this net to free space for another one. */
  readonly ripable: boolean;
}

export interface SearchWindow {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Optional coarse-cell mask from the channel map. */
  cells?: Uint8Array;
}

export interface SearchOptions {
  window?: SearchWindow;
  limit: number;
  /** Treat tiles of ripable nets as passable at a penalty and report them as blockers. */
  relaxed?: boolean;
  /** Extra step cost per tile: bundle discounts and congestion history. */
  cost?: (tile: number) => number;
  /** Sparse form of the same extra costs, used by a route backend. */
  costs?: RouteCosts;
  /** Local cleanup prizes straight paths and surface tiles over tunnels of equal length. */
  cleanup?: boolean;
}

export interface NetRecord {
  readonly id: number;
  readonly request: NetRequest;
  readonly entities: Entity[];
  readonly tiles: Map<number, CorridorTile | undefined>;
  readonly spans: number[];
  readonly path: number[];
  readonly start: number;
  readonly goal: number;
}

export interface CorridorSnapshot {
  occupied: Array<[number, CorridorTile | undefined]>;
  reserved: Array<[number, object]>;
  escapes: Array<[number, object]>;
  spans: Array<[number, number]>;
  owners: Array<[number, number]>;
  beltWalls: Array<[number, CardinalDir[]]>;
  fluidWalls: Array<[number, Array<[CardinalDir, string | undefined]>]>;
  usage: number[];
  entities: Entity[];
}

/** Coarse cell size shared by the corridor usage counters and the channel map. */
export const channelCell = 4;
const stampSpan = -1;
const ripPenalty = 6;
const straightCosts = { tunnel: 4, bend: 2 } as const;

/** What a block shows to the corridors around it, in the block's own coordinates. */
interface BlockShell {
  catalog: IGameDataCatalog;
  /** Belt outputs and pipe contacts that face a tile outside the block, in entity order. */
  openings: Array<Point & { dir: CardinalDir; fluid: boolean }>;
  beltTunnels: Array<readonly [Point, Point]>;
  pipeTunnels: Array<readonly [Point, Point]>;
}

/** Every routing attempt marks the same finished blocks in a new corridor. */
const shells = new WeakMap<SpatialBlueprintIR, BlockShell>();

function blockShell(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): BlockShell {
  const known = shells.get(spatial);
  if (known?.catalog === catalog) return known;
  const shell: BlockShell = { catalog, openings: [], beltTunnels: [], pipeTunnels: [] };
  const opening = (tx: number, ty: number, dir: CardinalDir, fluid: boolean) => {
    const adjacent = move({ tx, ty }, dir);
    if (adjacent.tx >= 0 && adjacent.tx < spatial.width && adjacent.ty >= 0 && adjacent.ty < spatial.height) return;
    shell.openings.push({ tx, ty, dir, fluid });
  };
  for (const entity of spatial.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (isPipe(prototype) || isUndergroundPipe(prototype)) {
      for (const dir of isPipe(prototype) ? directions : [entity.dir]) opening(entity.tx, entity.ty, dir, true);
    } else if (isBelt(prototype) || (isUndergroundBelt(prototype) && entity.undergroundType === 'output')) {
      opening(entity.tx, entity.ty, entity.dir, false);
    } else {
      const ports = entity.recipeId ? getActiveFluidPorts(prototype, catalog.getRecipe(entity.recipeId), entity.dir)
        : prototype.fluidBoxes?.map((box) => getRotatedFluidBox(prototype, box, entity.dir)) ?? [];
      for (const port of ports) opening(entity.tx + port.dx, entity.ty + port.dy, port.side, true);
    }
  }
  const belts = buildBeltNetwork(spatial, catalog);
  for (const entity of spatial.entities) {
    if (entity.undergroundType !== 'input') continue;
    const partner = belts.next.get(entity.id);
    if (partner) shell.beltTunnels.push([entity, partner]);
  }
  for (const [a, b] of buildFluidNetwork(spatial, catalog).partners) {
    if (a.entity.id < b.entity.id) shell.pipeTunnels.push([a.entity, b.entity]);
  }
  shells.set(spatial, shell);
  return shell;
}

export class CompactCorridor {
  readonly entities: Entity[] = [];
  readonly width: number;
  readonly height: number;
  readonly columns: number;
  readonly rows: number;
  /** Free (non-block) tiles per coarse cell. */
  readonly capacity: Int32Array;
  /** Occupied corridor tiles per coarse cell. */
  readonly usage: Int32Array;
  private readonly blocked: Uint8Array;
  private readonly occupied = new Map<number, CorridorTile | undefined>();
  /** The same for the searches, which ask for nothing else as often: 1 for every occupied tile, and 1 + the way of the belt on it. */
  private readonly taken: Uint8Array;
  private readonly beltWay: Uint8Array;
  private readonly reserved = new Map<number, object>();
  private readonly escapeTiles = new Map<number, object>();
  private readonly escapes = new Map<object, number[]>();
  private readonly fluidWalls = new Map<number, Map<CardinalDir, string | undefined>>();
  private readonly beltWalls = new Map<number, CardinalDir[]>();
  private readonly spans = new Map<number, number>();
  private readonly owners = new Map<number, number>();
  private readonly nets = new Map<number, NetRecord>();
  private readonly arena = new SearchArena();
  private kernelState?: CorridorKernelState;
  /**
   * Reserves space for crossings of routed lanes in wide layouts. Short belts can also keep two-tile landings
   * between groups whose combined width exceeds their underground reach.
   */
  crossable: boolean | 'landing-gaps' = false;
  preferTunnels = false;
  /** Lanes as a player lays them: no bend and no tunnel without need. For the corridors of a station module. */
  straight = false;
  private nextNet = 1;
  readonly belts;
  readonly pipes;

  constructor(
    readonly layout: Floorplan, readonly catalog: IGameDataCatalog, belt: string, undergroundBelt: string,
    routeKernel?: RouteKernelFactory
  ) {
    this.width = layout.width;
    this.height = layout.height;
    this.belts = { surface: belt, tunnel: undergroundBelt, reach: (catalog.getEntity(undergroundBelt).maxUndergroundDistance ?? -1) + 1 };
    const { pipe, pipeToGround } = logisticPalette(catalog);
    this.pipes = { surface: pipe.id, tunnel: pipeToGround.id, reach: Math.min(10, pipeToGround.maxUndergroundDistance ?? 0) };
    this.blocked = new Uint8Array(this.width * this.height);
    this.taken = new Uint8Array(this.blocked.length);
    this.beltWay = new Uint8Array(this.blocked.length);
    this.columns = Math.ceil(this.width / channelCell);
    this.rows = Math.ceil(this.height / channelCell);
    this.capacity = new Int32Array(this.columns * this.rows);
    this.usage = new Int32Array(this.columns * this.rows);
    const session = routeKernel?.(this.width, this.height, this.columns);
    try {
      if (session) this.kernelState = new CorridorKernelState(this.blocked.length, session);
      for (const block of layout.blocks) this.markBlock(block);
      for (let tile = 0; tile < this.blocked.length; tile++) if (!this.blocked[tile]) this.capacity[this.cellOf(tile)]!++;
    } catch (error) {
      session?.dispose();
      throw error;
    }
  }

  get hasRouteKernel(): boolean {
    return this.kernelState !== undefined;
  }

  disposeRouteKernel(): void {
    const state = this.kernelState;
    this.kernelState = undefined;
    state?.session.dispose();
  }

  key = ({ tx, ty }: Point) => ty * this.width + tx;
  point = (tile: number): Point => ({ tx: tile % this.width, ty: Math.floor(tile / this.width) });
  cellOf(tile: number): number {
    const x = tile % this.width;
    return Math.floor((tile - x) / this.width / channelCell) * this.columns + Math.floor(x / channelCell);
  }

  private spanKey(tile: number, dir: number, kind: Kind): number {
    return 4 * tile + Number(kind === 'fluid') * 2 + (dir & 1);
  }

  private setSpan(index: number, owner: number, ripable = false): void {
    this.spans.set(index, owner);
    this.kernelState?.span(index, ripable ? 2 : 1);
  }

  private spanTiles(from: Point, to: Point, kind: Kind): number[] {
    const dir = dirIndex[directionTo(from, to)];
    const first = this.spanKey(this.key(from), dir, kind);
    const stride = 4 * (stepX[dir]! + stepY[dir]! * this.width);
    const keys: number[] = [];
    for (let step = distance(from, to); step >= 0; step--) keys.push(first + keys.length * stride);
    return keys;
  }

  inside({ tx, ty }: Point, border = 0): boolean {
    return tx >= border && ty >= border && tx < this.width - border && ty < this.height - border;
  }

  free(point: Point, escapeOwner?: object): boolean {
    if (!this.inside(point)) return false;
    const id = this.key(point);
    const escape = this.escapeTiles.get(id);
    return !this.blocked[id] && !this.occupied.has(id) && !this.reserved.has(id) && (!escape || escape === escapeOwner);
  }

  /** One byte per tile, not zero where `free` without an owner is false. */
  takenTiles(): Uint8Array {
    const taken = this.blocked.slice();
    for (const tiles of [this.occupied, this.reserved, this.escapeTiles]) for (const tile of tiles.keys()) taken[tile] = 1;
    return taken;
  }

  isBlock(point: Point): boolean {
    return this.inside(point) && this.blocked[this.key(point)] === 1;
  }

  reserve(point: Point, owner: object): boolean {
    if (!this.claimable(point, owner)) return false;
    const tile = this.key(point);
    this.reserved.set(tile, owner);
    this.kernelState?.hold(StateArray.Reserved, tile, owner);
    return true;
  }

  release(point: Point, owner: object): void {
    const tile = this.key(point);
    if (this.reserved.get(tile) === owner) {
      this.reserved.delete(tile);
      this.kernelState?.hold(StateArray.Reserved, tile, undefined);
    }
  }

  claimable(point: Point, owner: object): boolean {
    return this.free(point) || (this.inside(point) && !this.occupied.has(this.key(point))
      && !this.escapeTiles.has(this.key(point)) && this.reserved.get(this.key(point)) === owner);
  }

  /** Reserves consecutive free tiles beyond an already protected mouth, stopping at the first obstacle. */
  reserveEscape(mouth: Mouth, outward: CardinalDir, length: number, owner: object, offset = 2): void {
    const tiles = this.escapes.get(owner) ?? [];
    for (let depth = offset; depth < offset + length; depth++) {
      const point = move(mouth, outward, depth);
      if (!this.inside(point, 1) || !this.free(point, owner) || this.hasBlockBeltOpening(point)) break;
      const tile = this.key(point);
      if (this.escapeTiles.has(tile)) continue;
      this.escapeTiles.set(tile, owner);
      this.kernelState?.hold(StateArray.Escape, tile, owner);
      tiles.push(tile);
    }
    if (tiles.length) this.escapes.set(owner, tiles);
  }

  releaseEscape(owner: object): void {
    for (const tile of this.escapes.get(owner) ?? []) {
      this.escapeTiles.delete(tile);
      this.kernelState?.hold(StateArray.Escape, tile, undefined);
    }
    this.escapes.delete(owner);
  }

  /** True when a placed belt, underground exit or splitter half holds the tile. */
  hasBelt(point: Point): boolean {
    return this.inside(point) && this.occupied.get(this.key(point))?.beltOutput !== undefined;
  }

  /** True when a placed belt, underground exit or splitter half outputs into the tile. */
  fedByBelt(point: Point): boolean {
    return directions.some((dir) => {
      const neighbour = move(point, dir);
      return this.inside(neighbour) && this.occupied.get(this.key(neighbour))?.beltOutput === oppositeDirection[dir];
    });
  }

  hasBlockBeltOpening(point: Point): boolean {
    return this.beltWalls.has(this.key(point));
  }

  private setOccupied(tile: number, info: CorridorTile | undefined, ripable?: boolean): void {
    this.occupied.set(tile, info);
    this.taken[tile] = 1;
    this.beltWay[tile] = info?.beltOutput === undefined ? 0 : 1 + dirIndex[info.beltOutput];
    this.kernelState?.occupy(tile, true, info, ripable ?? this.ripable(tile));
  }

  private occupy(tile: number, info: CorridorTile | undefined, ripable?: boolean): void {
    this.setOccupied(tile, info, ripable);
    this.usage[this.cellOf(tile)]!++;
  }

  private vacate(tile: number): void {
    this.occupied.delete(tile);
    this.taken[tile] = 0;
    this.beltWay[tile] = 0;
    this.kernelState?.occupy(tile, false, undefined, this.ripable(tile));
    this.usage[this.cellOf(tile)]!--;
  }

  put(entity: Entity, tile?: CorridorTile, record?: NetRecord): void {
    this.entities.push(entity);
    record?.entities.push(entity);
    const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) {
      const id = this.key({ tx: entity.tx + dx, ty: entity.ty + dy });
      this.occupy(id, tile, record?.request.ripable);
      if (record) {
        record.tiles.set(id, tile);
        this.owners.set(id, record.id);
      }
    }
  }

  private markBlock(block: PlacedBlock): void {
    const { spatial, tx, ty } = block;
    for (let dy = 0; dy < spatial.height; dy++) for (let dx = 0; dx < spatial.width; dx++) {
      const tile = this.key({ tx: tx + dx, ty: ty + dy });
      this.blocked[tile] = 1;
      this.kernelState?.block(tile);
    }
    const ports = new Map((spatial.ports ?? []).filter(({ kind }) => kind === 'fluid')
      .map((port) => [`${port.ty * spatial.width + port.tx}:${port.side}`, port.resourceId]));
    const shell = blockShell(spatial, this.catalog);
    for (const { tx: x, ty: y, dir, fluid } of shell.openings) {
      const adjacent = move({ tx: x, ty: y }, dir);
      const tile = this.key({ tx: adjacent.tx + tx, ty: adjacent.ty + ty });
      if (fluid) {
        const faces = this.fluidWalls.get(tile) ?? new Map<CardinalDir, string | undefined>();
        const face = oppositeDirection[dir];
        const resource = ports.get(`${y * spatial.width + x}:${dir}`);
        faces.set(face, resource);
        this.fluidWalls.set(tile, faces);
        this.kernelState?.fluidWall(tile, face, resource);
      } else {
        const faces = this.beltWalls.get(tile) ?? [];
        faces.push(dir);
        this.beltWalls.set(tile, faces);
        this.kernelState?.beltWall(tile, dir);
      }
    }
    const translate = (point: Point) => ({ tx: point.tx + tx, ty: point.ty + ty });
    for (const [from, to] of shell.beltTunnels) {
      for (const tile of this.spanTiles(translate(from), translate(to), 'item')) this.setSpan(tile, stampSpan);
    }
    for (const [from, to] of shell.pipeTunnels) {
      for (const tile of this.spanTiles(translate(from), translate(to), 'fluid')) this.setSpan(tile, stampSpan);
    }
  }

  putBelt(entity: Entity, resource: string, record?: NetRecord): void {
    this.put(entity, { kind: 'item', resource, faces: [], beltOutput: entity.dir }, record);
  }

  putPipe(point: Point, resource: string): void {
    this.put({ tx: point.tx, ty: point.ty, prototypeId: this.pipes.surface, dir: 'N' }, { kind: 'fluid', resource, faces: directions });
  }

  private fits(tile: number, resource: string, faces: readonly number[], relaxed: boolean): boolean {
    const walls = this.fluidWalls.get(tile);
    const x = tile % this.width;
    const y = (tile - x) / this.width;
    for (const face of faces) {
      const name = directions[face]!;
      if (walls?.has(name) && walls.get(name) !== resource) return false;
      const nx = x + stepX[face]!;
      const ny = y + stepY[face]!;
      if (nx < 0 || ny < 0 || nx >= this.width || ny >= this.height) continue;
      const other = ny * this.width + nx;
      const info = this.occupied.get(other);
      if (info?.kind !== 'fluid' || info.resource === resource || !info.faces.includes(directions[(face + 2) & 3]!)) continue;
      if (relaxed && this.ripable(other)) continue;
      return false;
    }
    return true;
  }

  fluidFits(point: Point, resource: string, faces: readonly CardinalDir[]): boolean {
    return this.fits(this.key(point), resource, faces.map((face) => dirIndex[face]), false);
  }

  /** True when the tile belongs to a routed net that rip-up may remove. */
  private ripable(tile: number): boolean {
    const owner = this.owners.get(tile);
    return owner !== undefined && (this.nets.get(owner)?.request.ripable ?? false);
  }

  /** Searches one net without mutating the corridor. */
  search(request: NetRequest, options: SearchOptions, budget: SearchBudget): SearchResult | undefined {
    const state = this.kernelState;
    if (!state || (options.cost && !options.costs)) return this.searchTypeScript(request, options, budget);
    const { session } = state;
    const { reach } = request.kind === 'item' ? this.belts : this.pipes;
    const { ints, floats } = state.words(request, options, budget.allowance, reach, this.crossable, this.preferTunnels);
    state.flush();
    if (session.search) {
      const output = session.search(ints, floats);
      session.record?.(ints, floats, output);
      const expansions = output[Output.Expansions]!;
      if (expansions > 0) budget.spend(expansions);
      if (output[Output.Status] !== Status.Found) return undefined;
      return { start: output[Output.Start]!, goal: output[Output.Goal]!,
        tiles: Array.from(output.subarray(Output.Header, Output.Header + output[Output.Tiles]!)) };
    }
    const before = budget.spent;
    let result: SearchResult | undefined;
    let exhausted = false;
    try {
      result = this.searchTypeScript(request, options, budget);
      return result;
    } catch (error) {
      exhausted = error instanceof CompactRoutingError && error.code === 'COMPACT_ROUTING_BUDGET';
      throw error;
    } finally {
      session.record?.(ints, floats, routeOutput(result, budget.spent - before, exhausted));
    }
  }

  private searchTypeScript(request: NetRequest, options: SearchOptions, budget: SearchBudget): SearchResult | undefined {
    const { kind, resource, sources, targets, owners } = request;
    const { width, height } = this;
    const kit = kind === 'item' ? this.belts : this.pipes;
    const relaxed = options.relaxed ?? false;
    const window = options.window;
    const startEnds: SearchEnd[] = [];
    const startMouths: Mouth[] = [];
    for (const source of sources) {
      const point = move(source, source.direction);
      if (!this.inside(point, 1)) continue;
      startEnds.push({ tile: this.key(point), dir: dirIndex[source.direction] });
      startMouths.push(source);
    }
    const goalEnds = targets.flatMap((target, index) => {
      const point = move(target, oppositeDirection[target.direction]);
      return this.inside(point, 1) ? [{ tile: this.key(point), dir: dirIndex[target.direction], index, mouth: target }] : [];
    });
    const startTiles = new Map<number, number>(startEnds.map(({ tile, dir }) => [tile, dir]));
    const goalTiles = new Set(goalEnds.map(({ tile }) => tile));
    const sourceTiles = new Set(startMouths.map((mouth) => this.key(mouth)));
    const targetTiles = new Set(goalEnds.map(({ mouth }) => this.key(mouth)));
    const cellMask = window?.cells;
    const { taken, beltWay } = this;
    // Nothing changes during a search: 1 for a tile that is not available, 2 for one that is.
    const checked = new Uint8Array(width * height);
    const available = (tile: number) => (checked[tile] || (checked[tile] = isAvailable(tile) ? 2 : 1)) === 2;
    const isAvailable = (tile: number) => {
      const x = tile % width;
      const y = (tile - x) / width;
      if (x < 1 || y < 1 || x >= width - 1 || y >= height - 1) return false;
      if (window && (x < window.left || y < window.top || x >= window.right || y >= window.bottom)) return false;
      if (cellMask && !cellMask[this.cellOf(tile)] && !startTiles.has(tile) && !goalTiles.has(tile)) return false;
      if (this.blocked[tile]) return false;
      if (taken[tile] && !(relaxed && this.ripable(tile))) return false;
      const owner = this.reserved.get(tile);
      const escape = this.escapeTiles.get(tile);
      return (!escape || escape === (request.escapeOwner ?? request))
        && (!owner || (owners.includes(owner) && (startTiles.has(tile) || goalTiles.has(tile))));
    };
    const splitBundles = this.crossable === 'landing-gaps' && !relaxed && kind === 'item';
    const limit = splitBundles ? kit.reach - 1 : Math.max(3, kit.reach - 1);
    const landingChecks = splitBundles ? new Uint8Array(width * height * 2) : undefined;
    const run = (x: number, y: number, dx: number, dy: number) => {
      let length = 0;
      for (let nx = x + dx, ny = y + dy; length < limit && nx >= 0 && ny >= 0 && nx < width && ny < height; nx += dx, ny += dy) {
        if (!taken[ny * width + nx]) break;
        length++;
      }
      return length;
    };
    /** True when a lane through the tile along the given axis would thicken a parallel run beyond tunnel reach. */
    const thickChecks = this.crossable && !splitBundles && !relaxed ? new Uint8Array(width * height * 2) : undefined;
    const thick = (tile: number, dir: number) => {
      if (!thickChecks) return isThick(tile, dir);
      const key = tile * 2 + (dir & 1);
      return (thickChecks[key] || (thickChecks[key] = isThick(tile, dir) ? 2 : 1)) === 2;
    };
    const isThick = (tile: number, dir: number) => {
      const x = tile % width;
      const y = (tile - x) / width;
      return dir & 1 ? run(x, y, 0, 1) + run(x, y, 0, -1) + 1 >= limit : run(x, y, 1, 0) + run(x, y, -1, 0) + 1 >= limit;
    };
    const blocksLanding = (tile: number, dir: number) => {
      if (!landingChecks) return false;
      const axis = dir & 1;
      const key = tile * 2 + axis;
      const cached = landingChecks[key];
      if (cached) return cached === 2;
      const x = tile % width;
      const y = (tile - x) / width;
      const dx = 1 - axis;
      const dy = axis;
      const before = run(x, y, -dx, -dy);
      const after = run(x, y, dx, dy);
      // Filling a tile next to a group must leave room to exit one tunnel and enter the next.
      // A one-tile gap works only when both groups and the gap fit under a single tunnel.
      const pinched = (length: number, sign: number) => {
        const nx = x + sign * (length + 2) * dx;
        const ny = y + sign * (length + 2) * dy;
        return nx >= 0 && ny >= 0 && nx < width && ny < height && taken[ny * width + nx] === 1
          && before + after + 3 + run(nx, ny, sign * dx, sign * dy) > limit;
      };
      const occupied = before + after;
      const closesGap = occupied >= limit || (occupied > 0 && (pinched(before, -1) || pinched(after, 1)));
      landingChecks[key] = closesGap ? 2 : 1;
      return closesGap;
    };
    const all = [0, 1, 2, 3];
    const surface = (tile: number, incoming: number, outgoing: number, tunnel: Tunnel, previous: number) => {
      if (!available(tile)) return false;
      if (this.crossable && !relaxed && !startTiles.has(tile) && !goalTiles.has(tile)) {
        if (splitBundles ? blocksLanding(tile, incoming) || blocksLanding(tile, outgoing)
          : tunnel === Tunnel.None && (thick(tile, incoming) || thick(tile, outgoing))) return false;
      }
      if (kind === 'fluid') {
        const faces = tunnel === Tunnel.Entry ? [(incoming + 2) & 3] : tunnel === Tunnel.Exit ? [outgoing] : all;
        return this.fits(tile, resource, faces, relaxed);
      }
      const walls = this.beltWalls.get(tile);
      if (walls?.some((dir) => previous >= 0 || startTiles.get(tile) !== dirIndex[dir])) return false;
      const x = tile % width;
      const y = (tile - x) / width;
      for (let dir = 0; dir < 4; dir++) {
        const nx = x + stepX[dir]!;
        const ny = y + stepY[dir]!;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const neighbour = ny * width + nx;
        if (beltWay[neighbour] !== 1 + ((dir + 2) & 3)) continue;
        if ((tunnel === Tunnel.Exit && dir === ((incoming + 2) & 3)) || (previous < 0 && sourceTiles.has(neighbour))) continue;
        if (relaxed && this.ripable(neighbour)) continue;
        return false;
      }
      if (tunnel === Tunnel.Entry) return true;
      const nx = x + stepX[outgoing]!;
      const ny = y + stepY[outgoing]!;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) return false;
      const next = ny * width + nx;
      return targetTiles.has(next) || available(next);
    };
    const span = (from: number, to: number, dir: number) => {
      if (!available(to)) return false;
      const length = Math.abs(to - from) / (dir & 1 ? 1 : width);
      const step = stepX[dir]! + stepY[dir]! * width;
      for (let index = 0; index <= length; index++) {
        const owner = this.spans.get(this.spanKey(from + index * step, dir, kind));
        if (owner === undefined || (relaxed && owner !== stampSpan && this.nets.get(owner)?.request.ripable)) continue;
        return false;
      }
      return true;
    };
    const extra = options.cost;
    const cost = relaxed ? (tile: number) => (extra?.(tile) ?? 0) + (this.ripable(tile) ? ripPenalty : 0) : extra;
    const tunnelCosts = this.straight ? straightCosts : options.cleanup ? { tunnel: 3, bend: 1 }
      : this.preferTunnels ? { tunnel: 1.4, tunnelStep: 0.4, bend: 0.55 } : { tunnel: kind === 'item' ? 2.5 : 1.5 };
    const rules: SearchRules = { width, height, maxSpan: kit.reach, weight: this.straight ? 1.1 : kind === 'item' ? 1.3 : 1.15, ...tunnelCosts,
      available, surface, span, ...(cost && { cost }) };
    const usable = goalEnds.filter(({ tile }) => available(tile));
    const result = findRoute(startEnds, usable, rules, budget, this.arena, options.limit);
    if (!result || new Set(result.tiles).size !== result.tiles.length) return undefined;
    return { ...result, start: sources.indexOf(startMouths[result.start]!), goal: usable[result.goal]!.index };
  }

  /** Nets that occupy tiles, neighbouring outputs or tunnel spans along a relaxed path. */
  blockers(request: NetRequest, tiles: readonly number[]): number[] {
    const found = new Set<number>();
    const add = (tile: number) => {
      const owner = this.owners.get(tile);
      if (owner !== undefined) found.add(owner);
    };
    for (const [index, tile] of tiles.entries()) {
      add(tile);
      const x = tile % this.width;
      const y = (tile - x) / this.width;
      for (let dir = 0; dir < 4; dir++) {
        const nx = x + stepX[dir]!;
        const ny = y + stepY[dir]!;
        if (nx < 0 || ny < 0 || nx >= this.width || ny >= this.height) continue;
        const neighbour = ny * this.width + nx;
        const info = this.occupied.get(neighbour);
        if (info && (info.beltOutput !== undefined || (info.kind === 'fluid' && info.resource !== request.resource))) add(neighbour);
      }
      const next = tiles[index + 1];
      if (next === undefined) continue;
      const a = this.point(tile);
      const b = this.point(next);
      if (distance(a, b) <= 1) continue;
      for (const key of this.spanTiles(a, b, request.kind)) {
        const owner = this.spans.get(key);
        if (owner !== undefined && owner !== stampSpan) found.add(owner);
      }
    }
    return [...found].filter((id) => this.nets.get(id)?.request.ripable).sort((a, b) => a - b);
  }

  /** Places a searched path as entities owned by a new net record. */
  commit(request: NetRequest, found: SearchResult): NetRecord | undefined {
    const { kind, resource, sources, targets } = request;
    const path = found.tiles.map(this.point);
    const kit = kind === 'item' ? this.belts : this.pipes;
    const sourceMouth = sources[found.start]!;
    const targetMouth = move(path.at(-1)!, targets[found.goal]!.direction);
    const usedSpans = path.slice(1).flatMap((point, index) =>
      distance(path[index]!, point) > 1 ? this.spanTiles(path[index]!, point, kind) : []);
    if (new Set(usedSpans).size !== usedSpans.length || usedSpans.some((key) => this.spans.has(key))) return undefined;
    const record: NetRecord = { id: this.nextNet++, request, entities: [], tiles: new Map(), spans: usedSpans,
      path: found.tiles, start: found.start, goal: found.goal };
    for (const key of usedSpans) this.setSpan(key, record.id, request.ripable);
    for (const [index, point] of path.entries()) {
      const before = path[index - 1] ?? sourceMouth;
      const after = path[index + 1] ?? targetMouth;
      const entry = distance(point, after) > 1;
      const exit = distance(before, point) > 1;
      const along = directionTo(point, after);
      const dir = kind === 'fluid' && entry ? oppositeDirection[along] : along;
      const entity: Entity = { ...point, prototypeId: entry || exit ? kit.tunnel : kit.surface,
        dir: kind === 'fluid' && !entry && !exit ? 'N' : dir };
      if (kind === 'item') {
        if (entry || exit) entity.undergroundType = entry ? 'input' : 'output';
        if (entry) this.put(entity, undefined, record);
        else this.putBelt(entity, resource, record);
      } else {
        this.put(entity, { kind, resource, faces: entry || exit ? [dir] : directions }, record);
      }
    }
    this.nets.set(record.id, record);
    return record;
  }

  /** Removes a routed net exactly, including its entities, tiles, owners, usage and tunnel spans. */
  rip(id: number): NetRecord {
    const record = this.nets.get(id)!;
    this.nets.delete(id);
    for (const tile of record.tiles.keys()) {
      this.vacate(tile);
      this.owners.delete(tile);
    }
    for (const key of record.spans) {
      this.spans.delete(key);
      this.kernelState?.span(key, 0);
    }
    const removed = new Set(record.entities);
    let kept = 0;
    for (const entity of this.entities) if (!removed.has(entity)) this.entities[kept++] = entity;
    this.entities.length = kept;
    return record;
  }

  /** Reinstates a ripped net with its original id and entities. */
  restore(record: NetRecord): void {
    for (const [tile, info] of record.tiles) {
      this.occupy(tile, info, record.request.ripable);
      this.owners.set(tile, record.id);
    }
    for (const key of record.spans) this.setSpan(key, record.id, record.request.ripable);
    this.entities.push(...record.entities);
    this.nets.set(record.id, record);
  }

  /** Try bounded local shortcuts after all routes are fixed. Each trial changes only one belt net. */
  cleanBelts(budget: SearchBudget, profile: OptimizationProfile): void {
    const turns = (path: readonly number[]) => {
      const points = path.map(this.point);
      let total = 0;
      for (let i = 2; i < path.length; i++) {
        if (directionTo(points[i - 2]!, points[i - 1]!) !== directionTo(points[i - 1]!, points[i]!)) total++;
      }
      return total;
    };
    const candidates = [...this.nets.values()].filter(({ request }) => request.ripable && request.kind === 'item')
      .map((record) => ({ record, turns: turns(record.path) }))
      .filter(({ record, turns }) => turns > 1 || record.spans.length === 3)
      .sort((a, b) => b.turns - a.turns || a.record.request.order - b.record.request.order || a.record.id - b.record.id);
    for (const { record, turns: originalTurns } of candidates.slice(0, 20)) {
      const { request, path, start, goal } = record;
      const points = path.map(this.point);
      const xs = points.map(({ tx }) => tx);
      const ys = points.map(({ ty }) => ty);
      const window = { left: Math.min(...xs) - 1, right: Math.max(...xs) + 2,
        top: Math.min(...ys) - 1, bottom: Math.max(...ys) + 2 };
      const fixed = { ...request, sources: [request.sources[start]!], targets: [request.targets[goal]!] };
      this.rip(record.id);
      let accepted = false;
      try {
        const found = this.search(fixed, { window, limit: 450, cleanup: true }, budget);
        if (!found || found.tiles.length > path.length + Number(profile === 'cheap')) continue;
        const newTurns = turns(found.tiles);
        const newTunnels = found.tiles.slice(1)
          .filter((tile, index) => distance(this.point(tile), this.point(found.tiles[index]!)) > 1).length;
        // Keep equal-sized straightening moves or a smaller route, and allow a single surface tile
        // when replacing an unnecessary pair across one free tile.
        const originalTunnels = record.entities.filter(({ undergroundType }) => undergroundType === 'input').length;
        const cheaper = found.tiles.length + 2 * newTunnels <= path.length + 2 * originalTunnels;
        if (cheaper && (newTurns < originalTurns || newTunnels < originalTunnels)) accepted = Boolean(this.commit(fixed, found));
      } finally {
        if (!accepted) this.restore(record);
      }
    }
  }

  /** Length of a lane with its bends and tunnels, as `straight` weighs them. */
  private laneCost(tiles: readonly number[], first: CardinalDir, last: CardinalDir): number {
    let cost = tiles.length;
    let heading = first;
    for (let index = 1; index <= tiles.length; index++) {
      const dir = index < tiles.length ? directionTo(this.point(tiles[index - 1]!), this.point(tiles[index]!)) : last;
      const length = index < tiles.length ? distance(this.point(tiles[index - 1]!), this.point(tiles[index]!)) : 1;
      cost += (dir === heading ? 0 : straightCosts.bend) + (length > 1 ? length - 1 + straightCosts.tunnel : 0);
      heading = dir;
    }
    return cost;
  }

  /** Lays every belt lane anew while all the others are in place, as long as one of them gets shorter or straighter. */
  straighten(budget: SearchBudget): void {
    const cost = ({ request: { sources, targets }, start, goal }: Pick<NetRecord, 'request' | 'start' | 'goal'>, tiles: readonly number[]) =>
      this.laneCost(tiles, sources[start]!.direction, targets[goal]!.direction);
    for (let round = 0; round < 4; round++) {
      let better = false;
      for (const record of [...this.nets.values()].filter(({ request }) => request.ripable && request.kind === 'item').sort((a, b) => a.id - b.id)) {
        const { request, start, goal } = record;
        const fixed = { ...request, sources: [request.sources[start]!], targets: [request.targets[goal]!] };
        this.rip(record.id);
        let placed: NetRecord | undefined;
        try {
          const found = this.search(fixed, { limit: 25_000 }, budget);
          if (found && cost({ request: fixed, start: 0, goal: 0 }, found.tiles) < cost(record, record.path) - 1e-9) placed = this.commit(fixed, found);
        } catch (error) {
          // The lanes are all there: without steps left they stay as they are.
          if (!(error instanceof CompactRoutingError)) throw error;
          return;
        } finally {
          if (!placed) this.restore(record);
        }
        better ||= placed !== undefined;
      }
      if (!better) return;
    }
  }

  /** What the lanes and pipes of all nets come to: tiles, bends and pairs of undergrounds. */
  get tidiness(): number {
    return [...this.nets.values()].reduce((sum, { request: { sources, targets }, start, goal, path }) =>
      sum + this.laneCost(path, sources[start]!.direction, targets[goal]!.direction), 0);
  }

  /** After routing, convert straight stretches with no side connections into sparser underground pairs. */
  buryStraightRuns(pipesOnly = false): void {
    const surface = new Map(this.entities.filter(({ prototypeId }) => (!pipesOnly && prototypeId === this.belts.surface)
      || prototypeId === this.pipes.surface).map((entity) => [this.key(entity), entity]));
    const removed = new Set<Entity>();
    const replacement = new Map<Entity, Entity>();
    const fluidContact = (point: Point, face: CardinalDir) => {
      const tile = this.key(point);
      if (this.fluidWalls.get(tile)?.has(face)) return true;
      const next = move(point, face);
      if (!this.inside(next)) return false;
      return this.occupied.get(this.key(next))?.faces.includes(oppositeDirection[face]) ?? false;
    };
    const sideFeed = (point: Point, face: CardinalDir) => {
      const toward = oppositeDirection[face];
      const next = move(point, face);
      return this.beltWalls.get(this.key(point))?.includes(toward)
        || (this.inside(next) && this.occupied.get(this.key(next))?.beltOutput === toward);
    };
    for (const entity of surface.values()) {
      if (removed.has(entity) || replacement.has(entity) || !this.inside(entity, 1)) continue;
      const fluid = entity.prototypeId === this.pipes.surface;
      const kit = fluid ? this.pipes : this.belts;
      const minimum = fluid ? 6 : 4; // Two tunnel endpoints cost at most this many surface pieces.
      const resource = this.occupied.get(this.key(entity))?.resource;
      if (!resource) continue;
      const alongs: readonly CardinalDir[] = fluid ? ['E', 'S'] : [entity.dir];
      for (const dir of alongs) {
        const sides = directions.filter((side) => side !== dir && side !== oppositeDirection[dir]);
        const straight = (part: Entity) => sides.every((side) => !(fluid ? fluidContact(part, side) : sideFeed(part, side)));
        const run: Entity[] = [];
        for (let i = 0; i <= kit.reach; i++) {
          const point = move(entity, dir, i);
          if (!this.inside(point, 1)) break;
          const part = surface.get(this.key(point));
          if (!part || part.prototypeId !== entity.prototypeId || removed.has(part) || replacement.has(part)
            || (!fluid && part.dir !== dir) || this.occupied.get(this.key(part))?.resource !== resource
            || !straight(part)) break;
          const slot = this.spanKey(this.key(part), dirIndex[dir], fluid ? 'fluid' : 'item');
          if (this.spans.has(slot)) break;
          run.push(part);
        }
        if (run.length < minimum) continue;
        const last = run.at(-1)!;
        for (const part of run.slice(1, -1)) {
          removed.add(part);
          this.vacate(this.key(part));
        }
        const entry: Entity = fluid ? { ...entity, prototypeId: kit.tunnel, dir: oppositeDirection[dir] }
          : { ...entity, prototypeId: kit.tunnel, undergroundType: 'input' };
        const exit: Entity = fluid ? { ...last, prototypeId: kit.tunnel, dir }
          : { ...last, prototypeId: kit.tunnel, undergroundType: 'output' };
        replacement.set(entity, entry);
        replacement.set(last, exit);
        this.setOccupied(this.key(entity), fluid ? { kind: 'fluid', resource, faces: [entry.dir] } : undefined);
        if (fluid) this.setOccupied(this.key(last), { kind: 'fluid', resource, faces: [exit.dir] });
        for (const key of this.spanTiles(entity, last, fluid ? 'fluid' : 'item')) this.setSpan(key, stampSpan);
        break;
      }
    }
    if (removed.size) {
      const kept = this.entities.filter((entity) => !removed.has(entity)).map((entity) => replacement.get(entity) ?? entity);
      this.entities.splice(0, this.entities.length, ...kept);
    }
  }

  /** Marks the corridor before tentative junction pieces are placed (no net may be routed until `rewind`). */
  mark(): { entities: number; reserved: Map<number, object> } {
    return { entities: this.entities.length, reserved: new Map(this.reserved) };
  }

  /** Drops every piece placed and every tile reserved since `mark`. */
  rewind(mark: { entities: number; reserved: Map<number, object> }): void {
    for (const entity of this.entities.splice(mark.entities)) {
      const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
      for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) this.vacate(this.key({ tx: entity.tx + dx, ty: entity.ty + dy }));
    }
    if (this.kernelState) {
      for (const tile of this.reserved.keys()) {
        if (!mark.reserved.has(tile)) this.kernelState.hold(StateArray.Reserved, tile, undefined);
      }
    }
    this.reserved.clear();
    for (const [tile, owner] of mark.reserved) {
      this.reserved.set(tile, owner);
      this.kernelState?.hold(StateArray.Reserved, tile, owner);
    }
  }

  snapshot(): CorridorSnapshot {
    const sorted = <V>(map: Map<number, V>) => [...map.entries()].sort((a, b) => a[0] - b[0]);
    return {
      occupied: sorted(this.occupied),
      reserved: sorted(this.reserved),
      escapes: sorted(this.escapeTiles),
      spans: sorted(this.spans),
      owners: sorted(this.owners),
      beltWalls: sorted(this.beltWalls).map(([key, faces]) => [key, [...faces]]),
      fluidWalls: sorted(this.fluidWalls).map(([key, faces]) => [key, [...faces.entries()]]),
      usage: [...this.usage],
      entities: [...this.entities]
    };
  }

  surfacePipes(resource: string): Point[] {
    return this.entities.filter(({ prototypeId, tx, ty }) =>
      prototypeId === this.pipes.surface && this.occupied.get(this.key({ tx, ty }))?.resource === resource);
  }
}
