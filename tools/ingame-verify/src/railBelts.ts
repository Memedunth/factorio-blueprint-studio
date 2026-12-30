import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { VanillaCatalog } from '@fbs/data';
import { buildCityBlockNetwork, type StationModule } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import {
  NETWORK_WARMUP, PHYSICS, STACK_SIZES, networkProblems, runNetworkStand, siteNetworkRequest, type CityBlockNetwork
} from './cityBlockNetworkStand.js';
import { TOOL_DIR } from './stand.js';
import {
  SIZE, WARMUP_HOURS, WINDOW_MINUTES, buildDepots, buildModuleOnField, judgeModule, moduleJob, runModuleStand, sizeOf, stopLimit, trainChanges, type Depots,
  type ModuleCase, type ModuleStandResult
} from './stationModuleStand.js';

/**
 * `npm run verify:rail-belts` — station modules and city-block networks on red and blue belts in the game.
 * For each scenario the first rate from the list at which the module builds is taken; rates the generator does not allow
 * (`MODULE_SIDING_LOAD`, `MODULE_STATIONS`) are only printed. One game at a time; the full result is in
 * `tools/ingame-verify/.work/rail-belts/results.json`.
 *
 * Arguments: scenario names (default all but `CAUSE_CASES`), `--dry` — only build the blueprint and print size,
 * entities, siding load and trains, no game; `--out <name>` — file `results-<name>.json`. A run also fails when a train
 * after warm-up waited even a second on the main track on the way to a module or workshop stop; waits on the way to
 * stand depots, terminals and refuelling are recorded separately.
 */
interface RailModuleCase extends Omit<ModuleCase, 'rate'> {
  rates: readonly number[];
  /** Stand trains per item instead of `trainsFor`: a probe whether trains were lacking. */
  trains?: Readonly<Record<string, number>>;
  /** Blocked output of the product for a while (`moduleJob`). */
  block?: { readonly fromMinutes: number; readonly minutes: number };
}
interface NetworkCase {
  id: string; itemId: string; rates: readonly number[]; supplied: readonly string[]; beltTier: 'yellow' | 'red' | 'blue';
  /** The request as the site's `rail` kind builds it (`siteNetworkRequest`: assemblers 2), not as the stand modules (assemblers 3). */
  site?: boolean;
  /** Workshop name in the site's book; default `PL`. */
  workshop?: string;
  layout?: 'siding' | 'yard';
}

const options = (beltTier: 'yellow' | 'red' | 'blue'): ProductionIntent['options'] => ({
  gameVersion: 'vanilla-2.0', beltTier, furnaceTier: 'steel', assemblerTier: 3, outputMode: 'blueprint-book'
});
const EC = ['iron-plate', 'copper-plate'];
const PLASTIC = ['petroleum-gas', 'coal'];
const PU = ['electronic-circuit', 'advanced-circuit', 'sulfuric-acid'];
const MODULE_CASES: readonly RailModuleCase[] = [
  { id: 'ec-red', drive: 'right', itemId: 'electronic-circuit', rates: [15, 14, 13, 12.5, 12], supplied: EC, options: options('red') },
  { id: 'plastic-red', drive: 'right', itemId: 'plastic-bar', rates: [22, 21, 20], supplied: PLASTIC, options: options('red') },
  { id: 'pu-red', drive: 'left', itemId: 'processing-unit', rates: [1.4, 1.2, 1.0], supplied: PU, options: options('red') },
  { id: 'cable-blue', drive: 'right', itemId: 'copper-cable', rates: [31.5, 30, 28, 24], supplied: ['copper-plate'], options: options('blue') },
  { id: 'plastic-blue', drive: 'right', itemId: 'plastic-bar', rates: [22, 21, 20], supplied: PLASTIC, options: options('blue') },
  { id: 'pu-blue', drive: 'left', itemId: 'processing-unit', rates: [1.5, 1.4, 1.2], supplied: PU, options: options('blue') }
];
/** Rates beyond the module limit: the generator must reject them. */
const LIMIT_PROBES: readonly RailModuleCase[] = [
  { id: 'probe-ec-red-20', drive: 'right', itemId: 'electronic-circuit', rates: [20], supplied: EC, options: options('red') },
  { id: 'probe-plastic-red-22.3', drive: 'right', itemId: 'plastic-bar', rates: [22.3], supplied: PLASTIC, options: options('red') },
  // Just above the limit of the yard (2026-12-20): both layouts refuse, the largest accepted rate is the yard's.
  { id: 'probe-plastic-red-30.016', drive: 'right', itemId: 'plastic-bar', rates: [30.016], supplied: PLASTIC, options: options('red') },
  { id: 'probe-plastic-blue-30', drive: 'right', itemId: 'plastic-bar', rates: [30], supplied: PLASTIC, options: options('blue') },
  { id: 'probe-pu-blue-2', drive: 'left', itemId: 'processing-unit', rates: [2], supplied: PU, options: options('blue') },
  { id: 'probe-gear-blue-36', drive: 'right', itemId: 'iron-gear-wheel', rates: [36], supplied: ['iron-plate'], options: options('blue') },
  { id: 'probe-ac-blue-10', drive: 'right', itemId: 'advanced-circuit', rates: [10], supplied: ['electronic-circuit', 'copper-cable', 'plastic-bar'], options: options('blue') }
];
/**
 * Measurements of cause and limit: run in the game only when named explicitly. The same modules at one rate or with a
 * different number of stand trains.
 */
const CAUSE_CASES: readonly RailModuleCase[] = [
  // Coal / gas / plastic trains as before the fix (2/1/2) and with one more gas train (2/2/2).
  {
    id: 'plastic-red-trains-2-1-2', drive: 'right', itemId: 'plastic-bar', rates: [22], supplied: PLASTIC, options: options('red'),
    trains: { coal: 2, 'petroleum-gas': 1, 'plastic-bar': 2 }
  },
  {
    id: 'plastic-red-trains-2-2-2', drive: 'right', itemId: 'plastic-bar', rates: [22], supplied: PLASTIC, options: options('red'),
    trains: { coal: 2, 'petroleum-gas': 2, 'plastic-bar': 2 }
  },
  // The highest plastic rate a module with a stop stacker allows (above it `MODULE_STATIONS`, "at most 30/s" and
  // "at most 31.8/s": over 300 gas/s needs a second station). Before the stacker: 22.289/s on red (`MODULE_SIDING_LOAD`).
  { id: 'plastic-red-max', drive: 'right', itemId: 'plastic-bar', rates: [30], supplied: PLASTIC, options: options('red') },
  { id: 'plastic-blue-max', drive: 'right', itemId: 'plastic-bar', rates: [31.8], supplied: PLASTIC, options: options('blue') },
  // The highest electronic circuit rate on red: 12.5/s (above, the plant does not fit beside the stacker); before the stacker 12.519/s by `passLoad`.
  { id: 'ec-red-max', drive: 'right', itemId: 'electronic-circuit', rates: [12.5], supplied: EC, options: options('red') },
  // Left-hand EC 10/s module on yellow, as in `tests/invariants/railway-station-module.test.ts` ("draws the modules"):
  // the free space before the first station changed its blueprint.
  {
    id: 'ec-yellow-left', drive: 'left', itemId: 'electronic-circuit', rates: [10], supplied: EC,
    options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
  }
];
/**
 * Choice of the layout and the block cap (2026-12-20), in the game only when named. Every case gets the generator's own
 * layout: the siding with its block cap, or the yard where the siding refuses the plan. `block` blocks the output of the
 * product for 10 minutes after minute 40 and then releases it.
 */
const CHOICE_MODULE_CASES: readonly RailModuleCase[] = [
  { ...CAUSE_CASES.find(({ id }) => id === 'ec-yellow-left')!, id: 'ec-yellow-left-block', block: { fromMinutes: 40, minutes: 10 } },
  { ...CAUSE_CASES.find(({ id }) => id === 'plastic-red-max')!, id: 'plastic-red-max-block', block: { fromMinutes: 40, minutes: 10 } }
];
const NETWORK_CASES: readonly NetworkCase[] = [
  { id: 'network-ec-red', itemId: 'electronic-circuit', rates: [15, 14, 13, 12.5, 12], supplied: EC, beltTier: 'red' },
  { id: 'network-ec-blue', itemId: 'electronic-circuit', rates: [15, 14, 13, 12.5, 12], supplied: EC, beltTier: 'blue' },
  // The site's control book (EC 10/s, yellow): `tests/web/kinds-rail.test.ts` holds its SHA-256.
  { id: 'site-ec-yellow', itemId: 'electronic-circuit', rates: [10], supplied: EC, beltTier: 'yellow', site: true, workshop: 'EC' },
  // The product path of a module that underdelivered (`plastic-red` 22/s): a site book with one plastic workshop; the rule gives it a stacker.
  { id: 'site-plastic-red', itemId: 'plastic-bar', rates: [22, 15.75, 15.5, 15, 14, 12], supplied: PLASTIC, beltTier: 'red', site: true },
  { id: 'site-plastic-blue', itemId: 'plastic-bar', rates: [22, 15.75, 15.5, 15, 14, 12], supplied: PLASTIC, beltTier: 'blue', site: true }
];
const LIMIT_NETWORK_CASES: readonly NetworkCase[] = [
  // Highest plastic rate of a site book with a stop stacker (above 22.593/s — `TRAIN_PLACES_SHORT`: a second train per stop).
  { ...NETWORK_CASES.find(({ id }) => id === 'site-plastic-red')!, id: 'site-plastic-red-max', rates: [22.593] },
  { ...NETWORK_CASES.find(({ id }) => id === 'site-plastic-blue')!, id: 'site-plastic-blue-max', rates: [22.593] },
  // The highest rate the rounds of a single-track siding allow: a siding with the block's shared limit.
  { ...NETWORK_CASES.find(({ id }) => id === 'site-plastic-red')!, id: 'site-plastic-red-siding-max', rates: [15.746] },
  { ...NETWORK_CASES.find(({ id }) => id === 'site-plastic-blue')!, id: 'site-plastic-blue-siding-max', rates: [15.745] }
];
const HOURS = 1;
const TIMEOUT_MS = 900_000;

const catalog = new VanillaCatalog();
const codeOf = (error: unknown) => (error as { code?: string }).code ?? (error as { issues?: Array<{ code: string }> }).issues?.[0]?.code ?? 'ERROR';
const messageOf = (error: unknown) => (error as Error).message ?? String(error);

interface Attempt { rate: number; code?: string; error?: string }

async function firstModule(c: RailModuleCase) {
  const attempts: Attempt[] = [];
  for (const rate of c.rates) {
    try {
      const module = await buildModuleOnField(catalog, { ...c, rate }, STACK_SIZES);
      const depots = buildDepots(catalog, module.cell, module, 0, c.options.beltTier, c.trains, c.layout);
      attempts.push({ rate });
      return { attempts, chosen: { rate, module, depots } };
    } catch (error) {
      attempts.push({ rate, code: codeOf(error), error: messageOf(error) });
    }
  }
  return { attempts, chosen: undefined };
}

async function firstNetwork(c: NetworkCase) {
  const attempts: Attempt[] = [];
  for (const rate of c.rates) {
    try {
      const network = await buildCityBlockNetwork(catalog, c.site
        ? siteNetworkRequest([{ id: c.workshop ?? 'PL', itemId: c.itemId, ratePerSecond: rate, inputs: c.supplied }], c.beltTier, c.layout)
        : {
          modules: [{ id: c.id, intent: { targets: [{ itemId: c.itemId, ratePerSecond: rate }], options: { ...options(c.beltTier), suppliedItems: c.supplied.map((itemId) => ({ itemId })) } } }],
          cell: { drive: 'right', pitch: 100 }, physics: PHYSICS, stackSizes: STACK_SIZES, ...(c.layout && { layout: c.layout })
        });
      attempts.push({ rate });
      return { attempts, chosen: { rate, network } };
    } catch (error) {
      attempts.push({ rate, code: codeOf(error), error: messageOf(error) });
    }
  }
  return { attempts, chosen: undefined };
}

const attemptsText = (attempts: readonly Attempt[]) => attempts.map(({ rate, code }) => `${rate}:${code ?? 'OK'}`).join(', ');

/** What the module builds: what the stand compares with the entity count in the game. */
function moduleFacts(module: StationModule, depots: Depots) {
  return {
    layout: module.layout.layout, cap: module.layout.cap ?? null, width: module.blueprint.width, height: module.blueprint.height,
    // The field is the cell blueprint in each of SIZE × SIZE blocks, as `lua/stationModule.lua` counts.
    entities: { field: sizeOf(module.cell.blueprint) * SIZE * SIZE, module: sizeOf(module.blueprint), depots: sizeOf(depots.blueprint) },
    sidingLoadPct: Number((100 * module.siding.load).toFixed(1)), passLoadPct: Number((100 * module.siding.passLoad).toFixed(1)),
    safeTrains: module.siding.safeTrains, trains: depots.stations.length, trainsPerRoute: depots.trainsPerRoute,
    stations: module.stations.map(({ place, mode, itemId, ratePerSecond, maxRatePerSecond, standSeconds, stopSeconds, waitSeconds, trainsPerHour }) => ({
      place, mode, itemId, ratePerSecond, maxRatePerSecond: Number(maxRatePerSecond.toFixed(3)), standSeconds: Number(standSeconds.toFixed(1)),
      stopSeconds, waitSeconds: Number(waitSeconds.toFixed(1)), trainsPerHour: Number(trainsPerHour.toFixed(2))
    }))
  };
}

function networkFacts(network: CityBlockNetwork) {
  return {
    width: network.blueprint.width, height: network.blueprint.height, entities: sizeOf(network.blueprint),
    trains: network.balance.trains, pages: network.placements.length + 1,
    flows: network.balance.flows.map(({ id, trains, roundSeconds, ratePerSecond, cargoPerTrip }) => ({
      id, trains, roundSeconds: Number(roundSeconds.toFixed(1)), ratePerSecond, cargoPerTrip
    })),
    stations: network.modules.flatMap(({ module }) => module.stations.map(({ place, mode, itemId, stopSeconds, waitSeconds }) => ({ place, mode, itemId, stopSeconds, waitSeconds })))
  };
}

const seconds = (ticks: number) => Number((ticks / 60).toFixed(1));
const mean = (values: readonly number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/**
 * Trips by route within the measurement: stop at the module station, one train's cycle between two arrivals there, where
 * it waited on the way (`waitMain`, `waitSiding` — at a signal, `waitFull` — in the depot, station busy), station stock.
 */
function routeSeries(module: StationModule, result: ModuleStandResult) {
  const from = WARMUP_HOURS * 3600 * 60;
  const visits = result.visits ?? [];
  return module.stations.map((station, index) => {
    const own = visits.filter((visit) => visit.station === station.station && visit.arrived >= from);
    const cycles = [...new Set(own.map(({ train }) => train))].flatMap((train) => {
      const arrivals = visits.filter((visit) => visit.station === station.station && visit.train === train).map(({ arrived }) => arrived);
      return arrivals.slice(1).map((tick, i) => tick - arrivals[i]!).filter((_, i) => arrivals[i + 1]! >= from);
    });
    const levels = (result.levels ?? []).filter(({ tick }) => tick >= from).map(({ amounts }) => amounts[index]!);
    return {
      station: station.station, place: station.place, visits: own.length, trains: new Set(own.map(({ train }) => train)).size,
      meanStopSec: seconds(mean(own.map(({ arrived, left }) => left - arrived))), meanMovedPerVisit: Math.round(mean(own.map(({ moved }) => moved))),
      occupiedPct: Number((100 * own.reduce((sum, { arrived, left }) => sum + left - arrived, 0) / (HOURS * 3600 * 60)).toFixed(1)),
      meanCycleSec: seconds(mean(cycles)), longestCycleSec: seconds(Math.max(0, ...cycles)),
      meanWaitSec: { main: seconds(mean(own.map(({ waitMain }) => waitMain))), siding: seconds(mean(own.map(({ waitSiding }) => waitSiding))),
        full: seconds(mean(own.map(({ waitFull = 0 }) => waitFull))) },
      longestWaitMainSec: seconds(Math.max(0, ...own.map(({ waitMain }) => waitMain))),
      store: levels.length ? { min: Math.min(...levels), max: Math.max(...levels), emptyMinutes: levels.filter((amount) => amount <= 0).length } : null
    };
  });
}

async function measureModule(c: RailModuleCase, rate: number, module: StationModule, depots: Depots) {
  const base = { kind: 'station-module', id: c.id, beltTier: c.options.beltTier, drive: c.drive, itemId: c.itemId, rate };
  try {
    const { result, outcome, workDir } = await runModuleStand(c.id, `rail-belts/${c.id}`, moduleJob(catalog, c.itemId, module, depots, HOURS, c.block), TIMEOUT_MS);
    const judged = judgeModule(c.id, result, rate, HOURS, STACK_SIZES);
    const { produced, delivered, trips } = judged;
    // A blocked output makes less in the window by design: there the verdict is the output after the release (below).
    const problems = c.block ? judged.problems.filter((problem) => !/planned|trips|delivery/.test(problem)) : judged.problems;
    const measured = (result.visits ?? []).filter(({ arrived }) => arrived >= WARMUP_HOURS * 3600 * 60);
    // An accepted module does not hold trains on the main track: not a second of waiting in the measured hour while a train
    // goes to a module stop. Waiting on the way to a stand depot is the stand's business: only recorded.
    const mainWait = measured.reduce((sum, { waitMain }) => sum + waitMain, 0);
    const mainWaitBlock = measured.reduce((sum, { waitMainBlock = 0 }) => sum + waitMainBlock, 0);
    if (mainWaitBlock > 0) problems.push(`trains waited ${seconds(mainWaitBlock)} s on the main line on the way to the module in the measured hour`);
    // Output in every window of 10 minutes after warmup; with a blocked output, the last 30 minutes must reach the plan again.
    const windowRates = result.windows.slice(1).map((window, i) => Number(((window.produced - result.windows[i]!.produced) / (WINDOW_MINUTES * 60)).toFixed(3)));
    let afterRelease: number | null = null;
    if (c.block) {
      const [from, to] = [result.windows.length - 4, result.windows.length - 1];
      afterRelease = Number(((result.windows[to]!.produced - result.windows[from]!.produced) / (3 * WINDOW_MINUTES * 60)).toFixed(3));
      if (afterRelease < rate * 0.975) problems.push(`${afterRelease}/s made in the last 30 minutes after the release, ${rate}/s planned`);
    }
    if (!problems.length) rmSync(workDir, { recursive: true, force: true });
    const changes = trainChanges(result);
    return {
      ...base, factorioVersion: result.factorioVersion, pass: !problems.length, problems, wallSec: Number((outcome.wallMs / 1000).toFixed(1)),
      built: { field: result.field, module: result.module, depots: result.depots }, ...moduleFacts(module, depots),
      madePerSecWindow: Number(produced.toFixed(3)), deliveredPerSecWindow: Number(delivered.toFixed(3)),
      trips: trips?.count ?? 0, elapsedSec: trips?.elapsed ?? 0,
      madePerSecTrips: trips && Number(trips.made.toFixed(3)), deliveredPerSecTrips: trips && Number(trips.received.toFixed(3)),
      deltaMadePct: trips && Number((100 * (trips.made - rate) / rate).toFixed(2)),
      deltaDeliveredPct: trips && Number((100 * (trips.received - rate) / rate).toFixed(2)), chestGrowth: trips?.growth ?? 0,
      longestOnMainSec: Number((result.longestOnMain.ticks / 60).toFixed(1)), longestOnSidingSec: Number((result.longestOnSiding.ticks / 60).toFixed(1)),
      mainWaitSecWindow: seconds(mainWait), mainWaitBlockSecWindow: seconds(mainWaitBlock), mainWaitStandSecWindow: seconds(mainWait - mainWaitBlock),
      layout: module.layout, block: c.block ?? null, windowRates, afterRelease, capPeak: result.capPeak ?? null, unbuilt: result.unbuilt ?? [], mainSamples: (result as { mainSamples?: unknown }).mainSamples ?? [],
      // Where trains waited instead of the siding: `destination_full` (in the depot), s per measured hour.
      fullWaitSecWindow: seconds((result.visits ?? []).filter(({ arrived }) => arrived >= WARMUP_HOURS * 3600 * 60).reduce((sum, { waitFull = 0 }) => sum + waitFull, 0)),
      noPath: result.noPath,
      changesMedianSec: changes.length ? Number(changes[changes.length >> 1]!.toFixed(1)) : null,
      changesRangeSec: changes.length ? [Number(changes[0]!.toFixed(1)), Number(changes.at(-1)!.toFixed(1))] : null,
      stationStops: module.stations.map((s) => {
        const st = result.stations[s.station]!;
        return {
          station: s.station, visits: st.visits, perTrain: Math.round(st.moved / Math.max(st.visits, 1)),
          meanStopSec: Number((st.dwell / Math.max(st.visits, 1) / 60).toFixed(1)), longestStopSec: Number((st.longest / 60).toFixed(1)),
          planStopSec: Number(s.standSeconds.toFixed(1)), stopLimitSec: stopLimit(s), chestSpread: st.spread ?? null
        };
      }),
      routes: routeSeries(module, result), visits: result.visits, levels: result.levels
    };
  } catch (error) {
    return { ...base, pass: false, problems: [messageOf(error)] };
  }
}

async function measureNetwork(c: NetworkCase, rate: number, network: CityBlockNetwork) {
  const base = { kind: 'city-block-network', id: c.id, beltTier: c.beltTier, itemId: c.itemId, rate };
  const work = path.join('rail-belts', c.id);
  try {
    const stand = await runNetworkStand(work, network, c.itemId, TIMEOUT_MS);
    const { raw, outcome, seconds: elapsedSec, trips, delivered, made } = stand;
    const problems = networkProblems(rate, stand);
    // A wait on the main line on the way to a workshop is what a block may cause and fails the run; waits on the way to a
    // terminal or the fuel depot (crossing traffic at a junction) are recorded beside it (`mainWaitOtherSec`).
    if ((raw.mainWaitBlock ?? 0) > 0) problems.push(`trains waited ${seconds(raw.mainWaitBlock!)} s on the main line on the way to a workshop after warmup`);
    if (!problems.length) rmSync(path.join(TOOL_DIR, '.work', work), { recursive: true, force: true });
    return {
      ...base, factorioVersion: raw.factorioVersion, pass: !problems.length, problems, wallSec: Number((outcome.wallMs / 1000).toFixed(1)),
      built: raw.built, ...networkFacts(network), visits: raw.visits, refuels: raw.refuels, trips, elapsedSec,
      mainWaitSec: seconds(raw.mainWait ?? 0), longestMainWaitSec: seconds(raw.mainLongest ?? 0), mainWaitBlockSec: seconds(raw.mainWaitBlock ?? 0), mainWaitOtherSec: seconds((raw.mainWait ?? 0) - (raw.mainWaitBlock ?? 0)),
      layouts: network.modules.map(({ id, module }) => ({ id, ...module.layout })), capPeaks: raw.capPeaks ?? null,
      mainSamples: (raw as { mainSamples?: unknown }).mainSamples ?? [],
      fullWaitSec: Object.fromEntries(Object.entries(raw.fullWait ?? {}).map(([name, ticks]) => [name, seconds(ticks)])),
      madePerSec: Number(made.toFixed(3)), deliveredPerSec: Number(delivered.toFixed(3)),
      deltaMadePct: Number((100 * (made - rate) / rate).toFixed(2)), deltaDeliveredPct: Number((100 * (delivered - rate) / rate).toFixed(2)),
      // Each train's cycle between two arrivals at its first stop and waits on the way, after warm-up.
      trainCycles: network.placements.map(({ station }, index) => {
        const own = (raw.visitLog ?? []).filter(({ train, arrived }) => train === index + 1 && arrived >= NETWORK_WARMUP);
        const at = own.filter((visit) => visit.station === station).map(({ arrived }) => arrived);
        const cycles = at.slice(1).map((tick, i) => tick - at[i]!);
        const stops = [...new Set(own.map((visit) => visit.station))].map((name) => {
          const here = own.filter((visit) => visit.station === name);
          return { station: name, visits: here.length, meanStopSec: seconds(mean(here.map(({ arrived, left }) => left - arrived))),
            meanWaitBeforeSec: { main: seconds(mean(here.map(({ waitMain }) => waitMain))), other: seconds(mean(here.map(({ waitSiding }) => waitSiding))) } };
        });
        return { start: station, meanCycleSec: seconds(mean(cycles)), stops };
      }),
      visitLog: raw.visitLog,
      terminals: Object.fromEntries([...new Set(network.external.map(({ station }) => station))].map((station) => {
        const { moved, visits, interval } = raw.terminals[station]!;
        return [station, { moved, ratePerSec: Number((moved / elapsedSec).toFixed(3)), visits, meanIntervalSec: visits > 1 ? Number((interval / 60 / (visits - 1)).toFixed(1)) : null }];
      }))
    };
  } catch (error) {
    return { ...base, pass: false, problems: [messageOf(error)] };
  }
}

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const outAt = args.indexOf('--out');
// `--out <name>`: result in `results-<name>.json`, so runs of different scenarios do not overwrite each other.
const outName = outAt < 0 ? 'results' : `results-${args.splice(outAt, 2)[1]}`;
const names = args.filter((arg) => !arg.startsWith('--'));
const all = [...MODULE_CASES, ...LIMIT_PROBES, ...NETWORK_CASES, ...CAUSE_CASES, ...CHOICE_MODULE_CASES, ...LIMIT_NETWORK_CASES].map(({ id }) => id);
const unknown = names.filter((name) => !all.includes(name));
if (unknown.length) throw new Error(`Unknown scenario ${unknown.join(', ')}; available: ${all.join(', ')}`);
const wanted = <T extends { id: string }>(cases: readonly T[]) => cases.filter(({ id }) => !names.length || names.includes(id));

const tasks: Array<() => Promise<Record<string, unknown>>> = [];
const builds: Record<string, unknown>[] = [];
for (const c of [...wanted(MODULE_CASES), ...[...CAUSE_CASES, ...CHOICE_MODULE_CASES].filter(({ id }) => names.includes(id))]) {
  const { attempts, chosen } = await firstModule(c);
  console.log(`[module] ${c.id} (${c.options.beltTier}, ${c.drive}): ${attemptsText(attempts)}`);
  if (!chosen) {
    console.log(`  no rate builds: ${attempts.map(({ rate, error }) => `${rate}: ${error}`).join(' | ')}`);
    builds.push({ id: c.id, attempts });
    continue;
  }
  const facts = moduleFacts(chosen.module, chosen.depots);
  console.log(`  ${chosen.rate}/s: module ${facts.width}x${facts.height}, entities field ${facts.entities.field} / module ${facts.entities.module} / depots ${facts.entities.depots}, `
    + `siding load ${facts.sidingLoadPct} % (passing ${facts.passLoadPct} %), safe trains ${facts.safeTrains}, trains ${facts.trains} (${facts.trainsPerRoute.join('/')})`);
  builds.push({ id: c.id, attempts, rate: chosen.rate, ...facts });
  tasks.push(() => measureModule(c, chosen.rate, chosen.module, chosen.depots));
}
for (const c of wanted(LIMIT_PROBES)) {
  const { attempts, chosen } = await firstModule(c);
  console.log(`[probe] ${c.id}: ${attempts.map(({ rate, code, error }) => `${rate}:${code ?? 'OK'}${error ? ` (${error})` : ''}`).join('; ')}`);
  builds.push({ id: c.id, attempts, ...(chosen && { rate: chosen.rate, ...moduleFacts(chosen.module, chosen.depots) }) });
}
for (const c of [...wanted(NETWORK_CASES), ...LIMIT_NETWORK_CASES.filter(({ id }) => names.includes(id))]) {
  const { attempts, chosen } = await firstNetwork(c);
  console.log(`[network] ${c.id} (${c.beltTier}): ${attemptsText(attempts)}`);
  if (!chosen) {
    console.log(`  no rate builds: ${attempts.map(({ rate, error }) => `${rate}: ${error}`).join(' | ')}`);
    builds.push({ id: c.id, attempts });
    continue;
  }
  const facts = networkFacts(chosen.network);
  console.log(`  ${chosen.rate}/s: field ${facts.width}x${facts.height}, ${facts.entities} entities, trains ${facts.trains}, pages ${facts.pages}`);
  builds.push({ id: c.id, attempts, rate: chosen.rate, ...facts });
  tasks.push(() => measureNetwork(c, chosen.rate, chosen.network));
}

const outDir = path.join(TOOL_DIR, '.work', 'rail-belts');
mkdirSync(outDir, { recursive: true });
if (dry) {
  writeFileSync(path.join(outDir, 'builds.json'), `${JSON.stringify(builds, null, 2)}\n`);
} else {
  console.log(`\nRunning ${tasks.length} Factorio scenarios, one at a time`);
  const results: Record<string, unknown>[] = [];
  const queue = [...tasks];
  // One game at a time (2026-12-20): another session runs the game on the same machine.
  await Promise.all([0].map(async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const r = await next();
      results.push(r);
      const delivered = r.kind === 'station-module' ? r.deliveredPerSecTrips : r.deliveredPerSec;
      console.log(`  [${String(r.id)}] ${r.pass ? 'PASS' : `FAIL (${(r.problems as string[]).join('; ')})`} | delivered ${String(delivered ?? '?')} of ${String(r.rate)}/s, `
        + `${String(r.deltaDeliveredPct ?? '?')} %, ${String(r.trips ?? 0)} trips`);
    }
  }));
  results.sort((a, b) => all.indexOf(String(a.id)) - all.indexOf(String(b.id)));
  writeFileSync(path.join(outDir, `${outName}.json`), `${JSON.stringify({ builds, results }, null, 2)}\n`);
  const failed = results.filter(({ pass }) => !pass).length;
  console.log(`${results.length - failed}/${results.length} passed`);
  if (failed) process.exitCode = 1;
}
