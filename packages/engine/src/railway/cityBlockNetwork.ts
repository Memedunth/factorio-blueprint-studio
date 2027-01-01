import type { BeltTier, IGameDataCatalog, ProductionIntent, ValidationIssue } from '@fbs/ir';
import { BlueprintCodec, type WiredBlueprint } from '../codec/blueprintCodec.js';
import { createRailwayValidation } from '../validators/railwayRule.js';
import { RailSignallingRule } from '../validators/railSignallingRule.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { fastestFirst, flowLines, flowWords, idWords, nameOfId, productWords } from '../naming/playerNames.js';
import type { NamedFlow } from '../naming/playerNames.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { chunkGrid, isOnChunks } from './blockSizes.js';
import { buildCityBlockField, crossingHalf, type CityBlockField } from './cityBlock.js';
import type { NetworkDeadlockProof, StationTrack } from './networkDeadlock.js';
import type { PlacedWorkshop } from './blockPlacement.js';
import { buildDenseField } from './denseNetwork.js';
import { finishField, type FieldFinish } from './fieldFinish.js';
import { networkTrainField, restOutside, sidingRoundLimits, stationPorts, tourLoadings, workshopSchedule, type SidingRoundLimit } from './networkRoutes.js';
import { buildNetworkStation } from './networkStations.js';
import { freeLeadArms, limitTourLoad, openForFullLoad } from './stationCircuits.js';
import {
  secondSiding,
  SIDING_CHANGE_SECONDS, StationModuleError, buildStationModule, layoutIssue, placeStationModules, renameStations, yardStops, type ModuleLayoutChoice, type ModuleStation, type StationModule,
  type StationModuleRequest
} from './stationModule.js';
import type { RailStationQueue } from './stationQueue.js';
import { trainHandling, balanceTrains, type TrainBalance, type TrainField, type TrainFlow, type TrainFuelDepot, type TrainLink, type TrainStationDemand } from './trainBalance.js';
import type { TrainPhysics } from './trainMotion.js';
import { buildTrainBlueprint } from './trainSchedule.js';
import { TOUR_MAX_TRAINS, machineReserve, sharedStopIssues, tourChainIssues, tourReserveIssues, type TourLoading } from './trainTours.js';
import { rotateRailBlueprint } from './transform.js';

/** A delivery between two workshops, by their ids. */
export interface CityBlockNetworkLink {
  readonly from: string;
  readonly to: string;
  readonly itemId: string;
  readonly ratePerSecond: number;
}

export interface CityBlockNetworkRequest {
  readonly modules: readonly {
    readonly id: string;
    /** Its first target is the product; its rate is what the machines make. */
    readonly intent: ProductionIntent;
    /**
     * What leaves the workshop per second, where its machines make more: the reserve of a supplier. All stops of the workshop are
     * planned for this part of their rates, so nothing is left over for a stop outside.
     */
    readonly deliver?: number;
  }[];
  /** Who supplies whom. Without it the workshops are paired in the order of their ids. What no link covers goes outside. */
  readonly links?: readonly CityBlockNetworkLink[];
  /**
   * Workshops that are built already, by `<id>:auto`, with the names of stops that the network gives (`planCityBlocks`). They have
   * to be the ones that the network would build from the same request.
   */
  readonly stationModules?: ReadonlyMap<string, StationModule>;
  /**
   * Blocks with a ring of their own and nothing empty between them; the stops for the outside stand in yards inside the blocks and fill
   * up the locomotives (`blockField.ts`). Without it every stop for the outside has a cell of its own.
   */
  readonly dense?: {
    /** Blocks for stops alone, where the others have no room for them. */
    readonly spareBlocks: number;
    /** Also a field with more trains at a junction than the roads carry well. */
    readonly isBusy?: boolean;
    /** Largest number of blocks that is worth a field. */
    readonly mostBlocks?: number;
    readonly engine?: StationModuleRequest['engine'];
    /** Workshops with their factories in other places of a block of this size, for the next field with the same ones. */
    readonly stands?: Map<string, StationModule | undefined>;
  };
  /** Trains of one tour, 2 by default. With 1 a tour that needs a second one is refused, before the field is checked. */
  readonly tourTrains?: 1 | 2;
  readonly cell: StationModuleRequest['cell'];
  readonly physics: TrainPhysics;
  readonly stackSizes: StationModuleRequest['stackSizes'];
  readonly trainDelaySeconds?: number;
  /**
   * Stops of every workshop one behind another or each on a track of its own (`StationModuleRequest.layout`). Without it each
   * workshop gets the siding unless the siding refuses its plan, also by the rounds of its routes in this network, and a yard
   * holds its stops: then the yard (`ModuleLayoutChoice`).
   */
  readonly layout?: StationModuleRequest['layout'];
  /** Lamps and floor for the finished field, none by default. */
  readonly finish?: FieldFinish;
  /**
   * How far the field is, from 0 to 1, after its workshops, its track, its trains and its proof. A field that starts over with a yard
   * or a depot goes back. What it throws ends the build.
   */
  readonly onProgress?: (part: number) => void;
}

export interface NetworkTerminal {
  readonly station: string;
  readonly mode: 'load' | 'unload' | 'fuel';
  readonly itemId: string;
  /** Storage bank on the field. Right and bottom are exclusive. */
  readonly area: readonly [number, number, number, number];
}

export interface CityBlockNetwork {
  /** What the field makes, as the book is called in the blueprint library. */
  readonly name: string;
  /** What its workshops are for; anything else that leaves the field is a by-product. */
  readonly products: readonly string[];
  readonly bookString: string;
  readonly blueprint: WiredBlueprint;
  readonly ports: CityBlockField['ports'];
  readonly balance: TrainBalance;
  readonly external: readonly NetworkTerminal[];
  /** `turned`: the second workshop of a block, by 180 degrees; its drawing is turned already. */
  readonly modules: readonly { id: string; module: StationModule; column: number; row: number; turned?: boolean }[];
  /** Page zero is the field. Give each train initial fuel to reach its first refuelling stop. */
  readonly placements: readonly { readonly page: number; readonly station: string }[];
  readonly warnings: readonly ValidationIssue[];
  /** What the network helped itself with: a second train for a tour, a yard in place of a siding. */
  readonly feedback: readonly NetworkFeedback[];
}

/** A limit that shows only on the finished field, for a caller that can plan again (`planAndBuild`). Workshops go by their ids. */
export type NetworkFeedback =
  /** One train carries at most `mostPerSecond` to all consumers of the workshop. */
  | { readonly kind: 'tour-trains'; readonly workshop: string; readonly itemId: string; readonly ratePerSecond: number; readonly mostPerSecond: number }
  /** The trains of a stop come back too seldom for its rate. With `tour` the workshop is the supplier and the rates are those of the whole tour. */
  | {
    readonly kind: 'stop-rate'; readonly workshop: string; readonly station: string; readonly itemId: string; readonly ratePerSecond: number;
    readonly mostPerSecond: number; readonly tour: boolean;
  }
  /** The siding refused the workshop; `built`: a yard took its place. `mostPerSecond`: what may leave it on the siding, where a rate decides. */
  | { readonly kind: 'yard'; readonly workshop: string; readonly built: boolean; readonly ratePerSecond: number; readonly mostPerSecond?: number }
  /** More trains share a track than are proven safe (`proveNoDeadlock`). */
  | ({ readonly kind: 'track'; readonly workshops: readonly string[] } & StationTrack);

export class CityBlockNetworkError extends Error {
  constructor(readonly issues: readonly ValidationIssue[], readonly feedback: readonly NetworkFeedback[] = []) {
    super(issues.map(({ code, message }) => `${code}: ${message}`).join('\n'));
    this.name = 'CityBlockNetworkError';
  }
}

function fail(code: string, message: string, feedback?: readonly NetworkFeedback[]): never {
  throw new CityBlockNetworkError([{ code, severity: 'error', message }], feedback);
}

const train = { front: 1, wagons: 1, rear: 0 };
const byId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
type NetworkModuleSpec = CityBlockNetworkRequest['modules'][number];
type SidingRefusal = NonNullable<ModuleLayoutChoice['sidingRefusal']>;
/** The network, or what the next attempt needs: workshops that move to their yards, or tours with a fuel depot of their own. */
type NetworkAttempt = { network: CityBlockNetwork } | { move: Map<string, SidingRefusal> } | { tours: readonly string[] };
const EPSILON = 1e-9;
/** Relative error of rates that two parts of a plan have calculated in different ways. */
const RATE_ERROR = 1e-6;
/**
 * Part of a belt above which an unloading stop that another workshop feeds does not fill it with the arms as `balanceChests` leaves
 * them. Measured in Factorio 2.1.28 (2026-12-24, 8 h): 94.5 % of a full belt on a siding, 98.1 % after `freeLeadArms`; in a yard
 * about 94 %, where freeing arms brought nothing. Stops with an outside supplier had 97.9 to 98.8 % as they are and stay so.
 */
const UNLOAD_BELT_SHARE = 0.92;
const format = (value: number) => String(Number(value.toFixed(3)));

function productOf({ intent }: NetworkModuleSpec): { itemId: string; ratePerSecond: number } {
  const target = intent.targets?.[0];
  return { itemId: target?.itemId ?? intent.targetItem ?? '', ratePerSecond: target?.ratePerSecond ?? target?.ratePerSec ?? intent.targetRate ?? 0 };
}

/** Part of what the machines of a workshop make that leaves it. */
function deliveredShare(spec: NetworkModuleSpec): number {
  return spec.deliver === undefined ? 1 : spec.deliver / productOf(spec).ratePerSecond;
}

function yardFeedback(spec: NetworkModuleSpec, { maxRatePerSecond }: { maxRatePerSecond?: number }, isBuilt: boolean): NetworkFeedback {
  return {
    kind: 'yard', workshop: spec.id, built: isBuilt, ratePerSecond: deliveredShare(spec) * productOf(spec).ratePerSecond, ...(maxRatePerSecond !== undefined && { mostPerSecond: maxRatePerSecond })
  };
}

/**
 * Cancel deliveries between workshops before adding one outside counterpart for each residual demand. The links say who
 * supplies whom in this plan: every outside stop belongs to one workshop stop. `given` replaces the pairs in the order of the ids.
 */
function boundaryDemands(
  demands: readonly TrainStationDemand[], given: readonly CityBlockNetworkLink[] | undefined, stopOf: (id: string, itemId: string, mode: 'load' | 'unload') => string
): { boundary: TrainStationDemand[]; links: TrainLink[] } {
  const result: TrainStationDemand[] = [];
  const links: TrainLink[] = [];
  const left = new Map(demands.map((d) => [d, d.ratePerSecond]));
  const seen = new Set<string>();
  for (const { from, to, itemId, ratePerSecond } of [...given ?? []].sort((a, b) => byId(a.itemId, b.itemId) || byId(a.from, b.from) || byId(a.to, b.to))) {
    const name = `${from} -> ${to} (${itemId})`;
    const wrong = (why: string) => fail('NETWORK_LINK', `The link ${name} of ${format(ratePerSecond)}/s ${why}`);
    if (!(ratePerSecond > 0) || !Number.isFinite(ratePerSecond)) wrong('needs a rate above zero');
    if (seen.has(name)) wrong('is there twice');
    seen.add(name);
    const ends = ([[from, 'load'], [to, 'unload']] as const).map(([id, mode]) => (
      demands.find(({ station }) => station === stopOf(id, itemId, mode)) ?? wrong(`has no stop to ${mode} ${itemId} in workshop ${id}`)));
    for (const end of ends) {
      const rest = left.get(end)! - ratePerSecond;
      if (rest < -RATE_ERROR * end.ratePerSecond) wrong(`is more than the ${format(left.get(end)!)}/s that ${end.station} has left of ${format(end.ratePerSecond)}/s`);
      left.set(end, rest <= RATE_ERROR * end.ratePerSecond ? 0 : rest);
    }
    links.push({ from: ends[0]!.site, to: ends[1]!.site, ratePerSecond });
  }
  for (const from of given ? [] : demands) {
    if (from.mode !== 'load') continue;
    for (const to of demands) {
      if (to.mode !== 'unload' || from.resourceId !== to.resourceId || from.kind !== to.kind) continue;
      const rate = Math.min(left.get(from)!, left.get(to)!);
      if (rate > EPSILON) links.push({ from: from.site, to: to.site, ratePerSecond: rate });
      left.set(from, left.get(from)! - rate);
      left.set(to, left.get(to)! - rate);
    }
  }
  for (const demand of demands) {
    const ratePerSecond = left.get(demand)!;
    if (ratePerSecond <= EPSILON) continue;
    const mode = demand.mode === 'load' ? 'unload' : 'load';
    const station = `External ${result.length + 1} ${demand.resourceId} ${mode}`;
    result.push({ ...demand, station, site: station, mode, ratePerSecond });
    links.push(mode === 'unload' ? { from: demand.site, to: station, ratePerSecond } : { from: station, to: demand.site, ratePerSecond });
  }
  return { boundary: result, links };
}

/**
 * Automatic field of workshops, their external loading/unloading terminals and a fuel depot.
 * The first page carries all infrastructure. Train pages are separate so they can be placed after the rails.
 */
export async function buildCityBlockNetwork(catalog: IGameDataCatalog, request: CityBlockNetworkRequest): Promise<CityBlockNetwork> {
  const specs = [...request.modules].sort((a, b) => byId(a.id, b.id));
  if (!specs.length || specs.some(({ id }, i) => !id.trim() || id === specs[i - 1]?.id)) {
    fail('NETWORK_MODULES', 'Supply at least one workshop and a unique nonempty id for each workshop');
  }
  for (const spec of specs) {
    const made = productOf(spec).ratePerSecond;
    if (spec.deliver === undefined || (spec.deliver > 0 && spec.deliver <= made * (1 + RATE_ERROR))) continue;
    fail('NETWORK_LINK', `Workshop ${spec.id} cannot deliver ${spec.deliver}/s: it has to be above zero and at most the ${format(made)}/s that it makes`);
  }
  // Each workshop takes the siding unless its own rules or the rounds of its routes refuse it:
  // then a yard, where it holds the stops. A supplier whose tour needs a second train gets a fuel depot of its own. Each pass
  // moves a workshop or adds a depot, so there are at most twice as many passes as workshops, and the passes run in the order
  // of the workshop ids.
  const moved = new Map<string, SidingRefusal>();
  const tours = new Set<string>();
  const built = new Map(request.stationModules);
  for (const spec of specs) {
    const { itemId, ratePerSecond } = productOf(spec);
    const given = built.get(`${spec.id}:auto`);
    const stop = given?.stations.find(({ station }) => station === stopName(spec.id, itemId, 'load'));
    if (given && !(stop && Math.abs(stop.ratePerSecond - ratePerSecond) <= RATE_ERROR * ratePerSecond)) throw new Error(`The module given for workshop ${spec.id} does not make ${ratePerSecond}/s of ${itemId}`);
  }
  for (;;) {
    const attempt = await assembleNetwork(catalog, request, specs, moved, tours, built);
    if ('network' in attempt) return attempt.network;
    if ('tours' in attempt) for (const station of attempt.tours) tours.add(station);
    else for (const [id, refusal] of attempt.move) moved.set(id, refusal);
  }
}

const stopName = (id: string, itemId: string, mode: 'load' | 'unload') => `Workshop ${id} ${itemId} ${mode}`;

/** The modules of all workshops, from the cache or built, and what their stops take and make. */
async function buildWorkshops(
  catalog: IGameDataCatalog, request: CityBlockNetworkRequest, specs: CityBlockNetworkRequest['modules'], moved: ReadonlyMap<string, SidingRefusal>, cache: Map<string, StationModule>
): Promise<Omit<AssembledWorkshops, 'links'>> {
  const { stackSizes, trainDelaySeconds, layout } = request;
  if (request.cell.drive !== 'right') fail('NETWORK_DRIVE', 'External stations require right-hand traffic');
  const beltTier = specs[0]!.intent.options.beltTier;
  if (specs.some(({ intent }) => intent.options.beltTier !== beltTier)) {
    fail('NETWORK_BELT_TIER', 'The stations of a field must use the same belt tier');
  }

  const workshops = new Map<string, readonly ModuleStation[]>();
  const demands: TrainStationDemand[] = [];
  const built: { id: string; module: StationModule }[] = [];
  const workshopOf = new Map<string, NetworkModuleSpec>();
  for (const spec of specs) {
    const { id, intent } = spec;
    const refusal = moved.get(id);
    const key = `${id}:${refusal ? 'yard' : layout ?? 'auto'}`;
    let module = cache.get(key);
    if (!module) {
      try {
        module = await buildStationModule(catalog, {
          intent, cell: request.cell, stackSizes, trainDelaySeconds, ...(request.dense && { tidy: true }), ...(refusal ? { layout: 'yard' } : layout && { layout }),
          stationName: (itemId, mode) => stopName(id, itemId, mode)
        });
      } catch (error) {
        if (!refusal || !(error instanceof StationModuleError)) throw error;
        // Refused on both: the rounds of the siding and the yard itself.
        return fail(refusal.code, `${refusal.message} (single siding; the stop yard of workshop ${id} refuses it too: ${error.code}: ${error.message})`, [yardFeedback(spec, refusal, false)]);
      }
      if (refusal) {
        // Moved to its yard by the rounds of its routes on the siding.
        const choice: ModuleLayoutChoice = { layout: 'yard', reason: 'siding-refused', sidingRefusal: refusal };
        module = { ...module, layout: choice, warnings: [...module.warnings.filter(({ code }) => !LAYOUT_CODES.has(code)), layoutIssue(choice, module.stations.length, id)] };
      } else {
        module = { ...module, warnings: module.warnings.map((issue) => LAYOUT_CODES.has(issue.code) ? { ...issue, blockId: id } : issue) };
      }
      cache.set(key, module);
    }
    built.push({ id, module });
    for (const stop of module.stations) {
      const { station, mode, itemId, isFluid, ratePerSecond } = stop;
      if (workshops.has(station)) fail('NETWORK_DUPLICATE_STOP', `Split the workshop: more than one stop named ${station}`);
      workshops.set(station, module.stations);
      workshopOf.set(station, spec);
      demands.push({ site: station, station, mode, resourceId: itemId, kind: isFluid ? 'fluid' : 'item', ratePerSecond: ratePerSecond * deliveredShare(spec),
        ...(!isFluid && { stackSize: stackSizes[itemId] }) });
    }
  }
  return { specs, built, workshops, workshopOf, demands, moved, beltTier };
}

/** Whether nothing of the workshop stands where the siding of a second one comes. */
function leavesSecondSiding(catalog: IGameDataCatalog, { blueprint: { entities }, cell: { options } }: StationModule): boolean {
  const { pitch, height } = options;
  const { right, below } = secondSiding(options);
  return entities.every(({ prototypeId, dir, tx, ty }) => {
    const { width, height: rows } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    return tx + width <= pitch - right && ty + rows <= height - below;
  });
}

/**
 * The workshops of a dense field with their factories in the middle of the block, and for those that share one near their stops. Places in
 * the left half of the block took a third of the time of a build and gave the same field for seven of eight measured requests.
 */
async function standsOf(catalog: IGameDataCatalog, request: CityBlockNetworkRequest, { specs, built }: Pick<AssembledWorkshops, 'specs' | 'built'>): Promise<PlacedWorkshop[]> {
  const { cell, stackSizes, trainDelaySeconds, dense: { engine, stands: known = new Map<string, StationModule | undefined>() } = {} } = request;
  const placed: PlacedWorkshop[] = [];
  for (const { id, module } of built) {
    let near: StationModule | undefined;
    const { intent } = specs.find((spec) => spec.id === id)!;
    const { layout, reason, sidingRefusal } = module.layout;
    // The stops of a yard take both the left side and the top, and its tracks the middle: it has its block for itself.
    if (layout !== 'yard' && leavesSecondSiding(catalog, module)) {
      // Most factories in the middle of their block are as near to their stops as they get.
      near = module;
    } else if (layout !== 'yard') {
      const key = JSON.stringify(intent);
      if (!known.has(key)) {
        try {
          known.set(key, await buildStationModule(catalog, { intent, cell, stackSizes, trainDelaySeconds, layout, stand: 'near', tidy: true, ...(engine && { engine }) }));
        } catch (error) {
          if (!(error instanceof StationModuleError)) throw error;
          known.set(key, undefined);
        }
      }
      const other = known.get(key);
      if (other && !(other.layout.cap && !other.layout.cap.waitingPlaces)) {
        const choice: ModuleLayoutChoice = { ...other.layout, reason, ...(sidingRefusal && { sidingRefusal }) };
        near = { ...renameStations(other, (itemId, mode) => stopName(id, itemId, mode), id), layout: choice, warnings: module.warnings };
      }
    }
    placed.push({ id, stands: { middle: module, ...(near && { near }) } });
  }
  return placed;
}

async function assembleNetwork(
  catalog: IGameDataCatalog, request: CityBlockNetworkRequest, specs: CityBlockNetworkRequest['modules'],
  moved: ReadonlyMap<string, SidingRefusal>, tours: ReadonlySet<string>, cache: Map<string, StationModule>
): Promise<NetworkAttempt> {
  const { physics } = request;
  const own = await buildWorkshops(catalog, request, specs, moved, cache);
  const { built, workshopOf, demands, beltTier } = own;
  const { cell, siding } = built[0]!.module;
  const { pitch, height: rows } = cell.options;
  request.onProgress?.(0.1);
  const { boundary, links } = boundaryDemands(demands, request.links, stopName);
  const makeTerminal = ({ station, mode, resourceId: itemId, kind }: {
    station: string; mode: NetworkTerminal['mode']; resourceId: string; kind: TrainStationDemand['kind']
  }) => {
    try {
      return buildNetworkStation(catalog, cell, { station, mode, itemId, isFluid: kind === 'fluid', train, beltTier });
    } catch (error) {
      return fail('NETWORK_STATION', `${station}: ${(error as Error).message}`);
    }
  };
  // Every loading stop has one flow, also where that is a tour with several consumers, and its workshop stop has room for one train.
  // Size the fuel queues for all of them at once, even when a group of trains leaves the workshops together. The two trains of a tour
  // with a depot of its own stay away from these, so every depot of the field has trains.
  const all = [...demands, ...boundary];
  const trains = all.filter(({ mode, site }) => mode === 'load' && !tours.has(site)).length;
  const depot = (index: number) => {
    const station = index === 0 ? 'Fuel depot' : `Fuel depot ${index + 1}`;
    return { station, site: station, resourceId: physics.fuel.itemId, mode: 'fuel' as const, kind: 'item' as const };
  };
  const context: AssembledWorkshops = { ...own, links };
  const planTrains = (trainField: TrainField, depots: readonly TrainFuelDepot[], tourDepots: ReadonlyMap<string, string>, fuelled?: ReadonlySet<string>) => (
    balanceTrains(catalog, all, depots, trainField, { physics, trains: [train], beltTier, links, ...(request.links && { linksDecided: true }), tourDepots, ...(fuelled && { fuelled }) }));
  if (request.dense) {
    const demandOf = new Map(all.map((demand) => [demand.site, demand] as const));
    const tripsOf = ({ from, ratePerSecond }: TrainLink) => Math.round(36000 * ratePerSecond / trainHandling(catalog, demandOf.get(from)!, train.wagons, beltTier).cargo);
    const dense = buildDenseField(catalog, cell, {
      workshops: await standsOf(catalog, request, own), boundary, links, tours, tripsOf, ...request.dense, fuelItemId: physics.fuel.itemId, beltTier, depot, onField: () => request.onProgress?.(0.3),
      planTrains: (field, { depots, tourDepots, fuelled }) => {
        const trainField = networkTrainField(catalog, field.blueprint, field.queues, siding.stationTiles, (station) => workshopOf.get(station)?.id ?? station);
        return { trainField, plan: planTrains(trainField, depots, tourDepots, fuelled) };
      }
    });
    if ('refusal' in dense) return fail('NETWORK_FIELD', dense.refusal);
    const { field: { blueprint, ports, queues }, ...planned } = dense;
    // The stops of a workshop may stand in another order than in the middle of a block.
    const placed: AssembledWorkshops = { ...context, built: planned.modules, workshops: new Map(planned.modules.flatMap(({ module: { stations } }) => stations.map(({ station }) => [station, stations] as const))) };
    return finishNetwork(catalog, request, placed, { placed: blueprint, ports, queues, ...planned });
  }
  const firstDepot = makeTerminal(depot(0));
  const shared = Math.ceil(trains / firstDepot.queue.places);
  const depots = Array.from({ length: shared + tours.size }, (_, i) => depot(i));
  const tourDepots = new Map([...tours].sort(byId).map((station, i) => [station, depots[shared + i]!.site]));
  const endpoints = [...boundary, ...depots];
  const count = built.length + endpoints.length;
  const across = Math.ceil(Math.sqrt(count));
  // The cell contains the junction below and left of the closed block. Its neighbours complete the border.
  const at = (index: number) => ({ column: index % across, row: 1 + Math.floor(index / across) });
  const whole = buildCityBlockField(cell, across + 1, Math.ceil(count / across) + 1);
  const field = isOnChunks(cell.options) ? { ...whole, blueprint: { ...whole.blueprint, snapToGrid: chunkGrid(cell.middle) } } : whole;
  const modules = built.map((workshop, i) => ({ ...workshop, ...at(i) }));
  const external: NetworkTerminal[] = [];
  const terminals = endpoints.map((endpoint, i) => {
    const { station, mode, resourceId: itemId } = endpoint;
    const { column, row } = at(modules.length + i);
    const module = i === boundary.length ? firstDepot : makeTerminal(endpoint);
    const [left, top, right, bottom] = module.area;
    const x = column * pitch;
    const y = row * rows;
    external.push({ station, mode, itemId, area: [left + x, top + y, right + x, bottom + y] });
    return { module, column, row };
  });
  const { blueprint: placed, ports } = placeStationModules(field, cell, [...modules, ...terminals], catalog);
  request.onProgress?.(0.3);
  const queues = new Map(terminals.map(({ module }, i) => [endpoints[i]!.station, module.queue]));
  const trainField = networkTrainField(catalog, placed, queues, siding.stationTiles);
  return finishNetwork(catalog, request, context, { placed, ports, queues, trainField, plan: planTrains(trainField, depots, tourDepots), modules, external });
}

/** The workshops of a field with what they take and make, before anything has its place. */
interface AssembledWorkshops {
  readonly specs: CityBlockNetworkRequest['modules'];
  readonly built: ReadonlyArray<{ readonly id: string; readonly module: StationModule }>;
  /** All stops of the block of a stop, and its workshop, by the name of the stop. */
  readonly workshops: ReadonlyMap<string, readonly ModuleStation[]>;
  readonly workshopOf: ReadonlyMap<string, NetworkModuleSpec>;
  readonly demands: readonly TrainStationDemand[];
  readonly links: readonly TrainLink[];
  readonly moved: ReadonlyMap<string, SidingRefusal>;
  readonly beltTier: BeltTier;
}

/** A field with everything in its place and its trains planned. */
interface PlannedNetwork {
  readonly placed: WiredBlueprint;
  readonly ports: CityBlockField['ports'];
  readonly queues: ReadonlyMap<string, RailStationQueue>;
  readonly trainField: TrainField;
  readonly plan: TrainBalance;
  readonly modules: CityBlockNetwork['modules'];
  readonly external: readonly NetworkTerminal[];
}

/** Workshops whose siding the rounds refuse: they move to their yard if the yard holds their stops and the request named no layout. */
function refusedSidings(
  catalog: IGameDataCatalog, request: CityBlockNetworkRequest, specs: CityBlockNetworkRequest['modules'], modules: CityBlockNetwork['modules'], rounds: readonly SidingRoundLimit[]
): { move: Map<string, SidingRefusal>; issues: ValidationIssue[] } {
  const move = new Map<string, SidingRefusal>();
  const issues: ValidationIssue[] = [];
  for (const { id, module } of modules) {
    const own = rounds.filter(({ station }) => module.stations.some((stop) => stop.station === station));
    if (!own.length) continue;
    const spec = specs.find((other) => other.id === id)!;
    const { itemId: product, ratePerSecond: made } = productOf(spec);
    const rate = made * deliveredShare(spec);
    const most = Math.floor(1000 * rate * Math.min(...own.map(({ ratePerSecond, mostPerSecond }) => mostPerSecond / ratePerSecond)) + 1e-6) / 1000;
    if (module.layout.reason !== 'requested' && module.stations.length <= yardStops(catalog, { cell: request.cell })) {
      move.set(id, { code: 'TRAIN_PLACES_SHORT', message: `${own.map(({ issue }) => issue.message).join('; ')}: the siding accepts at most ${most}/s of ${product}`,
        maxRatePerSecond: most });
      continue;
    }
    const why = module.layout.reason === 'requested' ? 'requested' : `a stop yard holds at most ${yardStops(catalog, { cell: request.cell })} stops, this workshop has ${module.stations.length}`;
    issues.push(...own.map(({ issue }) => ({ ...issue, message: `${issue.message} (single siding, ${why}; workshop ${id} accepts at most ${most}/s of ${product} on it)` })));
  }
  return { move, issues };
}

/** Schedules, circuits, checks and pages of a field whose trains are planned. */
async function finishNetwork(catalog: IGameDataCatalog, request: CityBlockNetworkRequest, context: AssembledWorkshops, field: PlannedNetwork): Promise<NetworkAttempt> {
  const { tourTrains = TOUR_MAX_TRAINS } = request;
  const { specs, built, workshops, workshopOf, demands, links, moved, beltTier } = context;
  const { placed, ports, queues, trainField, modules, external } = field;
  const plan = request.dense ? { ...field.plan, flows: restOutside(field.plan.flows, workshops) } : field.plan;
  const { trainTiles } = built[0]!.module.cell.options;
  const tourFeedback = plan.flows.filter(({ from, deliveries, trains: count }) => deliveries && (count > 1 || plan.tourDepotsNeeded?.includes(from.site)))
    .map(({ from, ratePerSecond, cargoPerTrip, roundSeconds }): NetworkFeedback => (
      { kind: 'tour-trains', workshop: workshopOf.get(from.station)!.id, itemId: from.resourceId, ratePerSecond, mostPerSecond: cargoPerTrip / roundSeconds }));
  if (plan.tourDepotsNeeded) {
    if (tourTrains < TOUR_MAX_TRAINS) throw new CityBlockNetworkError(plan.issues, tourFeedback);
    return { tours: plan.tourDepotsNeeded };
  }
  // In a yard no workshop stop lies on the way of another one: only the stops of sidings have rounds.
  const sidings = new Map([...workshops].filter(([station]) => built.find(({ module }) => module.stations.some((stop) => stop.station === station))!
    .module.layout.layout === 'siding'));
  const single = new Set(built.flatMap(({ module }) => module.layout.cap?.cap === 1 ? module.stations.map(({ station }) => station) : []));
  const { loadings, limits: loadLimits } = tourLoadings(plan.flows, workshops, sidings, SIDING_CHANGE_SECONDS, single);
  const roomStops = stopsForFullLoads(plan.flows, built, loadings, request.dense !== undefined);
  const balance: TrainBalance = {
    ...plan, flows: plan.flows.map((flow) => {
      const loading = loadings.get(flow.id);
      return {
        ...flow, ...(loading && { loadPerTrip: loading.load }), ...(!flow.deliveries && roomStops.has(flow.to.station) && { waitsForRoom: true as const }), schedule: workshopSchedule(flow, workshops, flow.schedule, loading),
        ...(flow.schedules && { schedules: flow.schedules.map((records) => workshopSchedule(flow, workshops, records, loading)) })
      };
    })
  };
  const validation = createRailwayValidation();
  const rounds = [...sidingRoundLimits(plan.flows, sidings, (site) => trainField.places(site, train), SIDING_CHANGE_SECONDS), ...loadLimits];
  const { move, issues: roundIssues } = refusedSidings(catalog, request, specs, modules, rounds);
  const sharing = built.map(({ id, module }) => ({
    id, stations: module.stations.map(({ station }) => station), circuit: Boolean(module.layout.cap?.circuit),
    // What the machines make over what is planned to leave the workshop.
    reserve: machineReserve(module.blueprint) / deliveredShare(specs.find((spec) => spec.id === id)!)
  }));
  const crowded = sharedStopIssues(balance.flows, sharing);
  // The same for a stop with more trains than the circuit of its block is safe for: a yard has no circuit.
  for (const { code, message, blockId } of crowded) {
    const workshop = built.find(({ module }) => module.stations.some(({ station }) => station === blockId));
    if (!workshop || move.has(workshop.id) || workshop.module.layout.reason === 'requested' || workshop.module.stations.length > yardStops(catalog, { cell: request.cell })) continue;
    move.set(workshop.id, { code, message });
  }
  if (move.size) return { move };
  const feedback: NetworkFeedback[] = [
    ...tourFeedback, ...stopFeedback(plan, rounds, workshopOf), ...specs.flatMap((spec) => moved.has(spec.id) ? [yardFeedback(spec, moved.get(spec.id)!, true)] : [])
  ];
  const { blueprint: wired, issues: beltIssues } = wireStations(catalog, placed, { demands, links, sidings, loadings, roomStops, flows: balance.flows, beltTier });
  const blueprint = request.finish ? finishField(catalog, wired, request.finish, 2 * (crossingHalf(request.cell).lane - 1)) : wired;
  const issues = [
    ...modules.flatMap(({ module }) => module.warnings), ...balance.issues, ...roundIssues, ...crowded, ...tourReserveIssues(balance.flows, sharing, loadings),
    ...tourChainIssues(balance.flows, sharing), ...beltIssues
  ];
  // The field is as large as its plan: when the trains do not work out, its rails need no check.
  if (issues.some(({ severity }) => severity === 'error')) throw new CityBlockNetworkError(issues, feedback);
  request.onProgress?.(0.4);
  const stationTrains = {
    stations: stationPorts(catalog, blueprint),
    trains: balance.flows.flatMap((flow) => Array.from({ length: flow.trains }, (_, i) => (flow.schedules?.[i] ?? flow.schedule).map(({ station }) => station))),
    onProof: ({ tracks }: NetworkDeadlockProof) => {
      for (const track of tracks) if (track.trains >= track.needs) {
        feedback.push({ kind: 'track', ...track, workshops: [...new Set(track.stations.flatMap((station) => workshopOf.get(station)?.id ?? []))].sort(byId) });
      }
    }
  };
  // A recipe that takes its own product never starts empty, and the trains do not bring that: the player has to know.
  const seeds = modules.flatMap(({ id, module }) => module.seeds.map((line) => ({ id, line })));
  issues.push(...seeds.map(({ id, line }) => ({
    code: 'NETWORK_SEED', severity: 'warning' as const, blockId: id, message: `Workshop ${id} does not start by itself. ${line}`
  })));
  issues.push(...validation.run(blueprint, catalog), ...new RailSignallingRule({ ports, trainTiles, maxTrains: balance.trains, stationTrains }).validate(blueprint, catalog));
  if (issues.some(({ severity }) => severity === 'error')) throw new CityBlockNetworkError(issues, feedback);
  request.onProgress?.(0.9);
  // A small field that the proof by tracks does not cover has passed the search of all situations: nothing is left to repair.
  const helped = feedback.filter(({ kind }) => kind !== 'track');

  const fuelItemId = request.physics.fuel.itemId;
  const products = [...new Set(request.modules.map(({ intent }) => productionTargets(intent)[0]!.itemId))];
  const made = productWords(fastestFirst(outsideFlows({ balance, external }).get.filter(({ itemId }) => products.includes(itemId))));
  const name = made ? `${made} in city blocks` : 'City blocks';
  const page = { label: made ? `Field: ${made}` : 'Field', lines: outsideLines({ balance, external, products }) };
  const { pages, placements } = networkPages(catalog, blueprint, balance, queues, seeds, fuelItemId, page);
  for (const page of pages.slice(1)) issues.push(...validation.run(page, catalog));
  if (issues.some(({ severity }) => severity === 'error')) throw new CityBlockNetworkError(issues, feedback);
  const bookString = new BlueprintCodec().encodeBook(name, pages, catalog);
  return { network: { name, products, blueprint, ports, balance, modules, external, placements, bookString, warnings: issues, feedback: helped } };
}

/** What the trains fetch from the stops outside the workshops and what they bring there; with `stations`, only at these. */
function outsideFlows({ balance, external }: Pick<CityBlockNetwork, 'balance' | 'external'>, stations?: readonly string[]): { bring: NamedFlow[]; get: NamedFlow[] } {
  const outside = new Set(external.map(({ station }) => station).filter((station) => !stations || stations.includes(station)));
  const named = ({ from }: TrainFlow, ratePerSec: number) => ({ itemId: from.resourceId, ratePerSec });
  return {
    bring: balance.flows.filter(({ from }) => outside.has(from.station)).map((flow) => named(flow, flow.ratePerSecond)),
    get: balance.flows.flatMap((flow) => (flow.deliveries ?? [flow]).filter(({ to }) => outside.has(to.station)).map(({ ratePerSecond }) => named(flow, ratePerSecond)))
  };
}

/** The same as the first lines of a description, with the fuel that the player brings for the trains. */
export function outsideLines(network: Pick<CityBlockNetwork, 'balance' | 'external' | 'products'>, stations?: readonly string[]): string[] {
  const { bring, get } = outsideFlows(network, stations);
  const fuel = network.external.find(({ station, mode }) => mode === 'fuel' && (!stations || stations.includes(station)));
  const isProduct = ({ itemId }: NamedFlow) => network.products.includes(itemId);
  return flowLines({
    bring: [...(bring.length ? [flowWords(bring)] : []), ...(fuel ? [`${idWords(fuel.itemId)} for the trains`] : [])].join(', '),
    get: get.filter(isProduct), surplus: get.filter((flow) => !isProduct(flow))
  });
}

/** The field and one page per train, in the order in which the player puts them on the field. */
function networkPages(
  catalog: IGameDataCatalog, blueprint: WiredBlueprint, balance: TrainBalance, queues: ReadonlyMap<string, RailStationQueue>,
  seeds: readonly { readonly id: string; readonly line: string }[], fuelItemId: string, first: { readonly label: string; readonly lines: readonly string[] }
): { pages: WiredBlueprint[]; placements: { page: number; station: string }[] } {
  // Every stop gets a train limit. A workshop stop takes one train, on its own track (`stopYard.ts`) or on a siding, where the
  // stops of a block may also share its cap by a circuit (`blockCap.ts`): those keep the limit of the circuit. A terminal or a
  // fuel depot takes every train that has it in its schedule, which never holds one back (measured 2026-12-19: `site-ec-yellow-yard`).
  const heading = new Map<string, number>();
  for (const flow of balance.flows) for (const station of new Set(flow.schedule.map((record) => record.station))) heading.set(station, (heading.get(station) ?? 0) + flow.trains);
  const pages: WiredBlueprint[] = [{
    ...blueprint, label: first.label, description: [...first.lines, ...seeds.map(({ id, line }) => `Workshop ${id}: ${line}`)].join('\n'), entities: blueprint.entities.map((entity) => entity.station !== undefined && entity.trainLimit === undefined
      && !entity.controlBehavior?.set_trains_limit && heading.has(entity.station)
      ? { ...entity, trainLimit: heading.get(entity.station)! } : entity)
  }];
  const placements: { page: number; station: string }[] = [];
  for (const flow of balance.flows) {
    // Prefer a private siding. An internal flow starts at the producing workshop. So does a tour: its loading stop is the only
    // one that it has for itself, and its second train starts at the fuel depot of the tour.
    const first = queues.has(flow.to.station) && !flow.deliveries ? flow.to : flow.from;
    const other = flow.deliveries ? flow.fuelDepot! : first === flow.to ? flow.from : flow.to;
    for (let i = 0; i < flow.trains; i++) {
      const station = [first.station, other.station].find((name) => !placements.some((p) => p.station === name));
      if (!station) fail('NETWORK_PLACEMENT', `No free starting stop for ${flow.id}`);
      const stop = blueprint.entities.find((e) => e.station === station)!;
      const page = pages.length;
      const id = `${page}. Start at ${station}`;
      const source = buildTrainBlueprint(catalog, { id, train: flow.train, wagonId: flow.wagonId, records: flow.schedules?.[i] ?? flow.schedule });
      const quarters = ({ E: 0, S: 1, W: 2, N: 3 } as const)[stop.dir];
      const bp = quarters ? rotateRailBlueprint(source, catalog, quarters) : source;
      bp.label = `Train ${page}: ${nameOfId(flow.from.resourceId)}`;
      bp.description = `Place at ${station}. Add initial ${fuelItemId} and switch to automatic. Route: ${flow.id}.`;
      placements.push({ page, station });
      pages.push(bp);
    }
  }
  return { pages, placements };
}

/** The stops whose trains come too seldom: too few places for the trains they need, a stop that is always taken, the rounds of a siding. */
function stopFeedback(plan: TrainBalance, rounds: readonly SidingRoundLimit[], workshopOf: ReadonlyMap<string, NetworkModuleSpec>): NetworkFeedback[] {
  const found: NetworkFeedback[] = rounds.map(({ station, tour, ratePerSecond, mostPerSecond }) => {
    const flow = plan.flows.find(({ from, to, deliveries }) => tour === undefined ? !deliveries && (from.station === station || to.station === station) : from.station === tour)!;
    return { kind: 'stop-rate', workshop: workshopOf.get(tour ?? station)!.id, station, itemId: flow.from.resourceId, ratePerSecond, mostPerSecond, tour: tour !== undefined };
  });
  const short = new Set(plan.issues.flatMap(({ code, blockId }) => (code === 'TRAIN_PLACES_SHORT' || code === 'TRAIN_STATION_OVERLOADED') && blockId !== undefined ? [blockId] : []));
  for (const { site, station, trains, places, maxRatePerSecond = Infinity } of plan.stations) {
    if (!short.has(site)) continue;
    for (const flow of plan.flows) {
      const { from, to, deliveries, ratePerSecond, cargoPerTrip, roundSeconds } = flow;
      if (![from, to, ...(deliveries?.map((delivery) => delivery.to) ?? [])].some((end) => end.site === site)) continue;
      const tour = deliveries !== undefined;
      // A flow between a workshop and the outside is the matter of its workshop, whichever stop is short.
      const workshop = (tour ? undefined : workshopOf.get(station)) ?? workshopOf.get(from.station) ?? workshopOf.get(to.station);
      const atOnce = tour ? flow.trains : trains > places ? places : Infinity;
      const mostPerSecond = Math.min(maxRatePerSecond, atOnce * cargoPerTrip / roundSeconds);
      if (workshop && mostPerSecond < ratePerSecond) found.push({ kind: 'stop-rate', workshop: workshop.id, station, itemId: from.resourceId, ratePerSecond, mostPerSecond, tour });
    }
  }
  return found;
}

/**
 * Unloading stops that open only while a full load fits (`openForFullLoad`).
 *
 * Which blocks: those with the circuit of a block cap where a train that comes for nothing costs another one its place.
 * - More trains than the cap and one: whoever leaves, another one can be there before the one that has waited longest. With one
 *   train more than the cap that one is alone when a place gets free.
 * - A tour loads or unloads there: its train has the least time to spare, and all its consumers wait with it. In the game (2.1.28,
 *   2026-12-24, chemical science at 1/s, 10.8 h) an iron tour with 25 trips an hour for the 24 needed ran its consumers dry in the
 *   end; with this rule it made 27 to 28.
 *
 * Which stops: those whose only train stands where nobody else needs its place until there is room.
 * - It comes from outside and stands full at a terminal of its own, off the main line and outside every workshop.
 * - It comes from a workshop that works for this stop alone (`servesOneStop`). It stands full at its loading stop and holds up the
 *   siding there, but only trains with goods for the same stop come to that siding, and while there is no room nobody needs these.
 *   Room comes from what the consumer uses up, and its other goods come on ways that do not touch that workshop. In the game
 *   (2.1.28, 2026-12-24, 16 h) the plastic for advanced circuits at 2/s was full after four hours. From then on its train stood to
 *   its time limit on every visit, the copper tour lost its place to it, and the field fell to 70 % of its plan.
 * The train of a workshop that a tour serves would hold up that tour, and the train of a tour would keep its load from the other
 * consumers: both come as before.
 *
 * What is left when the stop opens has to last for the way and the longest stand of all the others.
 */
function stopsForFullLoads(
  flows: TrainBalance['flows'], built: ReadonlyArray<{ readonly module: StationModule }>, loadings: ReadonlyMap<string, TourLoading>, all: boolean
): Map<string, ModuleStation> {
  const blockOf = new Map(built.flatMap(({ module }) => module.stations.map(({ station }) => [station, module] as const)));
  const endsOf = ({ from, to, deliveries }: TrainBalance['flows'][number]) => [from, ...(deliveries?.map((delivery) => delivery.to) ?? [to])].map(({ station }) => station);
  return new Map(built.flatMap(({ module: { layout: { cap }, stations } }) => {
    if (!cap?.circuit) return [];
    const own = flows.filter((flow) => endsOf(flow).some((end) => stations.some(({ station }) => station === end)));
    const isCrowded = own.reduce((sum, { trains }) => sum + trains, 0) > cap.cap + 1 || own.some(({ deliveries }) => deliveries);
    if (!isCrowded && !all) return [];
    // A tour stays at its loading stop until its load is there.
    const tourStand = Math.max(0, ...own.map(({ id, from }) => stations.some(({ station }) => station === from.station) ? loadings.get(id)?.guardSeconds ?? 0 : 0));
    return stations.flatMap((stop): Array<[string, ModuleStation]> => {
      const coming = stop.mode === 'unload' ? own.filter((flow) => endsOf(flow).slice(1).includes(stop.station)) : [];
      const [flow] = coming;
      // A workshop with a second product stops when nobody takes the first one.
      const supplier = flow && blockOf.get(flow.from.station);
      if (!isCrowded && supplier && supplier.stations.filter(({ mode }) => mode === 'load').length > 1) return [];
      return coming.length === 1 && !flow!.deliveries && flow!.trains === 1 && servesOneStop(flow!, flows, blockOf)
        && stop.bufferPlan.maxDelaySeconds >= flow!.roundSeconds + stop.waitSeconds + tourStand ? [[stop.station, stop]] : [];
    });
  }));
}

/**
 * Whether all that the supplier of this flow takes in is for this flow alone: it comes from outside, or from a workshop without
 * another consumer inside that no tour serves, and the same holds for every workshop that supplies it.
 */
function servesOneStop(
  flow: TrainBalance['flows'][number], flows: TrainBalance['flows'], blockOf: ReadonlyMap<string, StationModule>, passed: ReadonlySet<StationModule> = new Set()
): boolean {
  const block = blockOf.get(flow.from.station);
  if (!block) return true;
  // Workshops in a ring are refused later (`sharedStopIssues`).
  if (flow.deliveries || passed.has(block)) return false;
  return flows.every((other) => {
    if (other === flow) return true;
    if (blockOf.get(other.from.station) === block) return !other.deliveries && !blockOf.has(other.to.station);
    if (!(other.deliveries?.map(({ to }) => to) ?? [other.to]).some(({ station }) => blockOf.get(station) === block)) return true;
    return servesOneStop(other, flows, blockOf, new Set([...passed, block]));
  });
}

/**
 * Circuits of the finished field: the same load for every trip of a tour that has a planned one, and a full belt out of the
 * stops that other workshops feed.
 */
function wireStations(
  catalog: IGameDataCatalog, field: WiredBlueprint, plan: {
    readonly demands: readonly TrainStationDemand[]; readonly links: readonly TrainLink[]; readonly sidings: ReadonlyMap<string, readonly ModuleStation[]>;
    readonly loadings: ReadonlyMap<string, TourLoading>; readonly roomStops: ReadonlyMap<string, ModuleStation>; readonly flows: TrainBalance['flows']; readonly beltTier: BeltTier;
  }
): { blueprint: WiredBlueprint; issues: ValidationIssue[] } {
  const { demands, links, sidings, loadings, roomStops, flows, beltTier } = plan;
  const issues: ValidationIssue[] = [];
  let blueprint = field;
  for (const { id, from } of flows) {
    const loading = loadings.get(id);
    if (loading) blueprint = limitTourLoad(catalog, blueprint, from.station, from.resourceId, loading.load);
  }
  for (const stop of roomStops.values()) blueprint = openForFullLoad(catalog, blueprint, stop);
  const belt = catalog.getBeltThroughput(beltTier);
  const inside = new Set(demands.map(({ site }) => site));
  for (const { site, station, mode, kind, resourceId, ratePerSecond } of demands) {
    if (mode !== 'unload' || kind !== 'item' || ratePerSecond <= UNLOAD_BELT_SHARE * belt || !links.some(({ from, to }) => to === site && inside.has(from))) continue;
    if (sidings.has(station)) {
      blueprint = freeLeadArms(catalog, blueprint, station, resourceId);
      continue;
    }
    issues.push({
      code: 'TRAIN_BELT_FULL', severity: 'warning', blockId: site,
      message: `${station} has to pass ${format(ratePerSecond)}/s of ${resourceId}, ${Math.round(100 * ratePerSecond / belt)} % of its belt, in a stop yard: expect about 94 % of the plan. `
        + `Lower the rate to ${format(Math.floor(1000 * UNLOAD_BELT_SHARE * belt) / 1000)}/s or split the workshop`
    });
  }
  return { blueprint, issues };
}

const LAYOUT_CODES = new Set(['MODULE_LAYOUT_SIDING', 'MODULE_LAYOUT_YARD']);
