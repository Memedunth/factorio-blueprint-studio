import type { BeltTier, IGameDataCatalog, TrainSchedule, ValidationIssue } from '@fbs/ir';
import { fluidStationPlan } from './fluidStation.js';
import { findFluidWagon } from './fluidWagon.js';
import { fuelRatePerSecond } from './fuelStation.js';
import { buildRailwayStation } from './station.js';
import { createTrainMotion, trainName, type TrainConsist, type TrainMotion, type TrainPhysics } from './trainMotion.js';
import { FUEL_IDLE_TICKS, buildTrainSchedule } from './trainSchedule.js';
import { planTour, type TrainDelivery } from './trainTours.js';

/** What one place of the field gives away or takes. */
export interface TrainStationDemand {
  /** Place in the field; also the key for distances and places. */
  readonly site: string;
  /** Name of the stop. Every place has its own one: the schedule has no other way to tell two places apart. */
  readonly station: string;
  readonly mode: 'load' | 'unload';
  readonly resourceId: string;
  readonly kind: 'item' | 'fluid';
  readonly ratePerSecond: number;
  /** Items per slot of a wagon. */
  readonly stackSize?: number;
}

export interface TrainFuelDepot {
  readonly site: string;
  readonly station: string;
}

/** The field as the balance sees it. */
export interface TrainField {
  /** Track from the front of a train at one stop to its front at the other; `undefined` without a way. */
  distanceTiles(fromSite: string, toSite: string): number | undefined;
  /** Trains of this length that the track of the place holds outside the main line, the one at the stop included. */
  places(site: string, train: TrainConsist): number;
  /** Distance between the fronts of two trains in the queue. */
  placeTiles(site: string, train: TrainConsist): number;
  /** Most trains that cannot block each other: `deadlock.trains - 1` for fields with rings, nothing for ringless ones. */
  readonly maxTrains?: number;
}

export interface TrainBalanceOptions {
  readonly physics: TrainPhysics;
  /** Trains to choose from. */
  readonly trains: readonly TrainConsist[];
  readonly beltTier?: BeltTier;
  /** Real trips over the ideal ones: trains brake at junctions for each other. */
  readonly tripMargin?: number;
  /** Fuel that a train takes along over the fuel that ideal trips need: every stop on the way costs one more start. */
  readonly fuelMargin?: number;
  /** Most rounds between two visits to the fuel stop. The schedule grows by two stations per round. */
  readonly maxRounds?: number;
  /**
   * Who supplies whom, by site, when the caller has decided it. Used only where the nearest-first plan brings trains of
   * several routes to a stop with one place; then these routes replace that plan, and stops may be shared (`trainTours.ts`).
   */
  readonly links?: readonly TrainLink[];
  /** `links` are the plan of the request and not a guess of the caller: they hold everywhere, and no other plan is made. */
  readonly linksDecided?: boolean;
  /** Sites of stops where the locomotive is filled up while its wagon is loaded or unloaded: their routes need no fuel stop. */
  readonly fuelled?: ReadonlySet<string>;
  /** Fuel stops that belong to the tour of one loading stop alone: its site and the site of the depot. No other train goes there. */
  readonly tourDepots?: ReadonlyMap<string, string>;
}

export interface TrainLink {
  readonly from: string;
  readonly to: string;
  readonly ratePerSecond: number;
}

export interface TrainFlow {
  readonly id: string;
  readonly from: TrainStationDemand;
  /** With `deliveries` the first of them. */
  readonly to: TrainStationDemand;
  /** All consumers of the loading stop when one train serves several of them in turn. */
  readonly deliveries?: readonly TrainDelivery[];
  readonly ratePerSecond: number;
  readonly train: TrainConsist;
  readonly wagonId: string;
  readonly cargoPerTrip: number;
  /**
   * What every trip of a tour brings when its loading stop stops at that number (`tourLoadings`). Without it a train takes what is
   * there when its time is up, a full wagon at most.
   */
  readonly loadPerTrip?: number;
  /** The unloading stop opens only while a full load fits (`openForFullLoad`): until then the train stands full where it loads. */
  readonly waitsForRoom?: true;
  /** How long the train stays at its unloading stop outside the workshops at least, part of `roundSeconds` (`restOutside`). */
  readonly restSeconds?: number;
  readonly trains: number;
  /** One round with its share of the way to the fuel stop and of the queues in front of shared stops. */
  readonly roundSeconds: number;
  /** What the trains carry when there is always cargo, and what one train less would carry. */
  readonly capacityPerSecond: number;
  readonly capacityOneLess: number;
  readonly fuelDepot?: TrainFuelDepot;
  readonly rounds: number;
  /** Energy of one locomotive between two visits to the fuel stop, without the margin. */
  readonly energyMJ: number;
  readonly schedule: TrainSchedule['records'];
  /** One schedule per train where they differ; `schedule` is the first. */
  readonly schedules?: readonly TrainSchedule['records'][];
}

export interface TrainStationLoad {
  readonly site: string;
  readonly station: string;
  /** Trains that have the stop in their schedule. More than its places only at a shared stop with a train limit. */
  readonly trains: number;
  readonly places: number;
  /** Share of the time in which a train occupies the stop. */
  readonly utilisation: number;
  /** Most that this stop passes with the chosen train. */
  readonly maxRatePerSecond?: number;
  /** Fuel that the depot hands out on average. */
  readonly fuelPerSecond?: number;
}

export interface TrainBalance {
  readonly flows: readonly TrainFlow[];
  readonly stations: readonly TrainStationLoad[];
  readonly trains: number;
  readonly issues: readonly ValidationIssue[];
  /** Sites of loading stops whose tour needs a second train and for that an entry in `tourDepots`. */
  readonly tourDepotsNeeded?: readonly string[];
}

interface Handling {
  readonly wagonId: string;
  readonly cargo: number;
  readonly standSeconds: number;
  /** Limit of the belts or pipes behind the buffers. */
  readonly throughput: number;
}

type PlannedFlow = TrainFlow & { readonly depotIndex: number; readonly fuelSeconds: number; readonly meanRounds: number };

interface Pair {
  readonly from: TrainStationDemand;
  readonly to: TrainStationDemand;
  readonly rate: number;
}

const DEFAULT_TRIP_MARGIN = 1.15;
const DEFAULT_FUEL_MARGIN = 2;
const DEFAULT_MAX_ROUNDS = 8;
const EPSILON = 1e-9;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const format = (value: number) => String(Number(value.toFixed(2)));

/** What one visit of a train moves and how long it takes, from the equipment of the station builders. */
export function trainHandling(
  catalog: IGameDataCatalog, demand: Pick<TrainStationDemand, 'resourceId' | 'kind' | 'stackSize' | 'mode'>, wagons: number, beltTier: BeltTier = 'yellow'
): Handling {
  if (demand.kind === 'fluid') {
    const plan = fluidStationPlan(catalog, wagons);
    return { wagonId: findFluidWagon(catalog)!.id, cargo: plan.volumePerVisit, standSeconds: plan.standSeconds, throughput: plan.ratePerSecond };
  }
  const wagon = (catalog.listRailways?.() ?? []).find(({ rollingStock }) => rollingStock?.inventorySize !== undefined);
  const slots = wagon?.rollingStock?.inventorySize;
  if (!wagon || !slots || !demand.stackSize) throw new Error(`Missing wagon slots or stack size for ${demand.resourceId}`);
  const { ports } = buildRailwayStation(catalog, { station: 'plan', mode: demand.mode, itemId: demand.resourceId, wagonCount: wagons, beltTier });
  const arm = catalog.getEntity('bulk-inserter').directItemsPerSecond!;
  const cargo = wagons * slots * demand.stackSize;
  return {
    wagonId: wagon.id, cargo, standSeconds: cargo / (ports!.length * arm), throughput: ports!.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0)
  };
}

interface Way {
  from: TrainStationDemand;
  to: TrainStationDemand;
  tiles: number;
  rate: number;
}

/**
 * A consumer's only supplier may already serve another stop that has alternatives. Follow
 * alternating unused and assigned routes to spare supply, keeping every earlier total intact.
 */
function reroute(target: TrainStationDemand, ways: Way[], left: Map<TrainStationDemand, number>): boolean {
  const queue = [target];
  const via = new Map<TrainStationDemand, Way>();
  for (const stop of queue) {
    for (const way of ways) {
      const next = stop === way.to ? way.from : stop === way.from && way.rate > EPSILON ? way.to : undefined;
      if (!next || next === target || via.has(next)) continue;
      via.set(next, way);
      if (next.mode === 'load' && left.get(next)! > EPSILON) {
        let rate = Math.min(left.get(target)!, left.get(next)!);
        const path: Way[] = [];
        for (let at = next; at !== target;) {
          const edge = via.get(at)!;
          path.push(edge);
          if (at === edge.to) rate = Math.min(rate, edge.rate);
          at = at === edge.from ? edge.to : edge.from;
        }
        path.forEach((edge, index) => { edge.rate += index % 2 === 0 ? rate : -rate; });
        left.set(target, left.get(target)! - rate);
        left.set(next, left.get(next)! - rate);
        return true;
      }
      queue.push(next);
    }
  }
  return false;
}

/**
 * Nearest supplier first, whatever the order of the request. When that leaves a consumer short, supply that others can do
 * without is moved to it, so a shortage is reported only for what no plan can deliver.
 */
function pairDemands(demands: readonly TrainStationDemand[], field: TrainField, issues: ValidationIssue[]): Pair[] {
  const pairs: Pair[] = [];
  const keys = [...new Set(demands.map(({ kind, resourceId }) => `${kind}:${resourceId}`))].sort(byText);
  for (const key of keys) {
    const own = demands.filter(({ kind, resourceId }) => `${kind}:${resourceId}` === key);
    const consumers = own.filter(({ mode }) => mode === 'unload').sort((a, b) => byText(a.site, b.site));
    const left = new Map(own.map((demand) => [demand, demand.ratePerSecond]));
    const ways = own.filter(({ mode }) => mode === 'load').flatMap((from) => consumers.flatMap((to) => {
      const there = field.distanceTiles(from.site, to.site);
      const back = field.distanceTiles(to.site, from.site);
      return there === undefined || back === undefined ? [] : [{ from, to, tiles: there + back, rate: 0 }];
    })).sort((a, b) => a.tiles - b.tiles || byText(a.from.site, b.from.site) || byText(a.to.site, b.to.site));
    for (const way of ways) {
      const { from, to } = way;
      const rate = Math.min(left.get(from)!, left.get(to)!);
      if (rate <= EPSILON) continue;
      way.rate = rate;
      left.set(from, left.get(from)! - rate);
      left.set(to, left.get(to)! - rate);
    }
    for (const to of consumers) while (left.get(to)! > EPSILON && reroute(to, ways, left));
    for (const { from, to, rate } of ways) if (rate > EPSILON) pairs.push({ from, to, rate });
    for (const to of consumers) {
      const missing = left.get(to)!;
      if (missing > EPSILON) {
        issues.push({ code: 'TRAIN_SUPPLY_SHORT', severity: 'error', blockId: to.site, message: `${to.station} needs ${format(missing)}/s more ${to.resourceId} than the loading stations can send` });
      }
    }
  }
  return pairs;
}

/** The routes that the caller has decided, as far as there is a way there and back. */
function linkedPairs(links: readonly TrainLink[], demands: readonly TrainStationDemand[], field: TrainField, issues: ValidationIssue[]): Pair[] {
  const bySite = new Map(demands.map((demand) => [demand.site, demand]));
  return links.flatMap(({ from: fromSite, to: toSite, ratePerSecond }) => {
    const [from, to] = [bySite.get(fromSite), bySite.get(toSite)];
    if (from?.mode !== 'load' || to?.mode !== 'unload' || from.kind !== to.kind || from.resourceId !== to.resourceId) throw new Error(`Invalid link ${fromSite} -> ${toSite}`);
    if (field.distanceTiles(fromSite, toSite) === undefined || field.distanceTiles(toSite, fromSite) === undefined) {
      issues.push({ code: 'TRAIN_SUPPLY_SHORT', severity: 'error', blockId: toSite, message: `${to.station} needs ${format(ratePerSecond)}/s of ${to.resourceId} from ${from.station}, but no track leads there and back` });
      return [];
    }
    return [{ from, to, rate: ratePerSecond }];
  });
}

/** Pairs that share a place, because all trains of a place have the length its station is built for. */
function groupPairs(pairs: readonly Pair[]): Pair[][] {
  const groups: Pair[][] = [];
  for (const pair of pairs) {
    const touching = groups.filter((group) => group.some(({ from, to }) => from === pair.from || to === pair.to));
    const joined = [...touching.flat(), pair];
    for (const group of touching) groups.splice(groups.indexOf(group), 1);
    groups.push(joined);
  }
  return groups;
}

/**
 * Trains, queues, fuel stops and schedules for the demands of a field.
 *
 * The rule that keeps the main line free: at every place the trains that have it in their schedule are at most as many
 * as its track holds. Then all of them may come at once and still nobody waits outside, whatever the trains do.
 *
 * Only with `links` a stop with one place may have more trains, because its train limit (one train, or the cap of its
 * block) lets a train start only when there is room. The others wait where they stand: at their own loading stop, or at
 * the fuel stop that the two trains of a tour have for themselves. The caller has to give these stops that limit and to
 * rule out that workshops wait for each other in a ring (`trainWaitCycle`).
 */
export function balanceTrains(
  catalog: IGameDataCatalog, demands: readonly TrainStationDemand[], depots: readonly TrainFuelDepot[], field: TrainField, options: TrainBalanceOptions
): TrainBalance {
  const { physics, trains: choices, beltTier, tripMargin = DEFAULT_TRIP_MARGIN, fuelMargin = DEFAULT_FUEL_MARGIN, maxRounds = DEFAULT_MAX_ROUNDS, links, linksDecided = false, tourDepots, fuelled } = options;
  if (!choices.length) throw new Error('No trains to choose from');
  if (!(tripMargin >= 1) || !(fuelMargin >= 1)) throw new Error('Margins are factors of at least 1');
  if (linksDecided && !links) throw new Error('Decided links are missing');
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error(`Invalid number of rounds: ${maxRounds}`);
  const sites = [...demands, ...depots];
  for (const key of ['site', 'station'] as const) {
    if (new Set(sites.map((site) => site[key])).size < sites.length) throw new Error(`Every place needs its own ${key}`);
  }
  for (const { station, ratePerSecond } of demands) {
    if (!(ratePerSecond > 0) || !Number.isFinite(ratePerSecond)) throw new Error(`Invalid rate of ${station}`);
  }
  const fuelValue = catalog.getFuelValueMJ?.(physics.fuel.itemId);
  if (!fuelValue) throw new Error(`Expected a fuel: ${physics.fuel.itemId}`);
  const tankMJ = physics.locomotive.fuelSlots * physics.fuel.stackSize * fuelValue;
  const fuelRate = fuelRatePerSecond(catalog);

  const issues: ValidationIssue[] = [];
  const flows: TrainFlow[] = [];
  const stations: TrainStationLoad[] = [];
  const tourDepotsNeeded: string[] = [];
  const depotUse = depots.map((depot) => ({ depot, trains: 0, utilisation: 0, fuelPerSecond: 0, places: Infinity }));
  const nearestIssues: ValidationIssue[] = [];
  const nearest = linksDecided ? [] : pairDemands(demands, field, nearestIssues);
  const routesAt = (pairs: readonly Pair[], end: TrainStationDemand) => pairs.filter(({ from, to }) => from === end || to === end).length;
  // One place per stop does not depend on the train: a longer one never gets more.
  const linked = linksDecided || links !== undefined && demands.some((end) => field.places(end.site, choices[0]!) === 1 && routesAt(nearest, end) > 1);
  const groups = groupPairs(linked ? linkedPairs(links!, demands, field, issues) : nearest);
  if (!linked) issues.push(...nearestIssues);
  /** A stop with one place where a train may be due while another one stands there: several routes or both trains of a tour. */
  const isShared = (pairs: readonly Pair[], end: TrainStationDemand, train: TrainConsist) => linked && field.places(end.site, train) === 1
    && (routesAt(pairs, end) > 1 || pairs.some(({ from, to }) => to === end && tourDepots?.has(from.site)));
  const ownDepots = new Set(tourDepots?.values());
  if (groups.some((group) => group.some(({ from, to }) => !fuelled?.has(from.site) && !fuelled?.has(to.site))) && !depots.length) {
    issues.push({ code: 'TRAIN_NO_FUEL_DEPOT', severity: 'error', message: 'The field has no fuel stop: its trains run out of fuel' });
  }

  const planGroup = (pairs: readonly Pair[], train: TrainConsist) => {
    const found: ValidationIssue[] = [];
    const depotsNeeded: string[] = [];
    const handling = trainHandling(catalog, pairs[0]!.from, train.wagons, beltTier);
    const unloading = trainHandling(catalog, pairs[0]!.to, train.wagons, beltTier);
    const motion = createTrainMotion(train, handling.wagonId, physics, catalog);
    const ends = [...new Set(pairs.flatMap(({ from, to }) => [from, to]))];
    /** Time of one visit at which the next train stands at the stop. */
    const occupied = new Map(ends.map((end) => {
      const { standSeconds } = end.mode === 'load' ? handling : unloading;
      if (!isShared(pairs, end, train)) return [end, standSeconds + replaceSeconds(motion, field.placeTiles(end.site, train))];
      // The next train of a shared stop does not wait behind this one: it comes from its loading stop or its own fuel stop.
      const start = end.mode === 'load' ? tourDepots?.get(end.site) : undefined;
      const ways = end.mode === 'unload' ? pairs.filter(({ to }) => to === end).map(({ from }) => field.distanceTiles(from.site, end.site)!)
        : [start === undefined ? undefined : field.distanceTiles(start, end.site)];
      return [end, standSeconds + Math.max(...ways.map((tiles) => tiles === undefined ? replaceSeconds(motion, field.placeTiles(end.site, train)) : tripMargin * motion.tripSeconds(tiles)))];
    }));
    const tripsOf = (rate: number) => rate / handling.cargo;
    const load = ends.map((end) => {
      const rate = pairs.filter(({ from, to }) => from === end || to === end).reduce((sum, pair) => sum + pair.rate, 0);
      const { throughput } = end.mode === 'load' ? handling : unloading;
      const maxRate = Math.min(throughput, handling.cargo / occupied.get(end)!);
      if (rate > maxRate + EPSILON) {
        found.push({
          code: 'TRAIN_STATION_OVERLOADED', severity: 'error', blockId: end.site,
          message: `${end.station} has to pass ${format(rate)}/s of ${end.resourceId}, one stop passes at most ${format(maxRate)}/s with ${trainName(train)} trains: split it into ${Math.ceil(rate / maxRate - EPSILON)} stations`
        });
      }
      return { end, rate, maxRate, utilisation: tripsOf(rate) * occupied.get(end)! };
    });

    const free = depotUse.map(({ trains }) => trains);
    /** Mean wait for the trains of other routes at a stop; two trains of one tour wait for each other too. */
    const queueAt = (end: TrainStationDemand, rate: number) => {
      const others = load.find((item) => item.end === end)!.utilisation - tripsOf(rate) * occupied.get(end)!;
      return others <= EPSILON ? 0 : occupied.get(end)! * others / (2 * Math.max(1 - others, 0.1));
    };
    const planTourOf = (from: TrainStationDemand): PlannedFlow[] => {
      const deliveries = pairs.filter((pair) => pair.from === from);
      const rate = deliveries.reduce((sum, pair) => sum + pair.rate, 0);
      const ownSite = tourDepots?.get(from.site);
      const { plan, issues: tourIssues, needsDepot } = planTour({
        from, deliveries, cargo: handling.cargo, loadSeconds: handling.standSeconds, unloadSeconds: unloading.standSeconds, motion, tripMargin, maxRounds,
        usableMJ: tankMJ / fuelMargin, fuelSeconds: (energyMJ) => energyMJ / fuelValue / fuelRate, distance: (a, b) => field.distanceTiles(a, b),
        depots: depots.map((depot, index) => ({ depot, index, hasRoom: free[index]! < field.places(depot.site, train) }))
          .filter(({ depot }) => ownSite === undefined ? !ownDepots.has(depot.site) : depot.site === ownSite),
        own: ownSite !== undefined,
        queueSeconds: (end) => queueAt(end, (end === from ? rate : deliveries.find(({ to }) => to === end)!.rate) / (ownSite === undefined ? 1 : 2))
      });
      found.push(...tourIssues);
      if (needsDepot) depotsNeeded.push(from.site);
      if (!plan) return [];
      if (plan.depot) free[plan.depotIndex]! += plan.trains;
      const limit = load.find(({ end }) => end === from)!.maxRate;
      const capacity = (trains: number) => Math.min(limit, trains * handling.cargo / plan.roundSeconds);
      return [{
        id: `${from.station} - ${deliveries.map(({ to }) => to.station).join(' + ')}`, from, to: deliveries[0]!.to, deliveries: plan.deliveries, ratePerSecond: rate, train,
        wagonId: handling.wagonId, cargoPerTrip: handling.cargo, trains: plan.trains, roundSeconds: plan.roundSeconds,
        capacityPerSecond: capacity(plan.trains), capacityOneLess: capacity(plan.trains - 1), ...(plan.depot && { fuelDepot: plan.depot }),
        rounds: plan.rounds, meanRounds: plan.meanRounds, energyMJ: plan.energyMJ, depotIndex: plan.depotIndex, fuelSeconds: plan.fuelSeconds,
        schedule: plan.schedules[0]!, ...(plan.schedules.length > 1 && { schedules: plan.schedules })
      }];
    };
    const planPair = ({ from, to, rate }: Pair): PlannedFlow => {
      const there = field.distanceTiles(from.site, to.site)!;
      const back = field.distanceTiles(to.site, from.site)!;
      // Trains of other flows at a shared stop arrive at any moment; on average a train waits like at a counter with a
      // fixed service time, but never for more than the trains that the other flows have.
      const queue = queueAt(from, rate) + queueAt(to, rate);
      const refuelled = [from, to].filter(({ site }) => fuelled?.has(site)).map(({ station }) => station);
      const base = handling.standSeconds + unloading.standSeconds + queue + refuelled.length * FUEL_IDLE_TICKS / 60 + tripMargin * (motion.tripSeconds(there) + motion.tripSeconds(back));
      const baseMJ = motion.tripEnergyMJ(there) + motion.tripEnergyMJ(back);
      const sizes = (depotIndex: number) => {
        const { depot } = depotUse[depotIndex]!;
        const into = field.distanceTiles(to.site, depot.site);
        const out = field.distanceTiles(depot.site, from.site);
        if (into === undefined || out === undefined) return undefined;
        const detourMJ = motion.tripEnergyMJ(into) + motion.tripEnergyMJ(out) - motion.tripEnergyMJ(back);
        const rounds = Math.min(maxRounds, Math.floor((tankMJ / fuelMargin - detourMJ) / baseMJ));
        if (rounds < 1) return undefined;
        const energyMJ = rounds * baseMJ + detourMJ;
        const fuelSeconds = energyMJ / fuelValue / fuelRate + FUEL_IDLE_TICKS / 60;
        const detour = fuelSeconds + tripMargin * (motion.tripSeconds(into) + motion.tripSeconds(out) - motion.tripSeconds(back));
        return { depotIndex, rounds, energyMJ, fuelSeconds, round: base + detour / rounds, tiles: into + out };
      };
      const trainsFor = (round: number) => Math.max(1, Math.ceil(tripsOf(rate) * round - EPSILON));
      const ownFuel = refuelled.length > 0;
      const offers = ownFuel ? [] : depots.map(({ site }, index) => ownDepots.has(site) ? undefined : sizes(index)).filter((offer) => offer !== undefined).sort((a, b) => a.tiles - b.tiles || a.depotIndex - b.depotIndex);
      const fits = offers.find(({ depotIndex, round }) => free[depotIndex]! + trainsFor(round) <= field.places(depots[depotIndex]!.site, train));
      const offer = fits ?? offers[0];
      if ((ownFuel ? 2 * baseMJ * fuelMargin > tankMJ : depots.length) && !offer) {
        found.push({ code: 'TRAIN_FUEL_RANGE', severity: 'error', blockId: from.site, message: `Full tanks of ${physics.fuel.itemId} do not last for one round ${from.station} - ${to.station} with a margin of ${format(fuelMargin)}` });
      }
      const round = offer?.round ?? base;
      const count = trainsFor(round);
      if (offer) free[offer.depotIndex]! += count;
      const limit = Math.min(...[from, to].map((end) => load.find((item) => item.end === end)!.maxRate));
      const capacity = (trains: number) => Math.min(limit, trains * handling.cargo / round);
      const depot = offer && depots[offer.depotIndex]!;
      const rounds = offer?.rounds ?? 1;
      return {
        id: `${from.station} - ${to.station}`, from, to, ratePerSecond: rate, train, wagonId: handling.wagonId, cargoPerTrip: handling.cargo,
        trains: count, roundSeconds: round, capacityPerSecond: capacity(count), capacityOneLess: capacity(count - 1),
        ...(depot && { fuelDepot: depot }), rounds, meanRounds: rounds, energyMJ: offer?.energyMJ ?? baseMJ, depotIndex: offer?.depotIndex ?? -1, fuelSeconds: offer?.fuelSeconds ?? 0,
        schedule: buildTrainSchedule({ loadStation: from.station, unloadStation: to.station, rounds, ...(ownFuel && { refuelsAt: new Set(refuelled) }), ...(depot && { fuelStation: depot.station }) })
      };
    };
    const isTour = (from: TrainStationDemand) => isShared(pairs, from, train);
    const planned = pairs.flatMap((pair, index) => !isTour(pair.from) ? [planPair(pair)]
      : pairs.findIndex(({ from }) => from === pair.from) === index ? planTourOf(pair.from) : []);

    const used = load.map(({ end, maxRate, utilisation }): TrainStationLoad => {
      const trains = planned.filter(({ from, to, deliveries }) => from === end || to === end || deliveries?.some((delivery) => delivery.to === end))
        .reduce((sum, flow) => sum + flow.trains, 0);
      const places = field.places(end.site, train);
      if (trains > places && !isShared(pairs, end, train)) found.push(tooFewPlaces(end.site, end.station, trains, places, train));
      return { site: end.site, station: end.station, trains, places, utilisation, maxRatePerSecond: maxRate };
    });
    depots.forEach((depot, index) => {
      if (free[index] === depotUse[index]!.trains) return;
      const places = field.places(depot.site, train);
      if (free[index]! > places) found.push(tooFewPlaces(depot.site, depot.station, free[index]!, places, train));
    });
    const carriages = planned.reduce((sum, { trains }) => sum + trains * (train.front + train.wagons + train.rear), 0);
    return { train, motion, planned, used, found, carriages, depotsNeeded };
  };

  for (const pairs of groups) {
    // The fewest problems, then the fewest carriages on the rails, then the first in the list.
    const best = choices.map((train) => planGroup(pairs, train)).reduce((a, b) => (
      b.found.length < a.found.length || (b.found.length === a.found.length && b.carriages < a.carriages) ? b : a));
    issues.push(...best.found);
    tourDepotsNeeded.push(...best.depotsNeeded);
    stations.push(...best.used);
    for (const { depotIndex, fuelSeconds, meanRounds, ...flow } of best.planned) {
      flows.push(flow);
      const use = depotUse[depotIndex];
      if (!use) continue;
      const visits = flow.ratePerSecond / flow.cargoPerTrip / meanRounds;
      use.trains += flow.trains;
      use.utilisation += visits * (fuelSeconds + replaceSeconds(best.motion, field.placeTiles(use.depot.site, flow.train)));
      use.fuelPerSecond += visits * flow.train.front * flow.energyMJ / fuelValue;
      use.places = Math.min(use.places, field.places(use.depot.site, flow.train));
    }
  }
  for (const { depot, trains, utilisation, fuelPerSecond, places } of depotUse) {
    if (!trains) continue;
    if (utilisation > 1) {
      issues.push({ code: 'TRAIN_STATION_OVERLOADED', severity: 'error', blockId: depot.site, message: `${depot.station} is occupied for ${format(utilisation * 100)} % of the time: the trains need another fuel stop` });
    }
    stations.push({ site: depot.site, station: depot.station, trains, places, utilisation, fuelPerSecond });
  }
  const total = flows.reduce((sum, { trains }) => sum + trains, 0);
  if (field.maxTrains !== undefined && total > field.maxTrains) {
    issues.push({ code: 'TRAIN_DEADLOCK_RISK', severity: 'error', message: `${total} trains can block each other, at most ${field.maxTrains} are safe in a field with rings` });
  }
  return { flows, stations, trains: total, issues, ...(tourDepotsNeeded.length && { tourDepotsNeeded }) };
}

/** From the start of a train at the stop until the next one, a place behind it, stands there. */
function replaceSeconds(motion: TrainMotion, placeTiles: number): number {
  return motion.coverSeconds(placeTiles) + motion.tripSeconds(placeTiles);
}

function tooFewPlaces(site: string, station: string, trains: number, places: number, train: TrainConsist): ValidationIssue {
  return {
    code: 'TRAIN_PLACES_SHORT', severity: 'error', blockId: site,
    message: `${trains} trains ${trainName(train)} come to ${station}, its track holds ${places}: the others would wait on the main line. Add waiting tracks or split the station`
  };
}

