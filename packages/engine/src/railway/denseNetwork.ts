import type { BeltTier, IGameDataCatalog } from '@fbs/ir';
import { buildBlockField, type BlockFieldPlan, type BuiltBlockField } from './blockField.js';
import { blockGrids, terminalSite } from './blockGrid.js';
import { TRIP_WEIGHT, WorkshopRoom, YardRoom, planBlockField, type FieldLeg, type PlacedWorkshop } from './blockPlacement.js';
import type { CityBlockCell } from './cityBlock.js';
import { NoRoomError, type OutsideStop } from './sideYard.js';
import type { StationModule } from './stationModule.js';
import type { TrainBalance, TrainField, TrainFuelDepot, TrainLink, TrainStationDemand } from './trainBalance.js';

/**
 * The network of `buildCityBlockNetwork` with nothing empty between its blocks: the places follow the ways of the trains, the stops for
 * the outside stand in yards inside the blocks and fill up the locomotives, and a stop that needs more places gets them in another try.
 */

/** Trains per fuel stop to begin with, and how often the places are planned again. */
const DEPOT_TRAINS = 2;
const ROUNDS = 6;
/**
 * Trips in ten hours through one junction that a field may need. On the stand trains waited 0.35 % of their way with 1210 of them,
 * 0.75 % with 1304 and 0.69 % with 1600, more than the 0.5 % proposed there, and with 6380 the roads jammed.
 */
const MOST_TRIPS = 1210;
/** From so many times as many on, half of the blocks that are left are skipped. */
const JAMMED = 1.5;
const TOO_BUSY = `more than ${MOST_TRIPS / 10} trains per hour would have to pass one junction, too many to go without long waits`;
/** After so many numbers of blocks without room for everything the largest one is tried. */
const FAILED = 3;
/** Weight of a way that a train takes only every few trips. */
const DEPOT_WEIGHT = Math.round(0.3 * TRIP_WEIGHT);

export interface DenseFieldRequest {
  readonly workshops: readonly PlacedWorkshop[];
  /** Stops for the outside; their sites are their names. */
  readonly boundary: readonly TrainStationDemand[];
  readonly links: readonly TrainLink[];
  /** Trips in ten hours of a link. */
  readonly tripsOf: (link: TrainLink) => number;
  /** Loading stops whose tour has a fuel stop of its own. */
  readonly tours: ReadonlySet<string>;
  /** Blocks for stops alone, at most. */
  readonly spareBlocks: number;
  /** Takes a field with more trains at a junction than the roads carry well, where there is no other. */
  readonly isBusy?: boolean;
  /** Largest number of blocks that is worth a field. */
  readonly mostBlocks?: number;
  readonly fuelItemId: string;
  readonly beltTier: BeltTier;
  readonly depot: (index: number) => TrainFuelDepot;
  readonly planTrains: (field: BuiltBlockField, trains: {
    readonly depots: readonly TrainFuelDepot[]; readonly tourDepots: ReadonlyMap<string, string>; readonly fuelled: ReadonlySet<string>;
  }) => { readonly trainField: TrainField; readonly plan: TrainBalance };
  readonly onField?: () => void;
}

export interface DenseField {
  readonly field: BuiltBlockField;
  readonly trainField: TrainField;
  readonly plan: TrainBalance;
  readonly modules: ReadonlyArray<{ readonly id: string; readonly module: StationModule; readonly column: number; readonly row: number; readonly turned: boolean }>;
  readonly external: ReadonlyArray<{ readonly station: string; readonly mode: OutsideStop['mode']; readonly itemId: string; readonly area: readonly [number, number, number, number] }>;
}

interface Depots {
  readonly all: readonly TrainFuelDepot[];
  /** Those that the trains between the workshops share: the first ones. */
  readonly shared: number;
  /** The site of the depot by the site of the loading stop of its tour. */
  readonly ofTours: ReadonlyMap<string, string>;
}

/** The finished field, or why there is none. */
export function buildDenseField(catalog: IGameDataCatalog, cell: CityBlockCell, request: DenseFieldRequest): DenseField | { readonly refusal: string } {
  const { workshops, boundary, links, tours, fuelItemId, tripsOf } = request;
  const size = `${cell.options.pitch}x${cell.options.height}`;
  const tight = workshops.find(({ stands: { middle } }) => middle.layout.cap && !middle.layout.cap.waitingPlaces);
  if (tight) return { refusal: `Workshop ${tight.id} has ${tight.stands.middle.stations.length} stops and no place for a train to wait in a block of ${size}` };
  const outside = new Set(boundary.map(({ site }) => site));
  // Suppliers whose trains never come to a stop for the outside: only they need a depot.
  const inner = [...new Set(links.filter(({ from, to }) => !outside.has(from) && !outside.has(to) && !tours.has(from)).map(({ from }) => from))];
  const own = [...tours].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const workshopRoom = new WorkshopRoom(catalog, cell, workshops);
  /** Trains that every stop has to hold. */
  const wanted = new Map<string, number>();
  let shared = Math.ceil(inner.length / DEPOT_TRAINS);
  for (let round = 1; round <= ROUNDS; round++) {
    const all = Array.from({ length: shared + own.length }, (_, index) => request.depot(index));
    const depots: Depots = { all, shared, ofTours: new Map(own.map((site, index) => [site, all[shared + index]!.site])) };
    for (const { station } of all) if (!wanted.has(station)) wanted.set(station, Math.min(DEPOT_TRAINS, Math.max(1, inner.length)));
    const stops: OutsideStop[] = [
      ...boundary.map(({ station, mode, resourceId: itemId, kind }): OutsideStop => ({ station, mode, itemId, isFluid: kind === 'fluid', fuelItemId })),
      ...all.map(({ station }): OutsideStop => ({ station, mode: 'fuel', itemId: fuelItemId, isFluid: false }))
    ];
    const placed = placeField(catalog, new YardRoom(catalog, cell, workshopRoom, stops, wanted, request.beltTier), request, fieldLegs(links, tripsOf, outside, inner, depots));
    if ('refusal' in placed) return { refusal: `No field of ${size} blocks holds ${workshops.length} workshops with ${stops.length} stops for the outside${placed.refusal && `: ${placed.refusal}`}` };
    request.onField?.();
    const { field } = placed;
    const { trainField, plan } = request.planTrains(field, { depots: all, tourDepots: depots.ofTours, fuelled: outside });
    const short = plan.stations.filter(({ site, trains, places }) => field.queues.has(site) && trains > places && (wanted.get(site) ?? 1) < trains);
    if (!plan.tourDepotsNeeded && short.length && round < ROUNDS) {
      for (const { site, trains } of short) {
        if (all.some((depot) => depot.site === site)) shared++;
        else wanted.set(site, trains);
      }
      continue;
    }
    const external = field.terminals.flatMap(({ station, area, fuelArea }): DenseField['external'] => {
      const { mode, itemId } = stops.find((stop) => stop.station === station)!;
      return [{ station, mode, itemId, area }, ...(fuelArea ? [{ station, mode: 'fuel' as const, itemId: fuelItemId, area: fuelArea }] : [])];
    });
    return { field, trainField, plan, modules: placed.modules, external };
  }
  return { refusal: 'The trains need more places than the yards of the field have' };
}

/** All ways of the trains, there and back, and those to the depot that is planned for them. */
function fieldLegs(links: readonly TrainLink[], tripsOf: DenseFieldRequest['tripsOf'], outside: ReadonlySet<string>, inner: readonly string[], { all, shared, ofTours }: Depots): FieldLeg[] {
  return links.flatMap((link) => {
    const { from, to } = link;
    const trips = tripsOf(link);
    const atOutside = outside.has(from) || outside.has(to);
    const depot = ofTours.get(from) ?? (atOutside ? undefined : all[Math.floor(inner.indexOf(from) / DEPOT_TRAINS) % shared]?.site);
    const ways: FieldLeg[] = [{ from, to, weight: TRIP_WEIGHT, trips }, { from: to, to: from, weight: TRIP_WEIGHT, trips }];
    return depot === undefined ? ways : [...ways, { from: to, to: depot, weight: DEPOT_WEIGHT, trips: 0 }, { from: depot, to: from, weight: DEPOT_WEIGHT, trips: 0 }];
  });
}

/**
 * The first grid of blocks that holds everything without too many trains at one junction: as few blocks as possible, first those grids
 * that are as square as they get. Where every grid has too many, the calmest one, if the request takes it.
 */
function placeField(
  catalog: IGameDataCatalog, room: YardRoom, { workshops: { length }, spareBlocks, mostBlocks = Infinity, isBusy }: DenseFieldRequest, legs: readonly FieldLeg[]
): { readonly field: BuiltBlockField; readonly modules: DenseField['modules'] } | { readonly refusal: string } {
  const { cell } = room;
  // Not every number of blocks fills a rectangle of a sensible shape: 5, 7 and 11 do not.
  const hasGrid = (blocks: number) => blockGrids(blocks, cell.options.pitch, cell.options.height).length > 0;
  let last = Math.min(length + spareBlocks, mostBlocks);
  while (last > 0 && !hasGrid(last)) last--;
  let refusal = `not everything has a place in ${last} blocks`;
  // Every train of a terminal passes two junctions on the left edge. At least the quietest stops without a place in a block go there.
  const quiet = room.stops.map(({ station }) => legs.reduce((sum, { to, trips }) => sum + (to === station ? trips : 0), 0)).sort((a, b) => a - b);
  let calmest: { readonly plan: BlockFieldPlan; readonly field: BuiltBlockField } | undefined;
  /** Trips through the busiest junction of the calmest field with so many blocks; none where not everything has a place. */
  const tryBlocks = (blocks: number): number | undefined => {
    let busiest: number | undefined;
    for (const grid of blockGrids(blocks, cell.options.pitch, cell.options.height)) {
      // Blocks with two workshops have no yard. Terminals only where the stops need them.
      const inside = Math.min(blocks, 2 * blocks - length) * room.most();
      const atTerminals = quiet.slice(0, Math.max(0, quiet.length - inside)).reduce((sum, trips) => sum + trips, 0);
      if (!isBusy && 2 * atTerminals > (grid.rows + 1) * MOST_TRIPS) {
        refusal = TOO_BUSY;
        continue;
      }
      for (const terminals of [...(inside < room.stops.length ? [] : [[]]), Array.from({ length: grid.rows }, (_, row) => terminalSite(row))]) {
        try {
          const plan = planBlockField(room, grid, terminals, legs, MOST_TRIPS);
          if (!plan) continue;
          busiest = Math.min(busiest ?? Infinity, plan.busiest);
          if (calmest && calmest.plan.busiest <= plan.busiest) continue;
          calmest = { plan, field: buildBlockField(catalog, cell, plan) };
          if (plan.busiest <= MOST_TRIPS) return busiest;
        } catch (error) {
          if (!(error instanceof NoRoomError)) throw error;
          refusal = error.message;
        }
      }
    }
    return busiest;
  };
  /** Numbers of blocks for which nothing has room for everything, and the field with the most blocks once it is known. */
  let failed = 0;
  let largest: typeof calmest;
  for (let blocks = Math.max(1, length - room.workshops.mostPairs()); blocks <= last; blocks++) {
    if (!hasGrid(blocks)) continue;
    if (blocks === last && largest) return placedField(largest);
    const busiest = tryBlocks(blocks);
    if (calmest && calmest.plan.busiest <= MOST_TRIPS) return placedField(calmest);
    // What the most blocks have no room for fewer do not hold either.
    if (busiest === undefined && ++failed === FAILED && blocks < last) {
      const known = calmest;
      // Nothing may come of it although everything has a place: no wire, no signal.
      if (tryBlocks(last) === undefined || !calmest) break;
      if (calmest.plan.busiest <= MOST_TRIPS) largest = calmest;
      calmest = known;
    }
    // Far too many trains: a few blocks more do not help.
    if (busiest !== undefined && busiest > JAMMED * MOST_TRIPS) blocks = Math.max(blocks, Math.floor((blocks + last) / 2) - 1);
  }
  if (calmest && isBusy) return placedField(calmest);
  return { refusal: calmest ? `${Math.ceil(calmest.plan.busiest / 10)} trains per hour have to pass one junction, at most ${MOST_TRIPS / 10} do without long waits` : refusal };
}

const placedField = ({ plan, field }: { readonly plan: BlockFieldPlan; readonly field: BuiltBlockField }) => (
  { field, modules: plan.workshops.map(({ id, module, column, row, turned }) => ({ id, module: { ...module, origin: field.origin }, column, row, turned })) });
