import { RAIL_UNITS_PER_TILE, findPortStates, type RailBlocks, type RailPort } from './blocks.js';
import { findCheapest, traceBack } from './railPath.js';
import type { RailStops } from './trafficAnalysis.js';
import { RAIL_PROBLEM_HEADER, RAIL_ROUTE_HEADER } from './trafficProblem.js';

/** The unbranched track of one stop or of several stops one behind another. */
export interface StationTrack {
  readonly stations: readonly string[];
  /** Fewest trains of this track in a ring of waiting trains that passes it. `Infinity`: no ring can pass it. */
  readonly needs: number;
  /** Trains that have one of the stations in their schedule. */
  readonly trains: number;
}

export interface NetworkDeadlockProof {
  /** `true`: the listed trains can never block each other for ever. `false` proves nothing either way. */
  readonly proven: boolean;
  /** Tracks of all stations, in the order of their first station. Empty when the stations could not be read. */
  readonly tracks: readonly StationTrack[];
  /** Why there is no proof: tracks with too many trains and assumptions that do not hold. */
  readonly doubts: readonly string[];
}

/**
 * Proves for a network with stations that its trains cannot block each other for ever, however many trains it has. The
 * search of `analyseRailTraffic` counts any trains anywhere, so its smallest ring of 12 or 13 trains stops fields that
 * never bring those trains together.
 *
 * Trains that block each other for ever contain a ring: each stands at a signal and needs a block under the next one. With
 * an edge from every block under a standing train to every block that it needs, over all the situations of `listRailStops`,
 * such a ring is a cycle, and every edge of it is another train, because a block holds one train.
 * 1. The track of a station is the unbranched track round its stop, its blocks are those with no other rail. Without the
 *    blocks of all tracks the graph has no cycle, so every ring passes a track.
 * 2. Where a ring passes a track, each edge that begins or ends in its blocks is a train that stands on it or drives into
 *    it, and that is a train of its stations. The fewest such edges on a way from outside through the track to outside
 *    again (or round inside it) are the trains that the ring needs. With fewer trains there is no ring.
 *
 * What it relies on, and what is checked here. A check that fails gives a doubt instead of a proof:
 * - No train passes a station that is not in its schedule. Checked: the way that the game takes for every scheduled leg on
 *   an empty field (`STOP_PENALTY_TILES`) passes no other station track. By length alone it often would: the track of a
 *   terminal cuts the corner of its block, by up to 64 tiles in the measured fields. NOT checked: the game also adds to
 *   ways on which trains wait, 100 tiles and 0.1 for every tick, so a long queue on the main line could send a train through
 *   another station. In 6141 waits of eight stand logs (4 to 32 trains, Factorio 2.1.28) no train stood on the
 *   track of a station outside its schedule.
 * - Stations on one track are one group: their trains count together. Checked by the track itself, not by the names.
 * - A train at its stop stands on the blocks of its track and holds nothing else. Checked.
 * - After its stop a train next stands at a signal that `listRailStops` knows, and all ways were listed. Checked.
 * - Trains use a station track in the direction of its stop only. Checked on every listed way; a train that turns round at
 *   a stop is not covered.
 * - NOT checked: a train at its stop leaves sooner or later. That is up to the schedule and the train limits: a stop without
 *   a time limit, a full destination and an empty tank are no ring of signals. The search has the same limit.
 * - NOT checked: only the listed trains run. The conditions of `analyseRailTraffic` about chain signals hold here too.
 *
 * `stations` gives the start port of every stop: the rail beside it, in the direction of the train. `trains` lists the
 * stations of the schedule of every train, in order; after the last one it goes to the first.
 */
export function proveNoDeadlock(
  blocks: RailBlocks, stops: RailStops, trainUnits: number,
  stations: ReadonlyMap<string, RailPort>, trains: readonly (readonly string[])[]
): NetworkDeadlockProof {
  const doubts = new Set<string>();
  const result = (tracks: readonly StationTrack[]): NetworkDeadlockProof => ({ proven: !doubts.size, tracks, doubts: [...doubts] });
  const names = [...stations.keys()].sort(byText);
  const tileOf = (rail: number) => {
    const { tx, ty } = blocks.graph.nodes[rail]!.rail;
    return `(${tx}, ${ty})`;
  };
  if (!stops.complete) doubts.add('the track has too many ways to list them all');

  const stateOf = new Map<string, number>();
  for (const name of names) {
    const states = findPortStates(blocks, stations.get(name)!);
    if (states.length === 1) stateOf.set(name, states[0]!);
    else doubts.add(`${name} has ${states.length} rails at its stop instead of one`);
  }
  for (const name of new Set(trains.flat())) if (!stations.has(name)) doubts.add(`a train goes to ${name}, which is no station of the network`);
  if (stateOf.size < names.length) return result([]);

  const previous: number[][] = blocks.next.map(() => []);
  blocks.next.forEach((list, state) => list.forEach((following) => previous[following]!.push(state)));
  const groups = listTracks(blocks, previous, names, stateOf);
  const trackAt = new Map<number, Track>();
  for (const track of groups) for (const state of track.states) trackAt.set(state, track);

  const places = new Set(stops.places);
  for (const name of names) {
    const state = stateOf.get(name)!;
    const { own } = trackAt.get(state)!;
    // The front stands somewhere on the rail of the stop, so this rail does not count towards the length.
    let at = state;
    let onTrack = own.has(blocks.blockOf[at >> 1]!);
    for (let length = 0; onTrack && length < trainUnits; length += blocks.lengthUnits[at >> 1]!) {
      onTrack = previous[at]!.length === 1;
      if (!onTrack) break;
      at = previous[at]![0]!;
      onTrack = own.has(blocks.blockOf[at >> 1]!);
    }
    if (!onTrack) doubts.add(`a train at ${name} reaches back beyond the track of its stop, at ${tileOf(at >> 1)}`);
    const signals = nextSignals(blocks, state);
    if (!signals?.every((following) => places.has(following))) doubts.add(`the signal behind ${name} is no known stopping place`);
  }
  const against = new Set<Track>();
  for (const path of stops.paths) {
    for (const state of path) {
      const track = trackAt.get(state ^ 1);
      if (track) against.add(track);
    }
  }
  for (const { stations: own } of groups.filter((track) => against.has(track))) doubts.add(`trains can use the track of ${own.join(', ')} in both directions`);

  // The tracks that every scheduled leg passes.
  const stopStates = new Set(stateOf.values());
  const targets = new Map<string, Set<string>>();
  for (const schedule of trains) schedule.forEach((from, index) => {
    const to = schedule[(index + 1) % schedule.length]!;
    if (from !== to && stations.has(from) && stations.has(to)) targets.set(from, (targets.get(from) ?? new Set()).add(to));
  });
  const passed = new Map<string, Map<string, readonly Track[] | undefined>>();
  for (const [from, list] of targets) {
    const ways = findTrainWays(blocks, stateOf.get(from)!, new Set([...list].map((to) => stateOf.get(to)!)), stopStates);
    passed.set(from, new Map([...list].map((to) => {
      const way = ways.get(stateOf.get(to)!);
      return [to, way && [...new Set(way.flatMap((state) => trackAt.get(state) ?? []))]];
    })));
  }
  for (const schedule of trains) schedule.forEach((from, index) => {
    const to = schedule[(index + 1) % schedule.length]!;
    if (!passed.get(from)?.has(to)) return;
    const tracks = passed.get(from)!.get(to);
    if (!tracks) doubts.add(`no track leads from ${from} to ${to}`);
    for (const { stations: own } of tracks ?? []) {
      if (!own.some((name) => schedule.includes(name))) doubts.add(`the way from ${from} to ${to} passes ${own.join(', ')}, which is not in the schedule of its train`);
    }
  });

  const { edges, own: ownBlock } = waitingGraph(stops, trainUnits);
  const railOf = (block: number) => tileOf(blocks.blockOf.indexOf(block));
  if (ownBlock !== undefined) doubts.add(`a train can wait for a block that it stands on itself, at ${railOf(ownBlock)}`);
  const closed = new Set(groups.flatMap(({ own }) => [...own]));
  const ring = findCycleBlock(edges, (block) => !closed.has(block));
  if (ring !== undefined) doubts.add(`trains can wait for each other in a ring without a station track, at ${railOf(ring)}`);
  const tracks = groups.map((track): StationTrack => ({
    stations: track.stations,
    needs: ringTrains(edges, track.own),
    trains: trains.filter((schedule) => schedule.some((name) => track.stations.includes(name))).length
  }));
  for (const track of tracks) {
    if (track.trains >= track.needs) doubts.add(`${track.trains} trains share the track of ${track.stations.join(', ')}, and ${track.needs} can close a ring there`);
  }
  return result(tracks);
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Track {
  readonly stations: string[];
  readonly states: ReadonlySet<number>;
  /** Blocks that have rails of this track only. The block with the points belongs to the main line. */
  readonly own: ReadonlySet<number>;
}

/** From every stop forward and backward to the next points. Whoever is on this track passes the stop. */
function listTracks(blocks: RailBlocks, previous: readonly (readonly number[])[], names: readonly string[], stateOf: ReadonlyMap<string, number>): Track[] {
  const tracks: Track[] = [];
  const known = new Map<number, Track>();
  const railsIn = new Map<number, number>();
  for (const block of blocks.blockOf) railsIn.set(block, (railsIn.get(block) ?? 0) + 1);
  for (const name of names) {
    const start = stateOf.get(name)!;
    const track = known.get(start);
    if (track) {
      track.stations.push(name);
      continue;
    }
    const states = new Set([start]);
    const walk = (forward: readonly (readonly number[])[], backward: readonly (readonly number[])[]) => {
      for (let at = start; forward[at]!.length === 1;) {
        at = forward[at]![0]!;
        if (backward[at]!.length !== 1 || states.has(at)) break;
        states.add(at);
      }
    };
    walk(blocks.next, previous);
    walk(previous, blocks.next);
    const rails = new Map<number, number>();
    for (const rail of new Set([...states].map((state) => state >> 1))) rails.set(blocks.blockOf[rail]!, (rails.get(blocks.blockOf[rail]!) ?? 0) + 1);
    const own = new Set([...rails].filter(([block, count]) => count === railsIn.get(block)).map(([block]) => block));
    const added = { stations: [name], states, own };
    tracks.push(added);
    for (const state of states) known.set(state, added);
  }
  return tracks;
}

/** States behind the first signals that a train meets on any way from here; `undefined` when a way ends without one. */
function nextSignals(blocks: RailBlocks, from: number): number[] | undefined {
  const found: number[] = [];
  const seen = new Set<number>();
  const open = [from];
  while (open.length) {
    const state = open.pop()!;
    if (seen.has(state)) continue;
    seen.add(state);
    if (!blocks.next[state]!.length) return undefined;
    for (const following of blocks.next[state]!) (blocks.signalBetween(state, following) ? found : open).push(following);
  }
  return found;
}

/**
 * What a stop on the way costs a train that goes past it: `utility-constants.lua`, `train_path_finding.train_stop_penalty`
 * (Factorio 2.1.28). The other penalties there depend on where trains are at the moment.
 */
export const STOP_PENALTY_TILES = 2000;

/** Cheapest ways of a train from one stop to others on an empty field. Equal ones keep the smaller state. */
function findTrainWays(blocks: RailBlocks, start: number, targets: ReadonlySet<number>, stopStates: ReadonlySet<number>): Map<number, number[]> {
  const left = new Set(targets);
  const { previous } = findCheapest(blocks.next.length, [start], () => 0, (state, reach) => {
    const passing = state !== start && stopStates.has(state) ? STOP_PENALTY_TILES * RAIL_UNITS_PER_TILE : 0;
    for (const following of blocks.next[state]!) reach(following, passing + blocks.lengthUnits[following >> 1]!);
  }, (state) => left.delete(state) && !left.size);
  return new Map([...targets].filter((state) => !left.has(state)).map((state) => [state, traceBack(previous, state)]));
}

type Edges = ReadonlyMap<number, ReadonlySet<number>>;

/** Edges from every block under a standing train to every block that it needs to go on, and a block that is both if any. */
function waitingGraph({ problem }: RailStops, trainUnits: number): { edges: Edges; own: number | undefined } {
  const edges = new Map<number, Set<number>>();
  let own: number | undefined;
  for (let route = 0; route < problem[5]!; route++) {
    const at = problem[RAIL_PROBLEM_HEADER + route]!;
    const until = problem[at + 3]!;
    const visitsEnd = at + RAIL_ROUTE_HEADER + 3 * problem[at + 4]!;
    // The signals are the start, the one where the train stands and the end of its next leg.
    const front = problem[visitsEnd + 2]!;
    const under: number[] = [];
    const needed: number[] = [];
    for (let visit = at + RAIL_ROUTE_HEADER; visit < visitsEnd; visit += 3) {
      const [block, enter, leave] = [problem[visit]!, problem[visit + 1]!, problem[visit + 2]!];
      if (enter < front && leave > front - trainUnits) under.push(block);
      if (enter < until && leave > front) needed.push(block);
    }
    for (const from of under) {
      let list = edges.get(from);
      if (!list) edges.set(from, list = new Set());
      for (const to of needed) {
        if (to === from) own ??= from;
        else list.add(to);
      }
    }
  }
  return { edges, own };
}

/** A block on a cycle of the graph between the kept blocks. */
function findCycleBlock(edges: Edges, keep: (block: number) => boolean): number | undefined {
  const before = new Map<number, number[]>();
  for (const [from, list] of edges) {
    if (!keep(from)) continue;
    if (!before.has(from)) before.set(from, []);
    for (const to of list) {
      if (!keep(to)) continue;
      const known = before.get(to);
      if (known) known.push(from);
      else before.set(to, [from]);
    }
  }
  // Take away blocks that no other one leads to until none is left, or only cycles and what follows them.
  const count = new Map([...before].map(([block, list]) => [block, list.length]));
  const free = [...count].filter(([, number]) => !number).map(([block]) => block);
  while (free.length) {
    const block = free.pop()!;
    count.delete(block);
    for (const to of edges.get(block) ?? []) {
      const number = count.get(to);
      if (number === undefined) continue;
      count.set(to, number - 1);
      if (number === 1) free.push(to);
    }
  }
  if (!count.size) return undefined;
  const seen = new Set<number>();
  let block = Math.min(...count.keys());
  while (!seen.has(block)) {
    seen.add(block);
    block = Math.min(...before.get(block)!.filter((from) => count.has(from)));
  }
  return block;
}

/** Fewest edges of a cycle that touch the blocks of a track: in from outside, through it and out again, or round inside it. */
function ringTrains(edges: Edges, own: ReadonlySet<number>): number {
  /** Fewest edges from the first blocks (one edge away already) to a block that is wanted, through the track only. */
  const steps = (first: Iterable<number>, wanted: (block: number) => boolean): number => {
    let level = new Set(first);
    const seen = new Set<number>();
    for (let count = 1; level.size; count++) {
      const following = new Set<number>();
      for (const block of level) {
        if (seen.has(block)) continue;
        seen.add(block);
        for (const to of edges.get(block) ?? []) {
          if (wanted(to)) return count + 1;
          if (own.has(to)) following.add(to);
        }
      }
      level = following;
    }
    return Infinity;
  };
  const entered = new Set<number>();
  for (const [from, list] of edges) if (!own.has(from)) for (const to of list) if (own.has(to)) entered.add(to);
  const inside = [...own].map((block) => steps([...(edges.get(block) ?? [])].filter((to) => own.has(to)), (to) => to === block));
  return Math.min(steps(entered, (to) => !own.has(to)), ...inside);
}
