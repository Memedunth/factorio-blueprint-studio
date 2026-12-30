import type { BeltTier, CardinalDir, IGameDataCatalog, PlacedEntity, PlacedRail, SignalDirection } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole, isStorageTank } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { RAIL_UNITS_PER_TILE, buildRailBlocks, findRailPath, type RailPort } from './blocks.js';
import { TrackPen, crossingHalf, straight } from './cityBlock.js';
import type { CrossingHalf } from './crossingKinds.js';
import type { RailChainStep, RailCursor } from './curves.js';
import { buildFluidStation } from './fluidStation.js';
import { buildRailFuelStation } from './fuelStation.js';
import { getRailBlockedTiles, getRailSignalSlots } from './geometry.js';
import { signalPrototypes } from './junction.js';
import { listSignalSlots } from './signalSlots.js';
import { buildRailwayStation } from './station.js';
import type { RailStationQueue } from './stationQueue.js';
import { trainLengthTiles } from './trainMotion.js';
import { rotateRailBlueprint } from './transform.js';

/**
 * Stops for the outside along one side of a block, the way players build a terminal yard: parallel tracks behind one pair of points,
 * every stop on a track of its own, all in one line one behind another, and a fuel chest beside the locomotive.
 */

/** Distance of the first track of a siding from its lane. */
const FIRST_TRACK = 4;
/** Tiles that the points and the turn back take at each end of a side. */
export const POINTS_TILES = 18;
/** Straight track behind a stop for the signal there. */
const STOP_LEAD = 4;
const STOP_MARGIN = 2;
/** From one track to the next: the bank of a stop and two rows for the belts or pipes that lead away from it. */
const ITEM_SPACING = 8;
const FLUID_SPACING = 14;

/** Something does not fit where it was tried: another place or a larger block may do. Every other error is a defect and ends the build. */
export class NoRoomError extends Error {}

export type BlockSide = 0 | 1 | 2 | 3;
export interface OutsideStop {
  readonly station: string;
  readonly mode: 'load' | 'unload' | 'fuel';
  readonly itemId: string;
  readonly isFluid: boolean;
  /** Fuel for the locomotive of every train that stops here. */
  readonly fuelItemId?: string;
}

export interface SideYard {
  readonly side: BlockSide;
  readonly rails: readonly PlacedRail[];
  readonly entities: readonly PlacedEntity[];
  readonly powerConnections: ReadonlyArray<readonly [number, number]>;
  /** Several tracks begin behind its points: the signal in front of them is a chain signal. */
  readonly fans: boolean;
  readonly stops: ReadonlyArray<{ readonly station: string; readonly queue: RailStationQueue; readonly area: readonly [number, number, number, number]; readonly fuelArea?: readonly [number, number, number, number]; readonly entityIds: readonly number[] }>;
}

/** Tracks beside a row of blocks, `width` tiles to the left of its junctions. */
export type Terminal = SideYard & { readonly width: number };

export interface CellSize {
  readonly width: number;
  readonly height: number;
  /** Halves of its junctions; without them those of the compact ones. */
  readonly half?: CrossingHalf;
}

const halfOf = ({ half }: Pick<CellSize, 'half'>): CrossingHalf => half ?? crossingHalf({});
/** The cell as the frame of a yard along its top. */
const frameOf = (cell: CellSize, side: BlockSide): CellSize => {
  if (side % 2) return cell;
  const { across, up, lane } = halfOf(cell);
  return { width: cell.height, height: cell.width, half: { across: up, up: across, lane } };
};

/** Point of a side in the frame of the block: `along` tiles behind the junction where its lane starts, `inward` tiles from the lane. */
export function sidePoint(cell: CellSize, side: BlockSide, along: number, inward: number): readonly [number, number] {
  const { width, height } = cell;
  const { across, up, lane } = halfOf(cell);
  return ([
    [lane + inward, height - up - along], [across + along, lane + inward],
    [width - lane - inward, up + along], [width - across - along, height - lane - inward]
  ] as const)[side];
}

/** Fluid stops last: nothing has to pass their tanks. */
export const yardOrder = <T extends Pick<OutsideStop, 'isFluid' | 'station'>>(stops: readonly T[]): T[] => (
  [...stops].sort((a, b) => Number(a.isFluid) - Number(b.isFluid) || (a.station < b.station ? -1 : a.station > b.station ? 1 : 0)));

const isSignal = (rail: PlacedRail, catalog: IGameDataCatalog) => catalog.getRailway?.(rail.prototypeId)?.kind === 'signal';
const railKey = ({ prototypeId, tx, ty, direction }: PlacedRail) => `${prototypeId}:${tx}:${ty}:${direction}`;

/** The equipment of one stop with its track eastbound, and a fuel chest for the locomotive. */
function stopSource(catalog: IGameDataCatalog, stop: OutsideStop, beltTier: BeltTier): { source: WiredBlueprint; fuelIds: ReadonlySet<number> } {
  const { station, mode, itemId, isFluid, fuelItemId } = stop;
  const train = { front: 1, wagons: 1, rear: 0 };
  if (mode === 'fuel') return { source: buildRailFuelStation(catalog, { station, train, fuelItemId: itemId, beltTier }), fuelIds: new Set() };
  const source = isFluid ? buildFluidStation(catalog, { station, mode, fluidId: itemId, wagonCount: 1 }) : buildRailwayStation(catalog, { station, mode, itemId, wagonCount: 1, beltTier });
  if (!fuelItemId) return { source, fuelIds: new Set() };
  const fuel = buildRailFuelStation(catalog, { station, train, fuelItemId, beltTier });
  const own = (bp: WiredBlueprint) => bp.entities.find((entity) => entity.station !== undefined)!;
  const [dx, dy] = [own(source).tx - own(fuel).tx, own(source).ty - own(fuel).ty];
  const extra = fuel.entities.filter((entity) => entity.station === undefined && !isPowerPole(catalog.getEntity(entity.prototypeId)));
  const last = Math.max(...source.entities.map(({ id }) => id));
  const added = extra.map((entity, index) => ({ ...entity, id: last + index + 1, tx: entity.tx + dx, ty: entity.ty + dy }));
  return { source: { ...source, entities: [...source.entities, ...added] }, fuelIds: new Set(added.map(({ id }) => id)) };
}

interface YardLane { readonly y: number; /** Ends of the straight part. */ readonly left: number; readonly right: number }

interface YardTracks {
  readonly rails: readonly PlacedRail[];
  readonly lanes: readonly YardLane[];
  /** Numbers of the tracks that use a rail, by the rail. */
  readonly users: ReadonlyMap<string, ReadonlySet<number>>;
  /** Behind the points and in front of those back to the lane. */
  readonly from: RailPort;
  readonly into: RailPort;
}

const headingOf = ({ dir16 }: RailCursor['end']) => dir16 as SignalDirection;

/** Parallel tracks behind one pair of points, for an eastbound lane along the top of the frame. Throws when one gets too short. */
function yardTracks(catalog: IGameDataCatalog, frame: CellSize, stops: readonly OutsideStop[]): YardTracks {
  const fork = new TrackPen(catalog, []);
  const start = fork.steps(fork.start(sidePoint(frame, 1, 0, 0), 4), [...straight(2), 'right', 'straight']);
  const goal = new TrackPen(catalog, []);
  const { across, lane } = halfOf(frame);
  const { end } = goal.steps(goal.start([frame.width - across - POINTS_TILES, lane + FIRST_TRACK], 4), ['left']);
  const lanes: YardLane[] = [];
  const known = new Map<string, PlacedRail>();
  const users = new Map<string, Set<number>>();
  let offset = 0;
  for (const [index, stop] of stops.entries()) {
    const diagonals = straight(offset - 6);
    const out: RailChainStep[] = index === 0 ? ['left'] : ['right', ...diagonals, 'left', 'left'];
    const back: RailChainStep[] = index === 0 ? ['left'] : ['left', 'left', ...diagonals, 'right'];
    const bare = new TrackPen(catalog, []).steps(start, [...out, ...back]).end;
    const tiles = (end.x2 - bare.x2) / 2;
    if (tiles < 0 || tiles % 2 || bare.y2 !== end.y2) throw new NoRoomError(`No room for ${stop.station} on this side of the block`);
    let cursor: RailCursor = start;
    let left = 0;
    for (const [at, step] of [...out, ...straight(tiles), ...back].entries()) {
      cursor = new TrackPen(catalog, []).steps(cursor, [step]);
      if (at === out.length - 1) left = cursor.end.x2 / 2;
      const key = railKey(cursor.rail);
      if (!known.has(key)) known.set(key, { ...cursor.rail, id: known.size + 1 });
      users.set(key, (users.get(key) ?? new Set()).add(index));
    }
    if (cursor.end.x2 !== end.x2 || cursor.end.y2 !== end.y2) throw new Error('A track of the yard misses its end');
    lanes.push({ y: lane + FIRST_TRACK + offset, left, right: left + tiles });
    offset += stop.isFluid ? FLUID_SPACING : ITEM_SPACING;
  }
  return {
    rails: [...known.values()], lanes, users, from: { id: 'in', role: 'in', x2: start.end.x2, y2: start.end.y2, dir16: headingOf(start.end) },
    into: { id: 'out', role: 'out', x2: end.x2, y2: end.y2, dir16: headingOf(end) }
  };
}

/** The equipment of a stop on its track, mirrored to the inside of the block; the stop itself stays on the right of the train. */
function mirrorSource(catalog: IGameDataCatalog, source: WiredBlueprint, shift: number, y: number, firstId: number): { entities: PlacedEntity[]; stop: PlacedEntity; ids: ReadonlyMap<number, number> } {
  const stop = source.entities.find((entity) => entity.station !== undefined)!;
  const axis = stop.ty - 1;
  const vertical: Record<CardinalDir, CardinalDir> = { N: 'S', S: 'N', E: 'E', W: 'W' };
  const diagonal: Record<CardinalDir, CardinalDir> = { N: 'E', E: 'N', S: 'W', W: 'S' };
  const ids = new Map(source.entities.map(({ id }, at) => [id, firstId + at]));
  const entities = source.entities.map((entity): PlacedEntity => {
    const proto = catalog.getEntity(entity.prototypeId);
    const size = getEntityFootprint(proto, entity.dir);
    const mast = isPowerPole(proto) && entity.tx === stop.tx;
    return {
      ...entity, id: ids.get(entity.id)!, tx: entity.tx + shift - (mast ? size.width : 0), ty: y + (entity === stop ? entity.ty - axis : axis - entity.ty - size.height),
      dir: entity === stop || !proto.rotatable ? entity.dir : (isStorageTank(proto) ? diagonal : vertical)[entity.dir]
    };
  });
  return { entities, stop, ids };
}

/** Rectangle around entities; right and bottom are exclusive. */
function boundsOf(catalog: IGameDataCatalog, entities: readonly PlacedEntity[]): readonly [number, number, number, number] {
  const all = entities.map((entity) => ({ ...entity, ...getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir) }));
  return [Math.min(...all.map(({ tx }) => tx)), Math.min(...all.map(({ ty }) => ty)), Math.max(...all.map((e) => e.tx + e.width)), Math.max(...all.map((e) => e.ty + e.height))];
}

/** Tiles that the tracks of these stops take in a terminal. */
export const terminalTiles = (stops: readonly OutsideStop[]): number => stops.reduce((sum, { isFluid }) => sum + (isFluid ? FLUID_SPACING : ITEM_SPACING), 0);

/** Straight track between the junction and the first points of a terminal. */
const TERMINAL_LEAD = 4;
/** Behind the last track of a terminal, so that its width is even. */
const TERMINAL_MARGIN = 3;

/** Parallel tracks of the same length, for trains that come from below at the left of the frame and leave downwards at its right. */
function terminalTracks(catalog: IGameDataCatalog, height: number, stops: readonly OutsideStop[], { across: half, lane }: CrossingHalf): YardTracks & { readonly width: number } {
  const quarter: RailChainStep[] = ['right', 'right', 'right', 'right'];
  const probe = new TrackPen(catalog, []);
  const bend = probe.steps(probe.start([0, 0], 0), quarter).end;
  const [across, up] = [bend.x2 / 2, -bend.y2 / 2];
  const tiles = height - 2 * lane - across - up;
  if (tiles <= 0) throw new NoRoomError(`No terminal beside a block of ${height} tiles`);
  // The equipment of a stop stands below its track, so it takes the room to the track before.
  const spacing = (index: number) => stops[index]!.isFluid ? FLUID_SPACING : ITEM_SPACING;
  const offsets = stops.map((_, index) => stops.slice(1, index + 1).reduce((sum, __, at) => sum + spacing(at + 1), 0));
  const width = half + TERMINAL_LEAD + up + offsets[offsets.length - 1]! + TERMINAL_MARGIN;
  const known = new Map<string, PlacedRail>();
  const users = new Map<string, Set<number>>();
  const start = new TrackPen(catalog, []).start([lane, width - half], 0);
  let last = start.end;
  const lanes = offsets.map((offset, index): YardLane => {
    let cursor: RailCursor = start;
    for (const step of [...straight(TERMINAL_LEAD + offset), ...quarter, ...straight(tiles), ...quarter, ...straight(TERMINAL_LEAD + offset + up - across)]) {
      cursor = new TrackPen(catalog, []).steps(cursor, [step]);
      const key = railKey(cursor.rail);
      if (!known.has(key)) known.set(key, { ...cursor.rail, id: known.size + 1 });
      users.set(key, (users.get(key) ?? new Set()).add(index));
    }
    if (cursor.end.x2 !== 2 * (height - lane) || cursor.end.y2 !== 2 * (width - half)) throw new Error('A track of the terminal misses its end');
    last = cursor.end;
    return { y: width - half - TERMINAL_LEAD - offset - up, left: lane + across, right: lane + across + tiles };
  });
  return {
    rails: [...known.values()], lanes, users, width, from: { id: 'in', role: 'in', x2: start.end.x2, y2: start.end.y2, dir16: headingOf(start.end) },
    into: { id: 'out', role: 'out', x2: last.x2, y2: last.y2, dir16: headingOf(last) }
  };
}

/**
 * A terminal beside a row of blocks: its trains leave the lower left junction of the row to the west, every stop has a track of its own to
 * the north, and they come back to the east at the upper left junction. In the frame of a block of the terminal's own `width`, to the left
 * of the row. Throws like `buildSideYard`.
 */
export function buildTerminal(catalog: IGameDataCatalog, height: number, stops: readonly OutsideStop[], trains: ReadonlyMap<string, number>, beltTier: BeltTier, half?: CrossingHalf): Terminal {
  const tracks = terminalTracks(catalog, height, stops, halfOf({ half }));
  return { ...equipTracks(catalog, { width: tracks.width, height }, 0, tracks, stops, trains, beltTier), width: tracks.width };
}

/**
 * The yard on one side of a block, in the frame of the block. Throws when a track is too short for its stop
 * or for the trains that the stop has to hold.
 */
export function buildSideYard(
  catalog: IGameDataCatalog, cell: CellSize, side: BlockSide, stops: readonly OutsideStop[], trains: ReadonlyMap<string, number>, beltTier: BeltTier
): SideYard {
  // Drawn for an eastbound lane along the top, then turned.
  return equipTracks(catalog, cell, side, yardTracks(catalog, frameOf(cell, side), stops), stops, trains, beltTier);
}

/** Stops, signals and queues on the tracks of a yard. */
function equipTracks(
  catalog: IGameDataCatalog, cell: CellSize, side: BlockSide, tracks: YardTracks, stops: readonly OutsideStop[], trains: ReadonlyMap<string, number>, beltTier: BeltTier
): SideYard {
  const frame = frameOf(cell, side);
  const trainTiles = trainLengthTiles({ front: 1, wagons: 1, rear: 0 }, catalog);
  const { lanes } = tracks;
  const blocks = buildRailBlocks(tracks.rails, catalog);
  const sources = stops.map((stop) => stopSource(catalog, stop, beltTier));
  const width = Math.max(...sources.map(({ source }) => source.width));
  const attempt = (dx: number): SideYard | string => {
    const entities: PlacedEntity[] = [];
    const powerConnections: Array<[number, number]> = [];
    const signals: PlacedRail[] = [];
    const placed: Array<SideYard['stops'][number]> = [];
    for (const [index, { source, fuelIds }] of sources.entries()) {
      const { station } = stops[index]!;
      const { y, left } = lanes[index]!;
      const shift = dx + width - source.width;
      if (shift < left) return `${station} does not fit on its track`;
      const { entities: own, stop, ids } = mirrorSource(catalog, source, shift, y, entities.length + 1);
      const taken = takenTiles(catalog, { entities: own });
      const queue = yardQueue(catalog, blocks, tracks.users, index, lanes.length > 1, tracks, { x2: 2 * (shift + stop.tx + 1), y2: 2 * y }, trainTiles, (tx, ty) => !taken.has(`${tx},${ty}`));
      if (typeof queue === 'string') return `${station}: ${queue}`;
      if (queue.places < (trains.get(station) ?? 1)) return `${station} holds ${queue.places} trains`;
      entities.push(...own);
      for (const [a, b] of source.powerConnections ?? []) powerConnections.push([ids.get(a)!, ids.get(b)!]);
      signals.push(...queue.signals);
      const fuel = new Set([...fuelIds].map((id) => ids.get(id)!));
      placed.push({
        station, queue, area: boundsOf(catalog, own.filter(({ id }) => id !== ids.get(stop.id) && !fuel.has(id))),
        ...(fuel.size && { fuelArea: boundsOf(catalog, own.filter(({ id }) => fuel.has(id))) }), entityIds: own.map(({ id }) => id)
      });
    }
    return turnYard(catalog, cell, side, { entities, powerConnections, rails: [...tracks.rails, ...signals], stops: placed });
  };
  // All stops above each other: as near to the middle of the side as their queues allow.
  const middle = 2 * Math.round((frame.width - width) / 4);
  const last = 2 * Math.floor((Math.min(...lanes.map(({ right }) => right)) - STOP_LEAD - width) / 2);
  let why = 'its tracks are too short';
  for (let dx = Math.min(middle, last); dx <= last; dx += 2) {
    const yard = attempt(dx);
    if (typeof yard !== 'string') return yard;
    why = yard;
  }
  throw new NoRoomError(`No yard for ${stops.length} stops on a side of ${frame.width} tiles: ${why}`);
}

/** From the top of a frame to the side of the block. */
function turnYard(
  catalog: IGameDataCatalog, cell: CellSize, side: BlockSide, { entities, powerConnections, rails, stops }: Pick<SideYard, 'entities' | 'rails' | 'stops'> & { readonly powerConnections: Array<[number, number]> }
): SideYard {
  const turns = ((side + 3) % 4) as 0 | 1 | 2 | 3;
  const [width, height] = side % 2 ? [cell.width, cell.height] : [cell.height, cell.width];
  const turned = rotateRailBlueprint({
    id: 'yard', label: 'yard', width, height, inputs: [], outputs: [], ports: [], entities: [...entities],
    rails: rails.map((rail, index) => ({ ...rail, id: entities.length + index + 1 })), powerConnections
  } as WiredBlueprint, catalog, turns);
  const rect = ([x0, y0, x1, y1]: readonly [number, number, number, number]) => ([
    [x0, y0, x1, y1], [cell.width - y1, x0, cell.width - y0, x1], [cell.width - x1, cell.height - y1, cell.width - x0, cell.height - y0], [y0, cell.height - x1, y1, cell.height - x0]
  ] as const)[turns];
  return {
    side, rails: turned.rails!, entities: turned.entities, powerConnections: turned.powerConnections ?? [], fans: stops.length > 1,
    stops: stops.map((stop) => ({ ...stop, area: rect(stop.area), ...(stop.fuelArea && { fuelArea: rect(stop.fuelArea) }) }))
  };
}

/** Signals of one track of the yard: where it begins, between the waiting trains and behind the stop. */
function yardQueue(
  catalog: IGameDataCatalog, blocks: ReturnType<typeof buildRailBlocks>, users: ReadonlyMap<string, ReadonlySet<number>>, lane: number, shared: boolean,
  ports: { readonly from: RailPort; readonly into: RailPort }, stop: { readonly x2: number; readonly y2: number }, trainTiles: number, isFree: (tx: number, ty: number) => boolean
): RailStationQueue | string {
  const own = (node: number) => {
    const only = (index: number) => { const list = users.get(railKey(blocks.graph.nodes[index]!.rail))!; return list.size === 1 && list.has(lane); };
    return only(node) && blocks.overlaps[node]!.every(only);
  };
  // The way through this track: the only one that uses no rail of another track alone.
  const allowed = new Set(blocks.graph.nodes.flatMap(({ rail }, index) => users.get(railKey(rail))!.has(lane) ? [index] : []));
  const laneBlocks = shared ? buildRailBlocks([...allowed].map((index) => blocks.graph.nodes[index]!.rail), catalog) : blocks;
  const path = findRailPath(laneBlocks, ports.from, ports.into);
  if (!path) return 'no track';
  const units: number[] = [];
  let approach: number | undefined;
  let passed = 0;
  for (const state of path) {
    const { ends: [a, b] } = laneBlocks.graph.nodes[state >> 1]!;
    const length = laneBlocks.lengthUnits[state >> 1]!;
    if (a.x2 + b.x2 === 2 * stop.x2 && a.y2 + b.y2 === 2 * stop.y2) approach = passed + length / 2;
    passed += length;
    units.push(passed);
  }
  if (approach === undefined) return 'the stop is not on its track';
  const nodeOf = new Map(blocks.graph.nodes.map(({ rail }, index) => [railKey(rail), index]));
  const states = path.map((state) => nodeOf.get(railKey(laneBlocks.graph.nodes[state >> 1]!.rail))!);
  const slotKey = ({ tx, ty, direction }: { tx: number; ty: number; direction: number }) => `${tx},${ty},${direction}`;
  // Joints whose two rails touch no other track of the yard.
  const free = new Set<string>();
  path.forEach((state, at) => {
    if (at + 1 >= path.length || !own(states[at]!) || !own(states[at + 1]!)) return;
    const [rail, next] = [laneBlocks.graph.nodes[state >> 1]!.rail, laneBlocks.graph.nodes[path[at + 1]! >> 1]!.rail];
    for (const slot of [...getRailSignalSlots(rail, (state & 1) as 0 | 1, catalog).leaving, ...getRailSignalSlots(next, ((path[at + 1]! & 1) ^ 1) as 0 | 1, catalog).entering]) free.add(slotKey(slot));
  });
  const whole = findStates(states, path);
  const slots = listSignalSlots(blocks, [whole], catalog).filter((slot) => slot.role === 'inner' && isFree(slot.tx, slot.ty) && (!shared || free.has(slotKey(slot)))).sort((a, b) => a.distance - b.distance);
  const block = (trainTiles + STOP_MARGIN) * RAIL_UNITS_PER_TILE;
  const train = trainTiles * RAIL_UNITS_PER_TILE;
  const behind = slots.find(({ distance }) => distance > approach!);
  if (!behind) return 'no signal fits behind the stop';
  // One track alone: its first place begins at the points. Several: only where it is alone.
  const first = shared ? slots[0]!.distance : 0;
  const chosen: typeof slots = [];
  let front = approach;
  for (const slot of [...slots].reverse()) {
    if (front - slot.distance < (front === approach ? train : block) || (!shared && slot.distance < block)) continue;
    chosen.push(slot);
    front = slot.distance;
  }
  if (approach < first + train || (shared && !chosen.length)) return 'no room for a train at the stop';
  const { plain, chain } = signalPrototypes(catalog);
  const places = shared ? chosen.length : chosen.length + 1;
  return {
    signals: [{ id: 0, prototypeId: shared ? chain : plain, tx: behind.tx, ty: behind.ty, direction: behind.direction }, ...chosen.map(({ tx, ty, direction }) => ({ id: 0, prototypeId: plain, tx, ty, direction }))],
    places, placeTiles: (chosen.length ? approach - chosen[0]!.distance : block) / RAIL_UNITS_PER_TILE, approachTiles: approach / RAIL_UNITS_PER_TILE, departTiles: (passed - approach) / RAIL_UNITS_PER_TILE
  };
}

/** The same way in the blocks of the whole yard: the ends of a rail keep their numbers. */
const findStates = (nodes: readonly number[], path: readonly number[]): number[] => path.map((state, index) => 2 * nodes[index]! + (state & 1));

/** Tiles that rails, signals and entities take. */
export function takenTiles(catalog: IGameDataCatalog, items: { readonly rails?: readonly PlacedRail[]; readonly entities?: readonly PlacedEntity[] }): Set<string> {
  const taken = new Set<string>();
  for (const rail of items.rails ?? []) for (const { tx, ty } of isSignal(rail, catalog) ? [rail] : getRailBlockedTiles(rail, catalog)) taken.add(`${tx},${ty}`);
  for (const entity of items.entities ?? []) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) taken.add(`${entity.tx + x},${entity.ty + y}`);
  }
  return taken;
}
