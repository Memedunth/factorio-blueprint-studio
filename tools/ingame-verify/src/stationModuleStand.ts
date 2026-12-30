import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  BlueprintCodec, RailSignallingRule, SIDING_CHANGE_SECONDS, buildCityBlockField, buildStationModule, buildStationSiding, createRailwayValidation,
  getEntityFootprint, placeStationModules, planStopYards, yardStops,
  type CityBlockCell, type ModuleStation, type RailDriveSide, type StationModule, type WiredBlueprint
} from '@fbs/engine';
import type { BeltTier, BlueprintWire, IGameDataCatalog, PlacedEntity, PlacedRail, ProductionIntent } from '@fbs/ir';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario, type RunOutcome } from './factorio.js';
import { RESEARCH_PRESETS, toLua } from './job.js';
import { TOOL_DIR } from './stand.js';

/**
 * Shared part of station module stands (`stationModule.ts`, `railBelts.ts`): the module in a closed block of a 3×3 field,
 * raw material and product carried by scheduled trains from depot stations of other blocks.
 */
export const PITCH = 100;
export const SIZE = 3;
export const MODULE_BLOCK = { column: 0, row: 1 } as const;
/** Blocks for supplier and receiver stations. */
export const DEPOT_BLOCKS = [{ column: 1, row: 1 }, { column: 0, row: 2 }, { column: 1, row: 2 }] as const;
export const WARMUP_HOURS = 0.5;
export const WINDOW_MINUTES = 10;
/** One-sided tolerance: output and delivery not below `plan × (1 − TOLERANCE)`; surplus is not checked. */
export const TOLERANCE = 0.025;
/** Round trip without stops, with margin: the number of trains carrying an item depends on it. */
export const TRAVEL_SECONDS = 150;
/** A longer stop on the main track — the train is stuck. */
export const STUCK_SECONDS = 300;
/**
 * No stop lasts longer: otherwise a train with nowhere to unload would close the siding to others. The limit is set by
 * the module (`ModuleStation.stopSeconds`), the same as in the network schedules.
 */
export const stopLimit = ({ stopSeconds }: ModuleStation) => stopSeconds;
export const sizeOf = (bp: WiredBlueprint) => bp.entities.length + (bp.rails?.length ?? 0);
export const nameOf = (itemId: string, mode: 'load' | 'unload') => `${itemId} ${mode === 'load' ? 'from' : 'to'} module`;
const opposite = { load: 'unload', unload: 'load' } as const;

/** Stops in the depot and in the module and the round trip. */
export function trainsFor({ ratePerSecond, perTrain, standSeconds }: ModuleStation, spare: number): number {
  return Math.max(1, Math.ceil(ratePerSecond * (2 * standSeconds + TRAVEL_SECONDS) / perTrain)) + spare;
}

/**
 * Rounds of one train per cycle: on the module siding and on the depot siding, where stations stand in the same order.
 * `plastic-red` 22/s: the cycle of the only gas train is 233.8 s = 2 × 116.9 s, one round each in module and depot.
 */
const ROUNDS_PER_CYCLE = 2;

/**
 * Trains by routes. A station with more than one train on its route holds a train at the stop up to the limit
 * (`stopSeconds`): while one stands the next waits in the depot. Others pass it once per stop and one change — a round,
 * and a train that must pass such a station makes a trip in at least `ROUNDS_PER_CYCLE` rounds. Without this
 * `plastic-red` 22/s had one gas train for a 233.8 s cycle instead of the needed 227.3 s: gas 213.9/s of 220, plastic
 * 21.290/s; with two, 24.0/s. No extra trains are added: in `ec-red` 12.5/s trains 2/3/1 instead of 1/2/1 waited 30 s on the main track.
 */
export function routeTrains(module: StationModule, spare: number, change: number): number[] {
  const trains = module.stations.map((station) => trainsFor(station, spare));
  for (let changed = true; changed;) {
    changed = false;
    for (const [route, station] of module.stations.entries()) {
      const holders = module.stations.filter((other, index) => index !== route && trains[index]! > 1).map(({ stopSeconds }) => stopSeconds);
      if (!holders.length) continue;
      const round = Math.max(...holders) + change;
      const needed = Math.ceil(station.trainsPerHour * ROUNDS_PER_CYCLE * round / 3600 - 1e-9) + spare;
      if (needed > trains[route]!) [trains[route], changed] = [needed, true];
    }
  }
  return trains;
}

export interface ModuleCase {
  id: string;
  drive: RailDriveSide;
  /** Stops one behind another on the siding, or each on a track of its own (`StationModuleRequest.layout`). */
  layout?: 'siding' | 'yard';
  itemId: string;
  rate: number;
  supplied: readonly string[];
  options: ProductionIntent['options'];
}

/** Module on a 3×3 field with track and signal checks; errors are exceptions. */
export async function buildModuleOnField(catalog: IGameDataCatalog, { id, drive, itemId, rate, supplied, options, layout }: ModuleCase,
  stackSizes: Readonly<Record<string, number>>): Promise<StationModule> {
  const module = await buildStationModule(catalog, {
    intent: { targets: [{ itemId, ratePerSecond: rate }], options: { ...options, suppliedItems: supplied.map((item) => ({ itemId: item })) } },
    cell: { drive, pitch: PITCH }, stackSizes, stationName: nameOf, ...(layout && { layout })
  });
  const { cell } = module;
  const field = placeStationModules(buildCityBlockField(cell, SIZE, SIZE), cell, [{ module, ...MODULE_BLOCK }], catalog);
  const { trainTiles } = cell.options;
  const issues = [...createRailwayValidation().run(field.blueprint, catalog),
    ...new RailSignallingRule({ ports: field.ports, trainTiles, maxTrains: module.siding.safeTrains }).validate(field.blueprint, catalog)]
    .filter(({ severity }) => severity === 'error');
  if (issues.length) throw new Error(`${id}: ${issues.map(({ message }) => message).join("; ")}`);
  return module;
}

/**
 * Stations outside the module, one per train: it stands there at start, so it always has somewhere to go from the module.
 * Trains of one item stand in different blocks: on a shared track the rear one takes the only place in the module and
 * the front one waits for that same place and does not let it leave.
 */
export function buildDepots(
  catalog: IGameDataCatalog, cell: CityBlockCell, module: StationModule, spare: number, beltTier: BeltTier,
  /** Trains per item instead of `trainsFor`: measurements of causes. */
  counts: Readonly<Record<string, number>> = {},
  /** Depots on separate tracks, like module stations with a stop stacker: a train waiting in the depot blocks no one. */
  layout: 'siding' | 'yard' = 'yard'
) {
  const rails: PlacedRail[] = [];
  const entities: PlacedEntity[] = [];
  const powerConnections: Array<[number, number]> = [];
  const wires: BlueprintWire[] = [];
  const stations = [];
  const planned = routeTrains(module, spare, SIDING_CHANGE_SECONDS);
  const planStopYardLanes = yardStops(catalog, { cell: cell.options, wagonCount: 1 });
  const trains = module.stations.map((station, route) => counts[station.itemId] ?? planned[route]!);
  if (Math.max(...trains) > DEPOT_BLOCKS.length) throw new Error(`${Math.max(...trains)} trains of one item need as many blocks`);
  // The depots of the first train of every route, then of the second ones and so on. On sidings each depot block takes one
  // train of every route; yards take up to three depots each, in that order (2026-12-20: PU has four routes, and a train that
  // waited at a depot on a siding for a full module held the way out of the others: no train left in `pu-red`).
  const depotsOf = [...Array(Math.max(...trains)).keys()].flatMap((index) => module.stations.map((station, route) => ({ station, route }))
    .filter(({ route }) => trains[route]! > index).map((own) => ({ ...own, index })));
  const groups = layout === 'yard'
    ? Array.from({ length: Math.ceil(depotsOf.length / planStopYardLanes) }, (_, i) => depotsOf.slice(i * planStopYardLanes, (i + 1) * planStopYardLanes))
    : [...Array(Math.max(...trains)).keys()].map((index) => depotsOf.filter((own) => own.index === index));
  if (groups.length > DEPOT_BLOCKS.length) throw new Error(`${depotsOf.length} depots need ${groups.length} blocks`);
  for (const [index, { column, row }] of DEPOT_BLOCKS.entries()) {
    const own = groups[index];
    if (!own?.length) break;
    const [dx, dy] = [column * PITCH, row * PITCH];
    const requests = own.map(({ station: { itemId, isFluid, mode } }) => ({ station: `${itemId} depot`, mode: opposite[mode], itemId, isFluid }));
    const siding = layout === 'yard' ? planStopYards(catalog, cell, requests, 1, beltTier, 1)[0] : buildStationSiding(catalog, cell, requests, 1, beltTier);
    if (!siding) throw new Error(`No yard for the depots of block ${column},${row}`);
    for (const rail of [...siding.rails, ...siding.stations.flatMap(({ signal }) => signal ? [signal] : [])]) rails.push({ ...rail, tx: rail.tx + dx, ty: rail.ty + dy });
    for (const { bank, stop, pole, tx, ty, station, mode, itemId, isFluid, place } of siding.stations) {
      const first = entities.length;
      for (const entity of bank.entities) entities.push({ ...entity, id: first + entity.id, tx: entity.tx + tx + dx, ty: entity.ty + ty + dy });
      for (const [a, b] of (bank as WiredBlueprint).powerConnections ?? []) powerConnections.push([first + a, first + b]);
      for (const [a, ca, b, cb] of bank.wires ?? []) wires.push([first + a, ca, first + b, cb]);
      // Each depot stop holds its own train: a train of the stand never heads for a depot stop that another one has.
      for (const entity of [{ ...stop, trainLimit: 1 }, pole]) entities.push({ ...entity, id: entities.length + 1, tx: entity.tx + dx, ty: entity.ty + dy });
      const [left, top, right, bottom] = storeArea(catalog, bank.entities);
      stations.push({
        station, mode, item: itemId, fluid: isFluid, route: own[place]!.route + 1, stop: [stop.tx + dx + 1, stop.ty + dy + 1],
        area: [left + tx + dx, top + ty + dy, right + tx + dx, bottom + ty + dy]
      });
    }
  }
  const size = SIZE * PITCH;
  const blueprint: WiredBlueprint = {
    id: 'depots', label: 'depots', width: size, height: size, inputs: [], outputs: [], entities, powerConnections, wires,
    rails: rails.map((rail, index) => ({ ...rail, id: entities.length + index + 1 })), snapToGrid: { width: size, height: size, absolute: true }
  };
  return { blueprint, stations, trainsPerRoute: trains };
}

export type Depots = ReturnType<typeof buildDepots>;

/** Bounds of the chests or tanks of a station, right and bottom exclusive: the bank of a yard also holds belts under the tracks. */
export function storeArea(catalog: IGameDataCatalog, entities: readonly PlacedEntity[]): [number, number, number, number] {
  const stores = entities.filter(({ prototypeId }) => {
    const proto = catalog.getEntity(prototypeId);
    return proto.container !== undefined || proto.category === 'storage-tank';
  });
  const boxes = stores.map((entity) => ({ ...entity, ...getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir) }));
  return [Math.min(...boxes.map(({ tx }) => tx)), Math.min(...boxes.map(({ ty }) => ty)),
    Math.max(...boxes.map(({ tx, width }) => tx + width)), Math.max(...boxes.map(({ ty, height }) => ty + height))];
}

interface Built { built: number; expected: number }
export interface LongStop { ticks: number; x?: number; y?: number; item?: string; state?: string }
export interface Delivery { tick: number; trips: number; delivered: number; buffered: number; produced: number }
export interface ModuleStandResult {
  factorioVersion: string; ticks: number; field: Built; module: Built & { corner: [number, number]; networks: number; looseSignals: number };
  depots: Built; windows: Array<{ produced: number; delivered: number }>;
  firstDelivery?: Delivery; lastDelivery?: Delivery;
  stations: Record<string, { visits: number; moved: number; dwell: number; longest: number; shortestChange: number; spread?: number }>;
  trains: Array<{ item: string; x: number; y: number; state: string }>;
  longestOnMain: LongStop; longestOnSiding: LongStop; noPath: number; died?: boolean; itemStacks: Record<string, number>;
  /** Ticks from leaving the module siding to the stop of the train that waited behind. */
  changes: number[];
  /**
   * Every stop of every train: train (from 1), station, arrival and departure ticks, carried, and how many ticks since
   * the previous stop it stood before a signal on the main track and on a siding.
   */
  visits?: Array<{
    train: number; station: string; arrived: number; left: number; moved: number; waitMain: number; waitSiding: number; waitFull?: number;
    /** Part of `waitMain` while the train headed for a stop of the module: what the block may cause; the rest is the stand's depots. */
    waitMainBlock?: number;
  }>;
  /** Module station stock once a minute, in the order of the job's `stores`. */
  levels?: Array<{ tick: number; amounts: number[] }>;
  /** Most trains that headed for or stood at the stops of the module at once (`trains_count`, every tick). */
  capPeak?: number;
  /** Ghosts the stand could not revive. */
  unbuilt?: string[];
}

/** Stand measurement time: warm-up, window and limit of waiting for a completed delivery. */
export function moduleTiming(hours: number) {
  const minutes = Math.round(60 * (WARMUP_HOURS + hours));
  const warmupMinutes = 60 * WARMUP_HOURS;
  if (!(minutes > warmupMinutes)) throw new Error('Measure at least one minute after warmup');
  // For each window boundary wait for unloading to finish, at most two limit stops.
  const boundaryTicks = 2 * STUCK_SECONDS * 60;
  return { minutes, warmupMinutes, boundaryTicks, limitTicks: minutes * 3600 + 2 * boundaryTicks };
}

/** Job of `lua/stationModule.lua`: field, module, depot, schedules and station chests. */
export function moduleJob(
  catalog: IGameDataCatalog, itemId: string, module: StationModule, depots: Depots, hours: number,
  /**
   * Blocked output: from minute `fromMinutes` on, for `minutes`, the receivers of the product keep what they get, so the
   * trains of the product cannot unload. The stand sets no train limits: the blueprints carry them (2026-12-20).
   */
  block?: { readonly fromMinutes: number; readonly minutes: number }
) {
  const codec = new BlueprintCodec();
  const { cell } = module;
  const at = { x: module.origin.tx + MODULE_BLOCK.column * PITCH, y: module.origin.ty + MODULE_BLOCK.row * PITCH };
  const routes = module.stations.map((station) => {
    const here = { station: station.station, wait_conditions: [
      { type: station.mode === 'unload' ? 'empty' : 'full', compare_type: 'and' },
      { type: 'time', compare_type: 'or', ticks: 60 * stopLimit(station) }
    ] };
    const there = { station: `${station.itemId} depot`, wait_conditions: [{ type: station.mode === 'unload' ? 'full' : 'empty', compare_type: 'and' }] };
    return { item: station.itemId, fluid: station.isFluid, records: [there, here] };
  });
  // Module station chests: whether they are filled equally.
  const storesOf = (place: number) => {
    const bank = module.blueprint.composition.blocks.find(({ id: blockId }) => blockId === `station-${place}`)!;
    const [left, top, right, bottom] = storeArea(catalog, module.blueprint.entities.slice(bank.firstEntityId - 1, bank.firstEntityId - 1 + bank.entityCount));
    return [at.x + left, at.y + top, at.x + right, at.y + bottom];
  };
  const banks = module.stations.filter(({ isFluid }) => !isFluid).map(({ station, place, itemId: item }) => ({ station, item, area: storesOf(place) }));
  // Stock of each module station (chests or tanks) once a minute: whether the workshop starved.
  const stores = module.stations.map(({ station, place, itemId: item, isFluid }) => ({ station, item, fluid: isFluid, area: storesOf(place) }));
  const centre = cell.poles[0]!;
  const { minutes, warmupMinutes, limitTicks } = moduleTiming(hours);
  // Signals of the module that stand where the cell has one (the chain signal in front of a yard): the stand sets them over
  // the signal of the cell, as a player does. In tiles of the field, which are tiles of the world.
  const isSignal = (prototypeId: string) => catalog.getRailway?.(prototypeId)?.kind === 'signal';
  const cellSignals = new Set((cell.blueprint.rails ?? []).filter(({ prototypeId }) => isSignal(prototypeId))
    .map(({ tx, ty, direction }) => `${((tx % PITCH) + PITCH) % PITCH},${((ty % PITCH) + PITCH) % PITCH},${direction}`));
  const replacing = (rails: readonly PlacedRail[], x: number, y: number) => rails.filter(({ prototypeId, tx, ty, direction }) => isSignal(prototypeId)
    && cellSignals.has(`${(((tx + x) % PITCH) + PITCH) % PITCH},${(((ty + y) % PITCH) + PITCH) % PITCH},${direction}`))
    .map(({ prototypeId, tx, ty, direction }) => ({ name: prototypeId, position: [tx + x + 0.5, ty + y + 0.5], direction }));
  const replace = replacing(module.blueprint.rails ?? [], at.x, at.y);
  const depotReplace = replacing(depots.blueprint.rails ?? [], 0, 0);
  return {
    warmupMinutes, limitTicks,
    outputFile: RESULT_FILE, cell: codec.encode(cell.blueprint, catalog), cellCount: sizeOf(cell.blueprint), pitch: PITCH, columns: SIZE, rows: SIZE,
    module: codec.encode(module.blueprint, catalog), moduleCount: sizeOf(module.blueprint), moduleAt: [at.x + PITCH / 2, at.y + PITCH / 2],
    depots: codec.encode(depots.blueprint, catalog), depotCount: sizeOf(depots.blueprint), depotStations: depots.stations, banks, stores, routes, wagons: 1,
    ...(replace.length && { replace }), ...(depotReplace.length && { depotReplace }),
    axis: [centre.tx + 1, centre.ty + 1], fuel: 'coal', research: RESEARCH_PRESETS['engine-model'], product: itemId, minutes, windowMinutes: WINDOW_MINUTES,
    items: module.stations.filter(({ isFluid }) => !isFluid).map((station) => station.itemId),
    ...(block && { block: { from: block.fromMinutes * 3600, ticks: block.minutes * 3600 } })
  };
}

/** Runs the module in the game; folder — `.work/<work>`. A game without a result or a Lua error is an exception. */
export async function runModuleStand(id: string, work: string, job: ReturnType<typeof moduleJob>, timeoutMs: number) {
  const install = locateFactorio();
  const workDir = path.join(TOOL_DIR, '.work', work);
  const files = prepareWorkDir(workDir, install, path.join(TOOL_DIR, 'lua', 'stationModule.lua'), `return ${toLua(job)}\n`, ['base']);
  const outcome: RunOutcome = await runTestScenario(install, files, job.limitTicks + 600, timeoutMs);
  if (!existsSync(files.resultFile)) throw new Error(`${id}: no result (exit ${outcome.exitCode}, timed out ${outcome.timedOut}): ${outcome.logTail}`);
  const result = JSON.parse(readFileSync(files.resultFile, 'utf8')) as ModuleStandResult & { fatal?: string; message?: string };
  if (result.fatal) throw new Error(`${id}: ${result.message}`);
  return { result, outcome, workDir };
}

/** Measurement window and completed trips on its boundaries. */
export interface ModuleMeasurement {
  problems: string[];
  /** Produced and taken out of the module over the window, /s. */
  produced: number;
  delivered: number;
  trips?: { count: number; elapsed: number; received: number; made: number; growth: number; first: Delivery; last: Delivery };
}

/**
 * Checks of the module stand. A game that stopped before the end of measurement is an exception. Thresholds are
 * one-sided: window output and completed-trip delivery not below `rate × (1 − TOLERANCE)`.
 */
export function judgeModule(id: string, result: ModuleStandResult, rate: number, hours: number,
  stackSizes: Readonly<Record<string, number>>): ModuleMeasurement {
  const { minutes, warmupMinutes, boundaryTicks } = moduleTiming(hours);
  const problems: string[] = [];
  const check = (ok: boolean, message: string) => { if (!ok) problems.push(message); };
  for (const [name, { built, expected }] of Object.entries({ field: result.field, module: result.module, depots: result.depots })) {
    check(built === expected, `${name}: ${built} of ${expected} entities`);
  }
  check(result.module.networks === 1, `${result.module.networks} electric networks`);
  check(result.module.looseSignals === 0, `${result.module.looseSignals} signals without a rail`);
  check(!result.noPath && !result.died, `${result.noPath} samples without a path${result.died ? ', a lost train' : ''}`);
  check(result.longestOnMain.ticks < 60 * STUCK_SECONDS, `a train stood ${result.longestOnMain.ticks / 60} s on the main line`);
  for (const [item, stack] of Object.entries(result.itemStacks)) check(stack === stackSizes[item], `${item}: stack ${stack}`);
  const first = Math.round(60 * WARMUP_HOURS / WINDOW_MINUTES) - 1;
  const [start, end] = [result.windows[first]!, result.windows[result.windows.length - 1]!];
  if (!start || !end || result.ticks < minutes * 3600) throw new Error(`${id}: stopped before the end of the measurement`);
  const seconds = (minutes - warmupMinutes) * 60;
  const produced = (end.produced - start.produced) / seconds;
  const delivered = (end.delivered - start.delivered) / seconds;
  check(produced >= rate * (1 - TOLERANCE), `${produced.toFixed(3)}/s made, ${rate}/s planned`);
  const { firstDelivery: a, lastDelivery: b } = result;
  if (!a || !b) {
    problems.push('no completed delivery at one or both measurement boundaries');
    return { problems, produced, delivered };
  }
  const elapsed = (b.tick - a.tick) / 60;
  const count = b.trips - a.trips;
  const received = (b.delivered - a.delivered) / elapsed;
  check(a.tick - warmupMinutes * 3600 <= boundaryTicks && (elapsed - seconds) * 60 <= boundaryTicks, 'late delivery at measurement boundary');
  check(count >= 2 && elapsed >= seconds, 'need at least two complete trips over the measurement interval');
  check(received >= rate * (1 - TOLERANCE), `${received.toFixed(3)}/s delivered over complete trips, ${rate}/s planned`);
  return { problems, produced, delivered, trips: { count, elapsed, received, made: (b.produced - a.produced) / elapsed, growth: b.buffered - a.buffered, first: a, last: b } };
}

/** Train changes on the module siding, s, ascending. */
export const trainChanges = (result: ModuleStandResult) => (Array.isArray(result.changes) ? result.changes : []).map((ticks) => ticks / 60).sort((a, b) => a - b);
