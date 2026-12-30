import { findRailPath, type RailBlocks, type RailJointSignal, type RailPort } from './blocks.js';

/**
 * Flat form of a junction or of a whole network for the traffic analysis: one `Int32Array` in, one out, so
 * that the same problem can go to the TypeScript code or to a Rust/WASM kernel without any conversion
 * (`docs/architecture.md`). Distances are in 1/256 tile.
 *
 * ```
 * header  magic, version, blocks, entries, exits, routes, trainUnits, exitBlockUnits
 * offsets one word per route: index of its body
 * body    entry, exit, weight, length, visits, signals, approach, tail,
 *         visits x (block, enter, leave), signals x (distance, 0 rail | 1 chain)
 * ```
 * Distances count from the first signal of the route; `length` is the distance of the last one. The track before the first
 * signal (`approach`) belongs to the block where the next train waits, the track behind the last signal (`tail`) to the block
 * behind the exit. Nothing else may use these two, so only the blocks in between are visits.
 */
export const RAIL_PROBLEM_MAGIC = 0x52414c31;
export const RAIL_PROBLEM_VERSION = 2;
export const RAIL_PROBLEM_HEADER = 8;
export const RAIL_ROUTE_HEADER = 8;

export interface RailRouteRequest {
  readonly from: string;
  readonly to: string;
  /** Integer share of the trains of this entry. `0` keeps the route in the checks and out of the flow. */
  readonly weight: number;
  /** Directed states of a chosen way. By default the shortest one. */
  readonly path?: readonly number[];
}

export interface RailTrafficProblem {
  readonly words: Int32Array;
  readonly entries: readonly string[];
  readonly exits: readonly string[];
  readonly routes: readonly RailRouteRequest[];
  /** Directed states of every route (see `RailBlocks`). */
  readonly paths: readonly (readonly number[])[];
}

export interface RailTrafficIssue {
  /**
   * `NO_SIGNAL`: nothing guards the route. `EXIT_CHAIN`: the last signal is a chain signal. `SHARED_APPROACH`,
   * `SHARED_EXIT`: other trains cross the track before the first or behind the last signal.
   */
  readonly code: 'NO_PATH' | 'NO_SIGNAL' | 'EXIT_CHAIN' | 'SHARED_APPROACH' | 'SHARED_EXIT';
  readonly route: RailRouteRequest;
}

export interface RailTrafficProblemOptions {
  readonly trainUnits: number;
  /** Free track behind an exit signal up to the next signal. At least one train length. */
  readonly exitBlockUnits: number;
}

/** Signals along a path with their distance from the entry. */
export function listPathSignals(
  blocks: RailBlocks, path: readonly number[]
): Array<RailJointSignal & { distance: number }> {
  const found: Array<RailJointSignal & { distance: number }> = [];
  let distance = 0;
  const add = (item: RailJointSignal | undefined) => {
    if (item) found.push({ ...item, distance });
  };
  add(blocks.signalAtEntry(path[0]!));
  path.forEach((state, at) => {
    distance += blocks.lengthUnits[state >> 1]!;
    const following = path[at + 1];
    add(following === undefined ? blocks.signalAtOpenEnd(state) : blocks.signalBetween(state, following));
  });
  return found;
}

/**
 * Places where a train of the given length would run into its own side on the way (a loop shorter than the
 * train). Returns pairs of positions in the path.
 */
export function findSelfCollisions(
  blocks: RailBlocks, path: readonly number[], trainUnits: number
): Array<readonly [number, number]> {
  const starts: number[] = [];
  let distance = 0;
  for (const state of path) {
    starts.push(distance);
    distance += blocks.lengthUnits[state >> 1]!;
  }
  const hits: Array<readonly [number, number]> = [];
  for (let first = 0; first < path.length; first++) {
    const rail = path[first]! >> 1;
    const end = starts[first]! + blocks.lengthUnits[rail]!;
    for (let second = first + 2; second < path.length && starts[second]! - end < trainUnits; second++) {
      const other = path[second]! >> 1;
      if (other === rail || blocks.overlaps[rail]!.includes(other)) hits.push([first, second]);
    }
  }
  return hits;
}

export function buildRailTrafficProblem(
  blocks: RailBlocks,
  ports: readonly RailPort[],
  routes: readonly RailRouteRequest[],
  options: RailTrafficProblemOptions
): { problem?: RailTrafficProblem; issues: RailTrafficIssue[]; paths: ReadonlyArray<readonly number[]> } {
  const byId = new Map(ports.map((port) => [port.id, port]));
  const entries = ports.filter(({ role }) => role === 'in').map(({ id }) => id);
  const exits = ports.filter(({ role }) => role === 'out').map(({ id }) => id);
  const issues: RailTrafficIssue[] = [];
  const paths: Array<readonly number[]> = [];
  const bodies: number[][] = [];
  // Who uses a block: 0 — nobody yet, 1 — the junction, then the approaches and the exits.
  const owner = new Int32Array(blocks.blockCount);
  const owners: Array<{ route: RailRouteRequest; block: number; code: number }> = [];
  for (const route of routes) {
    const from = byId.get(route.from);
    const to = byId.get(route.to);
    if (from?.role !== 'in' || to?.role !== 'out') throw new Error(`Unknown route ${route.from} -> ${route.to}`);
    const path = route.path ?? findRailPath(blocks, from, to);
    if (!path) {
      issues.push({ code: 'NO_PATH', route });
      continue;
    }
    const signals = listPathSignals(blocks, path);
    const first = signals[0];
    const last = signals[signals.length - 1];
    if (!first || !last) {
      issues.push({ code: 'NO_SIGNAL', route });
      continue;
    }
    if (last.kind === 'chain') issues.push({ code: 'EXIT_CHAIN', route });
    const visits: number[][] = [];
    let distance = -first.distance;
    const length = last.distance - first.distance;
    for (const state of path) {
      const block = blocks.blockOf[state >> 1]!;
      const end = distance + blocks.lengthUnits[state >> 1]!;
      const code = end <= 0 ? 2 + entries.indexOf(route.from) : distance >= length ? 2 + entries.length + exits.indexOf(route.to) : 1;
      owners.push({ route, block, code });
      if (code === 1) {
        const previous = visits[visits.length - 1];
        if (previous && previous[0] === block) previous[2] = end;
        else visits.push([block, distance, end]);
      }
      distance = end;
    }
    paths.push(path);
    bodies.push([
      entries.indexOf(route.from), exits.indexOf(route.to), route.weight, length, visits.length, signals.length,
      first.distance, distance - length, ...visits.flat(),
      ...signals.flatMap((item) => [item.distance - first.distance, item.kind === 'chain' ? 1 : 0])
    ]);
  }
  for (const { block, code } of owners) owner[block] = owner[block] === 0 || owner[block] === code ? code : -1;
  const reported = new Set<string>();
  for (const { route, block, code } of owners) {
    if (owner[block] !== -1 || code === 1) continue;
    const issue = { code: code < 2 + entries.length ? 'SHARED_APPROACH' : 'SHARED_EXIT', route } as const;
    const key = `${issue.code}:${route.from}:${route.to}`;
    if (!reported.has(key)) issues.push(issue);
    reported.add(key);
  }
  if (issues.length) return { issues, paths };
  const words = [
    RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, blocks.blockCount, entries.length, exits.length, routes.length,
    options.trainUnits, options.exitBlockUnits
  ];
  let offset = RAIL_PROBLEM_HEADER + routes.length;
  for (const body of bodies) {
    words.push(offset);
    offset += body.length;
  }
  for (const body of bodies) for (const word of body) words.push(word);
  return { problem: { words: Int32Array.from(words), entries, exits, routes: [...routes], paths }, issues, paths };
}
