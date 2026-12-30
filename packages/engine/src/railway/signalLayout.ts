import type { IGameDataCatalog } from '@fbs/ir';
import type { RailBlocks } from './blocks.js';
import { getRailSignalSlots, type WorldSignalSlot } from './geometry.js';
import type { SignalSlot } from './signalSlots.js';
import type { RailTrafficKernel } from './trafficKernel.js';
import {
  RAIL_PROBLEM_HEADER, RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, type RailTrafficProblemOptions
} from './trafficProblem.js';

/**
 * Flat form of "which places get a signal": track, places and routes are fixed, only the choice changes. Turning a
 * choice into a traffic problem then costs a union-find pass, not a new rail graph.
 *
 * ```
 * header  magic, version, rails, joints, overlaps, places, routes, entries, exits, trainUnits, exitBlockUnits, sets
 * rails   length of every rail in 1/256 tile
 * joints  a, b, count, places that split the joint
 * overlaps a, b
 * places  tile group: places of one group exclude each other, start (1 — the search begins with it: border places)
 * routes  entry, exit, weight x sets, steps, then steps x (rail, count, places that guard the way into the rail),
 *         count, places at the exit
 * ```
 */
export const RAIL_LAYOUT_MAGIC = 0x52414c32;
export const RAIL_LAYOUT_VERSION = 2;
export const RAIL_LAYOUT_HEADER = 12;

export interface RailLayoutRoute {
  readonly entry: number;
  readonly exit: number;
  /** One integer weight per traffic set. */
  readonly weights: readonly number[];
  readonly path: readonly number[];
}

export function buildRailLayout(
  track: RailBlocks, places: readonly SignalSlot[], routes: readonly RailLayoutRoute[],
  counts: { readonly entries: number; readonly exits: number }, options: RailTrafficProblemOptions,
  catalog: IGameDataCatalog
): Int32Array {
  const placeAt = new Map<string, number>();
  places.forEach(({ tx, ty, direction }, index) => placeAt.set(`${tx},${ty},${direction}`, index));
  const leaving: number[][] = [];
  const entering: number[][] = [];
  track.graph.nodes.forEach((node, rail) => ([0, 1] as const).forEach((endIndex) => {
    const slots = getRailSignalSlots(node.rail, endIndex, catalog);
    const find = (list: readonly WorldSignalSlot[]) => list.flatMap(({ tx, ty, direction }) => {
      const index = placeAt.get(`${tx},${ty},${direction}`);
      return index === undefined ? [] : [index];
    });
    leaving[2 * rail + endIndex] = find(slots.leaving);
    entering[2 * rail + endIndex] = find(slots.entering);
  }));
  const unique = (list: readonly number[]) => [...new Set(list)].sort((a, b) => a - b);
  const joints: number[] = [];
  let jointCount = 0;
  const indexOf = new Map(track.graph.nodes.map((node, index) => [node.rail.id, index]));
  for (const edge of track.graph.edges) {
    const a = 2 * indexOf.get(edge.fromId)! + edge.fromEnd;
    const b = 2 * indexOf.get(edge.toId)! + edge.toEnd;
    const cutters = unique([...leaving[a]!, ...leaving[b]!, ...entering[a]!, ...entering[b]!]);
    joints.push(a >> 1, b >> 1, cutters.length, ...cutters);
    jointCount++;
  }
  const overlaps: number[] = [];
  track.overlaps.forEach((list, rail) => list.forEach((other) => {
    if (other > rail) overlaps.push(rail, other);
  }));
  const groups = new Map<string, number>();
  const placeWords = places.flatMap(({ tx, ty, role }) => {
    const key = `${tx},${ty}`;
    if (!groups.has(key)) groups.set(key, groups.size);
    return [groups.get(key)!, role === 'inner' ? 0 : 1];
  });
  const routeWords = routes.flatMap(({ entry, exit, weights, path }) => [
    entry, exit, ...weights, path.length,
    ...path.flatMap((state, at) => {
      const guards = unique([...(at > 0 ? leaving[path[at - 1]!]! : []), ...entering[state ^ 1]!]);
      return [state >> 1, guards.length, ...guards];
    }),
    ...(() => {
      const guards = unique(leaving[path[path.length - 1]!]!);
      return [guards.length, ...guards];
    })()
  ]);
  return Int32Array.from([
    RAIL_LAYOUT_MAGIC, RAIL_LAYOUT_VERSION, track.graph.nodes.length, jointCount, overlaps.length / 2, places.length,
    routes.length, counts.entries, counts.exits, options.trainUnits, options.exitBlockUnits, routes[0]?.weights.length ?? 0,
    ...track.lengthUnits, ...joints, ...overlaps, ...placeWords, ...routeWords
  ]);
}

interface LayoutRoute {
  entry: number;
  exit: number;
  weights: number[];
  rails: number[];
  guards: number[][];
}

interface Layout {
  lengths: Int32Array;
  joints: Array<{ a: number; b: number; cutters: number[] }>;
  overlaps: Int32Array;
  group: number[];
  start: boolean[];
  routes: LayoutRoute[];
  entries: number;
  exits: number;
  trainUnits: number;
  exitBlockUnits: number;
  sets: number;
}

function readLayout(words: Int32Array): Layout {
  if (words[0] !== RAIL_LAYOUT_MAGIC || words[1] !== RAIL_LAYOUT_VERSION) throw new Error('Not a rail layout');
  const [, , rails, jointCount, overlapCount, placeCount, routeCount, entries, exits, trainUnits, exitBlockUnits, sets] =
    words as unknown as number[];
  let at = RAIL_LAYOUT_HEADER;
  const take = () => words[at++]!;
  const list = (count: number) => Array.from({ length: count }, take);
  const lengths = words.slice(at, at + rails!);
  at += rails!;
  const joints = Array.from({ length: jointCount! }, () => ({ a: take(), b: take(), cutters: list(take()) }));
  const overlaps = words.slice(at, at + 2 * overlapCount!);
  at += 2 * overlapCount!;
  const group: number[] = [];
  const start: boolean[] = [];
  for (let p = 0; p < placeCount!; p++) {
    group.push(take());
    start.push(take() === 1);
  }
  const routes = Array.from({ length: routeCount! }, () => {
    const route: LayoutRoute = { entry: take(), exit: take(), weights: list(sets!), rails: [], guards: [] };
    for (let steps = take(); steps > 0; steps--) {
      route.rails.push(take());
      route.guards.push(list(take()));
    }
    route.guards.push(list(take()));
    return route;
  });
  return {
    lengths, joints, overlaps, group, start, routes, entries: entries!, exits: exits!,
    trainUnits: trainUnits!, exitBlockUnits: exitBlockUnits!, sets: sets!
  };
}

/** Traffic problem of a choice for one traffic set, or `undefined` when it leaves a route without
 * protection. The last signal of a route is a rail signal, all others are chain signals, so no train can stop inside. */
function layoutProblem(layout: Layout, chosen: Uint8Array, set: number): Int32Array | undefined {
  const { lengths, joints, overlaps, routes } = layout;
  const parent = new Int32Array(lengths.length).map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  const join = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  for (const { a, b, cutters } of joints) if (!cutters.some((place) => chosen[place])) join(a, b);
  for (let i = 0; i < overlaps.length; i += 2) join(overlaps[i]!, overlaps[i + 1]!);
  const number = new Int32Array(lengths.length).fill(-1);
  let blocks = 0;
  for (let rail = 0; rail < lengths.length; rail++) {
    const root = find(rail);
    if (number[root] === -1) number[root] = blocks++;
    number[rail] = number[root]!;
  }
  const onRoute = routes.map(({ rails, guards }) => {
    const signals: Array<[distance: number, place: number]> = [];
    let distance = 0;
    guards.forEach((places, at) => {
      const place = places.find((index) => chosen[index]);
      if (place !== undefined) signals.push([distance, place]);
      if (at < rails.length) distance += lengths[rails[at]!]!;
    });
    return signals;
  });
  const chain = new Uint8Array(chosen.length);
  for (const signals of onRoute) for (let at = 0; at + 1 < signals.length; at++) chain[signals[at]![1]] = 1;
  const owner = new Int32Array(blocks);
  const bodies: number[][] = [];
  for (let r = 0; r < routes.length; r++) {
    const { entry, exit, weights, rails } = routes[r]!;
    const signals = onRoute[r]!;
    if (!signals.length || chain[signals[signals.length - 1]![1]]) return undefined;
    const origin = signals[0]![0];
    const length = signals[signals.length - 1]![0] - origin;
    const visits: number[] = [];
    let distance = -origin;
    for (const rail of rails) {
      const block = number[rail]!;
      const end = distance + lengths[rail]!;
      const code = end <= 0 ? 2 + entry : distance >= length ? 2 + layout.entries + exit : 1;
      if (owner[block] !== 0 && owner[block] !== code) return undefined;
      owner[block] = code;
      if (code === 1) {
        if (visits.length && visits[visits.length - 3] === block) visits[visits.length - 1] = end;
        else visits.push(block, distance, end);
      }
      distance = end;
    }
    bodies.push([
      entry, exit, weights[set]!, length, visits.length / 3, signals.length, origin, distance - length,
      ...visits, ...signals.flatMap(([at, place]) => [at - origin, chain[place]!])
    ]);
  }
  let offset = RAIL_PROBLEM_HEADER + routes.length;
  const offsets = bodies.map((body) => {
    const start = offset;
    offset += body.length;
    return start;
  });
  return Int32Array.from([
    RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, blocks, layout.entries, layout.exits, routes.length,
    layout.trainUnits, layout.exitBlockUnits, ...offsets, ...bodies.flat()
  ]);
}

/** The same as `layoutProblem` for a layout in words. `chosen` has one byte per place. */
export function railLayoutProblem(layout: Int32Array, chosen: Uint8Array, set: number): Int32Array | undefined {
  return layoutProblem(readLayout(layout), chosen, set);
}

/**
 * Chooses the signals by the flow model. Parameters of the search: `[seed, starts, first start, price of a
 * signal, evaluation limit]` followed by the parameters of `simulateFlow`. The value of a choice is the number of
 * departures over all sets minus the price of every signal.
 *
 * A block splits only when every way into it has a signal, so a search that adds signals one by one to a bare junction
 * stops at once. Each start takes a dense random choice and thins it out: best single addition, removal or swap until
 * nothing helps. The limit does not stop the step that resolves shared tiles. Answer: `[departures, evaluations, limit reached, departures x sets, chosen x places]`.
 */
export function searchRailSignals(words: Int32Array, params: Int32Array, kernel: RailTrafficKernel): Int32Array {
  const layout = readLayout(words);
  const [seed, starts, firstStart, price, limit] = params as unknown as number[];
  const flowParams = params.subarray(5);
  const placeCount = layout.group.length;
  const free = layout.group.map((_, place) => place);
  const cache = new Map<string, number[]>();
  let evaluations = 0;
  const evaluate = (chosen: Uint8Array): number[] => {
    const key = String.fromCharCode(...chosen);
    const known = cache.get(key);
    if (known) return known;
    evaluations++;
    const flows: number[] = [];
    for (let set = 0; set < layout.sets; set++) {
      const problem = layoutProblem(layout, chosen, set);
      const answer = problem && kernel.simulateFlow(problem, flowParams);
      let departed = 0;
      if (answer && answer[0] === 0) for (let r = 0; r < layout.routes.length; r++) departed += answer[2 + r]!;
      flows.push(departed);
    }
    cache.set(key, flows);
    return flows;
  };
  const sum = (list: readonly number[]) => list.reduce((total, value) => total + value, 0);
  const valueOf = (chosen: Uint8Array) => sum(evaluate(chosen)) - price! * free.reduce((count, place) => count + chosen[place]!, 0);
  const clashes = (chosen: Uint8Array, place: number) =>
    free.some((other) => other !== place && chosen[other] && layout.group[other] === layout.group[place]);

  let best: { chosen: Uint8Array; value: number } | undefined;
  let stopped = false;
  for (let start = firstStart!; start < firstStart! + starts! && !stopped; start++) {
    let random = (Math.imul(seed!, 69069) + Math.imul(start, 362437)) & 0x7fffffff;
    const below = (count: number) => {
      random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
      return (random >>> 8) % count;
    };
    let chosen: Uint8Array = new Uint8Array(placeCount);
    layout.start.forEach((taken, place) => {
      if (taken) chosen[place] = 1;
    });
    const order = [...free];
    if (start > 0) {
      for (let at = order.length - 1; at > 0; at--) {
        const other = below(at + 1);
        [order[at], order[other]] = [order[other]!, order[at]!];
      }
      order.length = Math.ceil(order.length * (5 + below(3)) / 8);
    }
    for (const place of order) chosen[place] = 1;
    // Places that share a tile exclude each other. Drop them one by one, each time the one whose loss costs least.
    for (;;) {
      let next: Uint8Array | undefined;
      let nextValue = 0;
      for (const place of free) {
        if (!chosen[place] || !clashes(chosen, place)) continue;
        const candidate = chosen.slice();
        candidate[place] = 0;
        const candidateValue = valueOf(candidate);
        if (!next || candidateValue > nextValue) {
          next = candidate;
          nextValue = candidateValue;
        }
      }
      if (!next) break;
      chosen = next;
    }
    let value = valueOf(chosen);
    for (let improved = true; improved && !stopped;) {
      improved = false;
      let next: Uint8Array | undefined;
      let nextValue = value;
      const consider = (candidate: Uint8Array) => {
        if (evaluations >= limit!) {
          stopped = true;
          return;
        }
        const candidateValue = valueOf(candidate);
        if (candidateValue > nextValue) {
          next = candidate;
          nextValue = candidateValue;
        }
      };
      for (const place of free) {
        const candidate = chosen.slice();
        candidate[place] = chosen[place] ? 0 : 1;
        if (chosen[place] || !clashes(chosen, place)) consider(candidate);
      }
      if (!next) {
        for (const out of free) {
          if (!chosen[out]) continue;
          const rest = chosen.slice();
          rest[out] = 0;
          for (const place of free) {
            if (chosen[place] || clashes(rest, place)) continue;
            const candidate = rest.slice();
            candidate[place] = 1;
            consider(candidate);
          }
        }
      }
      if (next) {
        chosen = next;
        value = nextValue;
        improved = true;
      }
    }
    if (!best || value > best.value) best = { chosen, value };
  }
  const flows = evaluate(best!.chosen);
  return Int32Array.from([sum(flows), evaluations, stopped ? 1 : 0, ...flows, ...best!.chosen]);
}
