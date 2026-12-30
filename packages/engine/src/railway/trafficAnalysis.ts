import type { IGameDataCatalog, PlacedRail } from '@fbs/ir';
import { RAIL_UNITS_PER_TILE, buildRailBlocks, findPortStates, findRailPath, type RailBlocks, type RailJointSignal, type RailPort } from './blocks.js';
import { railTrafficKernel, type RailTrafficKernel } from './trafficKernel.js';
import { RAIL_PROBLEM_HEADER, RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, findSelfCollisions } from './trafficProblem.js';

/**
 * A way between two places where a train may have to stop: from a signal, past the chain signals, through the first rail
 * signal and up to the next signal, or out of the area.
 */
interface Leg {
  /** First directed state behind the signal where the leg starts. */
  readonly start: number;
  readonly path: readonly number[];
  /** First directed state behind the signal where it ends; `undefined` when it leaves the area. */
  readonly end: number | undefined;
  readonly length: number;
  /** Part of the way that a train needs free before it starts. Behind the last signal of the area the track clears by itself. */
  readonly needed: number;
}

/** Ways that one analysis looks at. Track with many unsignalled passing loops has exponentially many of them. */
const MAX_WAYS = 50_000;
/** Situations that the deadlock search takes. Its preparation grows with their square and takes seconds from here on. A proof needs no search. */
const MAX_STOPS = 2_000;

class Budget {
  private left = MAX_WAYS;

  get spent(): boolean {
    return this.left <= 0;
  }

  take(): boolean {
    return this.left-- > 0;
  }
}

/** Signal that a train passed to get to every directed state, if there is one. */
function incomingSignals(blocks: RailBlocks): ReadonlyMap<number, RailJointSignal> {
  const found = new Map<number, RailJointSignal>();
  for (const { from, to } of blocks.joints) {
    for (const [a, b] of [[from, to ^ 1], [to, from ^ 1]] as const) {
      const signal = blocks.next[a]!.includes(b) ? blocks.signalBetween(a, b) : undefined;
      if (signal) found.set(b, signal);
    }
  }
  blocks.next.forEach((_, state) => {
    const signal = blocks.signalAtEntry(state);
    if (signal) found.set(state, signal);
  });
  return found;
}

function legsFrom(blocks: RailBlocks, start: number, ownSignal: RailJointSignal | undefined, budget: Budget): Leg[] {
  const legs: Leg[] = [];
  const path: number[] = [];
  const used = new Set<number>();
  const visit = (state: number, length: number, released: boolean) => {
    if (budget.spent) return;
    path.push(state);
    used.add(state);
    const total = length + blocks.lengthUnits[state >> 1]!;
    const finish = (end: number | undefined, needed: number) => {
      if (budget.take()) legs.push({ start, path: [...path], end, length: total, needed });
    };
    if (!blocks.next[state]!.length) finish(undefined, blocks.signalAtOpenEnd(state) ? total : lastSignal);
    for (const following of blocks.next[state]!) {
      const signal = blocks.signalBetween(state, following);
      if (signal && released) {
        finish(following, total);
      } else if (!used.has(following)) {
        const before = lastSignal;
        if (signal) lastSignal = total;
        visit(following, total, released || signal?.kind === 'rail');
        lastSignal = before;
      }
    }
    path.pop();
    used.delete(state);
  };
  let lastSignal = 0;
  // Behind a rail signal the train comes to rest in the very next block.
  visit(start, 0, ownSignal?.kind === 'rail');
  return legs;
}

export interface RailStops {
  /** Flat problem for `RailTrafficKernel.findDeadlock`: every way to reach a stopping place and to go on from it. */
  readonly problem: Int32Array;
  /** Directed state behind the stopping signal of every route of the problem. */
  readonly places: readonly number[];
  /** Directed states under the standing train of every route, the way it came. */
  readonly standing: ReadonlyArray<readonly number[]>;
  /** Every way that was looked at. */
  readonly paths: ReadonlyArray<readonly number[]>;
  /** `false` when there were too many ways, so some situations are missing. */
  readonly complete: boolean;
}

/**
 * Lists every situation in which a train stands inside the area: where it came from as far back as its length, and where
 * it goes next. It covers every route, also the ones the game chooses because of the traffic.
 */
export function listRailStops(blocks: RailBlocks, ports: readonly RailPort[], trainUnits: number): RailStops {
  const budget = new Budget();
  const signals = incomingSignals(blocks);
  const entries = ports.filter(({ role }) => role === 'in').flatMap((port) => findPortStates(blocks, port));
  const legsByStart = new Map<number, Leg[]>();
  const legsByEnd = new Map<number, Leg[]>();
  // The first signal may stand behind a fork, so walk from the border to every first signal.
  const queue: number[] = [];
  const seen = new Set<number>();
  const reach = [...entries];
  while (reach.length) {
    const state = reach.pop()!;
    if (seen.has(state)) continue;
    seen.add(state);
    if (entries.includes(state) && blocks.signalAtEntry(state)) {
      queue.push(state);
      continue;
    }
    for (const following of blocks.next[state]!) {
      if (blocks.signalBetween(state, following)) queue.push(following);
      else reach.push(following);
    }
  }
  const firstStops = new Set(queue);
  while (queue.length) {
    const start = queue.pop()!;
    if (legsByStart.has(start)) continue;
    const legs = legsFrom(blocks, start, signals.get(start), budget);
    legsByStart.set(start, legs);
    for (const leg of legs) {
      if (leg.end === undefined) continue;
      const list = legsByEnd.get(leg.end);
      if (list) list.push(leg);
      else legsByEnd.set(leg.end, [leg]);
      queue.push(leg.end);
    }
  }

  const bodies: number[][] = [];
  const places: number[] = [];
  const standing: number[][] = [];
  const paths: Array<readonly number[]> = [...legsByStart.values()].flatMap((legs) => legs.map(({ path }) => path));
  const known = new Set<string>();
  const visitsOf = (path: readonly number[], until: number): number[] => {
    const visits: number[] = [];
    let distance = 0;
    for (const state of path) {
      if (distance >= until) break;
      const end = distance + blocks.lengthUnits[state >> 1]!;
      const block = blocks.blockOf[state >> 1]!;
      if (visits.length && visits[visits.length - 3] === block) visits[visits.length - 1] = end;
      else visits.push(block, distance, end);
      distance = end;
    }
    return visits;
  };
  for (const [stop, onward] of [...legsByStart].sort((a, b) => a[0] - b[0])) {
    if (!legsByEnd.has(stop)) continue;
    // Ways into the stop, as far back as the train reaches.
    const tails: Array<{ path: number[]; length: number }> = [];
    const grow = (path: number[], length: number, from: number) => {
      if (!budget.take()) return;
      if (length >= trainUnits) {
        tails.push({ path, length });
        return;
      }
      for (const leg of legsByEnd.get(from) ?? []) grow([...leg.path, ...path], length + leg.length, leg.start);
      // The tail still stands outside.
      if (firstStops.has(from)) tails.push({ path, length });
    };
    for (const leg of legsByEnd.get(stop)!) grow([...leg.path], leg.length, leg.start);
    for (const tail of tails) {
      const under: number[] = [];
      for (let at = tail.path.length - 1, back = 0; at >= 0 && back < trainUnits; at--) {
        under.unshift(tail.path[at]!);
        back += blocks.lengthUnits[tail.path[at]! >> 1]!;
      }
      for (const leg of onward) {
        if (!budget.take()) break;
        const path = [...tail.path, ...leg.path];
        const until = tail.length + leg.needed;
        const visits = visitsOf(path, until);
        // Only the blocks matter: the same standing train with the same wish counts once.
        const key = `${stop}|${visits.join()}|${tail.length}`;
        if (known.has(key)) continue;
        known.add(key);
        // Signals: the start (a rail signal, so that the next one is a stop), the stop, and the end.
        bodies.push([0, 0, 0, until, visits.length / 3, 3, 0, 0, ...visits, 0, 0, tail.length, 0, until, 0]);
        places.push(stop);
        standing.push(under);
        paths.push(path);
      }
    }
  }
  const words = [RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, blocks.blockCount, 1, 1, bodies.length, trainUnits, trainUnits];
  let offset = RAIL_PROBLEM_HEADER + bodies.length;
  for (const body of bodies) {
    words.push(offset);
    offset += body.length;
  }
  for (const body of bodies) for (const word of body) words.push(word);
  return { problem: Int32Array.from(words), places, standing, paths, complete: !budget.spent };
}

export interface RailTrafficFinding {
  /**
   * `PORT_OFF_TRACK`: no rail ends at the port in its direction. `UNKNOWN_PORT`, `NO_PATH`: a wanted route has no port or
   * no track. `NO_WAY`: an entry leads to no exit. `NO_SIGNAL`: a train gets through without any signal. `EXIT_CHAIN`: the
   * last signal before an exit is a chain signal. `SHARED_APPROACH`, `SHARED_EXIT`: others use the block where trains wait
   * before the first signal or come to rest behind the last one. `TOO_COMPLEX`: too many ways or stopping places to look at
   * them all, so a missing `deadlock` means nothing. With a proof (`deadlockExcluded`) many stopping places are no issue.
   */
  readonly code: 'PORT_OFF_TRACK' | 'UNKNOWN_PORT' | 'NO_PATH' | 'NO_WAY' | 'NO_SIGNAL' | 'EXIT_CHAIN' | 'SHARED_APPROACH' | 'SHARED_EXIT' | 'TOO_COMPLEX';
  readonly from?: string;
  readonly to?: string;
}

interface Borders {
  readonly findings: RailTrafficFinding[];
  /** Directed states that a train can reach from the entries. */
  readonly reached: ReadonlySet<number>;
  readonly exits: RailTrafficReport['exits'];
}

/** Looks at the track before the first and behind the last signals, over every way that the track allows. */
function checkBorders(blocks: RailBlocks, ports: readonly RailPort[], trainUnits: number): Borders {
  const findings: RailTrafficFinding[] = [];
  const reached = new Set<number>();
  const walk = (starts: readonly number[], next: (state: number) => readonly number[]): Set<number> => {
    const found = new Set<number>();
    const stack = [...starts];
    while (stack.length) {
      const state = stack.pop()!;
      if (found.has(state)) continue;
      found.add(state);
      stack.push(...next(state));
    }
    return found;
  };
  const previous: number[][] = blocks.next.map(() => []);
  blocks.next.forEach((list, state) => list.forEach((following) => previous[following]!.push(state)));
  const statesOf = new Map(ports.map((port) => [port, findPortStates(blocks, port)]));
  for (const port of ports) if (!statesOf.get(port)!.length) findings.push({ code: 'PORT_OFF_TRACK', from: port.id });
  const exitStates = new Set(ports.filter(({ role }) => role === 'out').flatMap((port) => statesOf.get(port)!));

  /** Who uses a block: a port for its approach or exit, `inside` for everything else. */
  const users = new Map<number, Set<string>>();
  const use = (state: number, user: string) => {
    const block = blocks.blockOf[state >> 1]!;
    users.set(block, (users.get(block) ?? new Set()).add(user));
  };
  const regions: Array<{ port: RailPort; states: ReadonlySet<number> }> = [];
  for (const port of ports.filter(({ role }) => role === 'in')) {
    const starts = statesOf.get(port)!;
    if (!starts.length) continue;
    const all = walk(starts, (state) => blocks.next[state]!);
    for (const state of all) reached.add(state);
    if (![...all].some((state) => exitStates.has(state))) findings.push({ code: 'NO_WAY', from: port.id });
    const approach = walk(starts.filter((state) => !blocks.signalAtEntry(state)), (state) => (
      blocks.next[state]!.filter((following) => !blocks.signalBetween(state, following))));
    regions.push({ port, states: approach });
    for (const state of approach) {
      use(state, port.id);
      if (exitStates.has(state) && !blocks.signalAtOpenEnd(state)) findings.push({ code: 'NO_SIGNAL', from: port.id });
    }
  }
  const exits: Array<{ port: string; freeTiles: number }> = [];
  for (const port of ports.filter(({ role }) => role === 'out')) {
    const ends = statesOf.get(port)!.filter((state) => reached.has(state));
    if (!ends.length) continue;
    // Shortest way back from the exit to the last signal.
    const distance = new Map<number, number>();
    let tail = Infinity;
    let chain = false;
    const open = new Set<number>();
    for (const state of ends) {
      const signal = blocks.signalAtOpenEnd(state);
      if (signal) {
        tail = 0;
        chain ||= signal.kind === 'chain';
      } else {
        distance.set(state, blocks.lengthUnits[state >> 1]!);
        open.add(state);
      }
    }
    while (open.size) {
      const state = [...open].reduce((best, item) => distance.get(item)! < distance.get(best)! ? item : best);
      open.delete(state);
      const length = distance.get(state)!;
      const entry = blocks.signalAtEntry(state);
      if (entry) {
        tail = Math.min(tail, length);
        chain ||= entry.kind === 'chain';
      }
      for (const before of previous[state]!) {
        if (!reached.has(before)) continue;
        const signal = blocks.signalBetween(before, state);
        if (signal) {
          tail = Math.min(tail, length);
          chain ||= signal.kind === 'chain';
          continue;
        }
        const total = length + blocks.lengthUnits[before >> 1]!;
        if (total < (distance.get(before) ?? Infinity)) {
          distance.set(before, total);
          open.add(before);
        }
      }
    }
    if (chain) findings.push({ code: 'EXIT_CHAIN', to: port.id });
    regions.push({ port, states: new Set(distance.keys()) });
    for (const state of distance.keys()) use(state, port.id);
    exits.push({ port: port.id, freeTiles: tail === Infinity ? 0 : Math.max(0, Math.ceil((trainUnits - tail) / RAIL_UNITS_PER_TILE)) });
  }
  const border = new Set(regions.flatMap(({ states }) => [...states]));
  for (const state of reached) if (!border.has(state)) use(state, '');
  for (const { port, states } of regions) {
    if ([...states].some((state) => users.get(blocks.blockOf[state >> 1]!)!.size > 1)) {
      findings.push(port.role === 'in' ? { code: 'SHARED_APPROACH', from: port.id } : { code: 'SHARED_EXIT', to: port.id });
    }
  }
  return { findings, reached, exits };
}

/**
 * Stopping places from which a train reaches back into a block that trains cross in different ways. A block is a plain
 * line when every way through it runs over one common rail: there the trains follow each other anyway. Where ways part
 * again behind that rail, a train that waits for one of them also holds up the others.
 */
function findStopsAcross(blocks: RailBlocks, stops: RailStops, reached: ReadonlySet<number>): number[] {
  const statesIn = new Map<number, number[]>();
  for (const state of reached) {
    const block = blocks.blockOf[state >> 1]!;
    const list = statesIn.get(block);
    if (list) list.push(state);
    else statesIn.set(block, [state]);
  }
  const hasPrevious = new Set<number>();
  for (const state of reached) {
    for (const following of blocks.next[state]!) if (blocks.blockOf[following >> 1] === blocks.blockOf[state >> 1]) hasPrevious.add(following);
  }
  const entersFromElsewhere = new Set<number>();
  for (const state of reached) {
    for (const following of blocks.next[state]!) if (blocks.blockOf[following >> 1] !== blocks.blockOf[state >> 1]) entersFromElsewhere.add(following);
  }
  const lanes = new Map<number, boolean>();
  const isLane = (block: number): boolean => {
    const cached = lanes.get(block);
    if (cached !== undefined) return cached;
    const states = statesIn.get(block) ?? [];
    const starts = states.filter((state) => entersFromElsewhere.has(state) || !hasPrevious.has(state));
    const leaves = (state: number) => !blocks.next[state]!.length || blocks.next[state]!.some((following) => blocks.blockOf[following >> 1] !== block);
    const lane = [...new Set(states.map((state) => state >> 1))].some((common) => {
      const seen = new Set<number>();
      const stack = starts.filter((state) => state >> 1 !== common);
      while (stack.length) {
        const state = stack.pop()!;
        if (seen.has(state)) continue;
        seen.add(state);
        if (leaves(state)) return false;
        for (const following of blocks.next[state]!) {
          if (blocks.blockOf[following >> 1] === block && following >> 1 !== common) stack.push(following);
        }
      }
      return true;
    });
    lanes.set(block, lane);
    return lane;
  };
  const across = new Set<number>();
  stops.standing.forEach((under, index) => {
    if (under.some((state) => !isLane(blocks.blockOf[state >> 1]!))) across.add(stops.places[index]!);
  });
  return [...across].sort((a, b) => a - b);
}

export interface RailTrafficReport {
  readonly issues: readonly RailTrafficFinding[];
  /** Places where a train would run into its own side: rails by their centres in doubled tiles. */
  readonly selfCollisions: ReadonlyArray<{ readonly x2: number; readonly y2: number }>;
  /**
   * The smallest set of trains that can block itself for ever; `undefined` when there is none. With `exact: false`
   * the search stopped at its limit and the true number is this one or greater.
   */
  readonly deadlock?: {
    readonly trains: number;
    readonly exact: boolean;
    /** Where the trains stand: the rail behind the signal, by its tile. */
    readonly stops: ReadonlyArray<{ readonly tx: number; readonly ty: number }>;
  };
  /** `true` when `options.excludesDeadlock` said so: then nothing was searched and `deadlock` is missing. */
  readonly deadlockExcluded?: boolean;
  /** Number of situations in which a train stands inside. Zero: the area always clears by itself. */
  readonly stops: number;
  /** Signals at which a waiting train stands across the way of others: the rail behind the signal, by its tile. */
  readonly stopsAcross: ReadonlyArray<{ readonly tx: number; readonly ty: number }>;
  /**
   * What the surroundings have to provide: free track behind every exit up to the next signal, so that the longest train
   * clears the area. The analysis relies on it and cannot check it.
   */
  readonly exits: ReadonlyArray<{ readonly port: string; readonly freeTiles: number }>;
  readonly blocks: RailBlocks;
}

/**
 * Checks the signals of a junction or a network for trains up to a length. Fewer trains than `deadlock.trains` can never
 * block each other, whichever of the ways they take, as long as:
 * - the track behind the exits has the length given in `exits` and keeps clearing;
 * - trains keep the route with which they passed a chain signal. When a station disappears the game sends a train that is
 *   already inside another way, and it may then stop at a signal where the analysis expects no stop;
 * - no train stop stands inside the area.
 */
export function analyseRailTraffic(
  rails: readonly PlacedRail[], ports: readonly RailPort[], trainTiles: number, catalog: IGameDataCatalog,
  options: {
    /** Ways that must exist. The checks always cover every way that the track allows. */
    readonly routes?: ReadonlyArray<{ readonly from: string; readonly to: string }>;
    readonly kernel?: RailTrafficKernel;
    readonly nodeLimit?: number;
    /**
     * A proof from outside that the trains of this track cannot block each other (`proveNoDeadlock`). It gets the blocks and
     * the listed situations before the search and replaces only the search: all other checks always run.
     */
    readonly excludesDeadlock?: (blocks: RailBlocks, stops: RailStops) => boolean;
  } = {}
): RailTrafficReport {
  if (!(trainTiles > 0) || !Number.isFinite(trainTiles)) throw new Error(`Invalid train length: ${trainTiles}`);
  const blocks = buildRailBlocks(rails, catalog);
  const trainUnits = Math.ceil(trainTiles * RAIL_UNITS_PER_TILE);
  const { findings, reached, exits } = checkBorders(blocks, ports, trainUnits);
  const issues = [...findings];
  for (const { from, to } of options.routes ?? []) {
    const start = ports.find(({ id, role }) => id === from && role === 'in');
    const end = ports.find(({ id, role }) => id === to && role === 'out');
    if (!start || !end) issues.push({ code: 'UNKNOWN_PORT', from, to });
    else if (!findRailPath(blocks, start, end)) issues.push({ code: 'NO_PATH', from, to });
  }
  const stops = listRailStops(blocks, ports, trainUnits);
  // Without all ways every other check is incomplete as well, so then a proof does not count.
  const deadlockExcluded = (options.excludesDeadlock?.(blocks, stops) ?? false) && stops.complete;
  const tooMany = !deadlockExcluded && stops.places.length > MAX_STOPS;
  if (!stops.complete || tooMany) issues.push({ code: 'TOO_COMPLEX' });
  const collisions = new Set(stops.paths.flatMap((path) => findSelfCollisions(blocks, path, trainUnits).map(([, second]) => path[second]! >> 1)));
  const selfCollisions = [...collisions].sort((a, b) => a - b).map((index) => {
    const [front, back] = blocks.graph.nodes[index]!.ends;
    return { x2: (front.x2 + back.x2) / 2, y2: (front.y2 + back.y2) / 2 };
  });
  const tileOf = (state: number) => {
    const { tx, ty } = blocks.graph.nodes[state >> 1]!.rail;
    return { tx, ty };
  };
  const report = {
    issues, selfCollisions, stops: stops.places.length, stopsAcross: findStopsAcross(blocks, stops, reached).map(tileOf), exits, blocks,
    ...(deadlockExcluded && { deadlockExcluded })
  };
  if (!stops.places.length || tooMany || deadlockExcluded) return report;
  const answer = (options.kernel ?? railTrafficKernel).findDeadlock(stops.problem, Int32Array.of(options.nodeLimit ?? 2_000_000));
  if (answer[0] === 0) return report;
  return {
    ...report,
    deadlock: {
      trains: answer[1]!, exact: answer[0] === 1,
      stops: Array.from({ length: (answer.length - 3) / 2 }, (_, index) => tileOf(stops.places[answer[3 + 2 * index]!]!))
    }
  };
}
