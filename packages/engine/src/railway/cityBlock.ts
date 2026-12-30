import type { IGameDataCatalog, PlacedEntity, PlacedRail, SignalDirection } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { RAIL_UNITS_PER_TILE, buildRailBlocks, findRailPath, type RailBlocks, type RailPort } from './blocks.js';
import { advanceRailCursor, createRailCursor, requireRailPrototype, type RailChainStep, type RailCursor } from './curves.js';
import { getRailBlockedTiles, getRailEnds, getRailShapeSpec, getRailSignalSlots } from './geometry.js';
import { listJunctionSlots, placeJunctionSignals, signalPrototype, type SignalPlace } from './junction.js';
import { crossingSpec, type CrossingHalf, type CrossingKind, type CrossingSpec } from './crossingKinds.js';
import type { JunctionRoute, JunctionTrack, RailDriveSide } from './junctionTrack.js';
import { listSignalSlots, type SignalSlot } from './signalSlots.js';
import { listPathSignals } from './trafficProblem.js';

/**
 * Turns at the crossings of the grid.
 * - `ringless`: a train may enter the first direction (east for right-hand, north for left-hand running) only straight on.
 *   Every ring of the grid needs a turn into each of the four directions, so no ring of waiting trains can close.
 *   A train first goes as far as it wants in the first direction and then uses the other three.
 * - `all`: the full four-way junction. Routes are shorter, but the trains that fill a ring of four junctions block it.
 */
export type CityBlockTurns = 'ringless' | 'all';

export interface CityBlockOptions {
  readonly drive: RailDriveSide;
  /** Side of the cell in tiles: 100, or 64 for two by two chunks. Any even number that the parts fit into works. */
  readonly pitch: number;
  /** Length of the longest train in tiles. Every place where a train may stop has room for it. */
  readonly trainTiles: number;
  readonly turns?: CityBlockTurns;
  /** Height of the cell in tiles where it differs from `pitch`, its width. Right-hand running only. */
  readonly height?: number;
  /** Kind of the roads and crossings (`crossingKinds.ts`), `compact` by default. */
  readonly crossing?: CrossingKind;
}

export interface TileRect {
  readonly tx: number;
  readonly ty: number;
  readonly width: number;
  readonly height: number;
}

/**
 * One cell of the grid: the junction in its bottom left corner, the double track from it up and to the right, two station
 * tracks and the poles. The block lies above and to the right of the junction; the neighbours bring its other two sides.
 */
export interface CityBlockCell {
  readonly options: Required<CityBlockOptions>;
  readonly blueprint: WiredBlueprint;
  /**
   * `W`, `S` at the junction and `E`, `N` at the far border connect to the neighbours. By `station-out` a train leaves the
   * network for the station of the block. `station-in` is the way back from the block below (right-hand running) or to the
   * left (left-hand running): a block gets its own one from that neighbour.
   */
  readonly ports: readonly RailPort[];
  /**
   * Largest free rectangle of the block between the tracks, next to the siding. It reaches over the border of the cell;
   * the next cells leave these tiles free.
   */
  readonly inner: TileRect;
  /** Length of the siding along the main line between the two station ports of a block, outside `inner`. */
  readonly sidingTiles: number;
  /**
   * Large poles: the one of the junction, in its middle or, below a bridge, right beside it; then the row to the right, then the
   * row up. Any of them can feed the block.
   */
  readonly poles: readonly PlacedEntity[];
  /** Middle of the junction, in tiles of the cell. */
  readonly middle: { readonly tx: number; readonly ty: number };
  /** Wires to the cells on the right and above: from a pole of this cell to the pole of the neighbour that is its copy. */
  readonly neighbourWires: ReadonlyArray<{ readonly side: 'E' | 'N'; readonly fromId: number; readonly toId: number }>;
  /** Centre of one rail in every block between the junctions, in doubled tiles: places where trains may wait. */
  readonly waiting: ReadonlyArray<{ readonly x2: number; readonly y2: number }>;
  /**
   * The single-track siding along two sides of the block that the cell is laid out for. The cell ends its station tracks
   * after the first curve behind the points (`station-out`) and at the last curve before the main line (`station-in`), so
   * that a block may also fan out into several tracks there. `rails` lead from those ports to `out`, the start of the
   * straight siding, and from `into`, its end in the cell below (right-hand running) or to the left, back to `station-in`.
   */
  readonly siding: {
    readonly out: RailPort; readonly into: RailPort;
    /**
     * The rail signal of the cell at `station-out`, in tiles of the cell. A yard whose tracks fan out right behind it puts
     * a chain signal in its place (`placeStationModules`).
     */
    readonly entry: { readonly tx: number; readonly ty: number; readonly direction: SignalDirection };
    readonly rails: { readonly out: readonly PlacedRail[]; readonly into: readonly PlacedRail[] };
  };
}

export interface CityBlockField {
  readonly blueprint: WiredBlueprint;
  /** Open ends with the cell in front: `1,0:station-in`. */
  readonly ports: readonly RailPort[];
  /** `waiting` of every cell. */
  readonly waiting: CityBlockCell['waiting'];
}

/**
 * Distance of the siding from the main track and the track it takes to get there: a turn of 22.5 degrees, a half-diagonal
 * rail and a turn back, 14 tiles forward. The cell ends its station tracks behind the half-diagonal rail, where the game
 * takes a signal for both directions of running (`signal-places`): a block may fan out there into several tracks.
 */
const SIDING_SHIFT = 4;
const SIDING_FORWARD = 14;
/**
 * Straight track between the border of a junction and the points. All trains of the block share this rail, so one that
 * waits on the points only holds up trains that would queue behind it anyway.
 */
const POINTS_LEAD = 2;
/**
 * Straight track in front of the junction that belongs to its cell. The turns of the junction join the straight way on it,
 * so also the junction in the outer corner of a field is one piece of track.
 */
const STUB = 2;
const TURN_RADIUS = 13;
export const crossingHalf = ({ crossing }: Pick<CityBlockOptions, 'crossing'>): CrossingHalf => crossingSpec(crossing).half;
/**
 * How far from the main track a block joins the road along its upper or lower side, and the track that the joint takes with the
 * straight rail behind it. Beside a crossing with a bridge the lane of the turns lies between the two.
 */
export const joinSide = ({ crossing }: Pick<CityBlockOptions, 'crossing'>) => {
  const { joinHalves: halves } = crossingSpec(crossing);
  return { aside: SIDING_SHIFT + 2 * (halves - 1), forward: SIDING_FORWARD + 4 * (halves - 1), halves } as const;
};
/** Tiles that a train may stop short of a signal. */
const STOP_MARGIN = 2;
/** How far from the middle of a junction its pole may stand, in tiles. */
const MIDDLE_SEARCH = 12;

type Point = readonly [x: number, y: number];

interface Lane {
  /** Exit of the junction where it starts and entry of the junction where it ends. */
  readonly out: string;
  readonly into: string;
  /** Its ends inside the cell. */
  readonly start: Point;
  readonly end: Point;
  readonly dir16: SignalDirection;
  /** Tiles between the junction where it starts and the cell. */
  readonly before: number;
}

/** Adds track from a point in a direction. Rails that stand already are not repeated. */
export class TrackPen {
  private readonly rails = new Map<string, PlacedRail>();

  constructor(private readonly catalog: IGameDataCatalog, rails: readonly PlacedRail[]) {
    for (const rail of rails) this.add(rail);
  }

  add(rail: PlacedRail): void {
    const key = `${rail.prototypeId}:${rail.tx}:${rail.ty}:${rail.direction}`;
    if (!this.rails.has(key)) this.rails.set(key, rail);
  }

  /** Cursor of the straight rail that ends at the point; it is not drawn. */
  start([x, y]: Point, dir16: SignalDirection): RailCursor {
    const spec = getRailShapeSpec('straight-rail', (dir16 % 8) as 0 | 4);
    const endIndex = spec.ends[0].dir16 === dir16 ? 0 : 1;
    const end = spec.ends[endIndex];
    return createRailCursor({
      id: 0, prototypeId: requireRailPrototype(this.catalog, 'straight-rail').id, direction: spec.direction, tx: x - end.dx2 / 2, ty: y - end.dy2 / 2
    }, endIndex, this.catalog);
  }

  steps(cursor: RailCursor, steps: readonly RailChainStep[]): RailCursor {
    for (const step of steps) {
      cursor = advanceRailCursor(cursor, step, this.catalog, 0);
      this.add(cursor.rail);
    }
    return cursor;
  }

  draw(point: Point, dir16: SignalDirection, steps: readonly RailChainStep[]): Point {
    const { end } = this.steps(this.start(point, dir16), steps);
    return [end.x2 / 2, end.y2 / 2];
  }

  list(): PlacedRail[] {
    return [...this.rails.values()];
  }
}

export const straight = (tiles: number): RailChainStep[] => Array.from({ length: tiles / 2 }, () => 'straight');
const portOf = (id: string, role: 'in' | 'out', [x, y]: Point, dir16: SignalDirection): RailPort => ({ id, role, x2: 2 * x, y2: 2 * y, dir16 });
const placeKey = (tx: number, ty: number, direction: number) => `${tx},${ty},${direction}`;

export type Crossing = JunctionTrack & { readonly signals: readonly PlacedRail[] };

/** Four-way junction around (0, 0) with its signals; `ringless` drops the turns into the first direction and their track. */
export function buildCrossing(catalog: IGameDataCatalog, drive: RailDriveSide, turns: CityBlockTurns, arms?: ReadonlySet<string>, kind: CrossingKind | CrossingSpec = 'compact'): Crossing {
  const { isRingless, track, signals, waiting } = typeof kind === 'string' ? crossingSpec(kind) : kind;
  if (isRingless && (drive !== 'right' || turns !== 'ringless')) throw new Error('A crossing of this kind drives on the right and has no turns to the east');
  const crossing = chooseArms(catalog, drive, turns, arms, track(catalog, drive), signals(drive));
  if (!waiting.length) return crossing;
  const plain = signalPrototype(catalog, 'rail-signal');
  const keys = new Set(waiting.map((place) => placeKey(...place)));
  return { ...crossing, signals: crossing.signals.map((signal) => keys.has(placeKey(signal.tx, signal.ty, signal.direction)) ? { ...signal, prototypeId: plain } : signal) };
}

/** A crossing with only the routes between the arms that are there, their track and its signals. */
function chooseArms(
  catalog: IGameDataCatalog, drive: RailDriveSide, turns: CityBlockTurns, arms: ReadonlySet<string> | undefined, full: JunctionTrack, signals: readonly SignalPlace[]
): Crossing {
  if (turns === 'all' && !arms) return { ...full, signals: placeJunctionSignals(full, signals, catalog) };
  const closed = drive === 'right' ? 'E-out' : 'N-out';
  const routes: JunctionRoute[] = full.routes.filter(({ from, to, movement }) => (turns === 'all' || to !== closed || movement === 'straight') && (!arms || (arms.has(from) && arms.has(to))));
  const blocks = buildRailBlocks(full.rails, catalog);
  const used = new Set<number>();
  for (const { from, to } of routes) {
    for (const state of pathBetween(blocks, full.ports, from, to)) used.add(blocks.graph.nodes[state >> 1]!.rail.id);
  }
  const track = { rails: full.rails.filter(({ id }) => used.has(id)), ports: full.ports, routes };
  const free = new Set(listJunctionSlots(track, catalog).map(({ tx, ty, direction }) => placeKey(tx, ty, direction)));
  const places: SignalPlace[] = signals.filter(([tx, ty, direction]) => free.has(placeKey(tx, ty, direction)));
  return { ...track, signals: placeJunctionSignals(track, places, catalog) };
}

export function pathBetween(blocks: RailBlocks, ports: readonly RailPort[], from: string, to: string): number[] {
  const port = (id: string) => ports.find((item) => item.id === id)!;
  const path = findRailPath(blocks, port(from), port(to));
  if (!path) throw new Error(`No track ${from} -> ${to}`);
  return path;
}

/** Turns the last signals before an exit into chain signals: points follow, and nobody may wait between them and the junction. */
export function chainExit(crossing: Crossing, exit: string, catalog: IGameDataCatalog): Crossing {
  const chainId = (catalog.listRailways?.() ?? []).find((proto) => proto.kind === 'signal' && proto.type === 'rail-chain-signal')?.id;
  if (!chainId) throw new Error('Catalog has no chain signal');
  const blocks = buildRailBlocks([...crossing.rails, ...crossing.signals], catalog);
  const last = new Set(crossing.routes.filter(({ to }) => to === exit).map(({ from, to }) => (
    listPathSignals(blocks, pathBetween(blocks, crossing.ports, from, to)).pop()!.signal.id)));
  return { ...crossing, signals: crossing.signals.map((signal) => last.has(signal.id) ? { ...signal, prototypeId: chainId } : signal) };
}

/** Track of the junction that a train can stand on: behind the last signal of an exit and before the first one of an entry. */
function junctionRoom(crossing: Crossing, catalog: IGameDataCatalog): ReadonlyMap<string, number> {
  const blocks = buildRailBlocks([...crossing.rails, ...crossing.signals], catalog);
  const room = new Map<string, number>();
  const note = (port: string, units: number) => room.set(port, Math.min(room.get(port) ?? Infinity, units));
  for (const { from, to } of crossing.routes) {
    const path = pathBetween(blocks, crossing.ports, from, to);
    const signals = listPathSignals(blocks, path);
    const total = path.reduce((sum, state) => sum + blocks.lengthUnits[state >> 1]!, 0);
    note(from, signals[0]!.distance);
    note(to, total - signals[signals.length - 1]!.distance);
  }
  return room;
}

/** Most signals on a lane such that every block between them, also the one behind `start` and the last one, holds a train. */
export function cutLane(distances: readonly number[], start: number, length: number, block: number): number[] {
  const cuts: number[] = [];
  let last = start;
  for (const distance of distances) {
    if (distance - last < block || length - distance < block) continue;
    cuts.push(distance);
    last = distance;
  }
  return cuts;
}

/** Largest rectangle of free tiles inside a square; the first one from the top left when several are equal. */
function largestRect(isFree: (tx: number, ty: number) => boolean, size: number, rows: number): TileRect {
  let best: TileRect = { tx: 0, ty: 0, width: 0, height: 0 };
  const heights = new Array<number>(size).fill(0);
  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < size; tx++) heights[tx] = isFree(tx, ty) ? heights[tx]! + 1 : 0;
    for (let left = 0; left < size; left++) {
      let height = heights[left]!;
      for (let right = left; right < size && height > 0; right++) {
        height = Math.min(height, heights[right]!);
        const width = right - left + 1;
        if (width * height > best.width * best.height) best = { tx: left, ty: ty - height + 1, width, height };
      }
    }
  }
  return best;
}

/**
 * Builds the cell. Copies shifted by `pitch` along both axes form the grid: every rail, signal and pole belongs to exactly
 * one cell, because a cell brings only the two links that start at its junction. An edge of the field therefore stays
 * open; `n` by `m` closed blocks take `n + 1` by `m + 1` cells.
 */
export function buildCityBlockCell(catalog: IGameDataCatalog, options: CityBlockOptions): CityBlockCell {
  const { drive, pitch, trainTiles, turns = 'ringless', height = pitch, crossing: kind = 'compact' } = options;
  if (height !== pitch && drive !== 'right') throw new Error('Only a square cell drives on the left');
  const block = trainTiles + STOP_MARGIN;
  if (![pitch, height].every((side) => Number.isSafeInteger(side) && side > 0 && side % 2 === 0)) throw new Error('The pitch must be an even number of tiles');
  if (!(trainTiles > 0) || !Number.isFinite(trainTiles)) throw new Error(`Invalid train length: ${trainTiles}`);
  const { across: half, up: halfUp, lane } = crossingHalf(options);
  const join = joinSide(options);
  /** The cell ends in front of the next junction, `STUB` tiles before its border. */
  const edge = half + STUB;
  const edgeUp = halfUp + STUB;
  const far = pitch - edge;
  const link = pitch - 2 * half;
  const farUp = height - edgeUp;
  const linkUp = height - 2 * halfUp;
  if (link < STUB + POINTS_LEAD + join.forward || linkUp < STUB + POINTS_LEAD + SIDING_FORWARD) throw new Error(`A pitch of ${pitch} tiles leaves no room for the station tracks`);

  // Right-hand running, seen from the centre of the junction. Left-hand running is the mirror image in the diagonal that
  // swaps north and east, so the junction stays in the same corner.
  const right = drive === 'right';
  const at = (x: number, y: number): Point => right ? [x, y] : [-y, -x];
  const heading = (dir16: number) => (right ? dir16 : (20 - dir16) % 16) as SignalDirection;
  const arm = (name: string) => right ? name : name.replace(/^[NESW]/, (letter) => ({ N: 'E', E: 'N', S: 'W', W: 'S' })[letter]!);
  const near = right ? 'right' : 'left';
  const away = right ? 'left' : 'right';

  const crossing = chainExit(buildCrossing(catalog, drive, turns, undefined, kind), arm('N-out'), catalog);
  const room = junctionRoom(crossing, catalog);
  const lanes = {
    /** Away from the junction, with the points to the station behind it. */
    fork: { out: arm('N-out'), into: arm('S-in'), start: at(lane, -halfUp), end: at(lane, -farUp), dir16: heading(0), before: 0 },
    back: { out: arm('S-out'), into: arm('N-in'), start: at(-lane, -farUp), end: at(-lane, -halfUp), dir16: heading(8), before: STUB },
    /** Away from the junction, with the points from the station at its end. */
    merge: { out: arm('E-out'), into: arm('W-in'), start: at(half, lane), end: at(far, lane), dir16: heading(4), before: 0 },
    return: { out: arm('W-out'), into: arm('E-in'), start: at(far, -lane), end: at(half, -lane), dir16: heading(12), before: STUB }
  } as const;
  const pen = new TrackPen(catalog, crossing.rails);
  const linkOf = (item: Lane) => item === lanes.fork || item === lanes.back ? linkUp : link;
  for (const item of Object.values(lanes)) pen.draw(item.start, item.dir16, straight(linkOf(item) - STUB));
  const stubs = {
    [arm('S-in')]: [at(lane, edgeUp), heading(0)], [arm('S-out')]: [at(-lane, halfUp), heading(8)],
    [arm('W-in')]: [at(-edge, lane), heading(4)], [arm('W-out')]: [at(-half, -lane), heading(12)]
  } as const;
  for (const [start, dir16] of Object.values(stubs)) pen.draw(start, dir16, straight(STUB));
  // The block lies on the near side of both lanes with points: no station train crosses the opposite track.
  const siding = lane + SIDING_SHIFT;
  const joinAt = lane + join.aside;
  const lead = halfUp + POINTS_LEAD + SIDING_FORWARD;
  const back = edge + POINTS_LEAD + join.forward;
  const sidingOut = portOf('station-out', 'out', at(siding, -lead), lanes.fork.dir16);
  const sidingIn = portOf('station-in', 'in', at(pitch - back, joinAt), lanes.merge.dir16);
  // The cell keeps the curve and the half-diagonal rail behind the points and before the main line; the straight siding
  // and its turns back belong to the block.
  const leadPen = new TrackPen(catalog, []);
  const backPen = new TrackPen(catalog, []);
  const forked = pen.steps(pen.start(lanes.fork.start, sidingOut.dir16), [...straight(POINTS_LEAD), near, 'straight']);
  const left = leadPen.steps(forked, [away]).end;
  const merging = backPen.steps(backPen.start(at(pitch - back, joinAt), sidingIn.dir16), [away]);
  const joined = pen.steps(merging, [...Array<RailChainStep>(join.halves).fill('straight'), near, ...straight(POINTS_LEAD)]).end;
  if (left.x2 !== sidingOut.x2 || left.y2 !== sidingOut.y2 || joined.x2 / 2 !== lanes.merge.end[0] || joined.y2 / 2 !== lanes.merge.end[1]) {
    throw new Error('The station tracks miss the main line');
  }
  const stationOut: RailPort = { id: 'station-out', role: 'out', x2: forked.end.x2, y2: forked.end.y2, dir16: forked.end.dir16 as SignalDirection };
  const stationIn: RailPort = { id: 'station-in', role: 'in', x2: merging.end.x2, y2: merging.end.y2, dir16: merging.end.dir16 as SignalDirection };

  const track = pen.list().map((rail, index) => ({ ...rail, id: index + 1 }));
  const leadRails = leadPen.list().map((rail, index) => ({ ...rail, id: track.length + index + 1 }));
  const backRails = backPen.list().map((rail, index) => ({ ...rail, id: track.length + leadRails.length + index + 1 }));
  // Signals of the station tracks stand where they stood on the whole siding: at the two ports.
  const bare = buildRailBlocks([...track, ...leadRails, ...backRails], catalog);
  const signalId = (catalog.listRailways?.() ?? []).find((proto) => proto.kind === 'signal' && proto.type === 'rail-signal')?.id;
  if (!signalId) throw new Error('Catalog has no rail signal');
  const signals: PlacedRail[] = [...crossing.signals];
  const addSignal = ({ tx, ty, direction }: SignalSlot) => {
    signals.push({ id: 0, prototypeId: signalId, tx, ty, direction });
  };
  const slotsBetween = (from: RailPort, to: RailPort): SignalSlot[] => {
    const path = findRailPath(bare, from, to);
    if (!path) throw new Error(`No track ${from.id} -> ${to.id}`);
    return listSignalSlots(bare, [path], catalog).filter(({ role }) => role === 'inner').sort((a, b) => a.distance - b.distance);
  };
  const waiting: Array<{ x2: number; y2: number }> = [];
  const laneStart = ({ out, start, dir16 }: Lane) => portOf(out, 'in', start, dir16);
  const laneEnd = ({ into, end, dir16 }: Lane) => portOf(into, 'out', end, dir16);
  const onLane = new Set<string>();
  for (const item of Object.values(lanes)) {
    const slots = slotsBetween(laneStart(item), laneEnd(item));
    for (const { tx, ty, direction } of slots) onLane.add(placeKey(tx, ty, direction));
    // Behind the points a signal of its own: the chain signals of the junction look for free track behind them.
    const behind = item === lanes.fork ? slots.find(({ distance }) => distance > POINTS_LEAD * RAIL_UNITS_PER_TILE) : undefined;
    if (item === lanes.fork && !behind) throw new Error('No place for a signal behind the points');
    const from = behind?.distance ?? 0;
    const passed = item.before * RAIL_UNITS_PER_TILE;
    const entry = room.get(item.into)!;
    const tiles = (linkOf(item) * RAIL_UNITS_PER_TILE - from + entry + (behind ? 0 : room.get(item.out)!)) / RAIL_UNITS_PER_TILE;
    if (tiles < block) {
      throw new Error(`A train of ${trainTiles} tiles does not fit between two junctions ${pitch} tiles apart: ${Math.floor(tiles)} tiles, ${block} needed`);
    }
    const cuts = cutLane(slots.map(({ distance }) => distance + passed), from, linkOf(item) * RAIL_UNITS_PER_TILE, block * RAIL_UNITS_PER_TILE);
    if (behind) addSignal(behind);
    // Two places may guard one joint; one signal is enough.
    for (const cut of cuts) addSignal(slots.find(({ distance }) => distance + passed === cut)!);
    const [dx, dy] = [Math.sign(item.end[0] - item.start[0]), Math.sign(item.end[1] - item.start[1])];
    for (const cut of [from, ...cuts]) {
      const middle = 2 * (Math.max(cut - passed, 0) / RAIL_UNITS_PER_TILE) + 2;
      waiting.push({ x2: 2 * item.start[0] + dx * middle, y2: 2 * item.start[1] + dy * middle });
    }
  }
  // As close to the main line as the game allows, so that the station keeps the most track.
  const branch = (from: RailPort, to: RailPort) => slotsBetween(from, to).filter(({ tx, ty, direction }) => !onLane.has(placeKey(tx, ty, direction)));
  // Both stand at a port, on the rail of the cell: a block without a siding keeps them, and a block with several tracks
  // fans out right behind the first one and joins right before the second one.
  const atPort = (port: RailPort, side: 'leaving' | 'entering') => {
    const keys = new Set<string>();
    for (const rail of track) {
      getRailEnds(rail, catalog).forEach((end, index) => {
        if (end.x2 !== port.x2 || end.y2 !== port.y2) return;
        for (const slot of getRailSignalSlots(rail, index as 0 | 1, catalog)[side]) keys.add(placeKey(slot.tx, slot.ty, slot.direction));
      });
    }
    return ({ tx, ty, direction }: SignalSlot) => keys.has(placeKey(tx, ty, direction));
  };
  const leaveSlot = branch(laneStart(lanes.fork), sidingOut).find(atPort(stationOut, 'leaving'));
  const joinSlot = branch(sidingIn, laneEnd(lanes.merge)).find(atPort(stationIn, 'entering'));

  if (!leaveSlot || !joinSlot) throw new Error('The station tracks have no place for a signal');
  addSignal(leaveSlot);
  addSignal(joinSlot);

  // From the centre of the junction to the top left corner of the cell.
  const move = <T extends { readonly tx: number; readonly ty: number }>(item: T): T => ({ ...item, tx: item.tx + edge, ty: item.ty + farUp });
  const body = [...track, ...signals].map(move).sort((a, b) => (
    a.ty - b.ty || a.tx - b.tx || a.direction - b.direction || (a.prototypeId < b.prototypeId ? -1 : 1)));
  const taken = new Set<string>();
  for (const rail of [...body, ...leadRails.map(move), ...backRails.map(move)]) for (const { tx, ty } of occupiedTiles(rail, catalog)) taken.add(wrap(tx, ty, pitch, height));
  const { poles, wires, neighbourWires } = placePoles(catalog, taken, pitch, height, edge, edgeUp, 2 * (lane - 1));
  for (const pole of poles) {
    const size = getEntityFootprint(catalog.getEntity(pole.prototypeId), pole.dir);
    for (let dy = 0; dy < size.height; dy++) for (let dx = 0; dx < size.width; dx++) taken.add(wrap(pole.tx + dx, pole.ty + dy, pitch, height));
  }

  // The siding of a block: from `station-out` along the main line, round the corner, to `station-in` of the next cell.
  const run = height - lead - joinAt - TURN_RADIUS;
  const runBack = pitch - back - siding - TURN_RADIUS;
  let sidingTiles = 0;
  if (run >= 0 && runBack >= 0) {
    const sidingPen = new TrackPen(catalog, []);
    sidingPen.draw(at(siding, -lead), sidingOut.dir16, [...straight(run), near, near, near, near, ...straight(runBack)]);
    const rails = sidingPen.list().map((rail, index) => ({ ...rail, id: index + 1 }));
    sidingTiles = Math.floor(buildRailBlocks(rails, catalog).lengthUnits.reduce((sum, units) => sum + units, 0) / RAIL_UNITS_PER_TILE);
    // One more tile around it for its signals.
    for (const { tx, ty } of rails.map(move).flatMap((rail) => getRailBlockedTiles(rail, catalog))) {
      for (const dy of [-1, 0, 1]) for (const dx of [-1, 0, 1]) taken.add(wrap(tx + dx, ty + dy, pitch, height));
    }
  }
  // The block between the axes of its four lines; the junctions lie in its corners.
  const corner = { tx: edge, ty: farUp - height };
  const rect = largestRect((tx, ty) => !taken.has(wrap(tx + corner.tx, ty + corner.ty, pitch, height)), pitch, height);

  const id = `city-block-${drive}-${pitch}${height === pitch ? '' : `x${height}`}-${turns}-${trainTiles}${kind === 'compact' ? '' : `-${kind}`}`;
  const shift = (port: RailPort): RailPort => ({ ...port, x2: port.x2 + 2 * edge, y2: port.y2 + 2 * farUp });
  return {
    options: { drive, pitch, trainTiles, turns, height, crossing: kind },
    blueprint: {
      id, label: id, width: pitch, height, inputs: [], outputs: [], entities: [...poles],
      snapToGrid: { width: pitch, height, absolute: true },
      rails: body.map((rail, index) => ({ ...rail, id: poles.length + index + 1 })), powerConnections: wires
    },
    ports: [
      portOf(arm('S-in'), 'in', at(lane, edgeUp), heading(0)), portOf(arm('S-out'), 'out', at(-lane, edgeUp), heading(8)),
      portOf(arm('W-in'), 'in', at(-edge, lane), heading(4)), portOf(arm('W-out'), 'out', at(-edge, -lane), heading(12)),
      portOf(arm('N-out'), 'out', lanes.fork.end, lanes.fork.dir16), portOf(arm('N-in'), 'in', lanes.back.start, lanes.back.dir16),
      portOf(arm('E-out'), 'out', lanes.merge.end, lanes.merge.dir16), portOf(arm('E-in'), 'in', lanes.return.start, lanes.return.dir16),
      stationOut, stationIn
    ].map(shift),
    inner: { ...rect, tx: rect.tx + corner.tx, ty: rect.ty + corner.ty },
    sidingTiles, poles, neighbourWires, middle: { tx: edge, ty: farUp },
    siding: {
      out: shift(sidingOut), into: shift(sidingIn), entry: { tx: leaveSlot.tx + edge, ty: leaveSlot.ty + farUp, direction: leaveSlot.direction },
      rails: { out: leadRails.map(move).map((rail, index) => ({ ...rail, id: index + 1 })), into: backRails.map(move).map((rail, index) => ({ ...rail, id: index + 1 })) }
    },
    waiting: waiting.map(({ x2, y2 }) => ({ x2: x2 + 2 * edge, y2: y2 + 2 * farUp }))
  };
}

const wrap = (tx: number, ty: number, pitch: number, height: number) => `${((tx % pitch) + pitch) % pitch},${((ty % height) + height) % height}`;

function occupiedTiles(rail: PlacedRail, catalog: IGameDataCatalog): Array<{ tx: number; ty: number }> {
  return catalog.getRailway?.(rail.prototypeId)?.kind === 'signal' ? [{ tx: rail.tx, ty: rail.ty }] : getRailBlockedTiles(rail, catalog);
}

/**
 * One pole in the centre of the junction, the others on the axis between the two tracks of both links. The places repeat
 * with the cell, so the last pole of each row reaches the centre of the next junction.
 */
function placePoles(catalog: IGameDataCatalog, taken: ReadonlySet<string>, pitch: number, cellHeight: number, edge: number, edgeUp: number, trackGap: number) {
  const pole = (catalog.listEntities?.() ?? []).filter(isPowerPole).filter((proto) => {
    const { width, height } = getEntityFootprint(proto, 'N');
    return width <= trackGap && height === width;
  }).sort((a, b) => (b.wireReach ?? 0) - (a.wireReach ?? 0) || (a.id < b.id ? -1 : 1))[0];
  const reach = pole?.wireReach;
  if (!pole || !reach) throw new Error('Catalog has no electric pole with a wire reach');
  const { width: size } = getEntityFootprint(pole, 'N');
  const across = edge - size / 2;
  const isFree = (tx: number, ty: number) => {
    for (let dy = 0; dy < size; dy++) for (let dx = 0; dx < size; dx++) if (taken.has(wrap(tx + dx, ty + dy, pitch, cellHeight))) return false;
    return true;
  };
  const below = edgeUp - size / 2;
  // To the left where the bridge takes the middle: the last pole of the row to the right stays in reach of the next junction.
  const middle: Point = [across, cellHeight - size - below];
  const shift = Array.from({ length: MIDDLE_SEARCH }, (_, along) => along).find((along) => isFree(middle[0] - along, middle[1]) && size + across - along <= reach);
  if (shift === undefined) throw new Error('The centre of the junction has no room for a pole');
  const centre: Point = [middle[0] - shift, middle[1]];
  // The fewest poles: each one as far from the last as the wire reaches, until the centre of the next junction is in reach.
  const row = (length: number, end: number, place: (along: number) => Point, isAside: boolean): Point[] => {
    const free = Array.from({ length: length - size - end + 1 }, (_, along) => along).filter((along) => isFree(...place(along)));
    const beside = isAside ? shift : 0;
    // The first pole of the row and the one of the next junction stand `beside` tiles off its line.
    const isReached = (from: number, to: number) => (to - from) ** 2 + (from === 0 || to === length ? beside ** 2 : 0) <= reach ** 2;
    const chain = [0];
    while (!isReached(chain[chain.length - 1]!, length)) {
      const last = chain[chain.length - 1]!;
      const following = free.filter((along) => along > last && isReached(last, along)).pop();
      if (following === undefined) throw new Error('No row of poles fits between the tracks');
      chain.push(following);
    }
    return chain.slice(1).map(place);
  };
  const right = row(pitch, centre[0], (along) => [centre[0] + along, centre[1]], false);
  const up = row(cellHeight, below, (along) => [middle[0], middle[1] - along], true);
  const poles = [centre, ...right, ...up].map(([tx, ty], index): PlacedEntity => ({ id: index + 1, prototypeId: pole.id, tx, ty, dir: 'N' }));
  const lastRight = right.length + 1;
  const lastUp = poles.length;
  const wires = poles.slice(1).map(({ id }): [number, number] => [id === lastRight + 1 ? 1 : id - 1, id]);
  return {
    poles, wires,
    neighbourWires: [{ side: 'E' as const, fromId: lastRight, toId: 1 }, { side: 'N' as const, fromId: lastUp, toId: 1 }]
  };
}

/** Field of copies of one cell, the way the game builds them on the absolute grid: nothing is added but the wires between the cells. */
export function buildCityBlockField(cell: CityBlockCell, columns: number, rows: number): CityBlockField {
  for (const count of [columns, rows]) if (!Number.isSafeInteger(count) || count < 1) throw new Error('A field has at least one cell along each side');
  const { blueprint, ports, options: { pitch, height: cellHeight } } = cell;
  const cellRails = blueprint.rails ?? [];
  const perCell = blueprint.entities.length;
  const cells = Array.from({ length: columns * rows }, (_, index) => ({ column: index % columns, row: Math.floor(index / columns), index }));
  const entities: PlacedEntity[] = [];
  const rails: PlacedRail[] = [];
  const powerConnections: Array<[number, number]> = [];
  const open: RailPort[] = [];
  for (const { column, row, index } of cells) {
    const [dx, dy] = [column * pitch, row * cellHeight];
    for (const entity of blueprint.entities) entities.push({ ...entity, id: index * perCell + entity.id, tx: entity.tx + dx, ty: entity.ty + dy });
    for (const rail of cellRails) {
      rails.push({ ...rail, id: cells.length * perCell + rails.length + 1, tx: rail.tx + dx, ty: rail.ty + dy });
    }
    for (const [from, to] of blueprint.powerConnections ?? []) powerConnections.push([index * perCell + from, index * perCell + to]);
    for (const { side, fromId, toId } of cell.neighbourWires) {
      const next = side === 'E' ? (column + 1 < columns ? index + 1 : undefined) : (row > 0 ? index - columns : undefined);
      if (next !== undefined) powerConnections.push([index * perCell + fromId, next * perCell + toId]);
    }
    const isInside: Readonly<Record<string, boolean>> = { W: column > 0, N: row > 0, E: column + 1 < columns, S: row + 1 < rows };
    for (const port of ports) {
      if (isInside[port.id.split('-')[0]!]) continue;
      open.push({ ...port, id: `${column},${row}:${port.id}`, x2: port.x2 + 2 * dx, y2: port.y2 + 2 * dy });
    }
  }
  const width = columns * pitch;
  const height = rows * cellHeight;
  const id = `${blueprint.id}-${columns}x${rows}`;
  return {
    blueprint: { ...blueprint, id, label: id, width, height, entities, rails, powerConnections, snapToGrid: { width, height, absolute: true } },
    ports: open,
    waiting: cells.flatMap(({ column, row }) => cell.waiting.map(({ x2, y2 }) => ({ x2: x2 + 2 * column * pitch, y2: y2 + 2 * row * cellHeight })))
  };
}
