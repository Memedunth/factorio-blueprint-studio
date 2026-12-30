import type { TrainSchedule, ValidationIssue } from '@fbs/ir';
import type { CompactBlueprint } from '../assemblers/compactBlueprint.js';
import type { TrainFlow, TrainFuelDepot, TrainStationDemand } from './trainBalance.js';
import type { TrainMotion } from './trainMotion.js';
import { FUEL_IDLE_TICKS, buildTourSchedule } from './trainSchedule.js';

/**
 * One loading stop with several consumers ("tour").
 *
 * With a train per consumer the consumers would share the supplier by the order in which the trains arrive, whatever
 * their needs. One train that visits them in proportion to their rates fixes the ratio in its schedule. When one train
 * cannot carry the rate a second one follows the same sequence half a turn behind. It has no place of its own at the
 * loading stop, so both call at a fuel stop of their own on every trip and wait there, off the main line and outside
 * every workshop.
 */

/** A longer sequence leaves the smallest consumer without a train for too long; see `tripCounts`. */
export const TOUR_MAX_TRIPS = 24;
/** Largest relative error of the share of a consumer in the trips. */
export const TOUR_SHARE_ERROR = 0.01;
/** Trains of one tour: one loads while the other one is on its way or waits at their fuel stop. */
export const TOUR_MAX_TRAINS = 2;
/**
 * What a supplier has to make more than its consumers need when its loads are not equal (`tourLoading`). The trips are in
 * proportion, the loads are not: loading ends at its time limit, so a load is what was made since the last trip. In the game over 8 h a consumer got up to 10.4 % less
 * than its share. With 11.1 % more all five fields measured had their plan, with 4.2 % one of three did not. Not a proven bound.
 * A tour with equal loads needs none of it.
 */
export const TOUR_RESERVE = 1 / 9;

const EPSILON = 1e-9;
const format = (value: number) => String(Number(value.toFixed(2)));

export interface TrainDelivery {
  readonly to: TrainStationDemand;
  readonly ratePerSecond: number;
  /** Visits in one sequence of the tour. */
  readonly trips: number;
}

/** Fewest trips that split a supply like the rates, or nothing when `TOUR_MAX_TRIPS` are not enough. */
export function tripCounts(rates: readonly number[]): number[] | undefined {
  const total = rates.reduce((sum, rate) => sum + rate, 0);
  for (let length = rates.length; length <= TOUR_MAX_TRIPS; length++) {
    const trips = rates.map((rate) => Math.max(1, Math.round(length * rate / total)));
    const sum = trips.reduce((a, b) => a + b, 0);
    if (sum > TOUR_MAX_TRIPS) continue;
    if (trips.every((count, index) => Math.abs(count / sum / (rates[index]! / total) - 1) <= TOUR_SHARE_ERROR + EPSILON)) return trips;
  }
  return undefined;
}

/** Order of the trips: each time the consumer that is furthest behind its share, the first of equals. */
export function tripOrder(trips: readonly number[]): number[] {
  const length = trips.reduce((sum, count) => sum + count, 0);
  const done = trips.map(() => 0);
  return Array.from({ length }, (_, index) => {
    // In whole numbers, so that equals are equal.
    const lags = trips.map((count, at) => (index + 1) * count - done[at]! * length);
    const next = lags.indexOf(Math.max(...lags));
    done[next]!++;
    return next;
  });
}

export interface TourRequest {
  readonly from: TrainStationDemand;
  readonly deliveries: ReadonlyArray<{ readonly to: TrainStationDemand; readonly rate: number }>;
  readonly cargo: number;
  /** Stand at the loading and at an unloading stop. */
  readonly loadSeconds: number;
  readonly unloadSeconds: number;
  readonly motion: TrainMotion;
  readonly tripMargin: number;
  /** Most rounds between two visits to the fuel stop, energy that may be used until then, and the way it is filled up. */
  readonly maxRounds: number;
  readonly usableMJ: number;
  readonly fuelSeconds: (energyMJ: number) => number;
  readonly distance: (fromSite: string, toSite: string) => number | undefined;
  /** Fuel stops that the tour may use; with `own` the only one is the tour's own and two trains go. */
  readonly depots: ReadonlyArray<{ readonly depot: TrainFuelDepot; readonly index: number; readonly hasRoom: boolean }>;
  readonly own: boolean;
  /** Seconds that a train waits on average for the trains of other suppliers at a stop. */
  readonly queueSeconds: (end: TrainStationDemand) => number;
}

export interface TourPlan {
  readonly deliveries: readonly TrainDelivery[];
  readonly trains: number;
  /** Mean over the trips of a sequence. */
  readonly roundSeconds: number;
  readonly depot?: TrainFuelDepot;
  readonly depotIndex: number;
  /** Most rounds between two visits to the fuel stop, and their mean. */
  readonly rounds: number;
  readonly meanRounds: number;
  readonly energyMJ: number;
  readonly fuelSeconds: number;
  /** One for each train. */
  readonly schedules: readonly TrainSchedule['records'][];
}

/** Trips before which a train calls at the fuel stop, evenly over whole sequences and at most `rounds` apart. */
function fuelCalls(length: number, rounds: number): { trips: number; calls: number[] } {
  if (rounds >= length) return { trips: Math.floor(rounds / length) * length, calls: [0] };
  const count = Math.ceil(length / rounds);
  return { trips: length, calls: Array.from({ length: count }, (_, index) => Math.floor(index * length / count)) };
}

/**
 * Trips, trains, fuel and schedules of a tour. Whatever does not fit is an issue that names the limit: `TRAIN_PLACES_SHORT`,
 * because without the tour the loading stop has no place for the trains of all its consumers. `needsDepot`: only a fuel stop
 * of its own is missing.
 */
export function planTour(request: TourRequest): { plan?: TourPlan; issues: ValidationIssue[]; needsDepot?: boolean } {
  const { from, deliveries, cargo, loadSeconds, unloadSeconds, motion, tripMargin, maxRounds, usableMJ, distance, own, queueSeconds } = request;
  const issue = (code: string, message: string): ValidationIssue => ({ code, severity: 'error', blockId: from.site, message });
  const names = deliveries.map(({ to }) => to.station).join(', ');
  if (from.kind === 'fluid') {
    return { issues: [issue('TRAIN_PLACES_SHORT', `${from.station} has ${deliveries.length} consumers (${names}): one train for several consumers carries items only. Give every consumer a supplier of its own`)] };
  }
  const trips = tripCounts(deliveries.map(({ rate }) => rate));
  if (!trips) {
    return { issues: [issue('TRAIN_PLACES_SHORT', `${from.station} supplies ${deliveries.map(({ to, rate }) => `${to.station} with ${format(rate)}/s`).join(', ')}: no sequence of at most ${TOUR_MAX_TRIPS} trips `
      + `splits that with an error of at most ${100 * TOUR_SHARE_ERROR} %. Give every consumer a supplier of its own that makes what it needs, or change the rates`)] };
  }
  const order = tripOrder(trips);
  const length = order.length;
  const seconds = (a: string, b: string) => tripMargin * motion.tripSeconds(distance(a, b)!);
  const energy = (a: string, b: string) => motion.tripEnergyMJ(distance(a, b)!);
  const ways = deliveries.map(({ to }) => ({
    seconds: loadSeconds + unloadSeconds + queueSeconds(to) + seconds(from.site, to.site) + seconds(to.site, from.site),
    energyMJ: energy(from.site, to.site) + energy(to.site, from.site)
  }));
  const total = deliveries.reduce((sum, { rate }) => sum + rate, 0);
  const base = queueSeconds(from) + order.reduce((sum, at) => sum + ways[at]!.seconds, 0) / length;

  const offers = request.depots.flatMap(({ depot, index, hasRoom }) => {
    if (deliveries.some(({ to }) => distance(to.site, depot.site) === undefined) || distance(depot.site, from.site) === undefined) return [];
    // What a call costs more than the direct way back, by the consumer before it.
    const detours = deliveries.map(({ to }) => ({
      seconds: seconds(to.site, depot.site) + seconds(depot.site, from.site) - seconds(to.site, from.site),
      energyMJ: energy(to.site, depot.site) + energy(depot.site, from.site) - energy(to.site, from.site),
      tiles: distance(to.site, depot.site)! + distance(depot.site, from.site)!
    }));
    const worst = Math.max(...detours.map(({ energyMJ }) => energyMJ));
    const most = Math.min(maxRounds, Math.floor((usableMJ - worst) / Math.max(...ways.map(({ energyMJ }) => energyMJ))));
    if (most < 1) return [];
    const { trips: planned, calls } = fuelCalls(length, own ? 1 : most);
    const parts = calls.map((start, at) => {
      const end = calls[at + 1] ?? planned;
      const visited = Array.from({ length: end - start }, (_, step) => order[(start + step) % length]!);
      const last = detours[visited[visited.length - 1]!]!;
      return { rounds: visited.length, last, energyMJ: visited.reduce((sum, to) => sum + ways[to]!.energyMJ, 0) + last.energyMJ };
    });
    const energyMJ = Math.max(...parts.map((part) => part.energyMJ));
    const fuelSeconds = request.fuelSeconds(energyMJ) + FUEL_IDLE_TICKS / 60;
    return [{
      depot, index, hasRoom, planned, calls, energyMJ, fuelSeconds, rounds: Math.max(...parts.map((part) => part.rounds)),
      roundSeconds: base + parts.reduce((sum, { last }) => sum + fuelSeconds + last.seconds, 0) / planned,
      tiles: detours.reduce((sum, { tiles }, at) => sum + tiles * trips[at]!, 0) / length
    }];
  }).sort((a, b) => a.tiles - b.tiles || a.index - b.index);
  const offer = offers.find(({ hasRoom }) => hasRoom) ?? offers[0];
  const issues: ValidationIssue[] = [];
  if (request.depots.length && !offer) {
    issues.push(issue('TRAIN_FUEL_RANGE', `Full tanks do not last for one round from ${from.station} to each of ${names} and the fuel stop`));
  }
  const roundSeconds = offer?.roundSeconds ?? base;
  const needed = Math.max(1, Math.ceil(total / cargo * roundSeconds - EPSILON));
  const needsDepot = !own && needed > 1 && offer !== undefined;
  if (own && needed > TOUR_MAX_TRAINS) {
    issues.push(issue('TRAIN_PLACES_SHORT', `${from.station} has to send ${format(total)}/s to ${names}: ${TOUR_MAX_TRAINS} trains, the most for one loading stop with several consumers, `
      + `carry at most ${format(TOUR_MAX_TRAINS * cargo / roundSeconds)}/s. Split the supplier`));
  } else if (needsDepot) {
    issues.push(issue('TRAIN_PLACES_SHORT', `${from.station} has to send ${format(total)}/s to ${names}: one train carries at most ${format(cargo / roundSeconds)}/s, a second one needs a fuel stop of their own to wait at`));
  }
  const trains = own ? TOUR_MAX_TRAINS : 1;
  const schedules = Array.from({ length: trains }, (_, index) => {
    // The second train is half a sequence behind.
    const shift = Math.floor(index * length / trains);
    return buildTourSchedule({
      loadStation: from.station, unloadStations: Array.from({ length: offer?.planned ?? length }, (_, trip) => deliveries[order[(trip + shift) % length]!]!.to.station),
      ...(offer && { fuel: { station: offer.depot.station, before: offer.calls } })
    });
  });
  return {
    issues, needsDepot,
    plan: {
      deliveries: deliveries.map(({ to, rate }, index) => ({ to, ratePerSecond: rate, trips: trips[index]! })), trains, roundSeconds,
      ...(offer && { depot: offer.depot }), depotIndex: offer?.index ?? -1, rounds: offer?.rounds ?? 1, meanRounds: offer ? offer.planned / offer.calls.length : 1,
      energyMJ: offer?.energyMJ ?? Math.max(...ways.map(({ energyMJ }) => energyMJ)), fuelSeconds: offer?.fuelSeconds ?? 0, schedules
    }
  };
}

/** The planned load of a tour and how long its train stays for it (`tourLoading`). */
export interface TourLoading {
  /** Items at which the arms of the loading stop stop, the same for every trip. */
  readonly load: number;
  /** The train leaves when nothing has moved for this long, or after the guard. */
  readonly idleSeconds: number;
  readonly guardSeconds: number;
}

/** What decides the load of a tour; a `TrainFlow` has all but the stand. */
export interface TourTimes {
  readonly ratePerSecond: number;
  readonly trains: number;
  readonly cargoPerTrip: number;
  /** Planned round with full wagons. */
  readonly roundSeconds: number;
  /** A full wagon at the arms: the loading stop and the unloading stops have the same ones. */
  readonly standSeconds: number;
}

/**
 * How long nothing has to move before a train that is short of its load may be sure that it is full. Goods come to the wagon
 * one hand at a time, the slower the supplier the farther apart. In the time for `IDLE_ITEMS` items every arm of the bank gets a
 * hand. Measured in Factorio 2.1.28 (2026-12-24): 10 s at 6 to 30/s, 84 s at 0.72/s, 360 s at 0.167/s, 600 s at 0.1/s.
 * It is short for a supplier that has run dry until its next raw train: 23 of 591 loads of a field for utility science were short, without
 * any loss at the outputs. Up to 120 s cost more than they brought (2026-12-27): 0.79/s instead of 1/s with the larger loads of longer
 * rounds, 0.98/s instead of 1.06/s with the same loads, where a supplier of five workshops made 18 trips an hour instead of 23.
 */
export function tourIdleSeconds(ratePerSecond: number): number {
  return Math.max(MIN_IDLE_SECONDS, Math.ceil(IDLE_ITEMS / ratePerSecond - EPSILON));
}
const MIN_IDLE_SECONDS = 10;
/**
 * The slowest tour measured with equal loads. The train also stands idle for this long once at the start, when the workshop has
 * nothing yet and the train for its raw material may be behind it: below 0.1/s the field would start later and later.
 */
const MAX_IDLE_SECONDS = 600;
/** The items by which the chests of a wagon may differ (`BALANCE_SLACK` in `stationSiding.ts`). */
const IDLE_ITEMS = 60;

/** A round with this load, without the idle time: only the stands depend on the load. */
export function tourRoundSeconds({ roundSeconds, standSeconds, cargoPerTrip }: TourTimes, load: number): number {
  return roundSeconds - 2 * standSeconds * (1 - load / cargoPerTrip);
}

/**
 * Whether the trains of a tour keep up with this load: in the time in which its consumers use up what its trains bring, each
 * of them loads, stands idle, goes to a consumer, unloads and comes back. Without the idle time in this sum a tour of 0.1/s
 * brought 65 % of its plan (measured 2026-12-24).
 */
export function tourKeepsUp(tour: TourTimes, { load, idleSeconds }: Pick<TourLoading, 'load' | 'idleSeconds'>): boolean {
  return tourRoundSeconds(tour, load) + idleSeconds <= tour.trains * load / tour.ratePerSecond + EPSILON;
}

/**
 * The same load for every trip of a tour: what its consumers use up in a planned round and the idle time, but at most `most`,
 * which is what the raw material on the siding allows (`tourLoadings`). Nothing when the tour needs full wagons, is slower than
 * the idle time allows, or cannot keep up with `most`: it then keeps the schedule 'full or time', where a load is what was made
 * since the last trip, and its supplier needs something to spare (`tourReserveIssues`).
 */
export function tourLoading(tour: TourTimes, most = Infinity): TourLoading | undefined {
  const { ratePerSecond, trains, cargoPerTrip, roundSeconds } = tour;
  const idleSeconds = tourIdleSeconds(ratePerSecond);
  const load = Math.min(Math.ceil(ratePerSecond * (roundSeconds + idleSeconds) / trains - EPSILON), Math.floor(most + EPSILON));
  if (idleSeconds > MAX_IDLE_SECONDS || load < 1 || load >= cargoPerTrip || !tourKeepsUp(tour, { load, idleSeconds })) return undefined;
  // At worst the chests are empty when the train comes and all of the load has to be made while it stands there.
  return { load, idleSeconds, guardSeconds: Math.ceil(1.25 * load / ratePerSecond - EPSILON) + 10 + idleSeconds };
}

/**
 * Workshops whose trains can wait for each other for ever. A train that has no free place at its next stop stays where it
 * stands and holds its workshop. When it stands in X and goes to Y next, while another one stands in Y and goes to X
 * next (or round a longer ring), nobody moves. One train cannot stand at two places, so every step of the ring has to
 * belong to another train; stops outside the workshops hold every train that comes and break the ring.
 */
export function trainWaitCycle(
  trains: readonly TrainSchedule['records'][], workshopOf: (station: string) => string | undefined
): string[] | undefined {
  const steps = new Map<string, Map<string, Set<number>>>();
  trains.forEach((records, train) => records.forEach(({ station }, index) => {
    const from = workshopOf(station);
    const to = workshopOf(records[(index + 1) % records.length]!.station);
    if (from === undefined || to === undefined || from === to) return;
    const row = steps.get(from) ?? new Map<string, Set<number>>();
    steps.set(from, row.set(to, (row.get(to) ?? new Set<number>()).add(train)));
  }));
  const search = (path: readonly string[], used: ReadonlySet<number>): string[] | undefined => {
    for (const [to, by] of steps.get(path[path.length - 1]!) ?? []) {
      if (to !== path[0] && path.includes(to)) continue;
      for (const train of by) {
        if (used.has(train)) continue;
        if (to === path[0]) return [...path];
        const found = search([...path, to], new Set([...used, train]));
        if (found) return found;
      }
    }
    return undefined;
  };
  for (const start of [...steps.keys()].sort()) {
    const found = search([start], new Set());
    if (found) return found;
  }
  return undefined;
}

/** How many times the planned rate the machines of a workshop can make: the recipe with the fewest to spare sets it. */
export function machineReserve({ entities, composition }: Pick<CompactBlueprint, 'entities' | 'composition'>): number {
  const recipes = new Map<string, { exact: number; planned: number }>();
  for (const { recipeId, exactMachineCount, ceilMachineCount } of composition.blocks.flatMap(({ production }) => production)) {
    const { exact, planned } = recipes.get(recipeId) ?? { exact: 0, planned: 0 };
    recipes.set(recipeId, { exact: exact + exactMachineCount, planned: planned + ceilMachineCount });
  }
  // Furnaces keep no recipe: for them the plan has to do.
  return Math.min(...[...recipes].map(([id, { exact, planned }]) => (entities.filter(({ recipeId }) => recipeId === id).length || planned) / exact));
}

/**
 * A tour whose supplier has less to spare than `TOUR_RESERVE`: its consumers may get less than planned. Not one in `loadings`
 * (`tourLoadings`), whose loads are equal. In the game (2.1.28, 2026-12-24, 4 h) 0.19 grenades/s without a reserve gave the
 * larger consumer 92.0 % of its plan with unequal loads and 98.3 % with equal ones.
 */
export function tourReserveIssues(
  flows: readonly TrainFlow[], workshops: ReadonlyArray<{ readonly stations: readonly string[]; readonly reserve: number }>,
  loadings?: ReadonlyMap<string, TourLoading>
): ValidationIssue[] {
  return flows.flatMap(({ id, from, deliveries, ratePerSecond, capacityPerSecond }): ValidationIssue[] => {
    if (loadings?.has(id)) return [];
    const reserve = workshops.find(({ stations }) => stations.includes(from.station))?.reserve;
    if (!deliveries || reserve === undefined) return [];
    const most = Math.min(reserve * ratePerSecond, capacityPerSecond);
    if (most >= ratePerSecond * (1 + TOUR_RESERVE) - 1e-6) return [];
    return [{
      code: 'TRAIN_TOUR_RESERVE', severity: 'warning', blockId: from.site,
      message: `${from.station} sends at most ${format(most)}/s for the ${format(ratePerSecond)}/s that ${deliveries.map(({ to }) => to.station).join(', ')} need: its trips are in proportion, but its loads differ, and a consumer can get about 10 % less than planned. Choose rates that leave the supplier ${format(100 * TOUR_RESERVE)} % to spare, or give every consumer a supplier of its own`
    }];
  });
}

/**
 * A tour whose supplier gets its own material by a tour. Between two trips such a supplier can run dry, and when nothing moves
 * for the idle time its train leaves with less than the equal load, down to nothing. In the game (2.1.28, 2026-12-24, 4 h) one of
 * two inserter workshops behind an iron tour and a circuit tour made 90 % of its plan at 0.05/s and 97 % at 0.25/s. The iron
 * workshop had 13 % to spare in the first field and nothing in the second, so a reserve is not known to help. A train that
 * waits for its load by the count of the goods would not leave early, but the codec has no such condition.
 */
export function tourChainIssues(
  flows: readonly TrainFlow[], workshops: ReadonlyArray<{ readonly stations: readonly string[] }>
): ValidationIssue[] {
  return flows.flatMap(({ from, deliveries }): ValidationIssue[] => {
    const own = workshops.find(({ stations }) => stations.includes(from.station))?.stations;
    const stop = deliveries && own && flows.flatMap((flow) => flow.deliveries ?? []).find(({ to }) => own.includes(to.station))?.to.station;
    return stop === undefined ? [] : [{
      code: 'TRAIN_TOUR_CHAIN', severity: 'warning', blockId: from.site,
      message: `${from.station} serves ${deliveries!.map(({ to }) => to.station).join(', ')} in turns, and ${stop} is served in turns too: between two trips the workshop can run out of material and send a smaller load, so a consumer can get up to 10 % less than planned. To be sure, give every consumer a supplier of its own`
    }];
  });
}

/**
 * Where several trains share a workshop stop, only its train limit keeps them off the main line (`balanceTrains`). That works
 * unless workshops wait for each other in a ring, and with at most two trains for a stop with the circuit of a block cap: when
 * a train leaves, two more that wait for the same stop could get in at once (`blockCap.ts`). Fields without a shared stop
 * have nothing to check here.
 */
export function sharedStopIssues(
  flows: readonly TrainFlow[], workshops: ReadonlyArray<{ readonly id: string; readonly stations: readonly string[]; readonly circuit: boolean }>
): ValidationIssue[] {
  const due = new Map<string, number>();
  for (const { from, to, deliveries, trains } of flows) {
    for (const { station } of [from, ...(deliveries?.map((delivery) => delivery.to) ?? [to])]) due.set(station, (due.get(station) ?? 0) + trains);
  }
  const dueAt = (station: string) => due.get(station) ?? 0;
  if (!flows.some(({ deliveries }) => deliveries) && !workshops.some(({ stations }) => stations.some((station) => dueAt(station) > 1))) return [];
  const issues: ValidationIssue[] = workshops.flatMap(({ stations, circuit }) => circuit ? stations.filter((station) => dueAt(station) > 2) : []).map((station) => ({
    code: 'TRAIN_PLACES_SHORT', severity: 'error', blockId: station,
    message: `${dueAt(station)} trains come to ${station}: the shared train limit of its block is safe for at most 2. Use fewer, larger suppliers`
  }));
  const workshopOf = new Map(workshops.flatMap(({ id, stations }) => stations.map((station) => [station, id] as const)));
  const ring = trainWaitCycle(flows.flatMap(({ schedule, schedules, trains }) => schedules ?? Array.from({ length: trains }, () => schedule)), (station) => workshopOf.get(station));
  if (ring) {
    issues.push({
      code: 'TRAIN_DEADLOCK_RISK', severity: 'error',
      message: `The trains of the workshops ${[...ring, ring[0]!].join(' -> ')} can wait for each other for ever: each holds the place that the next one needs. Take one of these items from outside`
    });
  }
  return issues;
}
