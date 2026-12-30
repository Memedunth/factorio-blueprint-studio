import type { TrainFlow } from '@fbs/engine';
import type { CityBlockNetwork, LoggedNetworkRequest, LoggedVisit, LoggedWait, NetworkLogResult, NetworkSink, WorkshopHold } from './cityBlockNetworkStand.js';

/**
 * Probe: field plan and run verdict from its JSON (`multiConsumer.ts`). Pure functions: `--judge <file>` gives the same
 * verdict without the game.
 *
 * The verdict has three values, so that no rule is weakened silently:
 * - `PASS` — strict: everything to plan and 0 s on the main line on the way to workshops;
 * - `PASS_WAITS` — everything to plan except short waits on the main line within `PROPOSED_WAIT_LIMITS`. These limits
 *   are proposed and not yet confirmed, so it is not `PASS`;
 * - `FAIL` — everything else.
 */
export const PROPOSED_WAIT_LIMITS = { singleSeconds: 10, travelShare: 0.005, status: 'proposed' } as const;
/** Least fuel in a locomotive after warm-up: one of its three coal slots. The plan leaves half a tank (`DEFAULT_FUEL_MARGIN`). */
export const LOWEST_FUEL = 50;

export interface PlannedDelivery {
  station: string; rate: number; trips: number; workshop: boolean;
  /** Consumer workshop; older records do not have it. */
  to?: string;
  /** How much a workshop stop's chests or tanks hold. Without it a visit to full chests looks like a failed one. */
  buffer?: number;
  /** The longest gap between two visits in the schedule, in train trips; older records do not have it. */
  longestGap?: number;
}
export interface PlannedFlow {
  id: string; item: string; from: string;
  /** Supplier workshop. */
  owner?: string;
  /** Between workshops: the rate at each unload stop enters the verdict. */
  shared: boolean;
  /** Train numbers in the log, from 1. */
  trains: number[];
  /**
   * A train's planned lap. With equal loads it is the time consumers take to use up the loads of all trains on the
   * route: longer than the drive with stops, because the train also stands idle while the workshop makes a load.
   */
  roundSeconds: number;
  /** How much a train takes at loading: the planned load, without one a full wagon. */
  capacity: number;
  /** `TrainFlow.loadPerTrip`: with it every loading after warm-up must give at least this much. */
  plannedLoad?: number;
  /** A full wagon. */
  cargo?: number;
  deliveries: PlannedDelivery[];
}
/**
 * `surplus` — a workshop by-product: the stand takes it but does not judge its rate. `wanted` — a by-product the player
 * also ordered: how much of it goes to the target. That part is judged, the rest is surplus.
 */
export interface PlannedSink extends NetworkSink { workshop: string; surplus?: boolean; wanted?: number }
/** `rate` — how much the workshop must give; `makes` — how much its machines make, if more. */
export interface PlannedBlock { id: string; layout: string; cap: number | null; circuit: boolean; stops: number; product: string; rate: number; makes?: number }
export interface MultiConsumerRecord {
  id: string; name: string; mode: 'trace' | 'full'; sha: string; wallSec: number;
  plan: {
    flows: PlannedFlow[]; sinks: PlannedSink[]; blocks: PlannedBlock[]; durationTicks: number; sequences: number;
    /** Hostile mode: the script keeps this workshop stop's chests full. */
    hold?: WorkshopHold & { workshop: string };
  };
  log: NetworkLogResult;
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * Field plan from the built network. Throws when the book is not the field asked for: sinks, given links or the
 * `deliver` rate do not match (an engine that does not know these request fields would skip them silently).
 *
 * `promised` — each sink separately, as in stand cases. With `perItem` these are the player's targets: the sum of all
 * sinks of an item counts, because the planner splits a target between workshops and counts the by-product towards it.
 */
export function loggedPlan(
  request: LoggedNetworkRequest, network: Pick<CityBlockNetwork, 'modules' | 'balance' | 'external'>, promised?: ReadonlyArray<readonly [itemId: string, ratePerSecond: number]>, perItem = false
) {
  const blocks = network.modules.map(({ id, module }): PlannedBlock => {
    const { intent, deliver } = request.modules.find((spec) => spec.id === id)!;
    const { itemId, ratePerSecond, ratePerSec } = intent.targets![0]!;
    const makes = (ratePerSecond ?? ratePerSec)!;
    return {
      id, layout: module.layout.layout, cap: module.layout.cap?.cap ?? null, circuit: module.layout.cap?.circuit ?? false, stops: module.stations.length,
      product: itemId, rate: deliver ?? makes, ...(deliver !== undefined && { makes })
    };
  });
  const buffers = new Map(network.modules.flatMap(({ module }) => module.stations.map(({ station, buffer }) => [station, buffer] as const)));
  const owner = new Map(network.modules.flatMap(({ id, module }) => module.stations.map(({ station }) => [station, id] as const)));
  // The train pages follow the flows in their order (`buildCityBlockNetwork`).
  let next = 1;
  const flows = network.balance.flows.map((flow: TrainFlow): PlannedFlow => {
    const deliveries = (flow.deliveries ?? [{ to: flow.to, ratePerSecond: flow.ratePerSecond, trips: 1 }])
      .map(({ to, ratePerSecond, trips }) => ({ station: to.station, rate: ratePerSecond, trips, workshop: owner.has(to.station), to: owner.get(to.station), buffer: buffers.get(to.station), longestGap: longestGap(flow, to.station) }));
    return {
      id: flow.id, item: flow.from.resourceId, from: flow.from.station, owner: owner.get(flow.from.station), shared: owner.has(flow.from.station) && deliveries.some((d) => d.workshop),
      trains: Array.from({ length: flow.trains }, () => next++),
      roundSeconds: flow.loadPerTrip === undefined ? flow.roundSeconds : Math.max(flow.roundSeconds, flow.trains * flow.loadPerTrip / flow.ratePerSecond),
      capacity: flow.loadPerTrip ?? flow.cargoPerTrip, plannedLoad: flow.loadPerTrip, cargo: flow.cargoPerTrip, deliveries
    };
  });
  let sinks = network.external.filter(({ mode }) => mode === 'unload').map(({ station, itemId }): PlannedSink => {
    const sources = flows.flatMap((flow) => flow.deliveries.filter((d) => d.station === station).map(({ rate }) => ({ rate, workshop: flow.owner! })));
    const { workshop } = sources[0]!;
    const surplus = blocks.find(({ id }) => id === workshop)!.product !== itemId;
    return { station, item: itemId, rate: sources.reduce((sum, { rate }) => sum + rate, 0), workshop, ...(surplus && { surplus }) };
  });
  if (promised && perItem) sinks = splitTargets(sinks, promised);
  else if (promised) {
    const text = (rows: ReadonlyArray<readonly [string, number]>) => rows.map(([item, rate]) => `${item} ${rate.toFixed(4)}`).sort().join(', ');
    const [planned, built] = [text(promised), text(sinks.filter(({ surplus }) => !surplus).map(({ item, rate }) => [item, rate] as const))];
    if (planned !== built) throw new Error(`The book delivers ${built} instead of ${planned}`);
  }
  for (const { id, product, rate } of blocks) {
    const sent = flows.filter((flow) => flow.owner === id && flow.item === product).flatMap(({ deliveries }) => deliveries).reduce((sum, d) => sum + d.rate, 0);
    if (!near(sent, rate)) throw new Error(`Workshop ${id} sends ${sent}/s of ${product} instead of ${rate}: the engine did not use its \`deliver\``);
  }
  if (request.links) {
    const key = (from: string, to: string, item: string) => `${from} -> ${to} (${item})`;
    const built = new Map(flows.flatMap((flow) => flow.deliveries.filter(({ to }) => flow.owner && to).map((d) => [key(flow.owner!, d.to!, flow.item), d.rate] as const)));
    const wrong = request.links.filter(({ from, to, itemId, ratePerSecond }) => !near(built.get(key(from, to, itemId)) ?? 0, ratePerSecond)).map(({ from, to, itemId }) => key(from, to, itemId));
    if (wrong.length || built.size !== request.links.length) {
      throw new Error(`The book has other links between workshops than the plan: ${wrong.join(', ') || `${built.size} instead of ${request.links.length}`}`);
    }
  }
  const longest = 60 * Math.max(...flows.map((flow) => flow.roundSeconds * tripsOf(flow)));
  return { blocks, flows, sinks, sequenceTicks: Math.ceil(longest) };
}
export type LoggedPlan = ReturnType<typeof loggedPlan>;

/** Trips from a visit to a stop to the next visit there, the most over the schedule; after the last record it restarts. */
function longestGap({ schedule, deliveries }: Pick<TrainFlow, 'schedule' | 'deliveries'>, station: string): number | undefined {
  if (!deliveries) return undefined;
  const trips = (schedule ?? []).filter((record) => deliveries.some(({ to }) => to.station === record.station)).map((record) => record.station);
  const at = trips.flatMap((name, index) => name === station ? [index] : []);
  return at.length ? Math.max(...at.map((index, n) => (at[n + 1] ?? at[0]! + trips.length) - index)) : undefined;
}

/** Target per item: first the workshop sinks of this item, the rest comes from by-product sinks, in proportion to rates. */
function splitTargets(sinks: readonly PlannedSink[], promised: ReadonlyArray<readonly [itemId: string, ratePerSecond: number]>): PlannedSink[] {
  const targets = new Map<string, number>();
  for (const [item, rate] of promised) targets.set(item, (targets.get(item) ?? 0) + rate);
  const sum = (item: string, surplus: boolean) => sinks.filter((sink) => sink.item === item && (sink.surplus ?? false) === surplus).reduce((all, { rate }) => all + rate, 0);
  const own = new Set(sinks.filter(({ surplus }) => !surplus).map(({ item }) => item));
  for (const item of own) if (!targets.has(item)) throw new Error(`The book delivers ${item}, which nobody asked for`);
  for (const [item, rate] of targets) {
    const [made, spare] = [sum(item, false), sum(item, true)];
    if (spare ? made > rate && !near(made, rate) || made + spare < rate && !near(made + spare, rate) : !near(made, rate)) {
      throw new Error(`The book delivers ${item} ${(made + spare).toFixed(4)} instead of ${item} ${rate.toFixed(4)}`);
    }
  }
  return sinks.map((sink) => {
    const rest = sink.surplus ? (targets.get(sink.item) ?? 0) - sum(sink.item, false) : 0;
    if (!sink.surplus || rest <= 1e-6 * sink.rate) return sink;
    const { surplus: _surplus, ...judged } = sink;
    return { ...judged, wanted: sink.rate * Math.min(1, rest / sum(sink.item, true)) };
  });
}

const tripsOf = ({ deliveries }: PlannedFlow) => deliveries.reduce((sum, { trips }) => sum + trips, 0);

/** The longest planned gap between two visits to one stop, in ticks. */
export const longestIntervalTicks = (flows: readonly PlannedFlow[]) => Math.ceil(60 * Math.max(...flows.flatMap((flow) => flow.deliveries.map(({ trips }) => intervalOf(flow, trips)))));

const list = <T>(values: T[] | undefined): T[] => (Array.isArray(values) ? values : []);
const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const sec = (ticks: number) => round(ticks / 60, 1);
const TOLERANCE = 0.975;
/** A full pass of the limit queues of a four-stop block (`blockCap.ts`: 2 × 4 × 33 ticks) with margin: longer waits have a cause. */
const TURN_TICKS = 300;
/** Largest deviation of a consumer's share from the share of its trips when the route has a planned load. */
const SHARE_ERROR = 0.01;
/**
 * The second half of the window is judged separately when it is at least this long. In a 16-hour run the field gave
 * 98.96 % of plan for the first eight hours and 70 % at the end: the window average does not show that.
 */
const LATE_TICKS = 4 * 3600 * 60;
/** At least this many minutes of hostile mode are needed to count as proof. */
const HOLD_MINUTES = 60;

/** Whole sequences of one train: from arrival at the consumer with the fewest trips to the same arrival. */
function sequences(flow: PlannedFlow, own: readonly LoggedVisit[], from: number) {
  const anchor = flow.deliveries.reduce((a, b) => (b.trips < a.trips ? b : a));
  const arrivals = own.filter((visit) => visit.station === anchor.station && visit.arrived >= from).map(({ arrived }) => arrived);
  const count = Math.floor((arrivals.length - 1) / anchor.trips);
  return count < 1 ? undefined : { start: arrivals[0]!, end: arrivals[count * anchor.trips]!, count };
}

/** Planned gap between a route's visits to a stop, s. */
function intervalOf(flow: PlannedFlow, trips: number) {
  return flow.roundSeconds * tripsOf(flow) / flow.trains.length / trips;
}

/**
 * How long a healthy workshop may be silent, s: `idle` — without production, the rarest planned visit with raw
 * material; `silent` — without delivery to the sink, the same and its own train's lap. A shorter stop cannot be told
 * from an ordinary pause.
 *
 * A consumer that gets most of a tour's trips waits twice as long when a trip to another one slips between them: a
 * schedule of 2 and 9 trips has one or two laps between visits, 1.2 on average. So a tour with one train takes the
 * longest gap in the schedule.
 */
function patienceOf(plan: MultiConsumerRecord['plan'], station: string, workshop: string, overload: (flow: PlannedFlow) => number) {
  const to = (match: (name: string) => boolean) => plan.flows.flatMap((flow) => flow.deliveries.filter((d) => match(d.station)).map((d) => overload(flow) * Math.max(intervalOf(flow, d.trips), flow.trains.length === 1 ? flow.roundSeconds * (d.longestGap ?? 0) : 0)));
  const idle = Math.max(...to((name) => name.startsWith(`Workshop ${workshop} `)));
  return { idle, silent: idle + Math.max(...to((name) => name === station)) };
}

/**
 * Workshops that are taken from less while the consumer stands full: its supplier and all that lead to it. Their output
 * and raw material rate are off plan, so they do not enter the verdict of a run with `hold`.
 */
function slowedBy(plan: MultiConsumerRecord['plan']): Set<string> {
  const slowed = new Set<string>();
  const queue = plan.flows.filter((flow) => plan.hold && flow.deliveries.some(({ station }) => station === plan.hold!.station)).map(({ owner }) => owner);
  for (const id of queue) {
    if (id === undefined || slowed.has(id)) continue;
    slowed.add(id);
    queue.push(...plan.flows.filter(({ deliveries }) => deliveries.some(({ to }) => to === id)).map(({ owner }) => owner));
  }
  return slowed;
}

/** A chest counts as full from this share of capacity: the last load does not fit completely. */
const FULL_CHEST = 0.95;
/** A gain below this share of capacity per hour is fluctuation, not filling. */
const LEAST_FILL = 0.01;

/**
 * Chests of a tour's consumers that are still filling at the end of the run, and the game hour at which they would be
 * full by the gain of the window's second half. Full chests are a separate field state: red circuits lost output exactly
 * then, after eight healthy hours.
 */
function fillingChests(plan: MultiConsumerRecord['plan'], minutes: NetworkLogResult['minutes'], warmup: number) {
  const last = minutes.at(-1);
  const middle = last && minutes.find(({ tick }) => tick >= warmup + (last.tick - warmup) / 2);
  if (!last || !middle || last.tick - middle.tick < 3600 * 60) return [];
  return plan.flows.filter(({ deliveries }) => deliveries.length > 1).flatMap((flow) => flow.deliveries.flatMap(({ to, buffer, station }) => {
    const index = plan.blocks.findIndex(({ id }) => id === to);
    if (index < 0 || !buffer || station === plan.hold?.station) return [];
    const [before, now] = [middle, last].map(({ blocks }) => blocks[index]!.stock[flow.item] ?? 0) as [number, number];
    const perHour = (now - before) / ((last.tick - middle.tick) / 216_000);
    return now >= FULL_CHEST * buffer || perHour < LEAST_FILL * buffer ? [] : [{ station, fullAtHours: round(last.tick / 216_000 + (buffer - now) / perHour, 1) }];
  })).sort((a, b) => b.fullAtHours - a.fullAtHours);
}

export function judgeMultiConsumer({ mode, plan, log }: MultiConsumerRecord) {
  const problems: string[] = [];
  /** What only the strict rule about the main line refuses. */
  const strict: string[] = [];
  const notes: string[] = [];
  const full = mode === 'full';
  const { warmup, tick: end } = log;
  const visits = list(log.visits);
  const waits = list(log.waits);
  const minutes = list(log.minutes);
  if (log.stall) problems.push(`stalled at ${sec(log.stall.tick)} s: ${log.stall.reason}; circular wait of trains ${log.stall.cycle?.join(' -> ') ?? 'not found'}${log.stall.dumpError ? `; dump failed: ${log.stall.dumpError}` : ''}`);
  else if (end < log.finish) problems.push(`the run ended at ${sec(end)} of ${sec(log.finish)} s`);

  const first = minutes.find(({ tick }) => tick >= warmup);
  const last = minutes.at(-1);
  const elapsed = first && last ? (last.tick - first.tick) / 60 : 0;
  const blocks = plan.blocks.map((block, index) => {
    const made = elapsed > 0 ? ((last!.blocks[index]!.made[block.product] ?? 0) - (first!.blocks[index]!.made[block.product] ?? 0)) / elapsed : 0;
    const capPeak = log.capPeaks[index]!;
    if (block.cap !== null && capPeak > block.cap) problems.push(`${capPeak} trains headed for workshop ${block.id}, its cap is ${block.cap}`);
    return { id: block.id, product: block.product, planned: block.rate, made: round(made), capPeak, cap: block.cap, stockAtWarmup: first?.blocks[index]!.stock, stockAtEnd: last?.blocks[index]!.stock };
  });

  // The planned load is a lower bound: an arm still drops the hand it holds. With 5 % more in the wagon the next one comes 5 % later.
  const overload = (flow: PlannedFlow) => flow.plannedLoad === undefined ? 1 : Math.max(1, ...visits
    .filter((visit) => flow.trains.includes(visit.train) && visit.station === flow.from && visit.arrived >= warmup).map(({ cargoOut = 0 }) => cargoOut / flow.plannedLoad!));
  const slowed = slowedBy(plan);
  const heldStation = plan.hold?.station;
  const sinks = list(log.sinks).map((sink) => {
    const { rate, workshop, hold, surplus, wanted = rate } = plan.sinks.find(({ station }) => station === sink.station)!;
    const done = list(sink.deliveries).filter(([tick]) => tick >= warmup);
    const seconds = done.length > 1 ? (done.at(-1)![0] - done[0]![0]) / 60 : 0;
    const delivered = seconds > 0 ? done.slice(1).reduce((sum, [, amount]) => sum + amount, 0) / seconds : 0;
    const need = wanted * TOLERANCE;
    // The rates above end with the last delivery, so a consumer that stops late shows only here.
    const patience = patienceOf(plan, sink.station, workshop, overload);
    const marks = [warmup, ...done.map(([tick]) => tick), end];
    const silentSec = sec(Math.max(...marks.slice(1).map((tick, i) => tick - marks[i]!)));
    const index = plan.blocks.findIndex(({ id }) => id === workshop);
    const own = minutes.filter(({ tick }) => tick >= warmup);
    const madeAt = (i: number) => own[i]?.blocks[index]!.made[plan.blocks[index]!.product] ?? 0;
    let idleSec = 0;
    for (let i = 1, since = 0; i < own.length; i++) {
      if (madeAt(i) > madeAt(i - 1)) since = i;
      idleSec = Math.max(idleSec, sec(own[i]!.tick - own[since]!.tick));
    }
    // What the workshop makes in the second half of the window: a loss that begins late hides in the mean of all of it.
    const planned = wanted < rate ? wanted / rate : 1;
    const late = own.filter(({ tick }) => tick >= warmup + (end - warmup) / 2);
    const lateTicks = late.length > 1 ? late.at(-1)!.tick - late[0]!.tick : 0;
    const offset = own.length - late.length;
    const lateMade = lateTicks >= LATE_TICKS - 3600 ? round((madeAt(own.length - 1) - madeAt(offset)) / (lateTicks / 60), 4) : null;
    // A sink that was held full takes less by design: the others must not notice.
    if (full && !hold && !surplus) {
      if (seconds * 60 < plan.durationTicks) problems.push(`${sink.station}: ${round(seconds, 0)} s between deliveries, ${sec(plan.durationTicks)} needed`);
      if (silentSec > patience.silent) problems.push(`${sink.station}: ${silentSec} s without a delivery, at most ${round(patience.silent, 0)} by the plan`);
      if (idleSec > patience.idle) problems.push(`workshop ${workshop}: made nothing for ${idleSec} s, at most ${round(patience.idle, 0)} by the plan`);
      if (delivered < need) problems.push(`${sink.station}: ${round(delivered, 4)}/s delivered, ${round(need, 4)} needed`);
      const made = blocks.find(({ id }) => id === workshop)!;
      if (made.product === sink.item && !slowed.has(workshop) && made.made < made.planned * TOLERANCE) problems.push(`workshop ${workshop}: ${made.made}/s ${made.product} made, ${made.planned} planned`);
      if (lateMade !== null && !slowed.has(workshop) && lateMade < made.planned * planned * TOLERANCE) {
        problems.push(`workshop ${workshop}: only ${lateMade}/s ${made.product} made in the second half of the window, ${round(made.planned * planned, 4)} planned`);
      }
    }
    return { station: sink.station, workshop, item: sink.item, planned: rate, need: round(need, 4), measured: round(delivered, 4), deliveries: Math.max(0, done.length - 1), windowSec: round(seconds, 0), silentSec, silentMax: round(patience.silent, 0), idleSec, idleMax: round(patience.idle, 0), lateMade, held: hold ? [sec(hold.from), sec(hold.to)] : null, surplus: surplus ?? false };
  });

  // While one sink or one workshop consumer is held full, the workshops of the other sinks must go on at the plan.
  const hold = plan.hold ?? plan.sinks.find((sink) => sink.hold)?.hold;
  const [from, to] = hold ? [minutes.find(({ tick }) => tick >= hold.from), minutes.find(({ tick }) => tick >= hold.to)] : [];
  const duringHold = !from || !to ? [] : plan.blocks.flatMap((block, index) => {
    if (!plan.sinks.some((sink) => !sink.hold && !sink.surplus && sink.workshop === block.id) || slowed.has(block.id)) return [];
    const made = ((to.blocks[index]!.made[block.product] ?? 0) - (from.blocks[index]!.made[block.product] ?? 0)) / ((to.tick - from.tick) / 60);
    if (full && made < block.rate * TOLERANCE) problems.push(`workshop ${block.id}: ${round(made)}/s ${block.product} made while ${heldStation ?? 'the other sink'} was full, ${block.rate} planned`);
    return [{ id: block.id, made: round(made), planned: block.rate }];
  });
  if (full && hold && (!to || !from)) problems.push('the run ended before the consumer was full for the planned time');
  // The hostile mode proves something only when the chests stayed full and trains really stood there to their limit.
  const heldWorkshop = plan.hold && (() => {
    const { station, from: start, to: finish, workshop } = plan.hold;
    const chests = list(log.holds).find((held) => held.station === station);
    const own = visits.filter((visit) => visit.station === station && visit.arrived >= start && visit.released !== undefined && visit.released <= finish);
    const toLimit = own.filter((visit) => visit.ended === 'time' && (visit.cargoOut ?? visit.cargoReleased ?? 0) > 0);
    if (!chests || !(chests.capacity > 0) || chests.lowest < 0.9 * chests.capacity) problems.push(`${station}: its chests were not kept full (${chests ? `${chests.lowest} of ${chests.capacity} at the lowest` : 'no record'})`);
    if (!own.length) problems.push(`${station}: no train stood there while its chests were full`);
    else if (toLimit.length < own.length) problems.push(`${station}: only ${toLimit.length} of ${own.length} trains stood to their limit while its chests were full`);
    const heldTicks = Math.max(0, Math.min(finish, end) - start);
    if (heldTicks < HOLD_MINUTES * 3600) notes.push(`${station} was full for ${round(heldTicks / 3600, 1)} min only: a proof needs ${HOLD_MINUTES}`);
    if (slowed.size) notes.push(`not judged, because ${station} took nothing: the rates of ${[...slowed].sort().join(', ')} and of what they take in`);
    return { station, workshop, fromSec: sec(start), toSec: sec(finish), chests: chests?.chests ?? 0, capacity: chests?.capacity ?? 0, lowest: chests?.lowest ?? 0, visits: own.length, toLimit: toLimit.length,
      standSec: own.map((visit) => sec(visit.released! - visit.arrived)) };
  })();

  /** A stop's chests had no room for a train's cargo: by the per-minute sample before or after it left. */
  const wasFull = (visit: LoggedVisit, item: string, { to: consumer, buffer }: PlannedDelivery) => {
    const index = plan.blocks.findIndex(({ id }) => id === consumer);
    if (buffer === undefined || index < 0 || visit.released === undefined) return false;
    const next = minutes.findIndex(({ tick }) => tick >= visit.released!);
    return [minutes[next - 1], minutes[next]].some((sample) => (sample?.blocks[index]!.stock[item] ?? 0) > buffer - visit.cargoIn);
  };

  // Each train by its own whole sequences: a free window errs by one load of the small consumer.
  const flows = plan.flows.map((flow) => {
    const windows = flow.trains.map((train) => {
      const own = visits.filter((visit) => visit.train === train);
      return { train, own, window: sequences(flow, own, warmup) };
    });
    const deliveries = flow.deliveries.map((delivery) => {
      const { station, rate, trips, workshop, to: consumer } = delivery;
      const at = windows.map(({ own, window }) => ({ window, visits: window ? own.filter((visit) => visit.station === station && visit.arrived >= window.start && visit.arrived < window.end) : [] }));
      const unloaded = at.reduce((sum, { window, visits: here }) => sum + (window ? here.reduce((all, visit) => all + visit.cargoIn - (visit.cargoOut ?? 0), 0) / ((window.end - window.start) / 60) : 0), 0);
      const here = at.flatMap(({ visits: own }) => own);
      const loads = here.map(({ cargoIn }) => cargoIn);
      // What a train brought and could not leave, because the chests were full, belongs to the share of the consumer all the same.
      const crowded = here.filter((visit) => (visit.cargoOut ?? 0) > 0 && wasFull(visit, flow.item, delivery));
      const spared = crowded.reduce((sum, { cargoOut }) => sum + cargoOut!, 0);
      if (!full && workshop && !visits.some((visit) => visit.station === station && visit.released !== undefined)) problems.push(`nobody unloaded at ${station}`);
      const held = station === heldStation || slowed.has(consumer ?? '') || plan.sinks.some((sink) => sink.hold && sink.station === station);
      if (full && flow.shared && !held && unloaded < rate * TOLERANCE) problems.push(`${station}: ${round(unloaded, 4)}/s unloaded, ${round(rate * TOLERANCE, 4)} needed`);
      return {
        station, held, planned: rate, unloaded: round(unloaded, 4), trips, visits: here.length, load: loads.length ? { mean: Math.round(loads.reduce((a, b) => a + b, 0) / loads.length), min: Math.min(...loads), max: Math.max(...loads) } : null,
        ended: Object.fromEntries([...new Set(here.map(({ ended }) => ended ?? 'open'))].map((kind) => [kind, here.filter((visit) => (visit.ended ?? 'open') === kind).length])),
        leftWithCargo: here.filter((visit) => (visit.cargoOut ?? 0) > 0).length, foundFull: crowded.length, spared
      };
    });
    const seconds = windows.map(({ window }) => (window ? round((window.end - window.start) / 60, 0) : 0));
    const count = Math.min(...windows.map(({ window }) => window?.count ?? 0));
    if (full && flow.shared && (count < plan.sequences || Math.min(...seconds) * 60 < plan.durationTicks)) problems.push(`${flow.id}: ${count} whole sequences in ${seconds.join('/')} s, ${plan.sequences} in ${sec(plan.durationTicks)} needed`);
    // The loads of a tour are its promise: equal loads and trips in proportion give every consumer its share.
    const tour = flow.deliveries.length > 1;
    const loading = visits.filter((visit) => flow.trains.includes(visit.train) && visit.station === flow.from && visit.arrived >= warmup && visit.cargoOut !== undefined);
    const taken = loading.map(({ cargoOut }) => cargoOut!);
    const loads = {
      planned: flow.plannedLoad ?? null, visits: loading.length, min: taken.length ? Math.min(...taken) : 0, mean: taken.length ? Math.round(taken.reduce((a, b) => a + b, 0) / taken.length) : 0,
      max: taken.length ? Math.max(...taken) : 0, below: flow.plannedLoad === undefined ? null : taken.filter((cargo) => cargo < flow.plannedLoad!).length, byGuard: loading.filter(({ ended }) => ended === 'time').length
    };
    // A consumer that takes nothing by order has no share to compare.
    const windowSec = seconds.reduce((sum, value) => sum + value, 0) / seconds.length;
    const offered = deliveries.map(({ unloaded, spared, trips }) => ({ trips, rate: unloaded + (windowSec > 0 ? spared / windowSec : 0) }));
    const all = offered.reduce((sum, { rate }) => sum + rate, 0);
    if (tour) for (const { station, foundFull } of deliveries) if (foundFull) notes.push(`${station}: ${foundFull} trains of the tour found its chests full; its share counts what they brought`);
    const shareError = tour && all > 0 && !deliveries.some(({ held }) => held) ? round(offered.map(({ rate, trips }) => rate / all / (trips / tripsOf(flow)) - 1).reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a)), 4) : null;
    if (full && flow.plannedLoad !== undefined) {
      if (!loads.visits) problems.push(`${flow.id}: no loading visit after warm-up`);
      if (loads.below) problems.push(`${flow.id}: ${loads.below} of ${loads.visits} loading visits left with less than the planned load of ${flow.plannedLoad} (least ${loads.min}; ${loads.byGuard} ended by their time limit)`);
      if (shareError !== null && Math.abs(shareError) > SHARE_ERROR) problems.push(`${flow.id}: the share of a consumer is ${round(100 * shareError, 1)} % off its trips, at most ${100 * SHARE_ERROR} % allowed`);
    } else if (full && tour) notes.push(`${flow.id}: the book names no planned load, so its loads (${loads.min}..${loads.max}) are not judged`);
    const sequenceSec = count ? round(seconds.reduce((sum, value, i) => sum + value / windows[i]!.window!.count, 0) / windows.length, 1) : null;
    return { id: flow.id, item: flow.item, shared: flow.shared, trains: flow.trains, sequences: count, windowSec: seconds, sequenceSec, plannedSequenceSec: round(flow.roundSeconds * tripsOf(flow), 1), tour, loads, shareError, deliveries };
  });

  const after = (wait: LoggedWait) => Math.max(0, wait.start + wait.ticks - Math.max(wait.start, warmup));
  const total = (own: readonly LoggedWait[], ticks: (wait: LoggedWait) => number) => sec(own.reduce((sum, wait) => sum + ticks(wait), 0));
  const main = waits.filter(({ place, state }) => place === 'main' && state === 'wait_signal');
  const toBlock = main.filter((wait) => wait.toBlock);
  const elsewhere = main.filter((wait) => !wait.toBlock);
  const where = (own: readonly LoggedWait[]) => own.map(({ train, start, ticks, x, y, heading, signal, by }) => ({ train, atSec: sec(start), sec: sec(ticks), x, y, heading, signal, by }));
  // Time between the stops after warm-up, with every wait on the way: what the waits on the main line are compared with.
  const trains = plan.flows.flatMap((flow) => flow.trains);
  const standing = visits.reduce((sum, visit) => sum + Math.max(0, (visit.left ?? end) - Math.max(visit.arrived, warmup)), 0);
  const travelTicks = Math.max(0, trains.length * (end - warmup) - standing);
  const late = main.filter((wait) => after(wait) > 0);
  const lateTicks = late.reduce((sum, wait) => sum + after(wait), 0);
  const longestTicks = Math.max(0, ...late.map(({ ticks }) => ticks));
  const mainWaits = {
    longestSec: sec(longestTicks), travelSec: sec(travelTicks), travelShare: travelTicks ? round(lateTicks / travelTicks, 6) : 0,
    toWorkshopSec: total(toBlock, after), elsewhereSec: total(elsewhere, after),
    // Of these: only the tail of the train was still on the main line.
    tailToWorkshopSec: total(toBlock.filter(({ tailOnly }) => tailOnly), after), tailElsewhereSec: total(elsewhere.filter(({ tailOnly }) => tailOnly), after),
    warmupToWorkshopSec: total(toBlock, (wait) => wait.ticks - after(wait)), warmupElsewhereSec: total(elsewhere, (wait) => wait.ticks - after(wait)),
    records: where(main)
  };
  if (toBlock.some((wait) => after(wait) > 0)) strict.push(`trains waited ${mainWaits.toWorkshopSec} s on the main line on the way to a workshop`);
  // Above these limits no verdict lets them through.
  const { singleSeconds, travelShare } = PROPOSED_WAIT_LIMITS;
  if (longestTicks > 60 * singleSeconds) problems.push(`a train waited ${mainWaits.longestSec} s on the main line at once, at most ${singleSeconds} proposed`);
  if (lateTicks > travelShare * travelTicks) problems.push(`trains waited ${round(100 * lateTicks / travelTicks)} % of their travel time on the main line, at most ${100 * travelShare} % proposed`);
  if (mainWaits.elsewhereSec > 0) notes.push(`goal not strictly met: ${mainWaits.elsewhereSec} s on the main line on the way to terminals or fuel`);
  if (mainWaits.warmupToWorkshopSec + mainWaits.warmupElsewhereSec > 0) notes.push(`main line before the end of warm-up: ${mainWaits.warmupToWorkshopSec} s to workshops, ${mainWaits.warmupElsewhereSec} s elsewhere`);

  // A wait for a full destination with nobody at it longer than a turn of the block circuit has no known cause.
  const fulls = waits.filter(({ state }) => state === 'destination_full');
  // While a full load does not fit, a stop with `waitsForRoom` is closed: that wait has a cause. The turns of the block begin for it
  // when the room is there. The log sees that one sample late, so the time counts from the first sample with room.
  const causeless = waits.filter((wait) => wait.ticks - (wait.noRoom === undefined ? 0 : Math.max(wait.noRoom, wait.opened ?? 0) - wait.start) > TURN_TICKS && (wait.state === 'destination_full' ? !list(wait.holders).length : !wait.signal));
  if (causeless.length) problems.push(`${causeless.length} waits without a cause: ${causeless.slice(0, 5).map(({ train, start, heading }) => `train ${train} at ${sec(start)} s for ${heading ?? '?'}`).join(', ')}`);
  const capacityOf = new Map(plan.flows.flatMap(({ trains, capacity }) => trains.map((train) => [train, capacity] as const)));
  const loading = new Set(plan.flows.map(({ from }) => from));
  // Arms have work only with goods in the chests and room in the wagon (loading), or with cargo and room in the chests: whether
  // they were full is not known for unloading, so only loading stops count.
  const could = fulls.filter((wait) => wait.ticks > 60 && wait.cargo && loading.has(wait.at ?? '') && wait.cargo[0]![1] < capacityOf.get(wait.train)! && (wait.storeEnd ?? 0) > 0);
  const moved = could.filter((wait) => wait.cargoEnd !== wait.cargo![0]![1]);
  const byStop = [...new Set(fulls.map(({ at, heading }) => `${at ?? '?'} => ${heading ?? '?'}`))].map((key) => {
    const own = fulls.filter(({ at, heading }) => `${at ?? '?'} => ${heading ?? '?'}` === key);
    return { route: key, waits: own.length, sec: total(own, (wait) => wait.ticks), longestSec: sec(Math.max(...own.map(({ ticks }) => ticks))) };
  });
  const destinationFull = { sec: total(fulls, after), waits: fulls.length, withGoodsToMove: could.length, cargoMoved: moved.length, cargoFrozen: could.length - moved.length, byStop };
  if (could.length > moved.length) notes.push(`cargo stood still in ${could.length - moved.length} of ${could.length} waits for a full destination that had goods in the chests and room in the wagon`);

  const filling = full ? fillingChests(plan, minutes, warmup) : [];
  if (filling.length) {
    notes.push(`the run ends before all chests of the tours are full, so it does not show the field with full chests: ${filling.length} still fill, until about `
      + `${filling.slice(0, 3).map(({ station, fullAtHours }) => `${fullAtHours} h (${station})`).join(', ')}`);
  }
  const refuels = list(log.refuels);
  const dry = refuels.flatMap((count, index) => (count < 1 ? [index + 1] : []));
  if (dry.length) (full ? problems : notes).push(`trains ${dry.join(', ')} did not refuel`);
  const lowestFuel = list(log.lowestFuel ?? []);
  const low = lowestFuel.flatMap((fuel, index) => (fuel < LOWEST_FUEL ? [`${index + 1} (${fuel})`] : []));
  // A probe without warm-up starts with ten coal in each train.
  if (full && low.length) problems.push(`less than ${LOWEST_FUEL} fuel after the warmup in trains ${low.join(', ')}`);
  const siding = waits.filter(({ place, state }) => place !== 'main' && state === 'wait_signal');
  const verdict = problems.length ? 'FAIL' as const : strict.length ? 'PASS_WAITS' as const : 'PASS' as const;
  return { verdict, strictVerdict: verdict === 'PASS' ? 'PASS' as const : 'FAIL' as const, waitLimits: PROPOSED_WAIT_LIMITS, problems, strict, notes, sinks, blocks, duringHold, heldWorkshop, flows, mainWaits, sidingWaitSec: total(siding, after), destinationFull, refuels, ...(lowestFuel.length && { lowestFuel }), endSec: sec(end) };
}

/** One line for the report. */
export function verdictLines(record: MultiConsumerRecord): string[] {
  const v = judgeMultiConsumer(record);
  return [
    `[${record.id}] ${record.name} ${record.mode}: ${v.verdict} (strict rule, 0 s of waits on the way to workshops: ${v.strictVerdict}), ${v.endSec} s in game, ${record.wallSec} s of wall time, book ${record.sha.slice(0, 8)}, Factorio ${record.log.factorioVersion}`,
    ...v.problems.map((text) => `  problem: ${text}`), ...v.strict.map((text) => `  strict rule: ${text}`),
    ...(v.verdict === 'PASS_WAITS' ? [`  PASS_WAITS is not PASS: single waits up to ${v.waitLimits.singleSeconds} s and ${100 * v.waitLimits.travelShare} % of travel time are ${v.waitLimits.status}`] : []),
    ...v.notes.map((text) => `  note: ${text}`),
    ...v.sinks.map((s) => `  sink ${s.station} (${s.workshop}): ${s.measured}/s of ${s.planned}, needs ${s.need}; ${s.deliveries} deliveries in ${s.windowSec} s, at most ${s.silentSec} s without one (limit ${s.silentMax}), idle ${s.idleSec} s (limit ${s.idleMax})${s.lateMade === null ? '' : `, workshop in the second half ${s.lateMade}/s`}${s.held ? `; held full ${s.held.join('..')} s` : ''}${s.surplus ? '; by-product, not judged' : ''}`),
    ...v.blocks.map((b) => `  workshop ${b.id}: ${b.made}/s ${b.product} of ${b.planned}, capPeak ${b.capPeak}/${b.cap ?? '-'}, stock ${JSON.stringify(b.stockAtWarmup ?? {})} -> ${JSON.stringify(b.stockAtEnd ?? {})}`),
    ...v.duringHold.map((b) => `  while the other consumer was full, workshop ${b.id}: ${b.made}/s of ${b.planned}`),
    ...(v.heldWorkshop ? [`  held full: ${v.heldWorkshop.station}, ${v.heldWorkshop.fromSec}..${v.heldWorkshop.toSec} s, ${v.heldWorkshop.chests} chests with at least ${v.heldWorkshop.lowest} of ${v.heldWorkshop.capacity}; ${v.heldWorkshop.toLimit} of ${v.heldWorkshop.visits} trains stood to their limit (${v.heldWorkshop.standSec.slice(0, 12).join('/')} s)`] : []),
    ...v.flows.map((f) => `  ${f.shared ? 'shared' : 'route'} ${f.id}: ${f.sequences} sequences in ${f.windowSec.join('/')} s, one ${f.sequenceSec ?? '?'} s (plan ${f.plannedSequenceSec}); `
      + f.deliveries.map((d) => `${d.station} ${d.unloaded}/s of ${d.planned}, visits ${d.visits}, load ${d.load ? `${d.load.mean} (${d.load.min}..${d.load.max})` : '-'}, ended ${JSON.stringify(d.ended)}, left with cargo ${d.leftWithCargo}`).join('; ')),
    ...v.flows.filter(({ tour }) => tour).map((f) => `    tour ${f.id}: loads ${f.loads.min}/${f.loads.mean}/${f.loads.max} (planned ${f.loads.planned ?? 'none'}), below it ${f.loads.below ?? '-'} of ${f.loads.visits}, ended by the time limit ${f.loads.byGuard}; largest error of a share ${f.shareError === null ? '-' : `${round(100 * f.shareError, 2)} %`}`),
    `  main line: ${v.mainWaits.toWorkshopSec} s to workshops, ${v.mainWaits.elsewhereSec} s elsewhere (only the tail on it: ${v.mainWaits.tailToWorkshopSec} and ${v.mainWaits.tailElsewhereSec} s); sidings ${v.sidingWaitSec} s; destination_full ${v.destinationFull.sec} s in ${v.destinationFull.waits} waits, goods moved in ${v.destinationFull.cargoMoved} of ${v.destinationFull.withGoodsToMove}`,
    `  main line after warm-up: longest ${v.mainWaits.longestSec} s, ${round(100 * v.mainWaits.travelShare, 3)} % of ${v.mainWaits.travelSec} s of travel`,
    ...v.mainWaits.records.map((w) => `    main: train ${w.train} at ${w.atSec} s for ${w.sec} s at (${w.x}, ${w.y}) to ${w.heading}, ${w.signal ? `${w.signal.name} (${w.signal.x}, ${w.signal.y})` : 'no signal'}, ${w.by ? `behind train ${w.by.train} (${w.by.state} at ${w.by.x}, ${w.by.y} to ${w.by.heading})` : 'block reserved'}`),
    ...v.destinationFull.byStop.map((s) => `    full: ${s.route}: ${s.waits} waits, ${s.sec} s, longest ${s.longestSec} s`),
    `  refuels ${v.refuels.join('/')}${v.lowestFuel ? `, lowest fuel ${v.lowestFuel.join('/')}` : ''}`
  ];
}
