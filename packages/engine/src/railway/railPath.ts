import type { RailBlocks } from './blocks.js';

/** Calls `reach` for every state that follows, with the cost of the step to it. */
type Steps = (state: number, reach: (following: number, cost: number) => void) => void;

/**
 * Cheapest ways from the start states, which carry their own cost. Deterministic: of equal costs the smaller state goes first
 * and the way that was found first stays. The search ends at the first state that `isEnd` accepts; `last` is that state.
 */
export function findCheapest(
  size: number, starts: readonly number[], startCost: (state: number) => number, steps: Steps, isEnd: (state: number) => boolean = () => false
): { readonly cost: Float64Array; readonly previous: Int32Array; readonly last: number | undefined } {
  const cost = new Float64Array(size).fill(Infinity);
  const previous = new Int32Array(size).fill(-1);
  // A binary heap by cost, then by state, in two arrays: a large field pushes millions of entries.
  const costs: number[] = [];
  const states: number[] = [];
  const push = (value: number, state: number) => {
    let at = costs.length;
    while (at > 0) {
      const up = (at - 1) >> 1;
      if (costs[up]! < value || (costs[up] === value && states[up]! <= state)) break;
      costs[at] = costs[up]!;
      states[at] = states[up]!;
      at = up;
    }
    costs[at] = value;
    states[at] = state;
  };
  let from = -1;
  let paid = 0;
  const reach = (following: number, step: number) => {
    const total = paid + step;
    if (total >= cost[following]!) return;
    cost[following] = total;
    previous[following] = from;
    push(total, following);
  };
  for (const state of starts) {
    cost[state] = startCost(state);
    push(cost[state]!, state);
  }
  while (costs.length) {
    paid = costs[0]!;
    from = states[0]!;
    const value = costs.pop()!;
    const moved = states.pop()!;
    const count = costs.length;
    if (count) {
      let at = 0;
      for (let child = 1; child < count; child = 2 * at + 1) {
        if (child + 1 < count && (costs[child + 1]! < costs[child]! || (costs[child + 1] === costs[child] && states[child + 1]! < states[child]!))) child++;
        if (value < costs[child]! || (value === costs[child] && moved <= states[child]!)) break;
        costs[at] = costs[child]!;
        states[at] = states[child]!;
        at = child;
      }
      costs[at] = value;
      states[at] = moved;
    }
    // A cheaper way to the state was found after this entry.
    if (paid > cost[from]!) continue;
    if (isEnd(from)) return { cost, previous, last: from };
    steps(from, reach);
  }
  return { cost, previous, last: undefined };
}

/** The way to a state, from its start on. */
export function traceBack(previous: Int32Array, last: number): number[] {
  const path: number[] = [];
  for (let at = last; at !== -1; at = previous[at]!) path.push(at);
  return path.reverse();
}

/**
 * Lengths of the shortest ways (`findRailPath`) from any start among the `ends` to all the others, with one search per start.
 * The result takes start states and gives the length to a state of `ends` in units, the rails at both ends included, or
 * `Infinity`. The search runs over the ends, points and joins only: most rails of a field have one way in and one way out.
 */
export function railDistances(blocks: RailBlocks, ends: Iterable<number>): (starts: readonly number[]) => (state: number) => number {
  const { next, lengthUnits } = blocks;
  const marked = new Set(ends);
  const incoming = new Int32Array(next.length);
  for (const list of next) for (const following of list) incoming[following]!++;
  const numbers = new Int32Array(next.length).fill(-1);
  const nodes: number[] = [];
  next.forEach((list, state) => {
    if (list.length === 1 && incoming[state] === 1 && !marked.has(state)) return;
    numbers[state] = nodes.length;
    nodes.push(state);
  });
  // A state in between has one way in, so the walk from a node cannot run into a ring without one.
  const edges = nodes.map((state) => next[state]!.map((following) => {
    let at = following;
    let units = lengthUnits[at >> 1]!;
    while (numbers[at] === -1) {
      at = next[at]![0]!;
      units += lengthUnits[at >> 1]!;
    }
    return { to: numbers[at]!, units };
  }));
  return (starts) => {
    const { cost } = findCheapest(nodes.length, starts.map((state) => numbers[state]!), (node) => lengthUnits[nodes[node]! >> 1]!,
      (node, reach) => { for (const { to, units } of edges[node]!) reach(to, units); });
    return (state) => cost[numbers[state]!]!;
  };
}
