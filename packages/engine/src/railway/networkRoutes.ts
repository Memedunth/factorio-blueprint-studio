import type { IGameDataCatalog, PlacedEntity, PlacedRail, SignalDirection, SpatialBlueprintIR, TrainSchedule, ValidationIssue } from '@fbs/ir';
import { directionStep } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { RAIL_UNITS_PER_TILE, buildRailBlocks, findPortStates, type RailPort } from './blocks.js';
import { getRailEnds, getRailPrototypeType, tileNumber } from './geometry.js';
import { STOP_PENALTY_TILES } from './networkDeadlock.js';
import { findCheapest, railDistances, traceBack } from './railPath.js';
import { stationStopSeconds, type ModuleStation } from './stationModule.js';
import type { RailStationQueue } from './stationQueue.js';
import type { TrainField, TrainFlow, TrainStationDemand } from './trainBalance.js';
import { tourLoadConditions } from './trainSchedule.js';
import { tourIdleSeconds, tourLoading, tourRoundSeconds, type TourLoading, type TourTimes } from './trainTours.js';

/** Straight rails by their tile; two in the same place cross each other. */
function straightRails(rails: readonly PlacedRail[], catalog: IGameDataCatalog): ReadonlyMap<number, readonly PlacedRail[]> {
  const found = new Map<number, PlacedRail[]>();
  for (const rail of rails) {
    if (getRailPrototypeType(rail.prototypeId, catalog) !== 'straight-rail') continue;
    const key = tileNumber(rail.tx, rail.ty);
    found.set(key, [...found.get(key) ?? [], rail]);
  }
  return found;
}

/** The stop stands to the right of a straight rail of the same size (as in RailwayRule). */
function stopPorts(stop: PlacedEntity, straight: ReadonlyMap<number, readonly PlacedRail[]>, catalog: IGameDataCatalog) {
  const { width, height } = getEntityFootprint(catalog.getEntity(stop.prototypeId), stop.dir);
  const [dx, dy] = directionStep[stop.dir];
  const x = stop.tx + dy * width;
  const y = stop.ty - dx * height;
  const dir16: SignalDirection = ({ N: 0, E: 4, S: 8, W: 12 } as const)[stop.dir];
  const track = straight.get(tileNumber(x, y))?.find(({ direction }) => direction === dir16 % 8);
  if (!track) throw new Error(`No track beside ${stop.station}`);
  const ends = getRailEnds(track, catalog);
  const front = ends[0].dir16 === dir16 ? 0 : 1;
  const port = (role: 'in' | 'out', index: number): RailPort => {
    const { x2, y2 } = ends[index]!;
    return { id: stop.station!, role, x2, y2, dir16 };
  };
  return { start: port('in', 1 - front), end: port('out', front), length: dx ? width : height };
}

/** Where the tail of a train that comes to a stop enters its track, by the name of the stop: the ports of `RailSignallingRule`. */
export function stationPorts(catalog: IGameDataCatalog, blueprint: SpatialBlueprintIR): Map<string, RailPort> {
  const straight = straightRails(blueprint.rails!, catalog);
  return new Map(blueprint.entities.filter(({ station }) => station !== undefined).map((stop) => [stop.station!, stopPorts(stop, straight, catalog).start]));
}

/** Distances on the assembled track, including the turns of the sidings and restricted by their signals. */
export function networkTrainField(
  catalog: IGameDataCatalog, blueprint: SpatialBlueprintIR, queues: ReadonlyMap<string, RailStationQueue>, stationTiles: number,
  /** Block of a stop. With it a way is the one that the game takes, round the stops beside it, and one through the stops of another block is none. */
  blockOf?: (station: string) => string
): TrainField {
  const blocks = buildRailBlocks(blueprint.rails!, catalog);
  const straight = straightRails(blueprint.rails!, catalog);
  const stops = new Map(blueprint.entities.filter((e) => e.station !== undefined)
    .map((stop) => {
      const { start, end, length } = stopPorts(stop, straight, catalog);
      return [stop.station!, { starts: findPortStates(blocks, start), ends: findPortStates(blocks, end), length }];
    }));
  // One search per stop: a field asks for nearly every pair of its stops.
  const distancesFrom = railDistances(blocks, [...stops.values()].flatMap(({ starts, ends }) => [...starts, ...ends]));
  const rows = new Map<string, ReadonlyMap<string, number | undefined>>();
  const stopAt = new Map([...stops].flatMap(([station, { ends }]) => ends.map((state) => [state, station] as const)));
  const wayFrom = (site: string, block: (station: string) => string): ReadonlyMap<string, number | undefined> => {
    const from = stops.get(site)!;
    // From one rail beside the stop to the other: the ways of the trains go on from the front rail.
    const { previous } = findCheapest(blocks.next.length, [...from.ends], () => 0, (state, reach) => {
      const passing = stopAt.has(state) && !from.ends.includes(state) ? STOP_PENALTY_TILES * RAIL_UNITS_PER_TILE : 0;
      for (const following of blocks.next[state]!) reach(following, passing + blocks.lengthUnits[following >> 1]!);
    }, () => false);
    return new Map([...stops].map(([to, { ends }]) => {
      if (to === site) return [to, 0];
      const way = traceBack(previous, ends[0]!);
      if (way.length < 2) return [to, undefined];
      const other = way.slice(1, -1).some((state) => stopAt.has(state) && ![block(site), block(to)].includes(block(stopAt.get(state)!)));
      return [to, other ? undefined : way.slice(1).reduce((sum, state) => sum + blocks.lengthUnits[state >> 1]!, 0) / RAIL_UNITS_PER_TILE];
    }));
  };
  const rowFrom = (site: string): ReadonlyMap<string, number | undefined> => {
    if (blockOf) return wayFrom(site, blockOf);
    const from = stops.get(site)!;
    const unitsTo = distancesFrom(from.starts);
    return new Map([...stops].map(([to, { ends, length }]) => {
      const units = Math.min(...ends.map(unitsTo));
      // Both whole end rails are in the way. Measure between the two stop lines.
      return [to, units === Infinity ? undefined : units / RAIL_UNITS_PER_TILE - (from.length + length) / 2];
    }));
  };
  return {
    distanceTiles(fromSite, toSite) {
      let row = rows.get(fromSite);
      if (!row) rows.set(fromSite, row = rowFrom(fromSite));
      return row.get(toSite);
    },
    // The workshop siding is shared. Only the place at the stop itself is reserved for its train.
    places: (site) => queues.get(site)?.places ?? 1,
    placeTiles: (site) => queues.get(site)?.placeTiles ?? stationTiles
  };
}

/**
 * A train waiting for a full load can block a train bringing the missing ingredient on the same siding.
 * The busiest station sets the cycle. Allow each other station enough time for the cargo produced or consumed
 * in that cycle, with the same margin and clearance as the station-module stand. Outside stops are private.
 *
 * A tour comes to a consumer less often than the cycle, with a load for the whole time between: each of its unloading stops
 * gets the time for a full load. That holds outside the workshops too, where a full store would keep the train from the others.
 *
 * With `tourLoad` the train of a tour takes that load and no more, so its unloading stops get the time for it. The arms of the
 * loading stop have to stop at the same number (`limitTourLoad`).
 */
export function workshopSchedule(
  flow: TrainFlow, workshops: ReadonlyMap<string, readonly ModuleStation[]>, records: TrainSchedule['records'] = flow.schedule, tourLoad?: TourLoading
): TrainSchedule['records'] {
  const loading = workshops.get(flow.from.station)?.find(({ station }) => station === flow.from.station);
  return records.map((record) => {
    const siding = workshops.get(record.station);
    if (loading && flow.deliveries?.some(({ to }) => to.station === record.station)) {
      // The same arms load and unload, so outside the workshops a full load takes as long as at the loading stop.
      const { standSeconds } = siding?.find(({ station }) => station === record.station) ?? loading;
      const seconds = stationStopSeconds(standSeconds, tourLoad ? tourLoad.load / flow.cargoPerTrip : 1);
      return { ...record, waitConditions: [...record.waitConditions!, { type: 'time', compareType: 'or', ticks: 60 * seconds }] };
    }
    if (tourLoad && record.station === flow.from.station) return { ...record, waitConditions: tourLoadConditions(tourLoad) };
    if (!siding) {
      return flow.restSeconds && record.station === flow.to.station ? { ...record, waitConditions: [...record.waitConditions!, { type: 'time', compareType: 'and', ticks: 60 * flow.restSeconds }] } : record;
    }
    const ticks = 60 * workshopStopSeconds(siding.find((s) => s.station === record.station)!, siding);
    return { ...record, waitConditions: [...record.waitConditions!, { type: 'time', compareType: 'or', ticks }] };
  });
}

/** Time between two visits of a train that takes a product away and has to spare, and the most of a wagon or of the store that comes together until then. */
const REST_INTERVAL = 600;
const REST_FILL = 0.5;
/** Trains with the same time between two visits would meet at the same junction every round: each next one comes back sooner by this share, in turns. */
const REST_STEP = 1 / 12;
const REST_TURNS = 5;

/**
 * A train that takes a product out of the field stays at its stop there until a decent load is waiting for it: that stop has a track
 * of its own, off the roads and outside every workshop. Without it the train comes back at once for a handful of items. Measured in
 * Factorio 2.1.28 (2026-12-27): 74 trips an hour for production science with 8 packs each, all the trips of that field were 3.5 times
 * as many as full wagons need, and every wait on its roads came from two trains at one junction.
 */
export function restOutside(flows: readonly TrainFlow[], workshops: ReadonlyMap<string, readonly ModuleStation[]>): TrainFlow[] {
  let resting = 0;
  return flows.map((flow) => {
    const siding = workshops.get(flow.from.station);
    const stop = siding?.find(({ station }) => station === flow.from.station);
    if (!stop || flow.deliveries || flow.trains !== 1 || workshops.has(flow.to.station)) return flow;
    // The stand at the loading stop is as long as the cargo of the busiest stop of the siding needs (`workshopStopSeconds`).
    const cycle = Math.min(...siding!.map(({ perTrain, ratePerSecond }) => perTrain / ratePerSecond));
    const interval = (1 - REST_STEP * (resting % REST_TURNS)) * Math.min(REST_INTERVAL, REST_FILL * cycle, REST_FILL * Math.min(stop.buffer, stop.perTrain) / stop.ratePerSecond);
    // The planned round has the stands of a full wagon at both ends.
    const round = flow.roundSeconds - 2 * stop.standSeconds * (1 - interval * stop.ratePerSecond / flow.cargoPerTrip);
    const restSeconds = Math.floor(interval - round);
    if (restSeconds <= 0) return flow;
    resting += 1;
    return { ...flow, restSeconds, roundSeconds: Math.max(flow.roundSeconds, Math.ceil(interval)) };
  });
}

/** Time limit of a workshop stop in the schedules of the network: the cargo of the busiest station's cycle. */
export function workshopStopSeconds(stop: ModuleStation, siding: readonly ModuleStation[]): number {
  const cycle = Math.min(...siding.map((s) => s.perTrain / s.ratePerSecond));
  return stationStopSeconds(stop.standSeconds, cycle * stop.ratePerSecond / stop.perTrain);
}

/**
 * A train comes to its workshop stop over the single track of the siding, past every other stop of the block. A stop whose
 * train comes back `OUT_OF_STEP` times as often stands there at a phase of its own: once per visit this train waits behind
 * it, for at most its time limit and one change. Trains with nearly equal rounds keep in step and do not wait.
 *
 * Measured in Factorio 2.1.25 (`npm run verify:rail-belts`, 2026-12-19): in the site book for plastic 22/s on red belts the
 * coal and gas trains came every 106 s, the plastic train every 208.9 s instead of the planned 176.8 s; it waited 42.5 s
 * per visit (20.4 s of it on the main line) behind the coal train standing to its 56 s limit, and delivered 19.151/s. In
 * the electronic-circuit books of 12.5/s (red and blue) all three trains came every 168 s and nobody waited. Not a bound for
 * every phase: in the book of 10/s on yellow belts the copper train came every 222.4 s instead of 176.9 s although no other
 * stop has a shorter round; its route has 89.8 s to spare. Waiting behind every stop at its limit instead would refuse that
 * book (copper 268.9 s against 266.7 s) and the measured 12.5/s books.
 *
 * A route whose train needs more than the places of its stop to keep up with this wait is an error.
 */
export function sidingRoundIssues(
  flows: readonly TrainFlow[], workshops: ReadonlyMap<string, readonly ModuleStation[]>, places: (site: string) => number, changeSeconds: number
): ValidationIssue[] {
  return sidingRoundLimits(flows, workshops, places, changeSeconds).map(({ issue }) => issue);
}

/** A route that the rounds of its siding refuse (`sidingRoundIssues`): its stop, its planned rate and the most it carries. */
export interface SidingRoundLimit {
  readonly station: string;
  readonly ratePerSecond: number;
  readonly mostPerSecond: number;
  /** Loading stop of the tour whose trips are too slow; the rates are then those of the whole tour. */
  readonly tour?: string;
  readonly issue: ValidationIssue;
}

/** Time between two visits to every workshop stop, by the planned rounds. */
function visitIntervals(flows: readonly TrainFlow[], workshops: ReadonlyMap<string, readonly ModuleStation[]>): Map<string, number> {
  const roundOf = new Map<string, number>();
  const visit = (station: string, seconds: number) => {
    if (!workshops.has(station)) return;
    // Trains of several suppliers come to one stop in between each other.
    const other = roundOf.get(station);
    roundOf.set(station, other === undefined ? seconds : 1 / (1 / other + 1 / seconds));
  };
  for (const flow of flows) {
    if (flow.deliveries) for (const { end, seconds } of tourVisits(flow)) visit(end.station, seconds);
    else for (const end of [flow.from, flow.to]) visit(end.station, flow.roundSeconds);
  }
  return roundOf;
}

/**
 * The load of every tour whose trips are all to bring the same (`tourLoading`), by the id of its flow.
 *
 * On a siding the train of the tour stands in the way of the trains for the other stops until its load is there. So between two
 * of its visits each other stop has to pass what the workshop needs for one load. How often its train gets there:
 *
 * - at least once: it waits in front of the siding and goes in when the train of the tour leaves;
 * - once more for each of its rounds that fits into the time in which the only train of the tour is away;
 * - and never later than one stand of the tour after its own round is over.
 *
 * A planned load that is too large for this, with `RAW_SPARE` for a visit that is missed, is cut to what one visit brings, as long
 * as the tour keeps up with the smaller load. That is the case of the iron ore for chemical science at 1/s: 2,000 ore per wagon for
 * a planned load of 2,322 plates. In the game (2.1.28, 2026-12-24) its ore train came once per visit of the tour, every 142 s, and
 * the field made 99.9 % of its plan. A tour that keeps up with no such load is a limit of the siding, as in `sidingRoundLimits`.
 *
 * A consumer may be the supplier of another tour. The train that brings it goods then waits up to a whole stand of that tour,
 * ten minutes at 0.1/s, and all its other consumers with it. So its load is planned for a round with these waits. Where no load
 * is enough for them, the other tour keeps the schedule 'full or time', whose stands are short.
 *
 * A block without a place to wait lets in one train at a time (`single`). There a train that stays for its load keeps out what
 * the load is made of, so it also keeps the short stand. Measured in Factorio 2.1.28 (2026-12-24, robot frames for utility science
 * at 1/s, five stops): the train for 96 frames held the only place 82 % of the time, the trains with batteries and steel waited in
 * the blocks of their suppliers and the science made 46 % of its plan.
 *
 * `workshops`: all workshop stops with the stops of their block; `sidings`: only those that stand one behind another.
 */
export function tourLoadings(
  flows: readonly TrainFlow[], workshops: ReadonlyMap<string, readonly ModuleStation[]>, sidings: ReadonlyMap<string, readonly ModuleStation[]>, changeSeconds: number,
  single: ReadonlySet<string> = new Set()
): { loadings: Map<string, TourLoading>; limits: SidingRoundLimit[] } {
  const intervals = visitIntervals(flows, sidings);
  // What the routes with a train of their own bring to a stop or take from it. The train of another tour comes with its own load
  // at its own pace: `sidingRoundLimits` has the time that it waits.
  const routes = new Map<string, { ratePerSecond: number; cargoPerTrip: number }>();
  for (const { deliveries, from, to, ratePerSecond, cargoPerTrip } of flows) {
    if (deliveries) continue;
    const cargo = Math.min(cargoPerTrip, ...[from, to].map(({ station }) => passedInTime(station, workshops)));
    for (const { station } of [from, to]) routes.set(station, { ratePerSecond: ratePerSecond + (routes.get(station)?.ratePerSecond ?? 0), cargoPerTrip: cargo });
  }
  const suppliers = new Map(flows.filter(({ deliveries }) => deliveries).map((flow) => [flow.from.station, flow]));
  const loadings = new Map<string, TourLoading>();
  const standOf = new Map<string, number>();
  const limits: SidingRoundLimit[] = [];
  const done = new Set<string>();
  const plan = (flow: TrainFlow): void => {
    if (done.has(flow.id)) return;
    done.add(flow.id);
    const stop = workshops.get(flow.from.station)?.find(({ station }) => station === flow.from.station);
    if (!stop || stop.isFluid || single.has(flow.from.station)) return;
    const { ratePerSecond, trains, cargoPerTrip, from } = flow;
    const waits = tourVisits(flow).slice(1).flatMap(({ end, share }) => {
      const other = sidings.get(end.station)?.map(({ station }) => suppliers.get(station)).find((supplier) => supplier && supplier !== flow);
      if (!other) return [];
      plan(other);
      return loadings.has(other.id) ? [{ id: other.id, seconds: share * (standOf.get(other.id)! + changeSeconds) }] : [];
    });
    const attempt = (waitSeconds: number): TourLoading | SidingRoundLimit | undefined => {
      const tour: TourTimes = { ratePerSecond, trains, cargoPerTrip, roundSeconds: flow.roundSeconds + waitSeconds, standSeconds: stop.standSeconds };
      const wanted = tourLoading(tour);
      if (!wanted) return undefined;
      const keep = (loading: TourLoading) => {
        standOf.set(flow.id, tourStandSeconds(tour, loading));
        return loading;
      };
      const late = (sidings.get(from.station) ?? []).flatMap(({ station }) => {
        const route = station === from.station ? undefined : routes.get(station);
        return route && route.ratePerSecond * visitSeconds(tour, wanted, intervals.get(station)!, changeSeconds) > RAW_SPARE * route.cargoPerTrip * (1 + 1e-9)
          ? [{ station, cargo: route.cargoPerTrip, most: ratePerSecond * route.cargoPerTrip / route.ratePerSecond }] : [];
      });
      if (!late.length) return keep(wanted);
      const { station, cargo, most } = late.reduce((x, y) => y.most < x.most ? y : x);
      const cut = tourLoading(tour, RAW_SPARE * most) ?? tourLoading(tour, most);
      if (cut) return keep(cut);
      const round = tourRoundSeconds(tour, Math.min(most, cargoPerTrip)) + tourIdleSeconds(ratePerSecond);
      const mostPerSecond = Math.min(ratePerSecond, trains * most / round);
      return {
        station: from.station, ratePerSecond, mostPerSecond, tour: from.station, issue: {
          code: 'TRAIN_PLACES_SHORT', severity: 'error', blockId: from.site,
          message: `The tour ${flow.id} takes ${wanted.load} ${from.resourceId} per trip, and one train of ${format(cargo)} comes to ${station} between two trips: `
            + `enough for ${Math.floor(most)}. With that load the tour carries at most ${Number(mostPerSecond.toFixed(3))}/s`
        }
      };
    };
    const wait = waits.reduce((sum, { seconds }) => sum + seconds, 0);
    let result = attempt(wait);
    if (wait && !(result && 'load' in result)) {
      result = attempt(0);
      // A tour that is too slow for equal loads has the time to wait.
      if (result || ratePerSecond * (flow.roundSeconds + wait) > trains * cargoPerTrip) for (const { id } of waits) loadings.delete(id);
    }
    if (result && 'load' in result) loadings.set(flow.id, result);
    else if (result) limits.push(result);
  };
  for (const flow of flows) if (flow.deliveries) plan(flow);
  return { loadings, limits };
}

/**
 * What the arms of a workshop stop move within its time limit (`workshopSchedule`), which may be less than the train holds. Measured
 * in Factorio 2.1.28 (2026-12-25, utility science at 1/s, 13 h): 56 s at the furnaces, so 3,360 copper plates per visit and not
 * 4,000. The circuits had been planned for 2,400 a trip, which takes 3,600 plates; the empty copper train stood behind the train of
 * the tour until that gave up, 42 of 165 loads were short, and a science workshop made 95 % of its plan.
 */
function passedInTime(station: string, workshops: ReadonlyMap<string, readonly ModuleStation[]>): number {
  const siding = workshops.get(station);
  const stop = siding?.find((own) => own.station === station);
  return stop ? stop.perTrain * workshopStopSeconds(stop, siding!) / stop.standSeconds : Infinity;
}

/** Part of a wagon of raw material that a load of the tour may need, where there is a choice: a missed visit is made up for by the rest. */
const RAW_SPARE = 0.9;

/** How long the train of a tour stands at its loading stop: until its load is there, which its consumers need in one interval. */
function tourStandSeconds(tour: TourTimes, { load, idleSeconds }: TourLoading): number {
  const interval = load / tour.ratePerSecond;
  // With a second train the next one comes as soon as the stop is free.
  if (tour.trains > 1) return interval;
  const stand = tour.standSeconds * load / tour.cargoPerTrip;
  return Math.max(stand + idleSeconds, interval - (tourRoundSeconds(tour, load) - stand));
}

/** Longest mean time between two visits to another stop on the siding of the loading stop of a tour (`tourLoadings`). */
function visitSeconds(tour: TourTimes, loading: TourLoading, roundSeconds: number, changeSeconds: number): number {
  const interval = loading.load / tour.ratePerSecond;
  if (tour.trains > 1) return Math.max(interval, roundSeconds);
  const away = tourRoundSeconds(tour, loading.load) - tour.standSeconds * loading.load / tour.cargoPerTrip;
  const visits = 1 + Math.floor(Math.max(0, away - changeSeconds) / roundSeconds);
  return Math.max(roundSeconds, Math.min(interval / visits, roundSeconds + tourStandSeconds(tour, loading) + changeSeconds));
}

export function sidingRoundLimits(
  flows: readonly TrainFlow[], workshops: ReadonlyMap<string, readonly ModuleStation[]>, places: (site: string) => number, changeSeconds: number
): SidingRoundLimit[] {
  const roundOf = visitIntervals(flows, workshops);
  // A tour has the time for a full load at its unloading stops (`workshopSchedule`).
  const tourStops = new Set(flows.flatMap(({ deliveries }) => deliveries?.map(({ to }) => to.station) ?? []));
  const stopSeconds = (stop: ModuleStation, siding: readonly ModuleStation[]) => (
    tourStops.has(stop.station) ? stationStopSeconds(stop.standSeconds) : workshopStopSeconds(stop, siding));
  const limits: SidingRoundLimit[] = [];
  for (const flow of flows) {
    if (flow.deliveries) {
      const limit = tourRoundLimit(flow, workshops, roundOf, stopSeconds, changeSeconds);
      if (limit) limits.push(limit);
      continue;
    }
    for (const end of [flow.from, flow.to]) {
      const siding = workshops.get(end.station);
      if (!siding) continue;
      const passed = siding.filter((other) => other.station !== end.station
        && (roundOf.get(other.station) ?? Infinity) * OUT_OF_STEP <= flow.roundSeconds);
      if (!passed.length) continue;
      const wait = Math.max(...passed.map((other) => stopSeconds(other, siding))) + changeSeconds;
      const round = flow.roundSeconds + wait;
      const trains = Math.ceil(flow.ratePerSecond * round / flow.cargoPerTrip - 1e-9);
      const room = places(end.site);
      if (trains <= room) continue;
      const most = Number((room * flow.cargoPerTrip / round).toFixed(3));
      limits.push({
        station: end.station, ratePerSecond: flow.ratePerSecond, mostPerSecond: room * flow.cargoPerTrip / round, issue: {
          code: 'TRAIN_PLACES_SHORT', severity: 'error', blockId: end.site,
          message: `${trains} trains would have to come to ${end.station}: a round takes ${format(round)} s with ${format(wait)} s behind the other `
            + `stops of the siding, and its track holds ${room}. The route carries at most ${most}/s of ${end.resourceId}`
        }
      });
    }
  }
  return limits;
}

/** Stops of a tour, the part of its trips that has them, and the time between two visits. */
function tourVisits({ from, deliveries, trains, roundSeconds }: TrainFlow): Array<{ end: TrainStationDemand; share: number; seconds: number }> {
  const length = deliveries!.reduce((sum, { trips }) => sum + trips, 0);
  return [{ end: from, share: 1 }, ...deliveries!.map(({ to, trips }) => ({ end: to, share: trips / length }))]
    .map((stop) => ({ ...stop, seconds: roundSeconds / trains / stop.share }));
}

/** The same rule for a tour: its mean round has the waits of all its stops, and it gets no more trains than it has. */
function tourRoundLimit(
  flow: TrainFlow, workshops: ReadonlyMap<string, readonly ModuleStation[]>, roundOf: ReadonlyMap<string, number>,
  stopSeconds: (stop: ModuleStation, siding: readonly ModuleStation[]) => number, changeSeconds: number
): SidingRoundLimit | undefined {
  const waits = tourVisits(flow).map(({ end, share, seconds }) => {
    const siding = workshops.get(end.station) ?? [];
    const passed = siding.filter((other) => other.station !== end.station && (roundOf.get(other.station) ?? Infinity) * OUT_OF_STEP <= seconds);
    return { end, seconds: passed.length ? share * (Math.max(...passed.map((other) => stopSeconds(other, siding))) + changeSeconds) : 0 };
  });
  const wait = waits.reduce((sum, { seconds }) => sum + seconds, 0);
  const round = flow.roundSeconds + wait;
  const mostPerSecond = flow.trains * flow.cargoPerTrip / round;
  if (!wait || flow.ratePerSecond <= mostPerSecond + 1e-9) return undefined;
  // The stop that costs the tour most: another layout of its workshop helps most.
  const { end } = waits.reduce((a, b) => b.seconds > a.seconds ? b : a);
  return {
    station: end.station, ratePerSecond: flow.ratePerSecond, mostPerSecond, tour: flow.from.station, issue: {
      code: 'TRAIN_PLACES_SHORT', severity: 'error', blockId: end.site,
      message: `The tour ${flow.id} has ${flow.trains} train(s): a round takes ${format(round)} s with ${format(wait)} s behind the other stops of the sidings, `
        + `most of it at ${end.station}. The tour carries at most ${Number(mostPerSecond.toFixed(3))}/s of ${end.resourceId}`
    }
  };
}

const format = (value: number) => String(Number(value.toFixed(1)));

/**
 * How many times longer this round must be than the other one before the two trains no longer keep in step. Between the
 * measured ratios of planned rounds: 1.016 (copper and iron, electronic-circuit 12.5/s, no wait) and 1.69 (plastic and coal,
 * plastic 22/s, 42.5 s per visit). Ratios in between are not measured.
 */
const OUT_OF_STEP = 1.5;
