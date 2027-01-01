import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import type { BeltTier } from '@fbs/ir';
import { BlueprintCodec, encodeBlueprintJson, getEntityFootprint, parseSeedLine, type CityBlockNetworkRequest, type TrainPhysics, type buildCityBlockNetwork } from '@fbs/engine';
import { RESEARCH_PRESETS } from './job.js';
import { judgeMultiConsumer, longestIntervalTicks, verdictLines, type LoggedPlan, type MultiConsumerRecord } from './multiConsumerVerdict.js';
import { waitForFreeGame } from './spaceAgeStand.js';
import { TOOL_DIR, runStand } from './stand.js';

/**
 * Shared part of the city-block network stands (`cityBlockNetwork.ts`, `railBelts.ts`): the field, rolling stock
 * and schedules come from the same exported book.
 */
export const STACK_SIZES: Readonly<Record<string, number>> = Object.fromEntries(vanillaDataset.items.map(({ id, stackSize }) => [id, stackSize]));
const stock = (id: string) => {
  const { frictionForce, brakingForce, airResistance } = vanillaDataset.railway!.find((part) => part.id === id)!.rollingStock!;
  return { frictionForce, brakingForce, airResistance };
};
/** Factorio 2.1.25, coal and fully researched braking bonus, as on the train balance stand. */
export const PHYSICS: TrainPhysics = {
  locomotive: { ...stock('locomotive'), fuelSlots: 3 }, wagon: stock('cargo-wagon'), brakingBonus: 1,
  fuel: { itemId: 'coal', accelerationMultiplier: 1, topSpeedMultiplier: 1, stackSize: STACK_SIZES.coal! }
};
/**
 * Control request of `npm run verify:city-block-network`: 10 `electronic-circuit`/s on yellow belts from supplied
 * plates. The site builds the book of the same request (`tests/web/kinds-rail.test.ts` checks SHA-256), so the request
 * lives here, in a module without side effects: importing it does not start the game.
 */
export const CONTROL_PRODUCT = 'electronic-circuit';
export const CONTROL_RATE = 10;

export interface SiteWorkshop {
  readonly id: string; readonly itemId: string; readonly ratePerSecond: number; readonly inputs: readonly string[];
  /** How much the workshop gives out when its machines make more (`ratePerSecond`). */
  readonly deliver?: number;
}
/** Who feeds whom, by workshop numbers. */
export interface NetworkLink { readonly from: string; readonly to: string; readonly itemId: string; readonly ratePerSecond: number }
/** A network request with plan fields the engine may not know yet: `loggedPlan` checks that the book really honours them. */
export type LoggedNetworkRequest = Omit<CityBlockNetworkRequest, 'modules' | 'links'> & {
  readonly modules: ReadonlyArray<CityBlockNetworkRequest['modules'][number] & { readonly deliver?: number }>;
  readonly links?: readonly NetworkLink[];
};
/** Planner result (`planCityBlocks`) as JSON: workshops, links and what the player asked for. */
export interface PlannedNetwork {
  readonly name?: string;
  readonly targets?: ReadonlyArray<{ readonly itemId: string; readonly ratePerSecond: number }>;
  readonly modules: LoggedNetworkRequest['modules'];
  readonly links: readonly NetworkLink[];
  readonly issues?: ReadonlyArray<{ readonly code: string; readonly severity: string; readonly message: string }>;
}

/**
 * The network request as the site's `rail` kind builds it (`apps/web/src/kinds/rail/engine.ts`, `networkRequest`, preset
 * `rhd-100-1-1`): steel furnaces, assemblers 2, pitch 100, right-hand traffic. `tests/web/kinds-rail.test.ts` checks it.
 */
export function siteNetworkRequest(workshops: readonly SiteWorkshop[], beltTier: BeltTier, layout?: CityBlockNetworkRequest['layout']): CityBlockNetworkRequest {
  return {
    modules: workshops.map(({ id, itemId, ratePerSecond, inputs, deliver }) => ({
      id, ...(deliver !== undefined && { deliver }),
      intent: {
        targets: [{ itemId, ratePerSecond }],
        options: {
          gameVersion: 'vanilla-2.0', beltTier, furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book',
          suppliedItems: inputs.map((input) => ({ itemId: input }))
        }
      }
    })),
    cell: { drive: 'right', pitch: 100 }, physics: PHYSICS, stackSizes: STACK_SIZES, ...(layout && { layout })
  };
}

/** The network request from the planner result; cell, trains and stack sizes are the same as on the site. */
export function plannedNetworkRequest({ modules, links, issues, cell, dense }: PlannedNetwork & Pick<CityBlockNetworkRequest, 'dense'> & Partial<Pick<CityBlockNetworkRequest, 'cell'>>): LoggedNetworkRequest {
  const errors = (issues ?? []).filter(({ severity }) => severity === 'error');
  if (errors.length) throw new Error(`The planner refused: ${errors.map(({ code, message }) => `${code}: ${message}`).join('; ')}`);
  if (!modules.length) throw new Error('The plan has no workshops');
  return { ...siteNetworkRequest([], modules[0]!.intent.options.beltTier), modules, links, ...(cell && { cell }), ...(dense && { dense }) };
}

export const CONTROL_REQUEST: CityBlockNetworkRequest = siteNetworkRequest(
  [{ id: 'EC', itemId: CONTROL_PRODUCT, ratePerSecond: CONTROL_RATE, inputs: ['iron-plate', 'copper-plate'] }], 'yellow');
export const NETWORK_WARMUP = 30 * 3600;
export const NETWORK_DURATION = 60 * 3600;
/** At most ten minutes to finish unloading at each boundary. */
export const NETWORK_BOUNDARY = 10 * 3600;

export type CityBlockNetwork = Awaited<ReturnType<typeof buildCityBlockNetwork>>;

/** Trains from the book's pages: one page with one schedule per train. */
export function networkTrains({ bookString, placements, balance }: CityBlockNetwork) {
  const pages = new BlueprintCodec().decodeBook(bookString).blueprint_book.blueprints;
  if (!placements.length || placements.length !== balance.trains || pages.length !== placements.length + 1
    || new Set(placements.map(({ page }) => page)).size !== placements.length) throw new Error('Expected one placement per train page');
  return placements.map(({ page, station }) => {
    const train = pages[page]?.blueprint;
    const schedule = train?.schedules?.[0]?.schedule;
    if (!train || !schedule?.records.length || train.schedules?.length !== 1) throw new Error(`Missing train schedule on page ${page}`);
    return { page, station, records: schedule.records, expected: train.entities.length };
  });
}

interface Measurement { tick: number; trips: number; delivered: number; produced: number }
export interface NetworkStandResult {
  factorioVersion: string;
  built: number;
  first: Measurement;
  last: Measurement;
  visits: number[];
  refuels: number[];
  terminals: Record<string, { moved: number; visits: number; interval: number }>;
  /** Ticks of waiting before a signal on the main track after warm-up: total and longest for one train. */
  mainWait?: number;
  mainLongest?: number;
  /** Every stop of every train (from 1, in page order): arrival and departure ticks and waits at signals on the way. */
  visitLog?: Array<{ train: number; station: string; arrived: number; left: number; waitMain: number; waitSiding: number }>;
  /**
   * Most trains that headed for or stood at the stops of one workshop at once (`trains_count`, every tick), by workshop in
   * the order of `network.modules`, and ticks of `destination_full` per stop after warmup.
   */
  capPeaks?: number[];
  fullWait?: Record<string, number>;
  /** Part of `mainWait` while the train headed for a workshop stop: what a block may cause; the rest heads for terminals or fuel. */
  mainWaitBlock?: number;
}

/** Probe: a workshop sink (item or fluid) and planned rate; `hold` — ticks when nobody takes from it and it is full. */
export interface NetworkSink { station: string; item: string; rate: number; hold?: { from: number; to: number } }

/** Hostile mode: in these ticks the script keeps this unload stop's chests full, so inserters do not put into them. */
export interface WorkshopHold { station: string; item: string; from: number; to: number }

/** Probe (`multiConsumer.ts`): several sinks, the full train log and the end of the run at a given tick. */
export interface NetworkLogOptions {
  /** Ticks: warm-up and end of the run. */
  warmup: number;
  finish: number;
  /** How many ticks a train may arrive at no stop; after that a full field snapshot. */
  boundary?: number;
  sinks: readonly NetworkSink[];
  /** Cargo of a full wagon by page number. */
  capacity: Readonly<Record<number, number>>;
  hold?: WorkshopHold;
}

type Row = Record<string, number>;
export type VisitEnd = 'full' | 'empty' | 'time' | 'inactivity' | 'other';
export interface LoggedVisit {
  train: number; station: string; record: number; arrived: number; cargoIn: number; fuelIn: number;
  /** Condition met; until `left` the train still stands if there is no free destination stop. */
  released?: number; ended?: VisitEnd; cargoReleased?: number;
  /** Ticks before `released` without change of cargo or fuel (step `SAMPLE_TICKS`); older records do not have it. */
  still?: number;
  left?: number; cargoOut?: number; fuelOut?: number;
}
export interface LoggedWait {
  train: number; start: number; ticks: number; state: 'wait_signal' | 'destination_full'; place: 'main' | 'siding' | 'stop' | 'depot';
  x: number; y: number; at?: string; heading?: string; toBlock: boolean; open?: boolean;
  /** The rail under the train's end. `tailOnly`: only it is on the main line, the locomotive is over 6 tiles past. */
  tail?: { x: number; y: number }; tailOnly?: boolean;
  /** Last tick a stop opened by free room (`TrainFlow.waitsForRoom`) still could not take a full load. */
  noRoom?: number;
  /** First sample with room: one log step after `noRoom`, so the room appeared somewhere between them. */
  opened?: number;
  /** Last tick the train stood behind one that waited for room elsewhere in the same workshop. Judged as ordinary waiting. */
  behindRoom?: number;
  signal?: { name: string; x: number; y: number };
  /** The first train on the path ahead; without it the block is only reserved. */
  by?: { train: number; state: string; heading?: string; x: number; y: number };
  /** Waiting on the main line: all trains nearby, also those crossing the path; speed in tiles per second. */
  near?: Array<{ train: number; state: string; heading?: string; x: number; y: number; speed: number }>;
  limit?: number; count?: number; holders?: Array<{ train: number; state: string; at?: string; heading?: string }>;
  /** `destination_full`: tick and cargo at the start and after every change (step 30 ticks). */
  cargo?: Array<[number, number]>; cargoEnd?: number;
  /** Stock in the chests of the stop where the train stands, at the start and at the end. */
  store?: number; storeEnd?: number;
}
export interface NetworkLogResult {
  factorioVersion: string; built: number; tick: number; warmup: number; finish: number;
  /** Full snapshot if the field stalled. */
  stall?: { tick: number; reason: string; cycle?: number[]; dumpError?: string; trains?: Array<Record<string, unknown>>; stops?: Array<Record<string, unknown>> };
  refuels: number[];
  /** Least fuel of each train after warm-up, in items. */
  lowestFuel?: number[];
  sinks: Array<{ station: string; item: string; delivered: number; trips: number; deliveries: Array<[number, number]> }>;
  events: Array<[number, number, string, string, number, number, string, string, number, number]>;
  visits: LoggedVisit[];
  waits: LoggedWait[];
  minutes: Array<{ tick: number; blocks: Array<{ stock: Row; made: Row; empty: Row }>; terminals: Row }>;
  capPeaks: number[];
  /** Chests the script kept full: `lowest` — their smallest stock before a refill. */
  holds?: Array<{ station: string; item: string; chests: number; capacity: number; lowest: number }>;
}

/** The step at which `lua/cityBlockNetwork.lua` looks at cargo. */
const SAMPLE_TICKS = 30;

/**
 * The schedule condition that released the train. Cargo first: a full or empty train may also have reached the time
 * limit. Then the time limit, and only then `inactivity`, when cargo really did not change that long. Else `other`:
 * the game released it for an unknown reason.
 */
export function visitEnd(
  conditions: ReadonlyArray<{ type: string; ticks?: number }>, { arrived, released, cargoReleased: cargo, still }: Pick<LoggedVisit, 'arrived' | 'released' | 'cargoReleased' | 'still'>, capacity: number
): VisitEnd {
  const met: Record<string, (ticks: number) => boolean> = {
    full: () => cargo! >= capacity, empty: () => cargo === 0,
    time: (ticks) => released! - arrived >= ticks, inactivity: (ticks) => still !== undefined && still + SAMPLE_TICKS >= ticks
  };
  return (['full', 'empty', 'time', 'inactivity'] as const).find((type) => conditions.some((condition) => condition.type === type && met[type]!(condition.ticks ?? 0))) ?? 'other';
}

/**
 * Middle between the tracks of two roads, from which `lua/cityBlockNetwork.lua` measures the main track. A dense field
 * does not start on a whole cell, so this is the workshop's `origin`, not the middle of the cell's junction: measuring
 * from the latter counted siding queues on square dense fields as waiting on the main track.
 */
export function mainLineAxis({ modules }: Pick<CityBlockNetwork, 'modules'>): readonly [x: number, y: number] {
  const { tx, ty } = modules[0]!.module.origin;
  return [tx, ty];
}

/** Job for `lua/cityBlockNetwork.lua`; without `log` it is the same as without the probe. */
function networkJob(network: CityBlockNetwork, trains: ReturnType<typeof networkTrains>, product: string, log?: NetworkLogOptions) {
  const { bookString, blueprint, external } = network;
  const workshops = network.modules.map(({ module }) => module.stations.map(({ station }) => station));
  const { cell } = network.modules[0]!.module;
  const { pitch, height: rowPitch } = cell.options;
  const catalog = new VanillaCatalog();
  return {
    bookString, trains, external, product,
    warmup: log?.warmup ?? NETWORK_WARMUP, duration: NETWORK_DURATION, boundary: log?.boundary ?? NETWORK_BOUNDARY,
    width: blueprint.width, height: blueprint.height, expected: blueprint.entities.length + (blueprint.rails?.length ?? 0), tiles: blueprint.tiles?.length ?? 0,
    research: RESEARCH_PRESETS['engine-model'], fuel: PHYSICS.fuel.itemId, brakingBonus: PHYSICS.brakingBonus,
    pitch, rowPitch, axis: mainLineAxis(network), workshops,
    ...(log && {
      log: true, finish: log.finish, sinks: log.sinks,
      // Stops that open only for a full load: the train waits for room in the chests as long as needed.
      room: Object.fromEntries(network.balance.flows.filter(({ waitsForRoom }) => waitsForRoom).map(({ to: { station } }) => {
        const { buffer, perTrain, isFluid } = network.modules.flatMap(({ module }) => module.stations).find((stop) => stop.station === station)!;
        return [station, { buffer, most: buffer - perTrain, fluid: isFluid }];
      })),
      holds: log.hold ? [holdJob(network, log.hold)] : [],
      blocks: network.modules.map(({ id, module, column, row, turned }) => {
        const [left, top] = [module.origin.tx + column * pitch, module.origin.ty + row * rowPitch];
        // A dense field cell also holds another workshop and external stops' chests: a workshop owns only what is in its blueprint
// (entity centers).
        const own = turned === undefined ? undefined : Object.fromEntries(module.blueprint.entities.map((entity) => {
          const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
          return [`${(entity.tx + left + width / 2).toFixed(1)},${(entity.ty + top + height / 2).toFixed(1)}`, true];
        }));
        return { id, ...(own && { own }), items: module.stations.map(({ station, itemId }) => ({ station, item: itemId })), area: [left, top, left + module.blueprint.width, top + module.blueprint.height], circuit: module.layout.cap?.circuit ?? false, seeds: seedJobs(module.seeds) };
      })
    })
  };
}

/** Workshop seed: exactly what the book's description asks to put into machines by hand before start. */
function seedJobs(lines: readonly string[]) {
  return lines.flatMap((line) => {
    const seed = parseSeedLine(line);
    if (!seed || seed.late || seed.items.some(({ fuel }) => fuel)) throw new Error(`Cannot read the seed line: ${line}`);
    return seed.items.map(({ itemId, count }) => ({ machine: seed.machineId, recipe: seed.recipeId, item: itemId, count }));
  });
}

/** Workshop stop for hostile mode: the in-game chest capacity must match the capacity in the workshop's plan. */
function holdJob(network: CityBlockNetwork, hold: WorkshopHold) {
  const index = network.modules.findIndex(({ module }) => module.stations.some(({ station }) => station === hold.station));
  const stop = network.modules[index]?.module.stations.find(({ station }) => station === hold.station);
  if (!stop || stop.mode !== 'unload' || stop.isFluid || stop.itemId !== hold.item) throw new Error(`No unloading stop with chests to hold full: ${hold.station}`);
  return { ...hold, block: index + 1, capacity: stop.buffer };
}

/** Probe: the same run with a log; judged by `multiConsumerVerdict.ts`. */
export async function runLoggedNetwork(name: string, network: CityBlockNetwork, log: NetworkLogOptions, timeoutMs: number) {
  const trains = networkTrains(network);
  // Only the game mod `elevated-rails` places overpasses.
  const isElevated = network.blueprint.rails?.some(({ prototypeId }) => prototypeId === 'rail-ramp') ?? false;
  const { raw, outcome } = await runStand<NetworkLogResult>({
    ...(isElevated && { mods: ['base', 'elevated-rails'] }), name, lua: 'cityBlockNetwork.lua', job: networkJob(network, trains, log.sinks[0]!.item, log), maxTicks: log.finish + 600, timeoutMs
  });
  for (const visit of Array.isArray(raw.visits) ? raw.visits : []) {
    const { records, page } = trains[visit.train - 1]!;
    if (visit.released !== undefined) visit.ended = visitEnd(records[visit.record - 1]?.wait_conditions ?? [], visit, log.capacity[page]!);
  }
  return { raw, outcome };
}

const MINUTE = 3600;
export const LOG_DURATION = 120 * MINUTE;
export const LOG_SEQUENCES = 4;
/** Hostile mode starts half an hour after warm-up and leaves as much after itself. */
const HOLD_MARGIN = 30 * MINUTE;

/**
 * Warm-up, window and end in ticks. A sequence can start right after warm-up, so the end is one more sequence later.
 * `boundary` — how long a train may arrive nowhere: twice the longest planned gap between visits to a stop, because a
 * healthy train of a slow route stands longer than ten minutes too.
 */
export function logTimes({ sequenceTicks, flows }: Pick<LoggedPlan, 'sequenceTicks' | 'flows'>, { windowMinutes, warmupMinutes = 0, holdMinutes }: { windowMinutes?: number; warmupMinutes?: number; holdMinutes?: number } = {}) {
  const whole = (ticks: number) => MINUTE * Math.ceil(ticks / MINUTE);
  const warmup = whole(Math.max(NETWORK_WARMUP, warmupMinutes * MINUTE, 2 * sequenceTicks + 10 * MINUTE));
  const duration = whole(Math.max(windowMinutes === undefined ? LOG_DURATION : windowMinutes * MINUTE, LOG_SEQUENCES * sequenceTicks, holdMinutes === undefined ? 0 : holdMinutes * MINUTE + 2 * HOLD_MARGIN));
  return { warmup, duration, finish: whole(warmup + duration + 2 * sequenceTicks + 10 * MINUTE), boundary: Math.max(NETWORK_BOUNDARY, 2 * longestIntervalTicks(flows)) };
}

/**
 * The hash of a book as the journals of the measurements have it: with the names that pages had then, so that a book with another
 * name for the player stays the measured one.
 */
export function networkSha({ bookString, blueprint: { label: field } }: { readonly bookString: string; readonly blueprint: { readonly label: string } }): string {
  const { blueprint_book: book } = new BlueprintCodec().decodeBook(bookString);
  const blueprints = book.blueprints.map(({ index, blueprint: { item, label: _label, description, ...rest } }) => {
    const seeds = index ? description : description?.split('\n').filter((line) => line.startsWith('Workshop ')).join('\n') || undefined;
    return { index, blueprint: { item, label: index ? `${index}. Start at ${/^Place at (.+?)\. Add /.exec(description!)![1]}` : field, description: seeds, ...rest } };
  });
  return createHash('sha256').update(encodeBlueprintJson({ blueprint_book: { ...book, label: 'City block network', blueprints } })).digest('hex');
}

export interface LoggedRun {
  readonly id: string; readonly name: string; readonly mode: 'trace' | 'full';
  readonly network: CityBlockNetwork; readonly plan: LoggedPlan; readonly times: ReturnType<typeof logTimes>;
  /** Folder in `.work` and result file name without extension. */
  readonly dir: string; readonly file: string;
  readonly traceMinutes?: number;
  /** The external sink of this item stands full for this many minutes. */
  readonly holdSink?: { readonly itemId: string; readonly minutes: number };
  /** Chests of this item in the workshop itself stay full (hostile mode). */
  readonly holdWorkshop?: { readonly workshop: string; readonly itemId: string; readonly minutes: number };
  readonly timeoutMs: number;
}

/** One logged run: game, verdict, `<file>.json` and report lines to the console. */
export async function measureLoggedNetwork({ id, name, mode, network, plan, times, dir, file, traceMinutes = 25, holdSink, holdWorkshop, timeoutMs }: LoggedRun) {
  const { warmup, finish } = mode === 'full' ? times : { warmup: 0, finish: traceMinutes * MINUTE };
  const from = warmup + (mode === 'full' ? HOLD_MARGIN : 10 * MINUTE);
  const sinks = plan.sinks.map((sink) => ({ ...sink, ...(holdSink?.itemId === sink.item && { hold: { from, to: from + holdSink.minutes * MINUTE } }) }));
  const hold = holdWorkshop && {
    workshop: holdWorkshop.workshop, station: `Workshop ${holdWorkshop.workshop} ${holdWorkshop.itemId} unload`, item: holdWorkshop.itemId, from, to: from + holdWorkshop.minutes * MINUTE
  };
  await waitForFreeGame();
  console.log(`[${id}] ${mode}: ${finish / MINUTE} game minutes`);
  const { raw, outcome } = await runLoggedNetwork(path.join(dir, file), network, {
    warmup, finish, boundary: times.boundary, sinks: sinks.map(({ station, item, rate, hold: full }) => ({ station, item, rate, ...(full && { hold: full }) })),
    capacity: Object.fromEntries(plan.flows.flatMap(({ trains, cargo }) => trains.map((train) => [network.placements[train - 1]!.page, cargo!]))),
    ...(hold && { hold: { station: hold.station, item: hold.item, from: hold.from, to: hold.to } })
  }, timeoutMs);
  const record: MultiConsumerRecord = {
    id, name, mode, sha: networkSha(network), wallSec: Number((outcome.wallMs / 1000).toFixed(1)),
    plan: { flows: plan.flows, sinks, blocks: plan.blocks, durationTicks: times.duration, sequences: LOG_SEQUENCES, ...(hold && { hold }) }, log: raw
  };
  const verdict = judgeMultiConsumer(record);
  const out = path.join(TOOL_DIR, '.work', dir);
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, `${file}.json`), `${JSON.stringify({ ...record, verdict })}\n`);
  console.log(verdictLines(record).join('\n'));
  if (verdict.verdict !== 'FAIL') rmSync(path.join(out, file), { recursive: true, force: true });
  return { record, verdict };
}

/**
 * Runs the network book in the game (`lua/cityBlockNetwork.lua`) and counts output and delivery between completed trips.
 * The stand sets no train limits: the book carries them.
 */
export async function runNetworkStand(name: string, network: CityBlockNetwork, product: string, timeoutMs: number) {
  const trains = networkTrains(network);
  const { raw, outcome } = await runStand<NetworkStandResult>({
    name, lua: 'cityBlockNetwork.lua', job: networkJob(network, trains, product),
    maxTicks: NETWORK_WARMUP + NETWORK_DURATION + 2 * NETWORK_BOUNDARY + 600, timeoutMs
  });
  const { first, last } = raw;
  const seconds = (last.tick - first.tick) / 60;
  return {
    raw, outcome, trains, seconds, trips: last.trips - first.trips,
    delivered: (last.delivered - first.delivered) / seconds, made: (last.produced - first.produced) / seconds
  };
}

/** One-sided threshold of 2.5 %: output and delivery not below `rate × 0.975`, every train refuelled. */
export function networkProblems(rate: number, { raw, trains, seconds, trips, delivered, made }: Awaited<ReturnType<typeof runNetworkStand>>): string[] {
  const problems: string[] = [];
  if (raw.refuels.length !== trains.length || raw.refuels.some((count) => count < 1)) problems.push('Not every train refuelled at the depot');
  const threshold = rate * 0.975;
  if (!(trips >= 2 && seconds * 60 >= NETWORK_DURATION && delivered >= threshold && made >= threshold)) {
    problems.push(`Expected at least ${threshold}/s produced and delivered between completed trips`);
  }
  return problems;
}
