import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { isPipe } from '../grid/entityRoles.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { heatWithTower } from '../power/heatedAnnex.js';
import { catalogOnSurface } from '../surfaces/surfaceCatalog.js';
import { maxCopperWiresPerPole } from '../validators/powerCoverageRule.js';
import {
  drillRates, getMiningResource, miningAssumptions, miningProductivityBonus, MiningRequestError, poleCandidates, polePowers,
  rotatedFluidBoxes, selectDrill
} from './miningModel.js';

export interface Well {
  /** Top-left tile of the deposit in any common coordinates; negative values are fine. */
  tx: number;
  ty: number;
  /** Yield shown by the game, 100 for the normal amount. Defaults to 100. */
  yieldPercent?: number;
}

export interface WellFieldRequest {
  resourceId: string;
  wells: readonly Well[];
  productivityLevel?: number;
  drillId?: string;
  /** Defaults to the one-tile pole that needs the fewest poles. */
  poleId?: string;
  /** Surface the wells are on. Without it any resource of the catalog is allowed and nothing is heated. */
  surfaceId?: string;
  /** Fuel of the heating tower on a surface where buildings freeze; defaults to the usual fuel of the tower. */
  heatingFuelItemId?: string;
}

export interface WellField {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  drillId: string;
  poleId: string;
  drillCount: number;
  ratePerSecond: number;
  /** Request coordinates of the blueprint's top-left tile: where to place it on the map. */
  origin: { tx: number; ty: number };
  /** Yield share of each drill by its blueprint tile `tx,ty`, for `MiningRule`. */
  yields: ReadonlyMap<string, number>;
  /** Fuel of the heating tower, only on a surface where buildings freeze. */
  heatingFuel?: { itemId: string; ratePerSecond: number };
  issues: ValidationIssue[];
}

const directions = ['N', 'E', 'S', 'W'] as const satisfies readonly CardinalDir[];

interface Tile {
  tx: number;
  ty: number;
}

interface Pump extends Tile {
  /** The tile next to the output for every rotation of the drill. */
  contacts: Array<Tile & { dir: CardinalDir }>;
  dir?: CardinalDir;
  yieldShare: number;
}

/**
 * Pumpjacks on given wells, one pipe network with one output port and a connected row of poles. Wells join the
 * network nearest first along shortest free paths; straight runs then become underground pipes.
 */
export function buildWellField(request: WellFieldRequest, catalog: IGameDataCatalog): WellField {
  const resource = getMiningResource(catalog, request.resourceId);
  const surface = request.surfaceId === undefined ? undefined : catalog.getSurface?.(request.surfaceId);
  if (request.surfaceId !== undefined && !surface) {
    throw new MiningRequestError('MINING_UNKNOWN_SURFACE', `Catalog has no surface ${request.surfaceId}`);
  }
  if (surface && !surface.resourceIds.includes(resource.id)) {
    throw new MiningRequestError('MINING_SURFACE_RESOURCE', `${surface.id} has no ${resource.id} deposits`);
  }
  const drill = selectDrill(catalog, resource, request.drillId, surface?.properties);
  if (drill.mining.dropTile) throw new MiningRequestError('MINING_SOLID_RESOURCE', `${resource.id} is solid: lay it out with buildMiningField`);
  if (!request.wells.length) throw new MiningRequestError('MINING_INVALID_REQUEST', 'A well field needs at least one well');
  const { width: pumpWidth, height: pumpHeight } = getEntityFootprint(drill, 'N');
  if (pumpWidth !== pumpHeight) throw new MiningRequestError('MINING_DRILL_UNSUITABLE', `${drill.id} is not square`);
  const bonus = miningProductivityBonus(catalog, request.productivityLevel ?? 0);

  const size = pumpWidth;
  const pumps = request.wells.map(({ tx, ty, yieldPercent = 100 }): Pump => {
    if (!Number.isInteger(tx) || !Number.isInteger(ty) || !(Number.isFinite(yieldPercent) && yieldPercent > 0)) {
      throw new MiningRequestError('MINING_INVALID_REQUEST', `Invalid well (${tx}, ${ty}) with yield ${yieldPercent}%`);
    }
    // The drill stands on the centre of its deposit.
    const left = tx + (resource.width - size) / 2;
    const top = ty + (resource.height - size) / 2;
    const contacts = directions.flatMap((dir) => rotatedFluidBoxes(drill, dir).filter(({ role }) => role !== 'input').map(({ dx, dy, side }) => {
      const [stepX, stepY] = directionStep[side];
      return { tx: left + dx + stepX, ty: top + dy + stepY, dir };
    }));
    // A finite deposit gives its full rate until it is empty: its amount is a stock, not a yield.
    return { tx: left, ty: top, contacts, yieldShare: resource.infinite ? yieldPercent / 100 : 1 };
  }).sort((a, b) => a.ty - b.ty || a.tx - b.tx);

  // Two spare tiles around the wells are enough to pass any of them on the outside.
  const spare = 2;
  const minX = Math.min(...pumps.map(({ tx }) => tx)) - spare;
  const minY = Math.min(...pumps.map(({ ty }) => ty)) - spare;
  const columns = Math.max(...pumps.map(({ tx }) => tx)) + size + spare - minX;
  const rows = Math.max(...pumps.map(({ ty }) => ty)) + size + spare - minY;
  const at = ({ tx, ty }: Tile) => (ty - minY) * columns + tx - minX;
  const tileOf = (index: number): Tile => ({ tx: index % columns + minX, ty: Math.floor(index / columns) + minY });
  const blocked = new Uint8Array(columns * rows);
  for (const { tx, ty } of pumps) {
    for (let dy = 0; dy < size; dy++) for (let dx = 0; dx < size; dx++) {
      const index = at({ tx: tx + dx, ty: ty + dy });
      if (blocked[index]) throw new MiningRequestError('MINING_WELLS_OVERLAP', `Wells near (${tx}, ${ty}) leave no room for two ${drill.id}`);
      blocked[index] = 1;
    }
  }

  const inBox = ({ tx, ty }: Tile, box: Box) => tx >= box.left && tx <= box.right && ty >= box.top && ty <= box.bottom;
  const everything: Box = { left: minX, top: minY, right: minX + columns - 1, bottom: minY + rows - 1 };
  /** Shortest path over free tiles from any source to the first target; both ends included. */
  const route = (sources: readonly number[], isTarget: (index: number) => boolean, box: Box): number[] | undefined => {
    const previous = new Int32Array(columns * rows).fill(-2);
    const queue = sources.filter((index) => !blocked[index] && inBox(tileOf(index), box));
    for (const index of queue) previous[index] = -1;
    for (const index of queue) {
      if (isTarget(index)) {
        const path = [];
        for (let step = index; step !== -1; step = previous[step]!) path.push(step);
        return path.reverse();
      }
      const { tx, ty } = tileOf(index);
      for (const dir of directions) {
        const next = { tx: tx + directionStep[dir][0], ty: ty + directionStep[dir][1] };
        if (!inBox(next, box) || blocked[at(next)] || previous[at(next)] !== -2) continue;
        previous[at(next)] = index;
        queue.push(at(next));
      }
    }
    return undefined;
  };
  const turn = (pump: Pump, tile: number) => { pump.dir = pump.contacts.find((contact) => at(contact) === tile)!.dir; };
  const unreachable = () => new MiningRequestError('MINING_WELL_UNREACHABLE', `Wells stand too close together for ${resource.id} pipes to reach each output`);

  const pipes = new Set<number>();
  const [first, ...others] = pumps as [Pump, ...Pump[]];
  const open = new Set(others);
  if (!open.size) {
    pipes.add(at(first.contacts[0]!));
    turn(first, at(first.contacts[0]!));
  }
  while (open.size) {
    const sources = pipes.size ? [...pipes] : first.contacts.map(at);
    const targets = new Map<number, Pump>();
    for (const pump of open) for (const contact of pump.contacts) if (!targets.has(at(contact))) targets.set(at(contact), pump);
    const path = route(sources, (index) => targets.has(index), everything);
    if (!path) throw unreachable();
    if (!first.dir) turn(first, path[0]!);
    const pump = targets.get(path.at(-1)!)!;
    turn(pump, path.at(-1)!);
    open.delete(pump);
    for (const index of path) pipes.add(index);
  }

  const pipeTiles = () => [...pipes].map(tileOf);
  const box: Box = {
    left: Math.min(...pumps.map(({ tx }) => tx), ...pipeTiles().map(({ tx }) => tx)),
    top: Math.min(...pumps.map(({ ty }) => ty), ...pipeTiles().map(({ ty }) => ty)),
    right: Math.max(...pumps.map(({ tx }) => tx + size - 1), ...pipeTiles().map(({ tx }) => tx)),
    bottom: Math.max(...pumps.map(({ ty }) => ty + size - 1), ...pipeTiles().map(({ ty }) => ty))
  };
  const onEdge = (index: number) => {
    const { tx, ty } = tileOf(index);
    return tx === box.left || tx === box.right || ty === box.top || ty === box.bottom;
  };
  const exit = route([...pipes], onEdge, box);
  if (!exit) throw unreachable();
  for (const index of exit) pipes.add(index);
  const port = tileOf(exit.at(-1)!);
  const side = port.ty === box.top ? 'top' : port.ty === box.bottom ? 'bottom' : port.tx === box.left ? 'left' : 'right';

  const grid = new TileGrid(catalog);
  const local = ({ tx, ty }: Tile) => ({ tx: tx - box.left, ty: ty - box.top });
  const pumpEntities = pumps.map((pump) => grid.place({ prototypeId: drill.id, ...local(pump), dir: pump.dir! }));
  const contacts = new Set(pumps.map((pump) => at(pump.contacts.find(({ dir }) => dir === pump.dir)!)));
  placePipes(pipes, new Set([...contacts, exit.at(-1)!]), columns, (index) => local(tileOf(index)), grid, catalog);

  const width = box.right - box.left + 1;
  const height = box.bottom - box.top + 1;
  const layouts = poleCandidates(catalog, request.poleId).flatMap((pole) => {
    const placed = placePoles(pole, drill, pumpEntities, grid, width, height);
    return placed ? [{ pole, placed }] : [];
  }).sort((a, b) => a.placed.length - b.placed.length || (a.pole.id < b.pole.id ? -1 : 1));
  const [power] = layouts;
  if (!power) throw new MiningRequestError('MINING_POLE_UNSUITABLE', `No pole reaches every ${drill.id} from a free tile`);
  const powerConnections: Array<[number, number]> = [];
  const poleIds: number[] = [];
  for (const { tx, ty, parent } of power.placed) {
    const { id } = grid.place({ prototypeId: power.pole.id, tx, ty, dir: 'N' });
    if (parent !== undefined) powerConnections.push([poleIds[parent]!, id]);
    poleIds.push(id);
  }

  const id = `${resource.id}-wells`;
  const ratePerSecond = pumps.reduce((sum, { yieldShare }) => sum + drillRates(drill, resource, bonus, yieldShare).outputPerSecond, 0);
  const product = resource.results[0]!.itemId;
  const output: PortSpec = {
    id: `${id}-out`, itemId: product, isFluid: true, laneCount: 1, side, ratePerSec: ratePerSecond,
    offsetTile: side === 'top' || side === 'bottom' ? local(port).tx : local(port).ty
  };
  const plain: WiredBlueprint = {
    id, label: `${product} wells ${Number(ratePerSecond.toFixed(3))}/s`, width, height,
    entities: [...grid.getEntities()], inputs: [], outputs: [output], powerConnections
  };
  const heated = surface?.requiresHeating
    ? heatWithTower(plain, power.pole.id, request.heatingFuelItemId, catalogOnSurface(catalog, surface), {
      error: (reason, message) => new MiningRequestError(reason === 'heat' ? 'MINING_NO_HEAT' : 'MINING_POLE_UNSUITABLE', message),
      // The pipe of the wells fills a gap of two tiles, so the heat pipe has no tile beside it.
      advice: 'leave at least three free tiles between pumpjacks', startCode: 'MINING_HEAT_START'
    }) : undefined;
  const issues = [...miningAssumptions(catalog, id, resource, drill), ...(heated?.issues ?? [])];
  const shift = heated?.shift ?? { tx: 0, ty: 0 };
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      ...(heated?.blueprint ?? plain),
      description: [
        `${pumps.length} × ${drill.id}, ${Number(ratePerSecond.toFixed(3))}/s${resource.infinite ? ' at the given yields' : ''}, mining productivity +${Math.round(100 * bonus)}%.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n')
    }, catalog),
    drillId: drill.id, poleId: power.pole.id, drillCount: pumps.length, ratePerSecond,
    origin: { tx: box.left - shift.tx, ty: box.top - shift.ty },
    yields: new Map(pumps.map((pump) => [`${local(pump).tx + shift.tx},${local(pump).ty + shift.ty}`, pump.yieldShare])),
    ...(heated && { heatingFuel: heated.fuel }), issues
  };
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Places the pipe tiles; straight runs of three and more tiles between junctions go underground. */
function placePipes(
  pipes: ReadonlySet<number>, junctions: ReadonlySet<number>, columns: number, local: (index: number) => Tile, grid: TileGrid, catalog: IGameDataCatalog
): void {
  const entities = catalog.listEntities?.() ?? [];
  const pipe = entities.find(isPipe);
  const tunnel = entities.find(({ category }) => category === 'underground-pipe');
  if (!pipe) throw new MiningRequestError('MINING_NO_PIPE', 'Catalog has no pipe');
  const reach = tunnel?.maxUndergroundDistance ?? 0;
  const done = new Set<number>();
  const step = { E: 1, S: columns } as const;
  for (const along of ['E', 'S'] as const) {
    const ahead = step[along];
    const aside = along === 'E' ? columns : 1;
    const straight = (index: number) => pipes.has(index) && !junctions.has(index) && !done.has(index)
      && pipes.has(index - ahead) && pipes.has(index + ahead) && !pipes.has(index - aside) && !pipes.has(index + aside);
    for (const start of [...pipes].sort((a, b) => a - b)) {
      if (!tunnel || !straight(start)) continue;
      let end = start;
      while (end + ahead - start <= reach * ahead && straight(end + ahead)) end += ahead;
      if (end - start < 2 * ahead) continue;
      for (let index = start; index <= end; index += ahead) done.add(index);
      // An underground pipe opens towards `dir`; its tunnel leaves on the opposite side.
      grid.place({ prototypeId: tunnel.id, ...local(start), dir: oppositeDirection[along] });
      grid.place({ prototypeId: tunnel.id, ...local(end), dir: along });
    }
  }
  for (const index of [...pipes].sort((a, b) => a - b)) {
    if (!done.has(index)) grid.place({ prototypeId: pipe.id, ...local(index), dir: 'N' });
  }
}

/**
 * Greedy connected poles: the first stands where it powers the most drills, each next one takes the fewest extra
 * poles to reach an unpowered drill. Undefined when some drill has no free tile within supply.
 */
function placePoles(
  pole: EntityPrototype, drill: EntityPrototype, pumps: readonly PlacedEntity[], grid: TileGrid, width: number, height: number
): Array<Tile & { parent?: number }> | undefined {
  const reach = pole.wireReach ?? 0;
  const tiles: Array<Tile & { powers: number[] }> = [];
  const tileAt = new Int32Array(width * height).fill(-1);
  for (let ty = 0; ty < height; ty++) for (let tx = 0; tx < width; tx++) {
    if (!grid.canPlace(pole.id, tx, ty, 'N')) continue;
    tileAt[ty * width + tx] = tiles.length;
    tiles.push({ tx, ty, powers: pumps.flatMap((pump, index) => (polePowers(pole, tx, ty, drill, pump) ? [index] : [])) });
  }
  const spans: Array<readonly [number, number]> = [];
  for (let dy = -Math.floor(reach); dy <= reach; dy++) {
    for (let dx = -Math.floor(reach); dx <= reach; dx++) if ((dx || dy) && dx * dx + dy * dy <= reach * reach) spans.push([dx, dy]);
  }
  const placed: Array<Tile & { parent?: number }> = [];
  const wires: number[] = [];
  const unpowered = new Set(pumps.keys());
  const gain = (tile: number) => tiles[tile]!.powers.reduce((sum, pump) => sum + Number(unpowered.has(pump)), 0);
  const add = (tile: number, parent?: number) => {
    const { tx, ty, powers } = tiles[tile]!;
    placed.push({ tx, ty, ...(parent !== undefined && { parent }) });
    wires.push(0);
    if (parent !== undefined) {
      wires[parent]!++;
      wires[placed.length - 1]!++;
    }
    for (const pump of powers) unpowered.delete(pump);
    return placed.length - 1;
  };
  const bestOf = (candidates: Iterable<number>) => {
    let best: number | undefined;
    for (const tile of candidates) if (gain(tile) > 0 && (best === undefined || gain(tile) > gain(best))) best = tile;
    return best;
  };
  const start = bestOf(tiles.keys());
  if (start === undefined) return undefined;
  add(start);
  while (unpowered.size) {
    // Breadth-first over wire hops; tiles keep the node that reached them first.
    const from = new Map<number, { tile?: number; placed?: number }>();
    let frontier: Array<Tile & { tile?: number; placed?: number }> = placed
      .flatMap(({ tx, ty }, index) => (wires[index]! < maxCopperWiresPerPole ? [{ tx, ty, placed: index }] : []));
    let target: number | undefined;
    while (frontier.length && target === undefined) {
      const reached: number[] = [];
      for (const source of frontier) for (const [dx, dy] of spans) {
        const tx = source.tx + dx;
        const ty = source.ty + dy;
        if (tx < 0 || ty < 0 || tx >= width || ty >= height) continue;
        const tile = tileAt[ty * width + tx]!;
        if (tile < 0 || from.has(tile)) continue;
        from.set(tile, { ...(source.tile !== undefined && { tile: source.tile }), ...(source.placed !== undefined && { placed: source.placed }) });
        reached.push(tile);
      }
      reached.sort((a, b) => a - b);
      target = bestOf(reached);
      frontier = reached.map((tile) => ({ tx: tiles[tile]!.tx, ty: tiles[tile]!.ty, tile }));
    }
    if (target === undefined) return undefined;
    const hops: number[] = [];
    let source = from.get(target)!;
    for (hops.push(target); source.tile !== undefined; source = from.get(source.tile)!) hops.push(source.tile);
    let parent = source.placed!;
    for (const tile of hops.reverse()) parent = add(tile, parent);
  }
  return placed;
}
