import type { BeltTier, BlockPort, CardinalDir, IGameDataCatalog, PlacedEntity, PlacedRail, SpatialBlueprintIR } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { EntityRole, isPowerPole } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { RAIL_UNITS_PER_TILE, buildRailBlocks } from './blocks.js';
import { buildCityBlockField, type CityBlockCell } from './cityBlock.js';
import { advanceRailCursor, createRailCursor, type RailChainStep, type RailCursor } from './curves.js';
import { getRailBlockedTiles, getRailEnds, getRailPrototypeType, getRailSignalSlots, type WorldSignalSlot } from './geometry.js';
import { signalPrototype } from './junction.js';
import { listSignalSlots } from './signalSlots.js';
import { placeStation, stationTiles, type SidingStation, type SidingStationRequest, type StationSiding } from './stationSiding.js';

/**
 * Stop yard of a city block (2026-12-19): every stop of the block on a track of its own, so that a train standing at one stop
 * never holds up a train that goes to or leaves another one. Trains are single-headed, so every track is a through track:
 * the tracks fan out right behind the half-diagonal rail of the cell (`station-out`), run side by side along both sides of
 * the block and round its corner, and join again right in front of `station-in`. Lane 0 runs 4 tiles from the main track,
 * the others every `LANE_SPACING` tiles further in.
 *
 * Stops of the inner lanes face the factory. A stop on any other lane has its chests between its own track and the next one,
 * so its goods cross the inner tracks under the rails: its belt row runs out at both ends of the wagon, and each half dives
 * under the next tracks by underground belts and joins the other half on the factory side (`escape`).
 */

/** Distance between the centre lines of two lanes: the rail and the four rows of a wagon's chests (arm, chest, arm, belt). */
export const LANE_SPACING = 6;
/** Diagonal rails of the fan between two lanes that turn by 45 degrees: 2 tiles to the side each, `LANE_SPACING` / 2. */
const DIAGONALS_PER_LANE = LANE_SPACING / 2;
/** Tiles that a train may stop short of a signal, as in `cityBlock.ts`. */
const STOP_MARGIN = 2;
/** Rows of a wagon's chests from the rail: arm, chest, arm, belt. */
const BANK_ROWS = 4;
/** Columns of chests along a wagon. */
const COLUMNS = 6;

type Vector = readonly [number, number];
const DIRS: ReadonlyArray<readonly [CardinalDir, Vector]> = [['N', [0, -1]], ['E', [1, 0]], ['S', [0, 1]], ['W', [-1, 0]]];
const dirOf = ([x, y]: Vector): CardinalDir => DIRS.find(([, [dx, dy]]) => dx === x && dy === y)![0];
const vectorOf = (dir16: number): Vector => DIRS[(dir16 / 4) % 4]![1];
const railKey = ({ prototypeId, tx, ty, direction }: PlacedRail) => `${prototypeId}:${tx}:${ty}:${direction}`;
const slotKey = ({ tx, ty, direction }: WorldSignalSlot) => `${tx},${ty},${direction}`;

/** One straight part of a lane, in tiles of the cell: its start on the centre line and its direction. */
export interface YardLeg {
  readonly x: number;
  readonly y: number;
  readonly dir16: 0 | 4 | 8 | 12;
  readonly tiles: number;
  /** Distance of the start from `station-out` along the lane, in tiles. */
  readonly from: number;
}

export interface YardLane {
  readonly index: number;
  readonly legs: readonly [YardLeg, YardLeg];
  /** Tiles along the lane between `station-out` and its first and last own signal. */
  readonly entry: number;
  readonly exit: number;
}

export interface YardGeometry {
  readonly lanes: readonly YardLane[];
  readonly rails: readonly PlacedRail[];
  /** A rail signal where each lane begins and a chain signal where it ends, in tiles of the cell. */
  readonly signals: readonly PlacedRail[];
}

/** The way of one lane from `station-out`: fan, straight, bend, straight, fan. */
function laneSteps(index: number, near: RailChainStep, away: RailChainStep, first: number, second: number): RailChainStep[] {
  const straight = (tiles: number): RailChainStep[] => Array<RailChainStep>(tiles / 2).fill('straight');
  const diagonals = index ? straight(2 * DIAGONALS_PER_LANE * (index - 1)) : [];
  const out: RailChainStep[] = index === 0 ? [away] : [near, ...diagonals, away, away];
  const back: RailChainStep[] = index === 0 ? [away] : [away, away, ...diagonals, near];
  return [...out, ...straight(first), near, near, near, near, ...straight(second), ...back];
}

/** The rail of the cell that ends at a port, as a cursor that leaves the cell there. */
function cursorAt(catalog: IGameDataCatalog, rails: readonly PlacedRail[], port: CityBlockCell['ports'][number]): RailCursor {
  for (const rail of rails) {
    if (catalog.getRailway?.(rail.prototypeId)?.kind === 'signal') continue;
    const index = getRailEnds(rail, catalog).findIndex(({ x2, y2, dir16 }) => x2 === port.x2 && y2 === port.y2 && dir16 === port.dir16);
    if (index >= 0) return createRailCursor(rail, index as 0 | 1, catalog);
  }
  throw new Error(`No rail of the cell ends at ${port.id}`);
}

const cache = new WeakMap<CityBlockCell, Map<string, YardGeometry>>();

/**
 * Track and signals of a yard of `lanes` lanes for trains of `trainTiles`, in tiles of the cell: the lanes leave the cell at
 * `station-out` and join the cell above (right-hand running) or to the right at its `station-in`. Throws when a lane has no
 * room for a stop of `stationTiles` on either straight part.
 */
export function buildYardGeometry(catalog: IGameDataCatalog, cell: CityBlockCell, lanes: number, stopTiles: number): YardGeometry {
  const key = `${lanes}:${stopTiles}`;
  const known = cache.get(cell)?.get(key);
  if (known) return known;
  const { drive, pitch, height, trainTiles } = cell.options;
  const right = drive === 'right';
  const near: RailChainStep = right ? 'right' : 'left';
  const away: RailChainStep = right ? 'left' : 'right';
  const cellRails = cell.blueprint.rails ?? [];
  const out = cell.ports.find(({ id }) => id === 'station-out')!;
  const back = cell.ports.find(({ id }) => id === 'station-in')!;
  const goal = right ? { x2: back.x2, y2: back.y2 - 2 * height } : { x2: back.x2 + 2 * pitch, y2: back.y2 };
  const start = cursorAt(catalog, cellRails, out);

  const known2 = new Map<string, PlacedRail>();
  const paths: Array<Array<{ rail: PlacedRail; endIndex: 0 | 1 }>> = [];
  const legs: Array<[YardLeg, YardLeg]> = [];
  for (let index = 0; index < lanes; index++) {
    // Draw once without the straight parts, then add as much straight track as the gap to `station-in` asks for.
    const draw = (first: number, second: number) => {
      const steps = laneSteps(index, near, away, first, second);
      const cursors: RailCursor[] = [];
      let cursor = start;
      for (const step of steps) cursors.push(cursor = advanceRailCursor(cursor, step, catalog, 0));
      return { cursors, steps };
    };
    const bare = draw(0, 0).cursors;
    const fan = index === 0 ? 1 : 3 + DIAGONALS_PER_LANE * (index - 1);
    const firstDir = vectorOf(bare[fan - 1]!.end.dir16);
    const secondDir = vectorOf(bare[fan + 3]!.end.dir16);
    const end = bare[bare.length - 1]!.end;
    const [dx, dy] = [(goal.x2 - end.x2) / 2, (goal.y2 - end.y2) / 2];
    const first = dx * firstDir[0] + dy * firstDir[1];
    const second = dx * secondDir[0] + dy * secondDir[1];
    if (first < 0 || second < 0 || first % 2 || second % 2) throw new Error(`Lane ${index} of the yard does not fit the block`);
    const { cursors } = draw(first, second);
    const last = cursors[cursors.length - 1]!.end;
    if (last.x2 !== goal.x2 || last.y2 !== goal.y2) throw new Error(`Lane ${index} of the yard misses station-in`);
    let distance = 0;
    const lengths: number[] = [];
    const path = cursors.map(({ rail, endIndex }) => {
      const id = railKey(rail);
      if (!known2.has(id)) known2.set(id, { ...rail, id: known2.size + 1 });
      return { rail: known2.get(id)!, endIndex };
    });
    const units = buildRailBlocks(path.map(({ rail }) => rail), catalog).lengthUnits;
    for (const value of units) lengths.push(distance += value / RAIL_UNITS_PER_TILE);
    const legAt = (after: number, dir16: number, tiles: number): YardLeg => {
      const { x2, y2 } = cursors[after - 1]!.end;
      return { x: x2 / 2, y: y2 / 2, dir16: dir16 as YardLeg['dir16'], tiles, from: lengths[after - 1]! };
    };
    const firstLeg = legAt(fan, cursors[fan - 1]!.end.dir16, first);
    const secondLeg = legAt(fan + first / 2 + 4, cursors[fan + first / 2 + 3]!.end.dir16, second);
    paths.push(path);
    legs.push([firstLeg, secondLeg]);
  }
  const rails = [...known2.values()];

  // Signal places, with the track of four cells around, as the game sees them.
  const field = buildCityBlockField(cell, 2, 2).blueprint.rails!
    .filter((rail) => catalog.getRailway?.(rail.prototypeId)?.kind !== 'signal').map((rail, index) => ({ ...rail, id: index + 1 }));
  const moved = rails.map((rail) => ({ ...rail, id: field.length + rail.id, ty: rail.ty + height }));
  const blocks = buildRailBlocks([...field, ...moved], catalog);
  const nodeOf = new Map(blocks.graph.nodes.map((node, index) => [node.rail.id, index]));
  const users = new Map<number, Set<number>>();
  paths.forEach((path, lane) => path.forEach(({ rail }) => users.set(rail.id, (users.get(rail.id) ?? new Set()).add(lane))));
  const signals: PlacedRail[] = [];
  const plain = signalPrototype(catalog, 'rail-signal');
  const chain = signalPrototype(catalog, 'rail-chain-signal');
  const block = (trainTiles + STOP_MARGIN);
  const yardLanes = paths.map((path, lane): YardLane => {
    const states = path.map(({ rail, endIndex }) => 2 * nodeOf.get(field.length + rail.id)! + endIndex);
    const listed = listSignalSlots(blocks, [states], catalog);
    const free = new Set(listed.map(slotKey));
    const own = (at: number) => {
      const rail = path[at]!.rail.id;
      const node = nodeOf.get(field.length + rail)!;
      return users.get(rail)!.size === 1 && blocks.overlaps[node]!.every((other) => {
        const id = blocks.graph.nodes[other]!.rail.id - field.length;
        return id > 0 && users.get(id)?.size === 1 && users.get(id)!.has(lane);
      });
    };
    let distance = 0;
    const joints = path.slice(0, -1).map(({ rail, endIndex }, at) => {
      distance += blocks.lengthUnits[nodeOf.get(field.length + rail.id)!]! / RAIL_UNITS_PER_TILE;
      const next = path[at + 1]!;
      const slots = [
        ...getRailSignalSlots({ ...rail, ty: rail.ty + height }, endIndex, catalog).leaving,
        ...getRailSignalSlots({ ...next.rail, ty: next.rail.ty + height }, (next.endIndex ^ 1) as 0 | 1, catalog).entering
      ].filter((slot) => free.has(slotKey(slot)));
      return { at, distance, slots, own: own(at) && own(at + 1) };
    }).filter(({ slots, own: isOwn }) => isOwn && slots.length);
    // The first own place that a whole train passes behind the signal of the cell, and the last one before the lanes join.
    const entry = joints.find(({ distance: d }) => d >= block);
    const exit = joints[joints.length - 1];
    if (!entry || !exit || exit.distance - entry.distance < stopTiles) throw new Error(`Lane ${lane} of the yard has no room for its signals`);
    if (Math.max(...legs[lane]!.map(({ tiles }) => tiles)) < stopTiles) throw new Error(`Lane ${lane} of the yard has no straight part for a stop`);
    for (const [prototypeId, { slots }] of [[plain, entry], [chain, exit]] as const) {
      const { tx, ty, direction } = slots[0]!;
      signals.push({ id: 0, prototypeId, tx, ty: ty - height, direction });
    }
    return { index: lane, legs: legs[lane]!, entry: entry.distance, exit: exit.distance };
  });
  // A chain signal in front of the fan: a train goes in only when its lane is free, and waits on the main line otherwise.
  signals.push({ id: 0, prototypeId: chain, ...cell.siding.entry });
  const geometry = { lanes: yardLanes, rails, signals };
  if (!cache.has(cell)) cache.set(cell, new Map());
  cache.get(cell)!.set(key, geometry);
  return geometry;
}

/** Where a stop stands: lane, straight part and the tail of its train in tiles from the start of that part. */
export interface YardPlace {
  readonly lane: number;
  readonly leg: 0 | 1;
  readonly along: number;
}

export interface StopYard extends StationSiding {
  readonly geometry: YardGeometry;
  readonly places: readonly YardPlace[];
}

/** Frame of a placed bank: `c` along the train from its tail, `d` away from the track; tile of (c, d). */
interface BankFrame {
  readonly a: Vector;
  readonly n: Vector;
  /** Tile at c = 0, d = 0. */
  readonly origin: Vector;
}
const tileAt = ({ a, n, origin }: BankFrame, c: number, d: number): Vector => [origin[0] + c * a[0] + d * n[0], origin[1] + c * a[1] + d * n[1]];

/**
 * Bank frame from its chests, which stand at d = 1 in columns 1 to 6, and its combinator, which stands at column 7: `a`
 * follows the train or runs against it, whichever way the bank was turned.
 */
function frameOf(catalog: IGameDataCatalog, bank: SpatialBlueprintIR, travel: Vector, n: Vector): BankFrame {
  const chests = bank.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).container);
  const combinator = bank.entities.find(({ prototypeId }) => catalog.getEntity(prototypeId).category === EntityRole.arithmeticCombinator)!;
  const mean = chests.reduce((sum, { tx, ty }) => sum + tx * travel[0] + ty * travel[1], 0) / chests.length;
  const a: Vector = combinator.tx * travel[0] + combinator.ty * travel[1] > mean ? travel : [-travel[0], -travel[1]];
  const along = chests.map(({ tx, ty }) => tx * a[0] + ty * a[1]);
  const first = chests[along.indexOf(Math.min(...along))]!;
  return { a, n, origin: [first.tx - a[0] - n[0], first.ty - a[1] - n[1]] };
}

/**
 * Turns the belt row of a bank on an outer lane so that it runs out at both ends of the wagon (unloading) or is fed at its
 * front end (loading), and leads the goods under `crossings` tracks to the factory side. Coordinates are those of the bank.
 */
function escape(catalog: IGameDataCatalog, bank: SpatialBlueprintIR, frame: BankFrame, crossings: number, beltTier: BeltTier): SpatialBlueprintIR {
  const { a, n } = frame;
  const entities = bank.entities.map((entity) => ({ ...entity }));
  const at = (c: number, d: number) => {
    const [tx, ty] = tileAt(frame, c, d);
    return entities.find((entity) => {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      return tx >= entity.tx && tx < entity.tx + width && ty >= entity.ty && ty < entity.ty + height;
    });
  };
  const belt = catalog.getBeltEntityId(beltTier);
  const tunnel = catalog.getUndergroundBeltEntityId(beltTier);
  let nextId = Math.max(...entities.map(({ id }) => id));
  const add = (c: number, d: number, dir: Vector, prototypeId = belt, extra: Partial<PlacedEntity> = {}) => {
    if (at(c, d)) throw new Error('The escape of a bank runs into the bank');
    const [tx, ty] = tileAt(frame, c, d);
    entities.push({ id: ++nextId, prototypeId, tx, ty, dir: dirOf(dir), ...extra });
  };
  const minus = (v: Vector): Vector => [-v[0], -v[1]];
  const loading = bank.ports![0]!.direction === 'in';
  // The combinator that keeps the chests level moves from the end of the belt row to the free place in front of it.
  const combinator = at(COLUMNS + 1, BANK_ROWS - 1)!;
  const [cx, cy] = tileAt(frame, COLUMNS + 2, 0);
  const box = getEntityFootprint(catalog.getEntity(combinator.prototypeId), combinator.dir);
  const corners = [[cx, cy], tileAt(frame, COLUMNS + 2, 1)];
  combinator.tx = Math.min(...corners.map(([x]) => x!));
  combinator.ty = Math.min(...corners.map(([, y]) => y!));
  if (box.width * box.height !== 2) throw new Error('Expected a combinator of two tiles');
  const last = BANK_ROWS - 1;
  let port: BlockPort;
  const pole = entities.find((entity) => isPowerPole(catalog.getEntity(entity.prototypeId)))!;
  void pole;
  const poles: number[] = [];
  if (loading) {
    // In at the front end of the row: up from the tunnel, round two corners, into the last column.
    add(COLUMNS + 1, last, minus(a));
    add(COLUMNS + 1, last - 1, n);
    add(COLUMNS + 2, last - 1, minus(a));
    add(COLUMNS + 2, last, minus(n), tunnel, { undergroundType: 'output' });
    // Down from the factory side: under each track, the exit right behind it; the next entrance two rows further on.
    add(COLUMNS + 2, LANE_SPACING * crossings, minus(n), tunnel, { undergroundType: 'input' });
    for (let m = crossings; m > 1; m--) {
      add(COLUMNS + 2, LANE_SPACING * m - 3, minus(n), tunnel, { undergroundType: 'output' });
      add(COLUMNS + 2, LANE_SPACING * (m - 1) + 2, minus(n), tunnel, { undergroundType: 'input' });
    }
    add(COLUMNS + 2, LANE_SPACING * crossings + 1, minus(n));
    const [tx, ty] = tileAt(frame, COLUMNS + 2, LANE_SPACING * crossings + 1);
    port = { ...bank.ports![0]!, tx, ty, side: dirOf(n) };
  } else {
    // Out at both ends: the first three columns run back, the last three forward; each half has one lane of the belt.
    for (let c = 1; c <= COLUMNS; c++) at(c, last)!.dir = dirOf(c <= COLUMNS / 2 ? minus(a) : a);
    const half = (c: number, side: Vector) => {
      const turn = c < 1 ? 0 : COLUMNS + 1;
      add(turn, last, minus(n));
      add(turn, last - 1, side);
      add(c, last - 1, n);
      add(c, last, n, tunnel, { undergroundType: 'input' });
      for (let m = 1; m <= crossings; m++) {
        add(c, LANE_SPACING * m, n, tunnel, { undergroundType: 'output' });
        if (m < crossings) add(c, LANE_SPACING * m + 1, n, tunnel, { undergroundType: 'input' });
      }
      const row = LANE_SPACING * crossings + BANK_ROWS;
      for (let d = LANE_SPACING * crossings + 1; d < row; d++) add(c, d, n);
    };
    half(-1, minus(a));
    half(COLUMNS + 2, a);
    // Both halves meet on the factory side and load the two lanes of one belt from its sides.
    const row = LANE_SPACING * crossings + BANK_ROWS;
    const middle = COLUMNS / 2 + 1;
    for (let c = -1; c < middle; c++) add(c, row, a);
    for (let c = COLUMNS + 2; c > middle; c--) add(c, row, minus(a));
    add(middle, row, n);
    add(middle, row + 1, n);
    const [tx, ty] = tileAt(frame, middle, row + 1);
    port = { ...bank.ports![0]!, tx, ty, side: dirOf(n) };
  }
  // Poles in every strip that the goods cross and one on the factory side, in a row from the pole of the bank.
  for (let m = 1; m <= crossings; m++) {
    add(0, LANE_SPACING * m + 1, n, entities.find((entity) => isPowerPole(catalog.getEntity(entity.prototypeId)))!.prototypeId);
    entities[entities.length - 1]!.dir = 'N';
    poles.push(nextId);
  }
  const wired = (bank as WiredBlueprint).powerConnections ?? [];
  // The pole of the bank next to the row of new poles: at the tail of the wagon, beside the track or one row further in.
  const [px, py] = tileAt(frame, 0, LANE_SPACING + 1);
  const first = bank.entities.filter((entity) => isPowerPole(catalog.getEntity(entity.prototypeId)))
    .sort((p1, p2) => Math.abs(p1.tx - px) + Math.abs(p1.ty - py) - Math.abs(p2.tx - px) - Math.abs(p2.ty - py) || p1.id - p2.id)[0]!;
  const chainWires = poles.map((id, index): [number, number] => [index ? poles[index - 1]! : first.id, id]);
  return { ...bank, entities, ports: [port], powerConnections: [...wired, ...chainWires] } as WiredBlueprint;
}

const minusPoint = (p: Vector): Vector => [-p[0], -p[1]];

/** One stop with its bank in tiles of the cell, or why it does not fit. */
function placeOnLane(
  catalog: IGameDataCatalog, cell: CityBlockCell, geometry: YardGeometry, request: SidingStationRequest, place: YardPlace, wagonCount: number,
  beltTier: BeltTier, index: number
): SidingStation {
  const lanes = geometry.lanes.length;
  const length = stationTiles(catalog, wagonCount);
  const right = cell.options.drive === 'right';
  {
    const { lane, leg, along } = place;
    if (request.isFluid && lane !== lanes - 1) throw new Error('A fluid stop needs the inner lane: its tanks are deeper than the gap between two lanes');
    const part = geometry.lanes[lane]!.legs[leg];
    const { entry, exit } = geometry.lanes[lane]!;
    if (along < 0 || along + length > part.tiles || part.from + along < entry || part.from + along + length > exit) {
      throw new Error(`The stop does not fit on lane ${lane}`);
    }
    const a = vectorOf(part.dir16);
    const tail = { x: part.x + along * a[0], y: part.y + along * a[1] };
    const station = placeStation(catalog, request, wagonCount, beltTier, tail, part.dir16 === 4 ? 0 : 3, right);
    // Inward: to the right of the train for right-hand running, to the left otherwise.
    const n: Vector = right ? [-a[1], a[0]] : [a[1], -a[0]];
    const crossings = lanes - 1 - lane;
    const world = { ...station.bank, entities: station.bank.entities.map((entity) => ({ ...entity, tx: entity.tx + station.tx, ty: entity.ty + station.ty })),
      ports: station.bank.ports!.map((port) => ({ ...port, tx: port.tx + station.tx, ty: port.ty + station.ty })) };
    const escaped = crossings ? escape(catalog, world, frameOf(catalog, world, a, n), crossings, beltTier) : world;
    // Back to the coordinates of a block whose corner is the corner of all its entities.
    const boxes = escaped.entities.map((entity) => ({ ...entity, ...getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir) }));
    const left = Math.min(...boxes.map(({ tx }) => tx));
    const top = Math.min(...boxes.map(({ ty }) => ty));
    const bank: SpatialBlueprintIR = {
      ...escaped, width: Math.max(...boxes.map(({ tx, width }) => tx + width)) - left, height: Math.max(...boxes.map(({ ty, height }) => ty + height)) - top,
      entities: escaped.entities.map((entity) => ({ ...entity, tx: entity.tx - left, ty: entity.ty - top })),
      ports: escaped.ports!.map((port) => ({ ...port, tx: port.tx - left, ty: port.ty - top }))
    };
    void minusPoint;
    return { ...station, bank, tx: left, ty: top, place: index, stop: { ...station.stop, trainLimit: 1 }, signal: undefined };
  }
}

/**
 * Stops of a block on the lanes of its yard. `stations[i]` stands at `places[i]`. Lanes without a stop are not built: the
 * yard has as many lanes as stops. Every stop gets a train limit of one: a second train of its route waits where it is.
 */
export function buildStopYard(
  catalog: IGameDataCatalog, cell: CityBlockCell, stations: readonly SidingStationRequest[], places: readonly YardPlace[], wagonCount: number,
  beltTier: BeltTier
): StopYard {
  const geometry = buildYardGeometry(catalog, cell, stations.length, stationTiles(catalog, wagonCount));
  const placed = stations.map((request, index) => placeOnLane(catalog, cell, geometry, request, places[index]!, wagonCount, beltTier, index));
  return { rails: [...geometry.rails, ...geometry.signals], stations: placed, geometry, places };
}

/**
 * Tiles of entities, rails and signals in tiles of the cell. Curved and diagonal rails take one tile more all around: in
 * Factorio 2.1.25 the stand lost an underground belt one tile beside the blocked tiles of a curved rail (2026-12-19).
 */
function occupied(catalog: IGameDataCatalog, items: { entities?: readonly PlacedEntity[]; rails?: readonly PlacedRail[] }): string[] {
  const tiles: string[] = [];
  for (const rail of items.rails ?? []) {
    const isSignal = catalog.getRailway?.(rail.prototypeId)?.kind === 'signal';
    const straight = !isSignal && getRailPrototypeType(rail.prototypeId, catalog) === 'straight-rail' && rail.direction % 4 === 0;
    for (const { tx, ty } of isSignal ? [rail] : getRailBlockedTiles(rail, catalog)) {
      const margin = isSignal || straight ? 0 : 1;
      for (let dy = -margin; dy <= margin; dy++) for (let dx = -margin; dx <= margin; dx++) tiles.push(`${tx + dx},${ty + dy}`);
    }
  }
  for (const entity of items.entities ?? []) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) tiles.push(`${entity.tx + x},${entity.ty + y}`);
  }
  return tiles;
}

const stationTilesOf = (catalog: IGameDataCatalog, { bank, tx, ty, stop, pole }: SidingStation) => occupied(catalog, {
  entities: [...bank.entities.map((entity) => ({ ...entity, tx: entity.tx + tx, ty: entity.ty + ty })), stop, pole]
});

/**
 * Every order of the stops on the lanes, inner lane first, each with the first places where nothing stands on anything else:
 * the stops, their banks and the ways of their goods under the inner tracks, the rails and signals of the yard and of the
 * cells around. A fluid stop only fits the inner lane. At most `limit` yards, in a fixed order.
 */
export function planStopYards(
  catalog: IGameDataCatalog, cell: CityBlockCell, stations: readonly SidingStationRequest[], wagonCount: number, beltTier: BeltTier, limit = Infinity
): StopYard[] {
  const lanes = stations.length;
  const length = stationTiles(catalog, wagonCount);
  let geometry: YardGeometry;
  try {
    geometry = buildYardGeometry(catalog, cell, lanes, length);
  } catch {
    return [];
  }
  const { height, drive } = cell.options;
  // Track, signals and poles of the cell and its neighbours, in tiles of the cell.
  const around = buildCityBlockField(cell, 2, 2).blueprint;
  const shift = <T extends { tx: number; ty: number }>(item: T): T => ({ ...item, ty: item.ty - height });
  const fixed = new Set([
    ...occupied(catalog, { rails: [...(around.rails ?? []).map(shift), ...geometry.rails, ...geometry.signals], entities: around.entities.map(shift) })
  ]);
  void drive;
  const yards: StopYard[] = [];
  const orders = permutationsOf(stations.map((_, index) => index));
  // Every order with every choice of straight part for each lane: `legs[lane]`.
  const patterns = Array.from({ length: 2 ** lanes }, (_, bits) => Array.from({ length: lanes }, (__, lane) => ((bits >> lane) & 1) as 0 | 1));
  for (const order of orders) for (const pattern of patterns) {
    if (yards.length >= limit) break;
    // order[lane] = index of the station on that lane
    if (order.some((station, lane) => stations[station]!.isFluid && lane !== lanes - 1)) continue;
    const places: YardPlace[] = new Array(lanes);
    const placed: SidingStation[] = new Array(lanes);
    const taken = new Set(fixed);
    const lines = new Map<string, number>();
    const rects: Array<{ left: number; top: number; right: number; bottom: number }> = [];
    const access: string[] = [];
    const poles = new Set<string>();
    const search = (lane: number): boolean => {
      if (lane < 0) return true;
      const station = order[lane]!;
      for (const leg of [pattern[lane]!]) {
        const part = geometry.lanes[lane]!.legs[leg];
        for (let along = 0; along + length <= part.tiles; along += 2) {
          let built: SidingStation;
          try {
            built = placeOnLane(catalog, cell, geometry, stations[station]!, { lane, leg, along }, wagonCount, beltTier, station);
          } catch {
            continue;
          }
          const tiles = stationTilesOf(catalog, built);
          if (tiles.some((tile) => taken.has(tile)) || new Set(tiles).size !== tiles.length) continue;
          // The flow rules see a stop as a straight belt or pipe from the border of the block to its port
          // (`stationSupplyModel`): no pole of another stop may stand on it.
          const { lines: ownLines, poles: ownPoles } = supplyLines(catalog, built, cell.options.pitch);
          if (ownLines.some((tile) => poles.has(tile)) || ownPoles.some((tile) => lines.has(tile))) continue;
          // The router keeps the rectangle of every bank closed (`CompactCorridor`): the tile in front of a port must lie
          // outside the rectangles of the other banks.
          const rect = { left: built.tx, top: built.ty, right: built.tx + built.bank.width, bottom: built.ty + built.bank.height };
          const inRect = (tile: string, { left, top, right, bottom }: typeof rect) => {
            const [x, y] = tile.split(',').map(Number) as [number, number];
            return x >= left && x < right && y >= top && y < bottom;
          };
          const ownAccess = accessOf(built);
          if (ownAccess.some((tile) => rects.some((other) => inRect(tile, other))) || access.some((tile) => inRect(tile, rect))) continue;
          rects.push(rect);
          access.push(...ownAccess);
          for (const tile of tiles) taken.add(tile);
          for (const tile of ownLines) lines.set(tile, (lines.get(tile) ?? 0) + 1);
          for (const tile of ownPoles) poles.add(tile);
          places[station] = { lane, leg, along };
          placed[station] = built;
          if (search(lane - 1)) return true;
          for (const tile of tiles) taken.delete(tile);
          for (const tile of ownLines) lines.set(tile, lines.get(tile)! - 1 || 0);
          for (const tile of ownLines) if (!lines.get(tile)) lines.delete(tile);
          for (const tile of ownPoles) poles.delete(tile);
          rects.pop();
          access.splice(access.length - ownAccess.length, ownAccess.length);
        }
      }
      return false;
    };
    if (search(lanes - 1)) yards.push({ rails: [...geometry.rails, ...geometry.signals], stations: [...placed], geometry, places: [...places] });
  }
  return yards;
}

/** The tile in front of every port of a stop, where the router starts. */
const accessOf = ({ bank, tx, ty }: SidingStation) => (bank.ports ?? []).map((port) => {
  const [dx, dy] = DIRS.find(([dir]) => dir === port.side)![1];
  return `${port.tx + tx + dx},${port.ty + ty + dy}`;
});

/** Tiles of the straight ways from the ports of a stop outwards, as far as a block reaches, and the tiles of its poles. */
function supplyLines(catalog: IGameDataCatalog, { bank, tx, ty, pole }: SidingStation, reach: number) {
  const lines: string[] = [];
  for (const port of bank.ports ?? []) {
    const [dx, dy] = DIRS.find(([dir]) => dir === port.side)![1];
    for (let step = 0; step < reach; step++) lines.push(`${port.tx + tx - dx * step},${port.ty + ty - dy * step}`);
  }
  const poles = [...bank.entities.map((entity) => ({ ...entity, tx: entity.tx + tx, ty: entity.ty + ty })), pole]
    .filter(({ prototypeId }) => isPowerPole(catalog.getEntity(prototypeId))).map((entity) => `${entity.tx},${entity.ty}`);
  return { lines, poles };
}

function permutationsOf<T>(items: readonly T[]): T[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, index) => permutationsOf([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

/** Tiles of a yard's stops, banks, rails and signals: a check that nothing stands on anything else. */
export function yardCollisions(catalog: IGameDataCatalog, yard: StopYard): string[] {
  const owner = new Map<string, string>();
  const problems: string[] = [];
  const take = (tx: number, ty: number, who: string) => {
    const key = `${tx},${ty}`;
    const before = owner.get(key);
    if (before && before !== who) problems.push(`${who} on ${before} at ${key}`);
    else owner.set(key, who);
  };
  for (const rail of yard.rails) {
    const isSignal = catalog.getRailway?.(rail.prototypeId)?.kind === 'signal';
    for (const { tx, ty } of isSignal ? [rail] : getRailBlockedTiles(rail, catalog)) take(tx, ty, isSignal ? `signal ${rail.tx},${rail.ty}` : 'rail');
  }
  for (const { bank, tx, ty, stop, pole, station } of yard.stations) {
    for (const entity of [...bank.entities.map((e) => ({ ...e, tx: e.tx + tx, ty: e.ty + ty })), stop, pole]) {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) take(entity.tx + x, entity.ty + y, `${station} ${entity.prototypeId}`);
    }
  }
  return problems;
}
