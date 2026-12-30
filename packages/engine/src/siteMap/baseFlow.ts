/** A pipe of the flow problem: from a place to a place, or to and from the outside (`-1`). */
export interface FlowArc {
  readonly from: number;
  readonly to: number;
  /** Largest rate of the arc alone. */
  readonly limit: number;
  /** Arcs of one arm share its rate. */
  readonly group?: number;
}

/** A machine: takes along some arcs, gives along others, in fixed proportions. */
export interface FlowMachine {
  /** Arcs that end in the machine, with the rate at full speed. */
  readonly takes: ReadonlyArray<{ readonly arc: number; readonly ratePerSecond: number }>;
  readonly gives: ReadonlyArray<{ readonly arc: number; readonly ratePerSecond: number }>;
}

export interface FlowProblem {
  /** Places: one item on one belt lane, in one chest, in one machine. `belt` numbers places that share a capacity. */
  readonly places: ReadonlyArray<{ readonly belt?: number }>;
  readonly beltLimits: readonly number[];
  readonly groupLimits: readonly number[];
  readonly arcs: readonly FlowArc[];
  readonly machines: readonly FlowMachine[];
}

export interface FlowResult {
  readonly arcs: Float64Array;
  /** What the end of each arc asked of it: more than it brought where something is scarce. */
  readonly asked: Float64Array;
  /** What a place would pass on if everything after it worked at full speed. */
  readonly wants: Float64Array;
  /** Share of the full speed of each machine. */
  readonly work: Float64Array;
  readonly isSettled: boolean;
}

const MAX_ROUNDS = 300;
const EPSILON = 1e-6;

/** Shares an amount evenly; nobody gets more than their limit, and what they leave goes to the others. */
export function shareEvenly(amount: number, limits: readonly number[]): number[] {
  const order = limits.map((_, i) => i).sort((a, b) => limits[a]! - limits[b]! || a - b);
  const shares = new Array<number>(limits.length).fill(0);
  let left = amount;
  order.forEach((index, position) => {
    const share = Math.min(limits[index]!, left / (order.length - position));
    shares[index] = share;
    left -= share;
  });
  return shares;
}

/**
 * Long-run rates of a base. Wishes go against the flow and materials along it, round after round, until nothing changes: a
 * belt backs up behind machines that are satisfied, a splitter gives what one side leaves to the other, and a machine works
 * as fast as its scarcest input allows. An estimate, not a tick simulation.
 */
export function settleFlows({ places, beltLimits, groupLimits, arcs, machines }: FlowProblem): FlowResult {
  const count = places.length;
  const total = count + machines.length;
  const inOf: number[][] = Array.from({ length: total }, () => []);
  const outOf: number[][] = Array.from({ length: total }, () => []);
  const heads = arcs.map(({ to }) => to);
  const tails = arcs.map(({ from }) => from);
  machines.forEach(({ takes, gives }, index) => {
    for (const { arc } of takes) heads[arc] = count + index;
    for (const { arc } of gives) tails[arc] = count + index;
  });
  arcs.forEach((_, index) => {
    if (tails[index]! >= 0) outOf[tails[index]!]!.push(index);
    if (heads[index]! >= 0) inOf[heads[index]!]!.push(index);
  });
  const order = flowOrder(total, inOf, outOf, heads);

  const flow = new Float64Array(arcs.length);
  const want = Float64Array.from(arcs, ({ limit }) => limit);
  /** Wishes before an arm divides its rate among them. */
  const wished = Float64Array.from(want);
  const offer = Float64Array.from(arcs, ({ limit }) => limit);
  const wants = new Float64Array(count);
  const work = new Float64Array(machines.length);
  const onBelt: number[][] = beltLimits.map(() => []);
  places.forEach(({ belt }, index) => belt !== undefined && onBelt[belt]!.push(index));
  const members: number[][] = groupLimits.map(() => []);
  arcs.forEach(({ group }, index) => group !== undefined && members[group]!.push(index));
  const placeLimit = places.map(({ belt }) => (belt === undefined ? Infinity : beltLimits[belt]!));
  const sum = (list: readonly number[], of: Float64Array) => list.reduce((all, arc) => all + of[arc]!, 0);

  const pullPlace = (place: number) => {
    const belt = places[place]!.belt;
    wants[place] = Math.min(sum(outOf[place]!, want), placeLimit[place]!);
    let wish = wants[place]!;
    if (belt !== undefined && onBelt[belt]!.length > 1) {
      const all = onBelt[belt]!.reduce((amount, other) => amount + wants[other]!, 0);
      if (all > beltLimits[belt]!) wish *= beltLimits[belt]! / all;
    }
    const list = inOf[place]!;
    const shares = shareEvenly(wish, list.map((arc) => offer[arc]!));
    // What nobody offers is still asked for: the need has to reach those who make the item.
    const missing = Math.max(0, wish - shares.reduce((all, share) => all + share, 0)) / (list.length || 1);
    list.forEach((arc, index) => want[arc] = wished[arc] = Math.min(shares[index]! + missing, arcs[arc]!.limit));
    for (const arc of list) {
      const { group } = arcs[arc]!;
      if (group === undefined) continue;
      const all = sum(members[group]!, wished);
      if (all > groupLimits[group]!) want[arc] = wished[arc]! * groupLimits[group]! / all;
    }
  };
  const pullMachine = (index: number) => {
    const { takes, gives } = machines[index]!;
    const asked = gives.length ? Math.max(...gives.map(({ arc, ratePerSecond }) => (ratePerSecond ? want[arc]! / ratePerSecond : 0))) : 1;
    const can = takes.map(({ arc, ratePerSecond }) => (ratePerSecond ? Math.min(1, offer[arc]! / ratePerSecond) : 1));
    takes.forEach(({ arc, ratePerSecond }, at) => {
      want[arc] = ratePerSecond * Math.min(1, asked, ...can.filter((_, other) => other !== at));
    });
  };
  /** An arc that did not bring what was asked offers no more than a little over what it brought. */
  const setOffer = (arc: number, amount: number) => {
    const isShort = flow[arc]! < want[arc]! - EPSILON;
    offer[arc] = Math.min(arcs[arc]!.limit, isShort ? Math.min(amount, flow[arc]! * 1.05 + 1e-3) : Math.max(amount, flow[arc]!));
  };
  const pushPlace = (place: number) => {
    const have = sum(inOf[place]!, flow);
    const could = Math.min(placeLimit[place]!, sum(inOf[place]!, offer));
    const list = outOf[place]!;
    const shares = shareEvenly(have, list.map((arc) => want[arc]!));
    const given = shares.reduce((all, share) => all + share, 0);
    list.forEach((arc, index) => {
      flow[arc] = shares[index]!;
      setOffer(arc, could - given + shares[index]!);
    });
  };
  const pushMachine = (index: number) => {
    const { takes, gives } = machines[index]!;
    const ratio = (of: Float64Array) => Math.min(1, ...takes.map(({ arc, ratePerSecond }) => (ratePerSecond ? of[arc]! / ratePerSecond : 1)));
    const asked = gives.length ? Math.max(...gives.map(({ arc, ratePerSecond }) => (ratePerSecond ? want[arc]! / ratePerSecond : 0))) : 1;
    work[index] = Math.min(ratio(flow), asked);
    const could = ratio(offer);
    for (const { arc, ratePerSecond } of gives) {
      flow[arc] = Math.min(want[arc]!, work[index]! * ratePerSecond);
      setOffer(arc, could * ratePerSecond);
    }
  };

  let calm = 0;
  const before = new Float64Array(arcs.length);
  for (let round = 0; round < MAX_ROUNDS && calm < 3; round++) {
    before.set(flow);
    for (let at = order.length - 1; at >= 0; at--) {
      const node = order[at]!;
      if (node < count) pullPlace(node);
      else pullMachine(node - count);
    }
    arcs.forEach(({ limit }, arc) => {
      if (tails[arc]! < 0) flow[arc] = Math.min(limit, want[arc]!);
    });
    for (const node of order) {
      if (node < count) pushPlace(node);
      else pushMachine(node - count);
    }
    let change = 0;
    for (let arc = 0; arc < flow.length; arc++) change = Math.max(change, Math.abs(flow[arc]! - before[arc]!) / Math.max(1, flow[arc]!));
    calm = change < 1e-3 ? calm + 1 : 0;
  }
  return { arcs: flow, asked: want, wants, work, isSettled: calm >= 3 };
}

/** From the beginnings to the ends; loops are entered at their first member. */
function flowOrder(total: number, inOf: readonly number[][], outOf: readonly number[][], heads: readonly number[]): number[] {
  const seen = new Uint8Array(total);
  const done: number[] = [];
  const begin = Array.from({ length: total }, (_, node) => node);
  for (const start of [...begin.filter((node) => !inOf[node]!.length), ...begin]) {
    if (seen[start]) continue;
    seen[start] = 1;
    const stack = [{ node: start, next: 0 }];
    while (stack.length) {
      const top = stack.at(-1)!;
      const arc = outOf[top.node]![top.next++];
      if (arc === undefined) {
        done.push(top.node);
        stack.pop();
      } else if (heads[arc]! >= 0 && !seen[heads[arc]!]) {
        seen[heads[arc]!] = 1;
        stack.push({ node: heads[arc]!, next: 0 });
      }
    }
  }
  return done.reverse();
}
