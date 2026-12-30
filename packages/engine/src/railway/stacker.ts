import type { IGameDataCatalog, PlacedEntity, PlacedRail } from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { RAIL_UNITS_PER_TILE, buildRailBlocks, type RailBlocks, type RailPort } from './blocks.js';
import { advanceRailCursor, type RailChainStep, type RailCursor } from './curves.js';
import { getRailBlockedTiles, getRailPrototypeType, getRailSignalSlots, type RailConnectionDirection, type WorldSignalSlot } from './geometry.js';
import { rotateRailJunction, signalPrototype, type RailJunctionModule } from './junction.js';
import { cursorBefore, type RailDriveSide } from './junctionTrack.js';
import { listSignalSlots } from './signalSlots.js';

/**
 * Distance between the centre lines of neighbouring waiting tracks. At 2 tiles the rails touch and leave no place for a
 * signal between them; at 4 tiles the gap takes a signal as well as a train stop, which is two tiles wide.
 */
export const WAITING_TRACK_SPACING = 4;
const MIN_TRACKS = 2;
const MAX_TRACKS = 8;

export interface RailStackerRequest {
  /** Number of waiting tracks, 2 to 8. */
  readonly tracks: number;
  /** Length of the longest train in tiles: carriages times their pitch. */
  readonly trainTiles: number;
  /** The waiting tracks lie on the outer side of the line: to the right of it for right-hand running. */
  readonly drive: RailDriveSide;
  /** Even, `WAITING_TRACK_SPACING` by default. */
  readonly trackSpacing?: number;
}

export interface RailDepotRequest extends RailStackerRequest {
  /** Name of the stops. All tracks share it, so the game picks a free one. */
  readonly station: string;
}

export interface RailPassingTrackRequest {
  readonly trainTiles: number;
  readonly drive: RailDriveSide;
  /** Name of a stop on the side track. Without it trains choose between the tracks by themselves. */
  readonly station?: string;
  readonly trackSpacing?: number;
}

/** Place for one waiting train. */
export interface RailWaitingTrack {
  /** Centre of one rail in the block of the track, in doubled tiles. */
  readonly x2: number;
  readonly y2: number;
  /** Track between the signal behind the train and the point where its front stops. At least the length of the train. */
  readonly holdTiles: number;
  /** Id of the train stop on the track. */
  readonly stopId?: number;
}

export interface RailWaitingModule extends RailJunctionModule {
  /** One entry per waiting track, from the line outwards. Each holds exactly one train. */
  readonly waiting: readonly RailWaitingTrack[];
}

interface WaitingLayout {
  readonly id: string;
  readonly trainTiles: number;
  readonly drive: RailDriveSide;
  /** Distance of every track from the line of the entry, to the outer side. */
  readonly offsets: readonly number[];
  readonly exitOffset: number;
  /** Station name per track. */
  readonly stations: readonly (string | undefined)[];
}

const straight = (count: number): RailChainStep[] => Array.from({ length: count }, () => 'straight');

/** Shortest way to another parallel track: 22.5 degrees and half-diagonal rails, from 8 tiles on 45 degrees and diagonals. */
function shiftSteps(shift: number, outwards: RailConnectionDirection, back: RailConnectionDirection): RailChainStep[] {
  if (shift === 0) return [];
  if (shift < 8) return [outwards, ...straight((shift - 2) / 2), back];
  return [outwards, outwards, ...straight((shift - 8) / 2), back, back];
}

interface Way {
  /** Directed states, see `RailBlocks`. */
  readonly path: readonly number[];
  /** Distance of the end of every rail of the path from the entry, in 1/256 tile. */
  readonly ends: readonly number[];
  /** Index of the rail in the middle of the straight part, which belongs to this track alone. */
  readonly middle: number;
}

const slotKey = ({ tx, ty, direction }: WorldSignalSlot) => `${tx},${ty},${direction}`;

interface Track {
  readonly rails: readonly PlacedRail[];
  readonly exit: { readonly x2: number; readonly y2: number };
  readonly blocks: RailBlocks;
  readonly ways: readonly Way[];
}

/** Where the centre line starts. Rails stand on the even grid, so the centre of an eastbound one has an odd `y`. */
const ENTRY = [0, 1] as const;

/** Eastbound track from the entry. `lead` and `tail` count the straight rails before the fork and behind the merge. */
function buildTrack(catalog: IGameDataCatalog, layout: WaitingLayout, middle: number, lead: number, tail: number): Track {
  const { drive, offsets, exitOffset } = layout;
  const outwards: RailConnectionDirection = drive === 'right' ? 'right' : 'left';
  const inwards: RailConnectionDirection = drive === 'right' ? 'left' : 'right';
  const run = (steps: readonly RailChainStep[]): RailCursor[] => {
    const cursors: RailCursor[] = [];
    let cursor = cursorBefore(catalog, ENTRY, 4);
    for (const step of steps) cursors.push(cursor = advanceRailCursor(cursor, step, catalog, 0));
    return cursors;
  };
  const reach = (steps: readonly RailChainStep[]) => run(steps).at(-1)?.end.x2 ?? 0;
  const bends = offsets.map((offset) => {
    const leave = exitOffset - offset;
    return [
      shiftSteps(offset, outwards, inwards),
      leave >= 0 ? shiftSteps(leave, outwards, inwards) : shiftSteps(-leave, inwards, outwards)
    ] as const;
  });
  const lengths = bends.map(([fan, merge]) => reach(fan) + reach(merge));
  const longest = Math.max(...lengths);
  // A straight rail is 2 tiles long, 4 in doubled tiles.
  const between = lengths.map((length) => middle + (longest - length) / 4);
  const runs = bends.map(([fan, merge], index) => run([...straight(lead), ...fan, ...straight(between[index]!), ...merge, ...straight(tail)]));
  const known = new Map<string, PlacedRail>();
  const railKey = ({ prototypeId, direction, tx, ty }: PlacedRail) => `${prototypeId}:${direction}:${tx}:${ty}`;
  for (const { rail } of runs.flat()) if (!known.has(railKey(rail))) known.set(railKey(rail), { ...rail, id: known.size + 1 });
  const rails = [...known.values()];
  const blocks = buildRailBlocks(rails, catalog);
  const indexOf = new Map(blocks.graph.nodes.map((node, index) => [node.rail.id, index]));
  const ways = runs.map((cursors, index): Way => {
    const path = cursors.map(({ rail, endIndex }) => 2 * indexOf.get(known.get(railKey(rail))!.id)! + endIndex);
    let distance = 0;
    return {
      path, ends: path.map((state) => distance += blocks.lengthUnits[state >> 1]!),
      middle: lead + bends[index]![0].length + Math.floor(between[index]! / 2)
    };
  });
  const { x2, y2 } = runs[0]!.at(-1)!.end;
  return { rails, exit: { x2, y2 }, blocks, ways };
}

interface Joint {
  readonly slot: WorldSignalSlot;
  /** Index in the path of the rail before the joint. */
  readonly at: number;
}

interface Signals {
  readonly entry: WorldSignalSlot;
  readonly exit: WorldSignalSlot;
  readonly tracks: ReadonlyArray<{ readonly start: Joint; readonly end: Joint }>;
}

/**
 * Signal places: one before the fork, one behind the merge, and on every track the first and the last place between
 * which its rails touch no other track. Returns which of them does not exist when the game refuses all its places.
 */
function findSignals({ blocks, ways }: Track, catalog: IGameDataCatalog): Signals | 'border' | 'track' {
  const free = new Set(listSignalSlots(blocks, ways.map(({ path }) => path), catalog).map(slotKey));
  const servedBy = new Map<string, Set<number>>();
  blocks.graph.nodes.forEach(({ rail }, index) => {
    for (const endIndex of [0, 1] as const) {
      const { entering, leaving } = getRailSignalSlots(rail, endIndex, catalog);
      for (const slot of [...entering, ...leaving]) servedBy.set(slotKey(slot), (servedBy.get(slotKey(slot)) ?? new Set()).add(index));
    }
  });
  /** Places at the joint behind rail `at` of a path, which guard only the given rails. */
  const placesAt = (path: readonly number[], at: number, allowed?: ReadonlySet<number>): WorldSignalSlot[] => {
    const before = path[at]!;
    const after = path[at + 1]!;
    return [
      ...getRailSignalSlots(blocks.graph.nodes[before >> 1]!.rail, (before & 1) as 0 | 1, catalog).leaving,
      ...getRailSignalSlots(blocks.graph.nodes[after >> 1]!.rail, ((after & 1) ^ 1) as 0 | 1, catalog).entering
    ].filter((slot) => free.has(slotKey(slot)) && (!allowed || [...servedBy.get(slotKey(slot))!].every((rail) => allowed.has(rail))));
  };

  const first = ways[0]!.path;
  const sharedBy = (path: readonly number[], at: number) => ways.every((way) => way.path.includes(path[at]!));
  let fork = 0;
  while (sharedBy(first, fork)) fork++;
  let merge = first.length - 1;
  while (sharedBy(first, merge)) merge--;
  // The signal at the fork stands at its last common rail, the one at the merge at the first common rail behind it.
  const leavingOf = (state: number) => getRailSignalSlots(blocks.graph.nodes[state >> 1]!.rail, (state & 1) as 0 | 1, catalog).leaving;
  const enteringOf = (state: number) => getRailSignalSlots(blocks.graph.nodes[state >> 1]!.rail, ((state & 1) ^ 1) as 0 | 1, catalog).entering;
  const pick = (slots: readonly WorldSignalSlot[]) => slots.find((slot) => free.has(slotKey(slot)));
  let entry: WorldSignalSlot | undefined;
  for (let at = fork - 1; at >= 0 && !entry; at--) entry = pick(leavingOf(first[at]!));
  let exit: WorldSignalSlot | undefined;
  for (let at = merge + 1; at < first.length && !exit; at++) exit = pick([...enteringOf(first[at]!), ...(at + 1 < first.length ? leavingOf(first[at]!) : [])]);
  if (!entry || !exit) return 'border';

  const tracks: Array<{ start: Joint; end: Joint }> = [];
  const taken = new Set([entry, exit].map(({ tx, ty }) => `${tx},${ty}`));
  for (const { path, middle } of ways) {
    const rails = new Set(path.map((state) => state >> 1));
    const isOwn = (at: number) => {
      const rail = path[at]! >> 1;
      return ways.filter((way) => way.path.some((state) => state >> 1 === rail)).length === 1
        && blocks.overlaps[rail]!.every((other) => rails.has(other));
    };
    let from = middle;
    while (from > 0 && isOwn(from - 1)) from--;
    let to = middle;
    while (to + 1 < path.length && isOwn(to + 1)) to++;
    const own = new Set(path.slice(from, to + 1).map((state) => state >> 1));
    const choose = (order: readonly number[]): Joint | undefined => {
      for (const at of order) {
        const slot = placesAt(path, at, own).find(({ tx, ty }) => !taken.has(`${tx},${ty}`));
        if (slot) {
          taken.add(`${slot.tx},${slot.ty}`);
          return { slot, at };
        }
      }
      return undefined;
    };
    const joints = Array.from({ length: Math.max(0, to - from + 2) }, (_, index) => from - 1 + index).filter((at) => at >= 0 && at + 1 < path.length);
    const start = isOwn(middle) ? choose(joints) : undefined;
    const end = start && choose([...joints].reverse().filter((at) => at > start.at));
    if (!start || !end) return 'track';
    tracks.push({ start, end });
  }
  return { entry, exit, tracks };
}

function stopPrototype(catalog: IGameDataCatalog): string {
  const found = (catalog.listRailways?.() ?? []).filter(({ kind }) => kind === 'stop').map(({ id }) => id).sort()[0];
  if (!found) throw new Error('Catalog has no train stop');
  return found;
}

/** Last place for a stop before the end signal, on the right of the straight track. */
function findStop(
  catalog: IGameDataCatalog, { blocks, rails }: Track, way: Way, { start, end }: Signals['tracks'][number], taken: Set<string>
): { tx: number; ty: number; holdUnits: number } | undefined {
  const size = getEntityFootprint(catalog.getEntity(stopPrototype(catalog)), 'E');
  for (const rail of rails) for (const { tx, ty } of getRailBlockedTiles(rail, catalog)) taken.add(`${tx},${ty}`);
  for (let at = end.at; at > start.at; at--) {
    const { rail } = blocks.graph.nodes[way.path[at]! >> 1]!;
    const step = catalog.getRailway?.(rail.prototypeId)?.footprints?.[rail.direction];
    if (getRailPrototypeType(rail.prototypeId, catalog) !== 'straight-rail' || rail.direction !== 4 || !step) continue;
    const place = { tx: rail.tx, ty: rail.ty + step.height };
    const tiles = Array.from({ length: size.width * size.height }, (_, index) => (
      `${place.tx + index % size.width},${place.ty + Math.floor(index / size.width)}`));
    if (tiles.some((tile) => taken.has(tile))) continue;
    for (const tile of tiles) taken.add(tile);
    // Factorio 2.1.25, copies-signals: the centre of the stopped locomotive is 3 tiles behind the centre of the stop,
    // so its front stands level with that centre.
    return { ...place, holdUnits: way.ends[at - 1]! + size.width * RAIL_UNITS_PER_TILE / 2 - way.ends[start.at]! };
  }
  return undefined;
}

function buildWaitingModule(catalog: IGameDataCatalog, layout: WaitingLayout): RailWaitingModule {
  const { id, trainTiles, stations } = layout;
  if (!(trainTiles > 0) || !Number.isFinite(trainTiles)) throw new Error(`Invalid train length: ${trainTiles}`);
  const needed = Math.ceil(trainTiles * RAIL_UNITS_PER_TILE);
  let middle = 2;
  let lead = 1;
  let tail = 1;
  for (let attempt = 0; attempt < 24; attempt++) {
    const track = buildTrack(catalog, layout, middle, lead, tail);
    const signals = findSignals(track, catalog);
    if (signals === 'border') {
      lead++;
      tail++;
      continue;
    }
    if (signals === 'track') {
      middle += 2;
      continue;
    }
    const taken = new Set([signals.entry, signals.exit, ...signals.tracks.flatMap(({ start, end }) => [start.slot, end.slot])].map(({ tx, ty }) => `${tx},${ty}`));
    const places = track.ways.map((way, index) => {
      const { start, end } = signals.tracks[index]!;
      const station = stations[index];
      const stop = station === undefined ? undefined : findStop(catalog, track, way, signals.tracks[index]!, taken);
      const holdUnits = station === undefined ? way.ends[end.at]! - way.ends[start.at]! : stop?.holdUnits ?? 0;
      return { way, station, stop, holdUnits };
    });
    const missing = needed - Math.min(...places.map(({ holdUnits }) => holdUnits));
    if (missing > 0) {
      // Near the goal one rail at a time: a little more room can also bring a better place for the stop.
      middle += Math.max(1, Math.ceil(missing / (2 * RAIL_UNITS_PER_TILE)) - 2);
      continue;
    }
    return finishModule(catalog, id, track, signals, places);
  }
  throw new Error(`No place for the signals of ${id}`);
}

function finishModule(
  catalog: IGameDataCatalog, id: string, track: Track, { entry, exit, tracks }: Signals,
  places: ReadonlyArray<{ way: Way; station: string | undefined; stop: { tx: number; ty: number } | undefined; holdUnits: number }>
): RailWaitingModule {
  const chain = signalPrototype(catalog, 'rail-chain-signal');
  const plain = signalPrototype(catalog, 'rail-signal');
  const stops = places.flatMap(({ station, stop }) => station !== undefined && stop ? [{ station, ...stop }] : []);
  const stop = stops.length ? stopPrototype(catalog) : '';
  const entities = stops.map(({ station, tx, ty }, index): PlacedEntity => ({ id: index + 1, prototypeId: stop, tx, ty, dir: 'E', station }));
  // A chain signal before the fork lets a train in only when a track is free for it, one at the end of every track lets it
  // out only when the line behind the merge is free. The two rail signals in between are where trains come to rest.
  const signals: Array<[string, WorldSignalSlot]> = [
    [chain, entry], ...tracks.flatMap(({ start, end }): Array<[string, WorldSignalSlot]> => [[plain, start.slot], [chain, end.slot]]), [plain, exit]
  ];
  const placed: PlacedRail[] = [
    ...[...track.rails].sort((a, b) => a.ty - b.ty || a.tx - b.tx || a.direction - b.direction || (a.prototypeId < b.prototypeId ? -1 : 1)),
    ...signals.map(([prototypeId, { tx, ty, direction }]): PlacedRail => ({ id: 0, prototypeId, tx, ty, direction }))
  ].map((rail, index) => ({ ...rail, id: entities.length + index + 1 }));
  const boxes = [
    ...placed.map((rail) => ({ ...rail, ...catalog.getRailway!(rail.prototypeId)!.footprints![rail.direction]! })),
    ...entities.map((entity) => ({ ...entity, ...getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir) }))
  ];
  const left = 2 * Math.floor(Math.min(...boxes.map(({ tx }) => tx)) / 2);
  const top = 2 * Math.floor(Math.min(...boxes.map(({ ty }) => ty)) / 2);
  const width = 2 * Math.ceil((Math.max(...boxes.map((box) => box.tx + box.width)) - left) / 2);
  const height = 2 * Math.ceil((Math.max(...boxes.map((box) => box.ty + box.height)) - top) / 2);
  const move = <T extends { readonly tx: number; readonly ty: number }>(item: T): T => ({ ...item, tx: item.tx - left, ty: item.ty - top });
  const port = (name: string, role: RailPort['role'], x2: number, y2: number): RailPort => ({ id: name, role, x2: x2 - 2 * left, y2: y2 - 2 * top, dir16: 4 });
  return {
    blueprint: {
      id: `rail-${id}`, label: id, width, height, inputs: [], outputs: [], entities: entities.map(move),
      snapToGrid: { width, height, absolute: true }, rails: placed.map(move)
    },
    ports: [port('entry', 'in', 2 * ENTRY[0], 2 * ENTRY[1]), port('exit', 'out', track.exit.x2, track.exit.y2)],
    // Every track is a way of its own, but all of them join the same two ports.
    routes: [{ from: 'entry', to: 'exit', movement: 'straight' }],
    waiting: places.map(({ way, stop, holdUnits }) => {
      const [front, back] = track.blocks.graph.nodes[way.path[way.middle]! >> 1]!.ends;
      return {
        x2: (front.x2 + back.x2) / 2 - 2 * left, y2: (front.y2 + back.y2) / 2 - 2 * top, holdTiles: holdUnits / RAIL_UNITS_PER_TILE,
        ...(stop && { stopId: stops.findIndex(({ tx, ty }) => tx === stop.tx && ty === stop.ty) + 1 })
      };
    })
  };
}

function checkSpacing(spacing: number): number {
  if (!Number.isSafeInteger(spacing) || spacing < 2 || spacing % 2) throw new Error('Track spacing must be an even number of tiles');
  return spacing;
}

function stackerLayout(request: RailStackerRequest, name: string, station?: string): WaitingLayout {
  const { tracks, trainTiles, drive, trackSpacing = WAITING_TRACK_SPACING } = request;
  if (!Number.isSafeInteger(tracks) || tracks < MIN_TRACKS || tracks > MAX_TRACKS) {
    throw new Error(`Expected ${MIN_TRACKS} to ${MAX_TRACKS} waiting tracks, got ${tracks}`);
  }
  checkSpacing(trackSpacing);
  const offsets = Array.from({ length: tracks }, (_, index) => index * trackSpacing);
  return {
    id: `${name}-${drive}-${tracks}x${trainTiles}`, trainTiles, drive, offsets,
    // The exit on the far side makes all tracks equally long: a slanted block needs one ladder less than a trapezoid.
    exitOffset: offsets.at(-1)!, stations: offsets.map(() => station)
  };
}

/**
 * Parallel waiting tracks between one entry and one exit, both eastbound. Trains wait on the tracks and nowhere else: the
 * next train stays before the entry until a track is free, and a train leaves only when the line behind the exit is free.
 */
export function buildRailStacker(catalog: IGameDataCatalog, request: RailStackerRequest): RailWaitingModule {
  return buildWaitingModule(catalog, stackerLayout(request, 'stacker'));
}

/** A stacker with a train stop at the end of every track. Stops need no electricity unless a circuit controls them. */
export function buildRailDepot(catalog: IGameDataCatalog, request: RailDepotRequest): RailWaitingModule {
  if (!request.station.trim()) throw new Error('Station name is required');
  return buildWaitingModule(catalog, stackerLayout(request, 'depot', request.station));
}

/** A side track along a straight line: while one train waits on it, others overtake on the line. */
export function buildRailPassingTrack(catalog: IGameDataCatalog, request: RailPassingTrackRequest): RailWaitingModule {
  const { trainTiles, drive, station, trackSpacing = WAITING_TRACK_SPACING } = request;
  if (station !== undefined && !station.trim()) throw new Error('Station name is required');
  return buildWaitingModule(catalog, {
    id: `passing-${drive}-${trainTiles}`, trainTiles, drive, offsets: [0, checkSpacing(trackSpacing)], exitOffset: 0, stations: [undefined, station]
  });
}

/** Turns the module clockwise together with its ports and waiting tracks. */
export function rotateRailWaitingModule(module: RailWaitingModule, catalog: IGameDataCatalog, quarters: 0 | 1 | 2 | 3): RailWaitingModule {
  let { waiting } = module;
  let { width, height } = module.blueprint;
  for (let turn = 0; turn < quarters; turn++) {
    const side = height;
    waiting = waiting.map((track) => ({ ...track, x2: 2 * side - track.y2, y2: track.x2 }));
    [width, height] = [height, width];
  }
  return { ...rotateRailJunction(module, catalog, quarters), waiting };
}
