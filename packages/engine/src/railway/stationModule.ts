import type {
  BlockLink, BlockPort, BlueprintWire, IGameDataCatalog, MaterialRef, PlacedEntity, PlacedRail, ProductionIntent, SpatialBlueprintIR, ValidationIssue
} from '@fbs/ir';
import { asCompactBlueprint, type CompactBlueprint } from '../assemblers/compactBlueprint.js';
import { CompactCorridor } from '../assemblers/compactCorridor.js';
import { rotateBlock, type Floorplan, type PlacedBlock } from '../assemblers/compactFloorplan.js';
import { beltRequests, prepareFlows, reserveFluidEscapes, routeBelts, routeFluids } from '../assemblers/compactFlows.js';
import { joinNestedFlows, type NestedPlacement } from '../assemblers/compactNesting.js';
import { stitchPower } from '../assemblers/compactPower.js';
import { CompactRouter } from '../assemblers/compactRouter.js';
import { CompactRoutingError, SearchBudget } from '../assemblers/compactSearch.js';
import { trunkRequests } from '../assemblers/compactTrunks.js';
import { computeBlueprintMetrics } from '../blueprintMetrics.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole } from '../grid/entityRoles.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { BlueprintValidationError, EngineOrchestrator } from '../orchestrator/engineOrchestrator.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { buildCityBlockCell, buildCityBlockField, crossingHalf, joinSide, type CityBlockCell, type CityBlockField, type CityBlockOptions, type TileRect } from './cityBlock.js';
import { getRailBlockedTiles } from './geometry.js';
import { planStationBuffer, type StationBufferPlan } from './stationBuffer.js';
import {
  buildStationSiding, isFlatCell, sidingLegs, stationLoad, stationRate, stationTiles, type SidingLegs, type SidingStation, type SidingStationRequest
} from './stationSiding.js';
import {
  capCircuitPlaces, capClockBehavior, capCounterBehavior, capDeciderBehavior, capStopBehavior, sidingBlockCap, wireBlockCap, type BlockCap
} from './blockCap.js';
import { buildYardGeometry, planStopYards } from './stopYard.js';
import { openFactory, stationLinks } from './openFactory.js';
import { tidyPlacements, type TidyPart } from './tidyPlacements.js';
import { analyseRailTraffic } from './trafficAnalysis.js';

export * from './blockCap.js';

export interface StationModuleRequest {
  /**
   * What the block makes. Everything that the plan takes from outside gets a station. `options.suppliedItems` may also name
   * fluids here: the module gives them to the engine as raw materials.
   */
  readonly intent: ProductionIntent;
  readonly cell: Omit<CityBlockOptions, 'trainTiles'>;
  /** Trains of one locomotive and this many wagons; 1 by default. */
  readonly wagonCount?: number;
  /** Stack size of every solid item that travels by train: the catalogue has no such field. */
  readonly stackSizes: Readonly<Record<string, number>>;
  /** Extra seconds each station must be able to cover beyond a full train interval. Defaults to zero. */
  readonly trainDelaySeconds?: number;
  /** Name of a stop; `<item> load` or `<item> unload` by default. Several stations of one item share the name. */
  readonly stationName?: (itemId: string, mode: 'load' | 'unload') => string;
  readonly engine?: Pick<EngineOrchestrator, 'run'>;
  /**
   * Search steps after which the router starts no other placement, but for the tidy ones; without it all `ROUTE_ATTEMPTS` are tried. A module that builds
   * within them is the same with and without the limit.
   */
  readonly routeSteps?: number;
  /**
   * `siding`: all stops one behind another on the single track of the block, with the shared train limit of `blockCap.ts`.
   * `yard`: every stop on a track of its own (`stopYard.ts`). Without it the siding, unless
   * its admission rules refuse the plan and a yard holds the stops of trains of one wagon: then the yard.
   * `StationModule.layout` tells which one and why.
   */
  readonly layout?: 'siding' | 'yard';
  /**
   * The inside of the block as players build it: rows along the stops and close to them, belts that turn and dive only where they
   * have to. Many placements are routed and the tidiest one is taken (`tidyPlacements.ts`). For the blocks of a dense field.
   */
  readonly tidy?: boolean;
  /** Where the factory stands in a flat block; `middle` by default. */
  readonly stand?: ModuleStand;
}

/**
 * `middle`: in the middle of the block. The others leave room for a second workshop that comes from the other corner, turned by 180
 * degrees: close to the stops in the middle (`near`), or in the left or the right half of the block.
 */
export type ModuleStand = 'middle' | 'near' | 'left' | 'right';
/** Beside the lane: the siding at its distance and half of its track with the tile for its signals. */
const BESIDE_LANE = 7;
/** Tiles along the right and the lower side that the siding of a second workshop takes. */
export const secondSiding = (options: Pick<CityBlockOptions, 'crossing'>) => {
  const right = crossingHalf(options).lane + BESIDE_LANE;
  return { right, below: right + joinSide(options).aside - joinSide({}).aside } as const;
};

export interface ModuleStation {
  readonly station: string;
  /** `unload`: the trains bring the item, `load`: they take it away. */
  readonly mode: 'load' | 'unload';
  readonly itemId: string;
  readonly isFluid: boolean;
  /** Planned flow, and the most that the belts or pumps of the station carry. */
  readonly ratePerSecond: number;
  readonly maxRatePerSecond: number;
  /** Load of one full train. */
  readonly perTrain: number;
  readonly trainsPerHour: number;
  /** Capacity of the chests or tanks, and how long it feeds the factory or takes its product without a train. */
  readonly buffer: number;
  readonly bufferSeconds: number;
  readonly bufferPlan: StationBufferPlan;
  /** Time at the stop for a full train. */
  readonly standSeconds: number;
  /**
   * Time limit of the stop in a schedule (`stationStopSeconds`). A train that waits for goods or for room in the chests
   * leaves after it; every loading train does so when it comes before a full load is ready.
   */
  readonly stopSeconds: number;
  /**
   * Longest that a train of this station may wait on the siding in one visit: every other train stands in its way on the
   * single track, on the way in or out, and holds it for at most its own stop limit and one change.
   */
  readonly waitSeconds: number;
  /** Place in the order in which a train passes the stations, from 0. */
  readonly place: number;
}

export interface StationModuleSiding extends SidingLegs {
  readonly trainsPerHour: number;
  /**
   * Part of the time that the track of the siding is taken when every train has it for itself while it stands. It holds for
   * full trains that leave as soon as they can. A train that waits at its stop for goods or for a free destination holds up
   * all behind it, so every stop needs a limit of time, and every train a destination of its own.
   */
  readonly load: number;
  /**
   * Part of the time that the busiest station needs to get its trains past the others. A train that has to pass a stop
   * where another one stands to its time limit gets past once per such stand, so every station gets at most one visit
   * per `waitSeconds`: `max(trainsPerHour × waitSeconds) / 3600`.
   */
  readonly passLoad: number;
  /**
   * Trains that can never block each other in a field with this one block. The siding lets a train turn where the junctions
   * do not, so it closes a ring; one train per stop stays far below.
   */
  readonly safeTrains: number;
}

export interface StationModule {
  readonly cell: CityBlockCell;
  /** One cell large, with an absolute grid of the same pitch. */
  readonly blueprint: CompactBlueprint;
  /** Upper left tile of the blueprint in tiles of the cell whose block it fills. */
  readonly origin: { readonly tx: number; readonly ty: number };
  readonly stations: readonly ModuleStation[];
  readonly siding: StationModuleSiding;
  /** In tiles of the blueprint. */
  readonly factory: TileRect & { readonly entities: number };
  /** Wire to the network of the cell: a pole of the blueprint and one of `cell.poles`. */
  readonly gridWire: { readonly fromId: number; readonly cellPoleId: number };
  /** Includes `MODULE_LAYOUT_SIDING` or `MODULE_LAYOUT_YARD`, which says the same as `layout`. */
  readonly warnings: readonly ValidationIssue[];
  readonly layout: ModuleLayoutChoice;
  /** What the player puts into the machines by hand before the start: the lines `Seed per …` of the factory. */
  readonly seeds: readonly string[];
}

export type StationModuleErrorCode =
  | 'MODULE_NO_FACTORY' | 'MODULE_STATIONS' | 'MODULE_SIDING_LOAD' | 'MODULE_FACTORY_SIZE' | 'MODULE_STACK_SIZE' | 'MODULE_ROUTING'
  | 'MODULE_BUFFER_SHORT';

/** The block cannot hold what was asked for. `data` carries the numbers of the message. */
export class StationModuleError extends Error {
  constructor(readonly code: StationModuleErrorCode, message: string, readonly data: Readonly<Record<string, number>> = {}) {
    super(message);
    this.name = 'StationModuleError';
  }
}

type BeltTier = ProductionIntent['options']['beltTier'];
type Origin = StationModule['origin'];
interface Flow { readonly itemId: string; readonly isFluid: boolean; readonly mode: 'load' | 'unload'; rate: number }
interface Demand extends SidingStationRequest { readonly rate: number }
type Order = ReadonlyArray<Demand | undefined>;
/** Track and stops of the block in tiles of the cell, the demand of every place, and for a yard the free rectangle beside it. */
export interface Layout {
  readonly rails: readonly PlacedRail[];
  readonly stations: readonly SidingStation[];
  readonly order: Order;
  readonly inner?: TileRect;
}

/**
 * Seconds from the departure of a train until the one that waited behind it stands at its own stop: up to 20.5 in
 * Factorio 2.1.25 for trains of one wagon on coal when nobody else is in the way (`npm run verify:station-modules`).
 * `verify:rail-belts` 2026-12-19: 18.5..20.5 (`plastic-red` 22/s), 5..7.5 (`plastic-blue`); from the departure of a
 * loading train standing to its limit until the next one stands there, 15.9 in both (rounds of 116.9 s on a 101 s limit).
 */
export const SIDING_CHANGE_SECONDS = 21;
/**
 * Time limit of a stop: 1.25 times the stand of a full train, plus 10 s, with `fill` the part of a full train that a visit
 * moves. `verify:rail-belts` 2026-12-19 (red and blue belts, six modules): every visit of every loading station ended at this
 * limit (101 s on a 72.5 s stand, 192 s on 144.9 s), because the next train came before a full load was ready.
 */
export function stationStopSeconds(standSeconds: number, fill = 1): number {
  return Math.ceil(1.25 * standSeconds * fill) + 10;
}
/** Gaps between the stations and the factory that the search tries, in tiles. */
const GAPS = [4, 7, 10, 14] as const;
/** Shifts of the factory from the middle of its block and gaps below the stations, and what they cost against tiles of belt. */
const CENTRE_SHIFTS = [0, -4, 4, -8, 8, -12, 12] as const;
const CENTRE_WEIGHT = 8;
const GAP_WEIGHT = 8;
/** Rows of machines along the stations, not across: that is lower and leaves room for the yard. */
const TALL_WEIGHT = 20;
/** Rows at the lower side of a block for a yard of two tracks. */
const YARD_ROWS = 21;
/** Placements that the router tries, each of them in another turn of the factory or with the stations in another order. */
const ROUTE_ATTEMPTS = 12;
/** Weight of a row of tiles below the stops against a tile of belt, where the block is laid out tidily. */
const DEPTH_WEIGHT = 8;
const LOWER = [0, 3, 6] as const;
/**
 * Tidy placements with a way for every belt that are compared. The estimate of two parts is close enough; with more of them, whose belts
 * cross between the parts, a later one was up to a tenth better (logistic science). It brought nothing where pipes join the parts.
 */
const TIDY_ROUTED = 3;
const TWO_PARTS = 2;
const TIDY_MODES = [{ strategy: 0, trunked: true, protect: false }, { strategy: 1, trunked: false, protect: false }] as const;
const ROUTE_BUDGET = 400_000;
const ROUTE_MODES = [
  { strategy: 0, trunked: true, protect: false }, { strategy: 2, trunked: true, protect: true }, { strategy: 1, trunked: false, protect: false }
] as const;

/** The catalogue without recipes for the fluids that trains bring: the solvers then take them from outside. */
function withoutRecipes(catalog: IGameDataCatalog, itemIds: ReadonlySet<string>): IGameDataCatalog {
  if (!itemIds.size) return catalog;
  return Object.create(catalog, {
    getRecipesProducing: { value: (itemId: string) => itemIds.has(itemId) ? [] : catalog.getRecipesProducing(itemId) }
  }) as IGameDataCatalog;
}

/**
 * Fluids that a request may name as supplied: what the deposits of the map give and every ingredient and product on the way
 * from the targets down. No recipe makes water, and it is no deposit either: only the recipes that take it say that it is a fluid.
 */
function fluidsOf(catalog: IGameDataCatalog, { targets, targetItem }: ProductionIntent): ReadonlySet<string> {
  const fluids = new Set((catalog.listResources?.() ?? []).flatMap(({ results }) => results.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId)));
  const queue = targets?.map(({ itemId }) => itemId) ?? (targetItem === undefined ? [] : [targetItem]);
  const seen = new Set(queue);
  for (const itemId of queue) for (const { ingredients, results } of catalog.getRecipesProducing(itemId)) {
    for (const flow of [...ingredients, ...results]) {
      if (flow.isFluid) fluids.add(flow.itemId);
      if (seen.has(flow.itemId)) continue;
      seen.add(flow.itemId);
      queue.push(flow.itemId);
    }
  }
  return fluids;
}

/**
 * The materials that trains bring, as the solvers take them: solid ones stay `suppliedItems`, for fluids the catalogue shows no
 * recipe, so they are raw materials.
 */
export function suppliedView(catalog: IGameDataCatalog, intent: ProductionIntent): { view: IGameDataCatalog; intent: ProductionIntent } {
  const supplied = intent.options.suppliedItems ?? [];
  const known = supplied.length ? fluidsOf(catalog, intent) : new Set<string>();
  const isFluid = ({ itemId }: MaterialRef) => known.has(itemId) || catalog.getRecipesProducing(itemId)
    .some(({ results }) => results.some((result) => result.itemId === itemId && result.isFluid));
  return {
    view: withoutRecipes(catalog, new Set(supplied.filter(isFluid).map(({ itemId }) => itemId))),
    intent: { ...intent, options: { ...intent.options, suppliedItems: supplied.filter((item) => !isFluid(item)) } }
  };
}

async function composeFactory(catalog: IGameDataCatalog, { intent: requested, engine = new EngineOrchestrator() }: StationModuleRequest,
  layoutMode: 'compact-factory' | 'main-bus' = 'compact-factory') {
  const { view, intent } = suppliedView(catalog, requested);
  try {
    const { artifact, trace } = await engine.run({
      ...intent, layoutMode, options: { ...intent.options, snapToGrid: false }
    }, view);
    return { spatial: artifact.blocks[0]!.spatial, warnings: trace.issues, view, plan: trace.plan };
  } catch (error) {
    if (!(error instanceof BlueprintValidationError)) throw error;
    const reasons = error.trace.issues.filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`);
    throw new StationModuleError('MODULE_NO_FACTORY', `The engine builds no factory for this request: ${[...new Set(reasons)].slice(0, 3).join('; ')}`);
  }
}

/** Flows through the border of the factory, one per item and direction: first what comes in, then what goes out. */
function borderFlows({ ports = [] }: SpatialBlueprintIR): Flow[] {
  const flows = new Map<string, Flow>();
  for (const { resourceId, kind, direction, ratePerSecond } of ports) {
    const mode = direction === 'in' ? 'unload' : 'load';
    const flow = flows.get(`${mode}:${resourceId}`) ?? { itemId: resourceId, isFluid: kind === 'fluid', mode, rate: 0 };
    flow.rate += ratePerSecond;
    flows.set(`${mode}:${resourceId}`, flow);
  }
  return [...flows.values()].sort((a, b) => (a.mode === b.mode ? 0 : a.mode === 'unload' ? -1 : 1) || (a.itemId < b.itemId ? -1 : 1));
}

/**
 * Tiles of the block that the module may use: the free rectangle of the cell and the strips between it and the siding.
 * One byte per tile of the blueprint.
 */
function freeTiles(
  catalog: IGameDataCatalog, cell: CityBlockCell, rails: readonly PlacedRail[], stations: readonly SidingStation[], origin: Origin, seed: TileRect = cell.inner, stand: ModuleStand = 'middle'
): Uint8Array {
  const { pitch, height: rows, drive } = cell.options;
  const inner = { ...cell.inner, tx: cell.inner.tx - origin.tx, ty: cell.inner.ty - origin.ty };
  const second = secondSiding(cell.options);
  const free = new Uint8Array(pitch * rows);
  for (let y = 0; y < rows; y++) for (let x = 0; x < pitch; x++) {
    const inside = drive === 'right' ? x < inner.tx + inner.width && y < inner.ty + inner.height : x >= inner.tx && y >= inner.ty;
    if (inside && (stand === 'middle' || (x < pitch - second.right && y < rows - second.below))) free[y * pitch + x] = 1;
  }
  const take = (tx: number, ty: number) => {
    const [x, y] = [tx - origin.tx, ty - origin.ty];
    if (x >= 0 && y >= 0 && x < pitch && y < rows) free[y * pitch + x] = 0;
  };
  const takeRail = (rail: PlacedRail, dx = 0, dy = 0) => {
    const isSignal = catalog.getRailway?.(rail.prototypeId)?.kind === 'signal';
    for (const { tx, ty } of isSignal ? [rail] : getRailBlockedTiles(rail, catalog)) take(tx + dx, ty + dy);
  };
  const takeEntity = ({ prototypeId, dir, tx, ty }: PlacedEntity, dx = 0, dy = 0) => {
    const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) take(tx + x + dx, ty + y + dy);
  };
  for (const dx of [-pitch, 0, pitch]) for (const dy of [-rows, 0, rows]) {
    for (const rail of cell.blueprint.rails ?? []) takeRail(rail, dx, dy);
    for (const pole of cell.poles) takeEntity(pole, dx, dy);
  }
  for (const rail of rails) takeRail(rail);
  for (const { stop, signal } of stations) {
    if (signal) takeRail(signal);
    takeEntity(stop);
  }
  // Only what hangs together with the rectangle: the siding is a wall.
  const reached = new Uint8Array(free.length);
  const queue = [(seed.ty - origin.ty) * pitch + seed.tx - origin.tx];
  reached[queue[0]!] = 1;
  for (const tile of queue) {
    const x = tile % pitch;
    for (const next of [x > 0 ? tile - 1 : -1, x + 1 < pitch ? tile + 1 : -1, tile - pitch, tile + pitch]) {
      if (next < 0 || next >= free.length || reached[next] || !free[next]) continue;
      reached[next] = 1;
      queue.push(next);
    }
  }
  return reached;
}

const layoutOf = (id: string, width: number, height: number, entities: PlacedEntity[] = []): SpatialBlueprintIR => (
  { id, label: id, width, height, entities, inputs: [], outputs: [], ports: [] });
const blockAt = (id: string, spatial: SpatialBlueprintIR, tx: number, ty: number): PlacedBlock => (
  { spec: { id, label: id, tags: [], nodes: [], inputs: [], outputs: [] }, spatial, tx, ty });

/** Everything that is not free, as blocks of one row: the router goes around them. */
function wallsAround(free: Uint8Array, pitch: number): PlacedBlock[] {
  const runs: PlacedBlock[] = [];
  for (let y = 0; y * pitch < free.length; y++) {
    for (let x = 0; x < pitch; x++) {
      if (free[y * pitch + x]) continue;
      const start = x;
      while (x + 1 < pitch && !free[y * pitch + x + 1]) x++;
      runs.push(blockAt('wall', layoutOf('wall', x - start + 1, 1), start, y));
    }
  }
  return runs;
}

/** Place of the pole that joins the cell: in the bend of the siding, where no belt has to pass, and within reach of a pole of the cell. */
function placeGridPole(catalog: IGameDataCatalog, cell: CityBlockCell, free: Uint8Array, origin: Origin) {
  const { pitch, height: rows, drive } = cell.options;
  const prototype = catalog.getEntity(cell.poles[0]!.prototypeId);
  const { width: size } = getEntityFootprint(prototype, 'N');
  const reach = prototype.wireReach ?? 0;
  const bend = drive === 'right' ? 0 : 2 * (pitch - size);
  let best: { tx: number; ty: number; cellPoleId: number; cost: number } | undefined;
  for (let ty = 0; ty + size <= rows; ty++) for (let tx = 0; tx + size <= pitch; tx++) {
    const cost = Math.abs(tx + ty - bend);
    if (best && cost >= best.cost) continue;
    if (Array.from({ length: size * size }, (_, i) => (ty + Math.floor(i / size)) * pitch + tx + i % size).some((tile) => !free[tile])) continue;
    const near = cell.poles.find((pole) => (pole.tx - origin.tx - tx) ** 2 + (pole.ty - origin.ty - ty) ** 2 <= reach ** 2);
    if (near) best = { tx, ty, cellPoleId: near.id, cost };
  }
  if (!best) throw new StationModuleError('MODULE_ROUTING', 'No place for a pole within reach of the network of the cell');
  return { ...best, size, prototypeId: prototype.id };
}

/** Placements beside a yard that touch its far sides are tried after all the others. */
const FAR_PENALTY = 100_000;

/** The product and its rate. */
function targetOf(intent: ProductionIntent): { itemId: string; rate: number } {
  const target = intent.targets?.[0];
  return { itemId: target?.itemId ?? intent.targetItem!, rate: target ? target.ratePerSecond ?? target.ratePerSec! : intent.targetRate! };
}

/** Each order of the same stations once. */
const uniqueOrders = () => {
  const seen = new Set<string>();
  return (order: Order) => {
    const key = order.map((demand) => demand ? `${demand.mode} ${demand.itemId}` : '').join();
    return !seen.has(key) && Boolean(seen.add(key));
  };
};

/** Most lanes of a yard in the cell with room for a stop on each, up to this many. */
const MAX_YARD_LANES = 6;

function yardLanes(catalog: IGameDataCatalog, cell: CityBlockCell, wagonCount: number): number {
  let lanes = 0;
  while (lanes < MAX_YARD_LANES) {
    try {
      buildYardGeometry(catalog, cell, lanes + 1, stationTiles(catalog, wagonCount));
    } catch {
      break;
    }
    lanes++;
  }
  return lanes;
}

/** Largest rectangle of the block that a yard leaves free: no rail, signal, stop or bank on it or next to it. */
function yardRoom(catalog: IGameDataCatalog, cell: CityBlockCell, { rails, stations }: Pick<Layout, 'rails' | 'stations'>): TileRect {
  const { inner } = cell;
  const taken = new Set<string>();
  const mark = (tx: number, ty: number) => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) taken.add(`${tx + dx},${ty + dy}`);
  };
  for (const rail of rails) {
    const isSignal = catalog.getRailway?.(rail.prototypeId)?.kind === 'signal';
    for (const { tx, ty } of isSignal ? [rail] : getRailBlockedTiles(rail, catalog)) mark(tx, ty);
  }
  for (const { bank, tx, ty, stop, pole } of stations) {
    for (const entity of [...bank.entities.map((item) => ({ ...item, tx: item.tx + tx, ty: item.ty + ty })), stop, pole]) {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) mark(entity.tx + x, entity.ty + y);
    }
  }
  let best: TileRect = { ...inner, width: 0, height: 0 };
  const heights = new Array<number>(inner.width).fill(0);
  for (let y = 0; y < inner.height; y++) {
    for (let x = 0; x < inner.width; x++) heights[x] = taken.has(`${inner.tx + x},${inner.ty + y}`) ? 0 : heights[x]! + 1;
    for (let left = 0; left < inner.width; left++) {
      let height = heights[left]!;
      for (let right = left; right < inner.width && height > 0; right++) {
        height = Math.min(height, heights[right]!);
        const width = right - left + 1;
        if (width * height > best.width * best.height) best = { tx: inner.tx + left, ty: inner.ty + y - height + 1, width, height };
      }
    }
  }
  return best;
}

/** Up to this many places every order of the stations is tried, beyond it only the turns of one order. */
const ORDERED_PLACES = 6;

/** Orders of the stations on the siding. On a long siding they stay at the bend, the corner next to which the factory stands. */
function listOrders(demands: readonly Demand[], places: number, [first, second]: readonly [number, number] = [places, 0]): Order[] {
  if (second && demands.length < places) {
    // All on the second straight part and in its middle, where they fit; the rest right in front of the bend.
    const along = Math.min(second, demands.length);
    // Without a place on the first part a train waits on the second one, in front of the stops.
    const lead = first ? Math.floor((second - along) / 2) : Math.ceil((second - along) / 2);
    return permutations(demands).map((order) => [
      ...Array<undefined>(first - (order.length - along)).fill(undefined), ...order.slice(0, order.length - along), ...Array<undefined>(lead).fill(undefined), ...order.slice(order.length - along)
    ]);
  }
  const used = Math.max(demands.length, Math.min(places, ORDERED_PLACES));
  const before = Array<undefined>(Math.floor((places - used) / 2)).fill(undefined);
  const items: Order = [...demands, ...Array<undefined>(used - demands.length).fill(undefined)];
  const orders = used > ORDERED_PLACES ? items.map((_, shift) => [...items.slice(shift), ...items.slice(0, shift)]) : permutations(items);
  const all = orders.map((order) => [...before, ...order]);
  // A free place stays in front of the first station: a train that waits there for a stop ahead is off the main line.
  // With the first station at the entry, `plastic-blue` (2026-12-19) had a coal train wait 65 s on the main line.
  const waiting = places > demands.length ? all.filter((order) => order[0] === undefined) : all;
  return waiting.length ? waiting : all;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

/** Where the factory stands, its turn and the order of the stations: the shortest connections first. */
function listPlacements(
  catalog: IGameDataCatalog, cell: CityBlockCell, layouts: readonly Layout[], factory: SpatialBlueprintIR, origin: Origin, { perLeg }: SidingLegs, stand: ModuleStand = 'middle'
) {
  const right = cell.options.drive === 'right';
  const { pitch, height: rows = pitch } = cell.options;
  const flat = isFlatCell(cell);
  const turned = [factory];
  while (turned.length < 4) turned.push(rotateBlock(blockAt('factory', turned[turned.length - 1]!, 0, 0), catalog).spatial);
  const list: Array<{ turn: number; tx: number; ty: number; layout: Layout; cost: number }> = [];
  let room = { width: 0, height: 0 };
  for (const layout of layouts) {
    const { stations } = layout;
    const free = layout.inner ?? cell.inner;
    const inner = { ...free, tx: free.tx - origin.tx, ty: free.ty - origin.ty };
    const [innerRight, innerBottom] = [inner.tx + inner.width, inner.ty + inner.height];
    // The upright leg is the first one for right-hand running and the second one for left-hand running. A yard has its
    // stops outside its free rectangle already.
    const banks = layout.inner ? [] : stations.map(({ place, tx, ty, bank }) => ({
      upright: (place < perLeg) === right, left: tx - origin.tx, top: ty - origin.ty, width: bank.width, height: bank.height
    }));
    const [beside, below] = [banks.filter(({ upright }) => upright), banks.filter(({ upright }) => !upright)];
    const x = right ? Math.max(inner.tx, ...beside.map(({ left, width }) => left + width)) : Math.min(innerRight, ...beside.map(({ left }) => left));
    const y = right ? Math.max(inner.ty, ...below.map(({ top, height }) => top + height)) : Math.min(innerBottom, ...below.map(({ top }) => top));
    room = {
      width: Math.max(room.width, right ? innerRight - x : x - inner.tx), height: Math.max(room.height, right ? innerBottom - y : y - inner.ty)
    };
    // Beside a yard the factory first keeps the first gap from the far sides too, so that a port there has a way out; then
    // it may stand right at them, as beside a siding.
    for (const far of layout.inner ? [GAPS[0], 0] : [0]) for (const [turn, { width, height, ports = [] }] of turned.entries()) {
      let best: typeof list[number] | undefined;
      // In the middle of the block between its left and its right track, a little to either side where that is closer.
      const half = Math.floor(pitch / 2);
      const centre = stand === 'left' ? half - 1 - width : stand === 'right' ? half + 1 : Math.floor((pitch - width) / 2);
      // Rows of the factory: in the middle of the block too, as far as a yard along its lower side leaves room.
      const row = stand === 'middle' ? Math.floor((rows - YARD_ROWS - y - height) / 2) : 0;
      for (const gapX of layout.inner || !flat ? GAPS : CENTRE_SHIFTS) for (const gapY of layout.inner || !flat ? GAPS : [...new Set([Math.max(4, row), Math.max(4, row - 4), 4, 5, 7, 10])]) {
        const tx = !layout.inner && flat ? Math.max(x + GAPS[0], Math.min(centre + gapX, innerRight - width)) : right ? x + gapX : x - gapX - width;
        const ty = right ? y + gapY : y - gapY - height;
        if (tx < inner.tx || ty < inner.ty || tx + width > innerRight - far || ty + height > innerBottom - far) continue;
        if (far === 0 && layout.inner && tx + width <= innerRight - GAPS[0] && ty + height <= innerBottom - GAPS[0]) continue;
        let cost = 0;
        for (const { bank, itemId, mode, tx: left, ty: top } of stations) for (const port of ports) {
          if (port.resourceId !== itemId || (port.direction === 'in') !== (mode === 'unload')) continue;
          cost += Math.min(...bank.ports!.map((own) => (
            Math.abs(own.tx + left - origin.tx - port.tx - tx) + Math.abs(own.ty + top - origin.ty - port.ty - ty))));
        }
        const total = cost + (layout.inner || !flat ? (far ? 0 : FAR_PENALTY) : (stand === 'left' || stand === 'right' ? 0 : TALL_WEIGHT * Math.max(0, height - width)) + CENTRE_WEIGHT * Math.abs(tx - centre) + GAP_WEIGHT * Math.abs(gapY - Math.max(4, row)));
        if (!best || total < best.cost) best = { turn, tx, ty, layout, cost: total };
      }
      if (best) list.push(best);
    }
  }
  if (!list.length) {
    const { width, height } = factory;
    const [availableWidth, availableHeight] = [room.width - GAPS[0], room.height - GAPS[0]];
    throw new StationModuleError('MODULE_FACTORY_SIZE',
      `The factory takes ${width}x${height} tiles, the block has ${availableWidth}x${availableHeight} beside its stations`,
      { width, height, availableWidth, availableHeight });
  }
  // The sort is stable, so equal costs keep the order of the search.
  return { turned, list: list.sort((a, b) => a.cost - b.cost) };
}

/** A factory at its place: as the composer made it, or its parts side by side with the links between them. */
type FactoryPlace = { readonly factory: SpatialBlueprintIR; readonly tx: number; readonly ty: number }
  | { readonly parts: ReadonlyArray<TidyPart & { readonly tx: number; readonly ty: number }>; readonly links: readonly BlockLink[] };

/** Connects the factory with the stations by the corridor router of the compact composer. */
function connect(
  catalog: IGameDataCatalog, cell: CityBlockCell, rails: readonly PlacedRail[], stations: readonly SidingStation[], order: Order,
  factory: FactoryPlace, origin: Origin, beltTier: BeltTier,
  { strategy, trunked, protect }: typeof ROUTE_MODES[number], budget: SearchBudget, seed?: TileRect, cap?: BlockCap, stand?: ModuleStand, tidy = false
): { blueprint: CompactBlueprint; gridWire: StationModule['gridWire']; tidiness: number } {
  const { pitch, height: rows, drive } = cell.options;
  const local = <T extends { tx: number; ty: number }>(item: T): T => ({ ...item, tx: item.tx - origin.tx, ty: item.ty - origin.ty });
  const free = freeTiles(catalog, cell, rails, stations, origin, seed, stand);
  const placed: PlacedBlock[] = [];
  const links: BlockLink[] = [];
  const decider = cap?.circuit ? (catalog.listEntities?.() ?? []).find(({ category }) => category === 'decider-combinator') : undefined;
  const arithmetic = cap?.circuit ? (catalog.listEntities?.() ?? []).find(({ category }) => category === 'arithmetic-combinator') : undefined;
  if (cap?.circuit && (!decider || !arithmetic)) throw new Error('Catalog has no decider or arithmetic combinator');
  const machines = 'parts' in factory ? factory.parts.map(({ id, spatial, tx, ty }) => blockAt(id, spatial, tx, ty)) : [blockAt('factory', factory.factory, factory.tx, factory.ty)];
  const first = Math.min(...stations.map(({ place }) => place));
  const sorted = [...stations].sort((a, b) => a.place - b.place);
  for (const { place, bank, stop, pole, tx, ty, mode, itemId, isFluid } of stations) {
    const id = `station-${place}`;
    const { rate } = order[place]!;
    const ports = bank.ports!.map((port) => ({ ...port, ratePerSecond: rate / bank.ports!.length }));
    placed.push(blockAt(id, { ...bank, ports }, tx - origin.tx, ty - origin.ty));
    const { width, height } = getEntityFootprint(catalog.getEntity(stop.prototypeId), stop.dir);
    // On a siding every stop holds one train; when the block has more stops than places, the stops share its cap.
    const limited: PlacedEntity = cap ? (cap.circuit ? { ...stop, controlBehavior: capStopBehavior() } : { ...stop, trainLimit: 1 }) : stop;
    placed.push(blockAt(`${id}/stop`, layoutOf('stop', width, height, [{ ...limited, id: 1, tx: 0, ty: 0 }]), local(stop).tx, local(stop).ty));
    placed.push(blockAt(`${id}/pole`, layoutOf('pole', 1, 1, [{ ...pole, id: 1, tx: 0, ty: 0 }]), local(pole).tx, local(pole).ty));
    if (cap?.circuit) {
      const spots = capCircuitPlaces(stop, pole, drive);
      const parts = [
        { id: `${id}/limit`, prototype: decider!, spot: spots.decider, behavior: capDeciderBehavior(cap, sorted.findIndex((station) => station.place === place)) },
        { id: `${id}/count`, prototype: arithmetic!, spot: spots.counter, behavior: capCounterBehavior() },
        ...(place === first ? [{ id: `${id}/clock`, prototype: decider!, spot: spots.clock, behavior: capClockBehavior(cap) }] : [])
      ];
      for (const { id: partId, prototype, spot, behavior } of parts) {
        const { width: w, height: h } = getEntityFootprint(prototype, spot.dir);
        const spotAt = local(spot);
        const clash = Array.from({ length: w * h }, (_, i) => ({ x: spotAt.tx + i % w, y: spotAt.ty + Math.floor(i / w) })).some(({ x, y }) => (
          x < 0 || y < 0 || x >= pitch || y >= rows || !free[y * pitch + x]
          || [...machines, ...placed].some((block) => x >= block.tx && y >= block.ty && x < block.tx + block.spatial.width && y < block.ty + block.spatial.height)));
        if (clash) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `No room for the block cap combinator of ${stop.station}`);
        placed.push(blockAt(partId, layoutOf('limit', w, h, [{ id: 1, prototypeId: prototype.id, tx: 0, ty: 0, dir: spot.dir, controlBehavior: behavior }]),
          spotAt.tx, spotAt.ty));
      }
    }
    const [fromBlockId, toBlockId] = mode === 'unload' ? [id, 'factory'] : ['factory', id];
    if ('factory' in factory) links.push({ fromBlockId, toBlockId, itemId, ratePerSec: rate, laneCount: 1, isFluid });
  }
  if ('parts' in factory) links.push(...stationLinks(factory.links, stations.map(({ place, mode, itemId }) => ({ id: `station-${place}`, mode, itemId, rate: order[place]!.rate }))));
  const open = free.slice();
  for (const { spatial, tx, ty } of placed) {
    for (let y = ty; y < ty + spatial.height; y++) for (let x = tx; x < tx + spatial.width; x++) open[y * pitch + x] = 0;
  }
  const gridPole = placeGridPole(catalog, cell, open, origin);
  placed.push(blockAt('grid', layoutOf('grid', gridPole.size, gridPole.size,
    [{ id: 1, prototypeId: gridPole.prototypeId, tx: 0, ty: 0, dir: 'N' }]), gridPole.tx, gridPole.ty));
  const floorplan: Floorplan = {
    blocks: [...machines, ...placed, ...wallsAround(free, pitch)], width: pitch, height: rows, cost: 0
  };

  const belt = catalog.getBeltEntityId(beltTier);
  const corridor = new CompactCorridor(floorplan, catalog, belt, catalog.getUndergroundBeltEntityId(beltTier));
  corridor.preferTunnels = protect;
  corridor.straight = tidy;
  const flows = prepareFlows(corridor, { blocks: floorplan.blocks.map(({ spec }) => spec), links }, catalog.getBeltThroughput(beltTier),
    belt, catalog.getSplitterEntityId(beltTier), strategy === 2, trunked, protect);
  const router = new CompactRouter(corridor, budget);
  if (protect) reserveFluidEscapes(corridor, flows);
  const trunks = trunkRequests(flows.trunks, protect ? corridor : undefined);
  const requests = beltRequests(flows, strategy === 2, protect ? corridor : undefined);
  if (strategy !== 1) routeFluids(corridor, router, flows, strategy === 2, protect);
  if (!trunks.every((trunk) => router.place(trunk))) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'Cannot route a shared trunk');
  const beltFlows = routeBelts(router, flows, requests).map(({ source, target, rate }) => ({ source, target, rate }));
  if (strategy === 1) routeFluids(corridor, router, flows, false, protect);
  if (tidy) corridor.straighten(budget);
  else corridor.cleanBelts(new SearchBudget(10_000), 'compact');
  const { tidiness } = corridor;
  corridor.buryStraightRuns(tidy);

  // First the stamps of the factory and the stations, then every belt, pipe and pole between them, as in a compact factory.
  const entities: WiredBlueprint['entities'] = [];
  const blocks: CompactBlueprint['composition']['blocks'] = [];
  const copper: Array<[number, number]> = [];
  const wires: BlueprintWire[] = [];
  const ids = new Map<number, number>();
  const closed = 'factory' in factory ? factory : undefined;
  const move = <T extends { tx: number; ty: number }>(item: T): T => ({ ...item, tx: item.tx + (closed?.tx ?? 0), ty: item.ty + (closed?.ty ?? 0) });
  const addFactory = (entity: PlacedEntity) => {
    ids.set(entity.id, entities.length + 1);
    entities.push({ ...move(entity), id: entities.length + 1 });
  };
  const inner = closed && asCompactBlueprint(closed.factory);
  for (const packed of inner?.composition.blocks ?? []) {
    const firstEntityId = entities.length + 1;
    closed!.factory.entities.filter(({ id }) => id >= packed.firstEntityId && id < packed.firstEntityId + packed.entityCount).forEach(addFactory);
    blocks.push({ ...move(packed), firstEntityId, ports: packed.ports.map(move) });
  }
  if (closed && !inner) {
    const { factory: { entities: own, ports = [], production = [], width, height }, tx, ty } = closed;
    own.forEach(addFactory);
    blocks.push({ id: 'factory', tx, ty, width, height, firstEntityId: 1, entityCount: entities.length,
      ports: ports.map((port) => ({ ...move(port), id: `factory/${port.id}` })), production });
  }
  let gridPoleId = 0;
  for (const { spec: { id }, spatial, tx, ty } of closed ? placed : [...machines, ...placed]) {
    const firstEntityId = entities.length + 1;
    const own = new Map<number, number>();
    for (const entity of spatial.entities) {
      own.set(entity.id, entities.length + 1);
      entities.push({ ...entity, id: entities.length + 1, tx: entity.tx + tx, ty: entity.ty + ty });
    }
    for (const [a, b] of (spatial as WiredBlueprint).powerConnections ?? []) copper.push([own.get(a)!, own.get(b)!]);
    for (const [a, ca, b, cb] of spatial.wires ?? []) wires.push([own.get(a)!, ca, own.get(b)!, cb]);
    if (id === 'grid') gridPoleId = firstEntityId;
    blocks.push({ id, tx, ty, width: spatial.width, height: spatial.height, firstEntityId, entityCount: spatial.entities.length, production: spatial.production ?? [],
      ports: spatial.ports!.map((port) => ({ ...port, id: `${id}/${port.id}`, tx: port.tx + tx, ty: port.ty + ty })) });
  }
  if (closed) {
    for (const entity of closed.factory.entities) if (!ids.has(entity.id)) addFactory(entity);
    for (const [a, ca, b, cb] of closed.factory.wires ?? []) wires.push([ids.get(a)!, ca, ids.get(b)!, cb]);
    for (const [a, b] of (closed.factory as WiredBlueprint).powerConnections ?? []) copper.push([ids.get(a)!, ids.get(b)!]);
  }
  const powerConnections: Array<readonly [number, number]> = stitchPower(corridor, entities, copper, budget);
  for (const entity of corridor.entities) entities.push({ ...entity, id: entities.length + 1 });
  if (cap?.circuit) {
    const firstOf = (blockId: string) => blocks.find(({ id: own }) => own === blockId)?.firstEntityId;
    const capStops = sorted.map(({ place }) => ({
      stopId: firstOf(`station-${place}/stop`)!, poleId: firstOf(`station-${place}/pole`)!, deciderId: firstOf(`station-${place}/limit`)!,
      counterId: firstOf(`station-${place}/count`)!,
      ...(place === first && { clockId: firstOf(`station-${place}/clock`)! })
    }));
    // Poles that carry no other circuit: those of the stations and the one that joins the cell.
    const relays = blocks.filter(({ id: own }) => STATION_BLOCK.test(own) || /^station-\d+\/pole$/.test(own) || own === 'grid')
      .flatMap(({ firstEntityId, entityCount }) => entities.slice(firstEntityId - 1, firstEntityId - 1 + entityCount))
      .filter((entity) => isPowerPole(catalog.getEntity(entity.prototypeId))).map(({ id: own }) => own);
    const room = free.slice();
    wires.push(...wireBlockCap(catalog, entities, powerConnections, capStops, relays, room, pitch, rows, stations[0]!.pole.prototypeId));
  }

  const nested: NestedPlacement[] = closed && inner ? [{ prefix: 'factory/', inner, tx: closed.tx, ty: closed.ty }] : [];
  const { beltFlows: joinedFlows, fluidGroups } = joinNestedFlows(
    beltFlows, [...flows.fluids.values()].map((group) => [...group].map(({ port }) => port)), nested);
  // Goods enter and leave the belts and pipes of the block at its stations, so the ports lie there and not on the border.
  const ports = blocks.filter(({ id }) => STATION_BLOCK.test(id)).flatMap((station) => station.ports)
    .map((port): BlockPort => ({ ...port, direction: port.direction === 'out' ? 'in' : 'out' }));
  const track = [...rails, ...stations.flatMap(({ signal }) => signal ? [signal] : [])].map((rail, index) => ({ ...local(rail), id: entities.length + index + 1 }));
  const id = `station-module-${cell.blueprint.id}`;
  const onGrid = (value: number, step: number) => ((value % step) + step) % step;
  return {
    blueprint: {
      id, label: id, width: pitch, height: rows, entities, rails: track, wires, powerConnections, ports,
      inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
      outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec),
      snapToGrid: { width: pitch, height: rows, absolute: true, positionRelativeToGrid: { tx: onGrid(origin.tx, pitch), ty: onGrid(origin.ty, rows) } },
      composition: { blocks, beltFlows: joinedFlows, fluidGroups }
    },
    gridWire: { fromId: gridPoleId, cellPoleId: gridPole.cellPoleId }, tidiness
  };
}

export interface LayoutSize {
  /** Area of the smallest rectangle around all buildings, in tiles. */
  readonly area: number;
  readonly entities: number;
  /** Surface tiles and underground spans. */
  readonly belts: number;
}

function layoutSize(blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog): LayoutSize {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { prototypeId, dir, tx, ty } of blueprint.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    [left, top, right, bottom] = [Math.min(left, tx), Math.min(top, ty), Math.max(right, tx + width), Math.max(bottom, ty + height)];
  }
  const { beltLength, entityCount } = computeBlueprintMetrics(blueprint, catalog);
  return { area: (right - left) * (bottom - top), entities: entityCount, belts: beltLength };
}

/** The module next to the main bus for the same product from the same supplied items. The bus has no stations: its inputs end at its border. */
export async function compareWithMainBus(
  catalog: IGameDataCatalog, request: StationModuleRequest, module: Pick<StationModule, 'blueprint'>
): Promise<{ module: LayoutSize; mainBus: LayoutSize }> {
  const { spatial, view } = await composeFactory(catalog, request, 'main-bus');
  return { module: layoutSize(module.blueprint, view), mainBus: layoutSize(spatial, view) };
}

const STATION_BLOCK = /^station-\d+$/;

/**
 * The module as the flow rules can read it: they know supply only from ports on the border of a blueprint, not from trains.
 * Every station but for its poles gives way to straight belts or pipes from the border to its ports, so both lanes get goods,
 * as the station gives them. All the rest stays in its place.
 */
export function stationSupplyModel(blueprint: CompactBlueprint, catalog: IGameDataCatalog): CompactBlueprint {
  const { width, height, composition } = blueprint;
  const stations = composition.blocks.filter(({ id }) => STATION_BLOCK.test(id));
  const isStation = (id: number) => stations.some(({ firstEntityId, entityCount }) => id >= firstEntityId && id < firstEntityId + entityCount);
  const surfaces = new Map(blueprint.entities.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
  // The straight ways from the border to the ports; a stop on one of them gives way too (the ways of a stop yard cross the
  // strips between its tracks, where the other stops stand). Poles stay: they carry the power of the factory.
  const lines = new Set<string>();
  for (const station of stations) for (const port of station.ports) {
    const side = oppositeDirection[port.side];
    for (let at = { tx: port.tx, ty: port.ty }; at.tx >= 0 && at.ty >= 0 && at.tx < width && at.ty < height;) {
      lines.add(`${at.tx},${at.ty}`);
      at = { tx: at.tx + directionStep[side][0], ty: at.ty + directionStep[side][1] };
    }
  }
  // Stops of the stations stay, unless they stand on one of these ways.
  const parts = composition.blocks.filter(({ id }) => /^station-\d+\//.test(id));
  const isPart = (id: number) => parts.some(({ firstEntityId, entityCount }) => id >= firstEntityId && id < firstEntityId + entityCount);
  const onLine = ({ prototypeId, dir, tx, ty }: PlacedEntity) => {
    const { width: w, height: h } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (lines.has(`${tx + x},${ty + y}`)) return true;
    return false;
  };
  const entities = blueprint.entities.filter((entity) => {
    if (isPowerPole(catalog.getEntity(entity.prototypeId))) return true;
    return !isStation(entity.id) && (!isPart(entity.id) || !onLine(entity));
  });
  const kept = new Set(entities.map(({ id }) => id));
  let nextId = blueprint.entities.length;
  const ports = stations.flatMap((station) => station.ports.map((port): BlockPort => {
    const side = oppositeDirection[port.side];
    const { prototypeId } = surfaces.get(`${port.tx},${port.ty}`)!;
    const dir = port.kind === 'fluid' ? 'N' : port.direction === 'out' ? port.side : side;
    let at = { tx: port.tx, ty: port.ty };
    for (;;) {
      entities.push({ id: ++nextId, prototypeId, ...at, dir });
      const next = { tx: at.tx + directionStep[side][0], ty: at.ty + directionStep[side][1] };
      if (next.tx < 0 || next.ty < 0 || next.tx >= width || next.ty >= height) break;
      at = next;
    }
    return { ...port, ...at, side, direction: port.direction === 'out' ? 'in' : 'out',
      ...(port.kind === 'fluid' && { capacity: catalog.getEntity(prototypeId).fluidCapacity ?? Infinity }) };
  }));
  return {
    ...blueprint, entities, ports, wires: (blueprint.wires ?? []).filter(([from, , to]) => kept.has(from) && kept.has(to)),
    powerConnections: ((blueprint as WiredBlueprint).powerConnections ?? []).filter(([from, to]) => kept.has(from) && kept.has(to)),
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec),
    composition: { ...composition, blocks: composition.blocks.filter(({ id }) => !STATION_BLOCK.test(id)) }
  };
}

/**
 * A workshop for one closed block of a city-block field: trains bring everything that the plan takes from outside and take its
 * product away. The factory comes from the compact composer unchanged; the stations stand on the siding of the block.
 */
export async function buildStationModule(catalog: IGameDataCatalog, request: StationModuleRequest): Promise<StationModule> {
  const composed = await composeFactory(catalog, request);
  if (request.layout) return buildLayout(catalog, request, request.layout, composed, { reason: 'requested' });
  try {
    return await buildLayout(catalog, request, 'siding', composed, { reason: 'siding-admitted' });
  } catch (error) {
    if (!(error instanceof StationModuleError) || error.code !== 'MODULE_SIDING_LOAD') throw error;
    const { wagonCount = 1 } = request;
    const sidingRefusal = { code: error.code, message: error.message, maxRatePerSecond: error.data.maxRatePerSecond };
    if (wagonCount !== 1) throw new StationModuleError(error.code, `${error.message} (single siding; a stop yard takes trains of one wagon only)`, error.data);
    // The yard refuses more stops than it holds by itself (`MODULE_STATIONS`, with the largest rate whose stops it holds).
    try {
      return await buildLayout(catalog, request, 'yard', composed, { reason: 'siding-refused', sidingRefusal });
    } catch (yardError) {
      if (!(yardError instanceof StationModuleError)) throw yardError;
      // Refused on both: the largest rate that one of them accepts, and which one that is.
      const [sidingMost, yardMost] = [error.data.maxRatePerSecond ?? 0, yardError.data.maxRatePerSecond ?? 0];
      if (yardMost > sidingMost) {
        throw new StationModuleError(yardError.code, `${yardError.message} (stop yard; the single siding accepts at most ${sidingMost}/s)`, yardError.data);
      }
      throw new StationModuleError(error.code, `${error.message} (single siding; the stop yard refuses it too: ${yardError.message})`, error.data);
    }
  }
}

/** Which layout a module got and why; the request may name one. */
export interface ModuleLayoutChoice {
  readonly layout: 'siding' | 'yard';
  /**
   * `requested`: the request named it. `siding-admitted`: the admission rules of the siding (`load`, `passLoad`) accept the
   * plan. `siding-refused`: they refuse it, the block has at most as many stops as a yard holds and its trains have one wagon.
   * A network also moves a workshop to its yard when the rounds of its siding (`sidingRoundIssues`) refuse its routes.
   */
  readonly reason: 'requested' | 'siding-admitted' | 'siding-refused';
  /** The refusal of the siding where the yard took its place. */
  readonly sidingRefusal?: { readonly code: string; readonly message: string; readonly maxRatePerSecond?: number };
  /** Train limits of a siding: the shared cap of its stops. A yard has a limit of one on every stop instead. */
  readonly cap?: BlockCap;
}

/**
 * The same module under other names of its stops: the layout does not depend on them. With `blockId` the issue that tells the
 * layout names the workshop, as in a network.
 */
export function renameStations(module: StationModule, stationName: NonNullable<StationModuleRequest['stationName']>, blockId?: string): StationModule {
  const names = new Map(module.stations.map(({ station, itemId, mode }) => [station, stationName(itemId, mode)]));
  return {
    ...module,
    stations: module.stations.map((stop) => ({ ...stop, station: names.get(stop.station)! })),
    blueprint: {
      ...module.blueprint,
      entities: module.blueprint.entities.map((entity) => entity.station === undefined ? entity : { ...entity, station: names.get(entity.station) ?? entity.station })
    },
    warnings: blockId === undefined ? module.warnings : module.warnings.map((issue) => /^MODULE_LAYOUT_/.test(issue.code) ? { ...issue, blockId } : issue)
  };
}

/** Cells that are built already: every workshop of a field stands in the same one. */
const CELLS = new WeakMap<IGameDataCatalog, Map<string, CityBlockCell>>();

/** The cell of a module: the pitch and drive of the request, trains of its wagons. */
function moduleCell(catalog: IGameDataCatalog, { cell, wagonCount = 1 }: Pick<StationModuleRequest, 'cell' | 'wagonCount'>): CityBlockCell {
  const carriage = (catalog.listRailways?.() ?? []).find(({ rollingStock }) => rollingStock?.inventorySize !== undefined)?.rollingStock?.lengthTiles;
  if (!carriage) throw new Error('Missing train geometry');
  const options = { ...cell, trainTiles: (1 + wagonCount) * carriage };
  const known = CELLS.get(catalog) ?? new Map<string, CityBlockCell>();
  CELLS.set(catalog, known);
  const key = JSON.stringify(options);
  const made = known.get(key) ?? buildCityBlockCell(catalog, options);
  known.set(key, made);
  return made;
}

/** Stops that a yard of the block holds for trains of this many wagons: none for longer trains. */
export function yardStops(catalog: IGameDataCatalog, request: Pick<StationModuleRequest, 'cell' | 'wagonCount'>): number {
  const { wagonCount = 1 } = request;
  return wagonCount === 1 ? yardLanes(catalog, moduleCell(catalog, request), wagonCount) : 0;
}

/** Stops that the siding of the block holds; with that many no train has a place to wait in front of them. */
export function sidingStops(catalog: IGameDataCatalog, request: Pick<StationModuleRequest, 'cell' | 'wagonCount'>): number {
  return sidingLegs(catalog, moduleCell(catalog, request), request.wagonCount ?? 1).stations;
}

function rectOf(place: FactoryPlace): TileRect {
  if ('factory' in place) return { tx: place.tx, ty: place.ty, width: place.factory.width, height: place.factory.height };
  const { parts } = place;
  const [tx, ty] = [Math.min(...parts.map((part) => part.tx)), Math.min(...parts.map((part) => part.ty))];
  return { tx, ty, width: Math.max(...parts.map((part) => part.tx + part.spatial.width)) - tx, height: Math.max(...parts.map((part) => part.ty + part.spatial.height)) - ty };
}

/** The issue that tells which layout a module got and why (Factorio blueprints have no info level: a warning). */
export function layoutIssue(choice: ModuleLayoutChoice, stations: number, blockId?: string): ValidationIssue {
  const { layout, reason, sidingRefusal, cap } = choice;
  const why = reason === 'requested' ? 'as requested' : reason === 'siding-admitted' ? 'the siding carries the plan'
    : `the siding refuses the plan: ${sidingRefusal?.message ?? ''}`;
  const limits = layout === 'yard' ? 'every stop on a track of its own holds one train'
    : cap!.circuit ? `the stops share a limit of ${cap!.cap} trains (${cap!.waitingPlaces} free place(s) in front of the first stop and one stop), `
      + 'admitted in turns: an arithmetic and a decider combinator at each stop and a clock'
      : `every stop holds one train: ${stations} stop(s) and ${cap!.waitingPlaces} free place(s) in front of the first one`;
  return {
    code: layout === 'yard' ? 'MODULE_LAYOUT_YARD' : 'MODULE_LAYOUT_SIDING', severity: 'warning', ...(blockId !== undefined && { blockId }),
    message: `${layout === 'yard' ? 'Stop yard' : 'Single siding'} (${why}); ${limits}`
  };
}

async function buildLayout(
  catalog: IGameDataCatalog, request: StationModuleRequest, layout: 'siding' | 'yard', composed: Awaited<ReturnType<typeof composeFactory>>,
  choice: Omit<ModuleLayoutChoice, 'layout' | 'cap'>
): Promise<StationModule> {
  // The bank of a stop on an outer lane leads its goods out at both ends of one wagon, so a yard takes trains of one wagon.
  const { wagonCount = 1, intent, stackSizes } = request;
  if (layout === 'yard' && wagonCount !== 1) throw new StationModuleError('MODULE_STATIONS', 'A stop yard takes trains of one wagon only', { needed: 0, available: 0 });
  const stationName = request.stationName ?? ((itemId, mode) => `${itemId} ${mode}`);
  const { beltTier } = intent.options;
  const cell = moduleCell(catalog, request);
  const { pitch, height: rows, trainTiles } = cell.options;
  const legs = sidingLegs(catalog, cell, wagonCount);
  const yard = layout === 'yard';
  // A yard holds as many lanes as fit the block with room for a stop on each.
  const lanes = yard ? yardLanes(catalog, cell, wagonCount) : legs.stations;
  const { spatial, warnings, view } = composed;
  const seeds = (spatial.description?.split('\n') ?? []).filter((line) => line.startsWith('Seed per '));
  const flows = borderFlows(spatial);

  const missing = flows.filter(({ itemId, isFluid }) => !isFluid && !(stackSizes[itemId]! > 0)).map(({ itemId }) => itemId);
  if (missing.length) throw new StationModuleError('MODULE_STACK_SIZE', `Missing stack sizes: ${missing.join(', ')}`);
  // What one station carries, from one in the first place. Without any place the number of flows says enough.
  const mostOf = flows.map((flow) => legs.stations
    ? stationRate(buildStationSiding(catalog, cell, [{ ...flow, station: stationName(flow.itemId, flow.mode) }], wagonCount, beltTier).stations[0]!) : Infinity);
  const countOf = (rate: number, most: number) => Math.max(1, Math.ceil(rate / most - 1e-9));
  const demands = flows.flatMap((flow, index): Demand[] => {
    const station = stationName(flow.itemId, flow.mode);
    const count = countOf(flow.rate, mostOf[index]!);
    return Array.from({ length: count }, () => ({ ...flow, station, rate: flow.rate / count }));
  });
  if (demands.length > lanes && flows.length <= lanes) {
    // Every flow grows with the rate: the largest rate whose stations still fit, at a rate where one flow fills its stations.
    const { itemId, rate } = targetOf(intent);
    const fits = (scale: number) => flows.reduce((sum, flow, index) => sum + countOf(flow.rate * scale, mostOf[index]!), 0) <= lanes;
    const scales = flows.flatMap((flow, index) => Array.from({ length: lanes }, (_, n) => (n + 1) * mostOf[index]! / flow.rate)).filter((scale) => scale < 1 && fits(scale));
    const maxRatePerSecond = Math.floor(1000 * rate * Math.max(0, ...scales) + 1e-6) / 1000;
    const list = flows.map(({ itemId: id, mode, rate: flowRate }) => `${mode} ${id} ${Number(flowRate.toFixed(3))}/s`).join(', ');
    throw new StationModuleError('MODULE_STATIONS', `The factory needs ${demands.length} stations (${list}), the ${yard ? 'yard' : 'siding'} of a `
      + `${pitch}x${rows} cell holds ${lanes}: it accepts at most ${maxRatePerSecond}/s of ${itemId}`,
    { needed: demands.length, available: lanes, straightTiles: legs.tiles, stationTiles: legs.stationTiles, maxRatePerSecond });
  }
  if (demands.length > lanes) {
    const list = flows.map(({ itemId, mode, rate }) => `${mode} ${itemId} ${Number(rate.toFixed(3))}/s`).join(', ');
    throw new StationModuleError('MODULE_STATIONS', `The factory needs ${demands.length} stations (${list}), ` + (yard
      ? `the yard of a ${pitch}x${rows} cell has room for ${lanes} tracks of their own with a stop of ${legs.stationTiles} tiles for trains of ${wagonCount} wagon(s)`
      : `the siding of a ${pitch}x${rows} cell holds ${legs.stations}: two straight parts of ${legs.legTiles.join(' and ')} tiles, `
        + `${legs.stationTiles} tiles per station for trains of ${wagonCount} wagon(s)`),
    { needed: demands.length, available: lanes, straightTiles: legs.tiles, stationTiles: legs.stationTiles });
  }

  const planned = new Map(buildStationSiding(catalog, cell, demands, wagonCount, beltTier).stations.map((item) => {
    const { station, mode, itemId, isFluid, place } = item;
    const demand = demands[place]!;
    const { perTrain, buffer, standSeconds } = stationLoad(catalog, item, wagonCount, stackSizes[itemId]);
    const bufferPlan = planStationBuffer({ perTrain, buffer, isFluid, ratePerSecond: demand.rate }, request.trainDelaySeconds);
    if (bufferPlan.shortfall > 0) {
      throw new StationModuleError('MODULE_BUFFER_SHORT',
        `${station} needs capacity for ${bufferPlan.required} ${itemId} to cover a ${bufferPlan.delaySeconds} s delay, `
        + `its ${isFluid ? 'tanks' : 'chests'} hold ${buffer}`,
        { ...bufferPlan, buffer, perTrain, ratePerSecond: demand.rate });
    }
    return [demand, {
      station, mode, itemId, isFluid, ratePerSecond: demand.rate, maxRatePerSecond: stationRate(item), perTrain,
      trainsPerHour: 3600 * demand.rate / perTrain, buffer, bufferSeconds: buffer / demand.rate, bufferPlan, standSeconds,
      stopSeconds: stationStopSeconds(standSeconds), waitSeconds: 0
    }];
  }));
  // Every other stop lies on the way in or out; the longest stand among them holds a train once per visit. In a yard no stop
  // lies on the way of another one.
  for (const [demand, station] of yard ? [] : planned) {
    const others = [...planned].filter(([other]) => other !== demand).map(([, { stopSeconds }]) => stopSeconds);
    planned.set(demand, { ...station, waitSeconds: others.length ? Math.max(...others) + SIDING_CHANGE_SECONDS : 0 });
  }
  const trainsPerHour = [...planned.values()].reduce((sum, station) => sum + station.trainsPerHour, 0);
  // Trains cannot overtake each other: at worst the one at a stop holds up everything behind it.
  const busy = (station: Pick<ModuleStation, 'trainsPerHour' | 'standSeconds'>) => station.trainsPerHour * (station.standSeconds + SIDING_CHANGE_SECONDS) / 3600;
  // In a yard every stop has its own track: the busiest one counts.
  const load = yard ? Math.max(...[...planned.values()].map(busy)) : [...planned.values()].reduce((sum, station) => sum + busy(station), 0);
  const passLoad = Math.max(...[...planned.values()].map((station) => station.trainsPerHour * station.waitSeconds)) / 3600;
  if (load > 1 || passLoad > 1) {
    // Both shares grow with the rate: the same stations carry proportionally more.
    const { itemId, rate } = targetOf(intent);
    const maxRatePerSecond = Math.floor(1000 * rate / Math.max(load, passLoad)) / 1000;
    const reason = yard ? `would take the track of the busiest stop for ${(100 * load).toFixed(0)} % of the time` : load >= passLoad
      ? `would take the single track of the siding for ${(100 * load).toFixed(0)} % of the time`
      : `would need ${(100 * passLoad).toFixed(0)} % of the rounds in which trains get past the longest stop`;
    throw new StationModuleError('MODULE_SIDING_LOAD',
      `${trainsPerHour.toFixed(1)} trains per hour ${reason}: the ${yard ? 'yard' : 'siding'} accepts at most ${maxRatePerSecond}/s of ${itemId}`,
      { trainsPerHour, load, passLoad, maxRatePerSecond, stations: demands.length });
  }

  // The middle of a junction is the corner where the block begins.
  const origin = { tx: cell.middle.tx, ty: cell.middle.ty - rows };
  const layouts: Layout[] = yard
    ? planStopYards(catalog, cell, demands, wagonCount, beltTier).map((plan) => ({ ...plan, order: demands, inner: yardRoom(catalog, cell, plan) }))
    : listOrders(demands, legs.stations, isFlatCell(cell) ? legs.perLegs : undefined).filter(uniqueOrders()).map((order) => ({ ...buildStationSiding(catalog, cell, order, wagonCount, beltTier), order }));
  if (!layouts.length) {
    throw new StationModuleError('MODULE_STATIONS', `No order of the ${demands.length} stops fits the yard of a ${pitch}x${rows} cell`,
      { needed: demands.length, available: lanes, straightTiles: legs.tiles, stationTiles: legs.stationTiles });
  }
  const { turned, list } = listPlacements(catalog, cell, layouts, spatial, origin, legs, request.stand);
  const validation = createStampValidation();
  let failure = '';
  let steps = 0;
  let tidySteps = 0;
  type Attempt = { readonly order: Order; readonly factory: TileRect; readonly cap: BlockCap | undefined; readonly built: ReturnType<typeof connect> };
  const attempt = ({ rails, stations: placed, order, inner }: Layout, place: FactoryPlace, mode: typeof ROUTE_MODES[number], isPlaced = false): Attempt | undefined => {
    const budget = new SearchBudget(ROUTE_BUDGET);
    const cap = yard ? undefined : sidingBlockCap(order);
    try {
      return { order, factory: rectOf(place), cap, built: connect(view, cell, rails, placed, order, place, origin, beltTier, mode, budget, inner, cap, request.stand, request.tidy) };
    } catch (error) {
      if (!(error instanceof CompactRoutingError)) throw error;
      failure ||= error.message.split('. ')[0]!;
      return undefined;
    } finally {
      if (isPlaced) tidySteps += budget.spent;
      else steps += budget.spent;
    }
  };
  function* attempts(): Generator<Attempt> {
    if (request.tidy && !yard && isFlatCell(cell) && cell.options.drive === 'right') {
      const open = openFactory(view, spatial, composed.plan, beltTier);
      type Place = { readonly layout: Layout; readonly placeAt: (down: number) => FactoryPlace; readonly bottom: number; readonly room: number };
      // The places come by their estimate, the best first.
      const rate = (places: readonly Place[], most = TIDY_ROUTED, routed = 0) => places.flatMap(({ layout: own, placeAt, bottom: least, room }) => {
        if (routed >= most || tidySteps > (request.routeSteps ?? Infinity)) return [];
        // Where the belts find no way the factory stands a little lower.
        for (const down of LOWER.filter((rows) => rows <= room)) for (const mode of TIDY_MODES) {
          const place = placeAt(down);
          const bottom = least + down;
          const found = attempt(own, place, mode, true);
          if (!found) continue;
          routed++;
          return [{ ...found, cost: found.built.tidiness + DEPTH_WEIGHT * bottom }];
        }
        return [];
      }).sort((a, b) => a.cost - b.cost);
      if (open) {
        yield* rate(tidyPlacements(view, cell, layouts, open.parts, open.links, origin, request.stand).map(({ parts, ...place }) => (
          { ...place, placeAt: (down) => ({ parts: parts.map((part) => ({ ...part, ty: part.ty + down })), links: open.links }) })), open.parts.length > TWO_PARTS && !open.links.some(({ isFluid }) => isFluid) ? Infinity : TIDY_ROUTED);
      }
      yield* rate(tidyPlacements(view, cell, layouts, [{ id: 'factory', spatial }], [], origin, request.stand).map(({ parts: [part], ...place }) => (
        { ...place, placeAt: (down) => ({ factory: part!.spatial, tx: part!.tx, ty: part!.ty + down }) })));
    }
    for (const { turn, tx, ty, layout: own } of list.slice(0, ROUTE_ATTEMPTS)) for (const mode of ROUTE_MODES) {
      if (steps > (request.routeSteps ?? Infinity)) return;
      const found = attempt(own, { factory: turned[turn]!, tx, ty }, mode);
      if (found) yield found;
    }
  }
  for (const { order, factory, cap, built } of attempts()) {
    const issues = validation.run(stationSupplyModel(built.blueprint, view), view);
    const broken = issues.find(({ severity }) => severity === 'error');
    if (broken) {
      failure = `${broken.code}: ${broken.message}`;
      continue;
    }
    const stations = order.flatMap((demand, place) => demand ? [{ ...planned.get(demand)!, place }] : []);
    const module = { blueprint: built.blueprint, origin, gridWire: built.gridWire };
    const field = placeStationModules(buildCityBlockField(cell, 2, 2), cell, [{ module, column: 0, row: 1 }], catalog);
    const { deadlock } = analyseRailTraffic(field.blueprint.rails!, field.ports, trainTiles, catalog);
    const chosen: ModuleLayoutChoice = { ...choice, layout, ...(cap && { cap }) };
    return {
      cell, ...module, stations, seeds, warnings: [...warnings, ...issues, layoutIssue(chosen, stations.length)], factory: { ...factory, entities: spatial.entities.length },
      siding: { ...legs, trainsPerHour, load, passLoad, safeTrains: deadlock ? deadlock.trains - 1 : Infinity }, layout: chosen
    };
  }
  throw new StationModuleError('MODULE_ROUTING', `No way for the belts and pipes between the stations and the factory: ${failure}`,
    { width: spatial.width, height: spatial.height });
}

/**
 * The field with modules in its closed blocks. The block of cell (column, row) lies above and to the right of its junction.
 * The siding joins the two station tracks of the block, so their ends are no ports any more.
 */
export function placeStationModules(
  field: CityBlockField, cell: CityBlockCell,
  modules: ReadonlyArray<{ readonly module: Pick<StationModule, 'origin' | 'gridWire'> & { readonly blueprint: WiredBlueprint }; readonly column: number; readonly row: number }>,
  /** Without it a signal of a module never takes the place of one of the cell. */
  catalog?: IGameDataCatalog
): Pick<CityBlockField, 'blueprint' | 'ports'> {
  const { pitch, height: rows, drive } = cell.options;
  const columns = field.blueprint.width / pitch;
  const entities = [...field.blueprint.entities];
  const powerConnections = [...field.blueprint.powerConnections ?? []];
  const wires = [...field.blueprint.wires ?? []];
  const rails = [...field.blueprint.rails ?? []];
  const joined = new Set<string>();
  const isSignal = (rail: PlacedRail) => catalog?.getRailway?.(rail.prototypeId)?.kind === 'signal';
  const placeKey = ({ tx, ty, direction }: PlacedRail) => `${tx},${ty},${direction}`;
  const signals = new Map<string, PlacedRail[]>();
  const addSignal = (rail: PlacedRail) => signals.set(placeKey(rail), [...signals.get(placeKey(rail)) ?? [], rail]);
  for (const rail of rails) if (isSignal(rail)) addSignal(rail);
  const replaced = new Set<PlacedRail>();
  for (const { module: { blueprint, origin, gridWire }, column, row } of modules) {
    const [dx, dy] = [origin.tx + column * pitch, origin.ty + row * rows];
    const first = entities.length;
    for (const entity of blueprint.entities) entities.push({ ...entity, id: first + entity.id, tx: entity.tx + dx, ty: entity.ty + dy });
    for (const [a, b] of blueprint.powerConnections ?? []) powerConnections.push([first + a, first + b]);
    for (const [a, ca, b, cb] of blueprint.wires ?? []) wires.push([first + a, ca, first + b, cb]);
    powerConnections.push([first + gridWire.fromId, (row * columns + column) * cell.poles.length + gridWire.cellPoleId]);
    for (const rail of blueprint.rails ?? []) {
      const moved = { ...rail, tx: rail.tx + dx, ty: rail.ty + dy };
      // A signal of the module in the place of a signal of the cell takes its place: the chain signal in front of a yard.
      if (isSignal(moved)) {
        const same = signals.get(placeKey(moved))?.shift();
        if (same) replaced.add(same);
        addSignal(moved);
      }
      rails.push(moved);
    }
    joined.add(`${column},${row}:station-out`);
    joined.add(drive === 'right' ? `${column},${row - 1}:station-in` : `${column + 1},${row}:station-in`);
  }
  return {
    blueprint: {
      ...field.blueprint, entities, powerConnections, wires, rails: rails.filter((rail) => !replaced.has(rail)).map((rail, index) => ({ ...rail, id: entities.length + index + 1 }))
    },
    ports: field.ports.filter(({ id }) => !joined.has(id))
  };
}
