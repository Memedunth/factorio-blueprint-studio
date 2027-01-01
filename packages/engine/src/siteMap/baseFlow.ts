/** A pipe of the flow problem: from a place to a place, or to and from the outside (`-1`). */
export interface FlowArc {
  readonly from: number;
  readonly to: number;
  /** Largest rate of the arc alone. */
  readonly limit: number;
  /** Arcs of one arm share its rate. */
  readonly group?: number;
  /** Priority sides of splitters: the place at its start fills this arc first, and the place at its end takes from it first. */
  readonly fillsFirst?: boolean;
  readonly drawsFirst?: boolean;
}

/** A machine: takes along some arcs, gives along others, in fixed proportions. */
export interface FlowMachine {
  /**
   * Arcs that end in the machine, with the rate at full speed. `isLoop`: the recipe takes and gives this item (Kovarex), or burns it;
   * among the gives only where it takes more than it gives, so that what comes back always has room.
   */
  readonly takes: ReadonlyArray<{ readonly arc: number; readonly ratePerSecond: number; readonly isLoop?: boolean }>;
  readonly gives: ReadonlyArray<{ readonly arc: number; readonly ratePerSecond: number; readonly isLoop?: boolean }>;
  /** It works up what is left over: its work says nothing about how well the base runs. */
  readonly isDisposal?: boolean;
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
  /** Share of the full speed of each machine. */
  readonly work: Float64Array;
  readonly isSettled: boolean;
}

const MAX_ROUNDS = 250;
/** With output priorities the rounds either settle soon or swing for ever. */
const PRIORITY_ROUNDS = 150;
/** Unless there is a loop: Kovarex that also feeds other machines grows by a little each round. */
const LOOP_ROUNDS = 1000;
/** Rounds that swing for ever mostly settle when wishes and offers go only this part of the way to their new values. */
const SLOW_STEP = 0.5;
const SLOW_ROUNDS = 500;
/** A loop never starts empty: in the first rounds its machines work as if the player had put the first portion in. */
const START_ROUNDS = 20;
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
 * Shares a capacity that several items use together, in proportion to what each of them offers: a recycler gives its products
 * in fixed proportions, so shares by wish alone would stop it at the rarest one. Nobody gets more than their wish.
 */
function shareByOffer(amount: number, wishes: readonly number[], offers: readonly number[]): number[] {
  const weights = offers.map((offer) => Math.max(offer, EPSILON));
  const order = wishes.map((_, i) => i).sort((a, b) => wishes[a]! / weights[a]! - wishes[b]! / weights[b]! || a - b);
  const shares = new Array<number>(wishes.length).fill(0);
  let left = amount;
  let weight = weights.reduce((all, own) => all + own, 0);
  for (const index of order) {
    const share = Math.min(wishes[index]!, left * weights[index]! / weight);
    shares[index] = share;
    left -= share;
    weight -= weights[index]!;
  }
  return shares;
}

/** The same, but those marked `first` are served before the others. */
function shareInTurn(amount: number, limits: readonly number[], first: readonly boolean[]): number[] {
  if (!first.includes(true)) return shareEvenly(amount, limits);
  const shares = shareEvenly(amount, limits.map((limit, index) => (first[index] ? limit : 0)));
  const left = amount - shares.reduce((all, share) => all + share, 0);
  const rest = shareEvenly(left, limits.map((limit, index) => (first[index] ? 0 : limit)));
  return shares.map((share, index) => share + rest[index]!);
}

/**
 * Long-run rates of a base. Wishes go against the flow and materials along it, round after round, until nothing changes: a
 * belt backs up behind machines that are satisfied, a splitter gives what one side leaves to the other, and a machine works
 * as fast as its scarcest input allows. A machine with several products stops when one of them has nowhere to go, so a
 * refinery makes no more heavy oil than is cracked. An estimate, not a tick simulation.
 *
 * Where there is too little for both outputs of a splitter, its priority side is served first if the rates then settle;
 * otherwise the outputs share evenly, as without a priority. Rounds that swing are tried again in smaller steps. They can
 * then rest too low, where two machines wait for each other, which a real base does not do: the busier result counts. How
 * much is thrown away does not make a base busy.
 */
export function settleFlows(problem: FlowProblem): FlowResult {
  const hasPriority = problem.arcs.some(({ fillsFirst }) => fillsFirst);
  const ranked = hasPriority && settleRounds(problem, true, hasLoop(problem.machines) ? LOOP_ROUNDS : PRIORITY_ROUNDS);
  if (ranked && ranked.isSettled) return ranked;
  const quick = settleRounds(problem, false, MAX_ROUNDS);
  const even = quick.isSettled ? quick : settleRounds(problem, false, SLOW_ROUNDS, SLOW_STEP);
  if (!hasPriority) return even;
  const slow = settleRounds(problem, true, SLOW_ROUNDS, SLOW_STEP);
  const busy = ({ work }: FlowResult) => work.reduce((all, share, index) => all + (problem.machines[index]!.isDisposal ? 0 : share), 0);
  return slow.isSettled && (!even.isSettled || busy(slow) >= busy(even)) ? slow : even;
}

const hasLoop = (machines: FlowProblem['machines']) => machines.some(({ takes }) => takes.some(({ isLoop }) => isLoop));

function settleRounds({ places, beltLimits, groupLimits, arcs, machines }: FlowProblem, usesPriority: boolean, rounds: number, step = 1): FlowResult {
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
  const drawsFirst = inOf.map((list) => list.map((arc) => arcs[arc]!.drawsFirst === true));
  const fillsFirst = outOf.map((list) => list.map((arc) => usesPriority && arcs[arc]!.fillsFirst === true));
  const order = flowOrder(total, inOf, outOf, heads);

  const flow = new Float64Array(arcs.length);
  const want = Float64Array.from(arcs, ({ limit }) => limit);
  /** Wishes before an arm divides its rate among them. */
  const wished = Float64Array.from(want);
  const offer = Float64Array.from(arcs, ({ limit }) => limit);
  /** Arcs of the machines with several products, without what goes back into the same recipe. */
  const isJoint = new Uint8Array(arcs.length);
  for (const { gives } of machines) if (gives.length > 1) for (const { arc, isLoop } of gives) if (!isLoop) isJoint[arc] = 1;
  const isBreeding = hasLoop(machines);
  let isStarting = isBreeding;
  /** What a place would pass on if everything after it worked at full speed. */
  const wants = new Float64Array(count);
  const work = new Float64Array(machines.length);
  const onBelt: number[][] = beltLimits.map(() => []);
  places.forEach(({ belt }, index) => belt !== undefined && onBelt[belt]!.push(index));
  const members: number[][] = groupLimits.map(() => []);
  arcs.forEach(({ group }, index) => group !== undefined && members[group]!.push(index));
  const placeLimit = places.map(({ belt }) => (belt === undefined ? Infinity : beltLimits[belt]!));
  const sum = (list: readonly number[], of: Float64Array) => list.reduce((all, arc) => all + of[arc]!, 0);

  const isShort = (arc: number) => flow[arc]! < want[arc]! - EPSILON;
  const pullPlace = (place: number) => {
    const belt = places[place]!.belt;
    wants[place] = Math.min(sum(outOf[place]!, want), placeLimit[place]!);
    let wish = wants[place]!;
    if (belt !== undefined && onBelt[belt]!.length > 1) {
      const sharing = onBelt[belt]!;
      if (sharing.reduce((amount, other) => amount + wants[other]!, 0) > beltLimits[belt]!) {
        wish = shareByOffer(beltLimits[belt]!, sharing.map((other) => wants[other]!), sharing.map((other) => sum(inOf[other]!, offer)))[sharing.indexOf(place)]!;
      }
    }
    const list = inOf[place]!;
    const limits = list.map((arc) => (isJoint[arc] ? 0 : offer[arc]!));
    const first = drawsFirst[place]!;
    const shares = shareInTurn(wish, limits, first);
    if (first.includes(true)) {
      // The first side is asked for a little more than it brings; until it does, the other side covers that.
      const brought = list.reduce((all, arc, index) => all + (first[index] ? Math.min(shares[index]!, isShort(arc) ? flow[arc]! : Infinity) : 0), 0);
      shareEvenly(wish - brought, limits.map((limit, index) => (first[index] ? 0 : limit))).forEach((share, index) => {
        if (!first[index]) shares[index] = share;
      });
    }
    if (list.some((arc) => isJoint[arc])) {
      // Cracking is asked first, or the refinery would stop, full of heavy oil; the refinery covers what cracking does not bring.
      const left = wish - list.reduce((all, arc, index) => all + Math.min(shares[index]!, flow[arc]!), 0);
      shareEvenly(left, list.map((arc) => (isJoint[arc] ? offer[arc]! : 0))).forEach((share, index) => {
        if (isJoint[list[index]!]) shares[index] = share;
      });
    }
    // What nobody offers is still asked for: the need has to reach those who make the item.
    const missing = Math.max(0, wish - shares.reduce((all, share) => all + share, 0)) / (list.length || 1);
    list.forEach((arc, index) => want[arc] = wished[arc] = Math.min(shares[index]! + missing, arcs[arc]!.limit));
    for (const arc of list) {
      const { group } = arcs[arc]!;
      if (group === undefined) continue;
      const all = sum(members[group]!, wished);
      if (all > groupLimits[group]!) {
        const carried = members[group]!;
        want[arc] = shareByOffer(groupLimits[group]!, carried.map((other) => wished[other]!), carried.map((other) => offer[other]!))[carried.indexOf(arc)]!;
      }
    }
  };
  /** Share of the full speed at which every product still has somewhere to go. */
  const roomFor = (gives: FlowMachine['gives']) => Math.min(1, ...gives.map(({ arc, ratePerSecond, isLoop }) => (ratePerSecond && !isLoop ? want[arc]! / ratePerSecond : 1)));
  const pullMachine = (index: number) => {
    const { takes, gives } = machines[index]!;
    const asked = roomFor(gives);
    const can = takes.map(({ arc, ratePerSecond, isLoop }) => (ratePerSecond && !(isStarting && isLoop) ? Math.min(1, offer[arc]! / ratePerSecond) : 1));
    takes.forEach(({ arc, ratePerSecond }, at) => {
      want[arc] = ratePerSecond * Math.min(asked, ...can.filter((_, other) => other !== at));
    });
  };
  /** An arc that did not bring what was asked offers no more than a little over what it brought. */
  const setOffer = (arc: number, amount: number) => {
    offer[arc] = Math.min(arcs[arc]!.limit, isShort(arc) ? Math.min(amount, flow[arc]! * 1.05 + 1e-3) : Math.max(amount, flow[arc]!));
  };
  const pushPlace = (place: number) => {
    const have = sum(inOf[place]!, flow);
    const could = Math.min(placeLimit[place]!, sum(inOf[place]!, offer));
    const list = outOf[place]!;
    const first = fillsFirst[place]!;
    const shares = shareInTurn(have, list.map((arc) => want[arc]!), first);
    const given = shares.reduce((all, share) => all + share, 0);
    const givenFirst = shares.reduce((all, share, index) => all + (first[index] ? share : 0), 0);
    list.forEach((arc, index) => {
      flow[arc] = shares[index]!;
      setOffer(arc, could - (first[index] ? givenFirst : given) + shares[index]!);
    });
  };
  const pushMachine = (index: number) => {
    const { takes, gives } = machines[index]!;
    const ratio = (of: Float64Array) => Math.min(1, ...takes.map(({ arc, ratePerSecond, isLoop }) => (ratePerSecond && !(isStarting && isLoop) ? of[arc]! / ratePerSecond : 1)));
    const asked = roomFor(gives);
    work[index] = Math.min(ratio(flow), asked);
    const could = ratio(offer);
    for (const { arc, ratePerSecond } of gives) {
      flow[arc] = Math.min(want[arc]!, work[index]! * ratePerSecond);
      // It could bring more of one product only while the others have room too.
      setOffer(arc, Math.min(could, roomFor(gives.filter((other) => other.arc !== arc)) + 1e-3) * ratePerSecond);
    }
  };

  let calm = 0;
  const before = new Float64Array(arcs.length);
  const oldWant = new Float64Array(arcs.length);
  const oldOffer = new Float64Array(arcs.length);
  const slowDown = (now: Float64Array, old: Float64Array) => {
    if (step < 1) for (let arc = 0; arc < now.length; arc++) now[arc] = old[arc]! + (now[arc]! - old[arc]!) * step;
  };
  // Smaller steps change less each round, so calm means less too.
  const calmAt = step < 1 ? 1e-4 : 1e-3;
  for (let round = 0; round < rounds && calm < 3; round++) {
    before.set(flow);
    oldWant.set(want);
    oldOffer.set(offer);
    isStarting = isBreeding && round < START_ROUNDS;
    for (let at = order.length - 1; at >= 0; at--) {
      const node = order[at]!;
      if (node < count) pullPlace(node);
      else pullMachine(node - count);
    }
    slowDown(want, oldWant);
    arcs.forEach(({ limit }, arc) => {
      if (tails[arc]! < 0) flow[arc] = Math.min(limit, want[arc]!);
    });
    for (const node of order) {
      if (node < count) pushPlace(node);
      else pushMachine(node - count);
    }
    slowDown(offer, oldOffer);
    let change = 0;
    for (let arc = 0; arc < flow.length; arc++) change = Math.max(change, Math.abs(flow[arc]! - before[arc]!) / Math.max(1, flow[arc]!));
    calm = change < calmAt && !isStarting ? calm + 1 : 0;
  }
  return { arcs: flow, asked: want, work, isSettled: calm >= 3 };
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
