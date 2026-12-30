import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BlueprintCodec, analyseRailTraffic, assembleRailJunction, connectRailJunctions, isChainSignal,
  type RailJunctionDesign, type RailJunctionModule, type RailNetwork
} from '@fbs/engine';
import { runRailTrafficMany, type RailTrafficJob, type RailTrafficResult } from '../../ingame-verify/src/railTraffic.js';
import { BENCH_TRAIN } from './candidates.js';
import { BLOCK_MARGIN_TILES, catalog } from './evaluate.js';
import { RESULTS, fingerprint, problemsOf } from './stand.js';
import { standJob } from './standJob.js';
import { trainTiles, type TrainSpec } from './train.js';

/** A run with a verdict, as it lies in `results/`. */
export interface TrialRecord {
  readonly id: string;
  /** Trials of one group are judged together, see `judgeGroups`. */
  readonly design: string;
  readonly blueprint: string;
  readonly passed: boolean;
  readonly details: string;
  readonly minutes: number;
  readonly trainsPerMinute: number;
  readonly trips: number;
  readonly events: RailTrafficResult['events'];
}

export interface Trial {
  readonly design: string;
  readonly job: RailTrafficJob;
  readonly judge: (result: RailTrafficResult, job: RailTrafficJob) => { passed: boolean; details: string };
}

const percent = (value: number) => `${Math.round(100 * value)} %`;

/** Flow after a closure as a share of the flow before it. Both windows are ten minutes long. */
const recovery = ({ events }: Pick<TrialRecord, 'events'>): number | undefined => {
  const [event] = events;
  return event?.type === 'close-exit' && event.tpmBefore && event.tpmAfter ? event.tpmAfter / event.tpmBefore : undefined;
};

/** Flow that has to be back ten minutes after an exit opens. */
const RECOVERED = 0.95;
/**
 * Two ten-minute windows of an undisturbed run differ by 3.6 % (standard deviation), so one closure cannot decide about
 * 95 %. A single run must reach this much, the mean over the exits of a junction the full value.
 */
const RECOVERED_ONCE = 0.9;

/** Every exit in turn is closed for ten minutes under full load: nobody may stop inside, and the flow has to come back. */
export function closureTrials(design: RailJunctionDesign, train: TrainSpec = BENCH_TRAIN): Trial[] {
  const module = assembleRailJunction(catalog, design);
  return module.ports.filter(({ role }) => role === 'out').map(({ id: port }): Trial => ({
    design: design.id,
    job: standJob(`closure-${design.id}-${port}`, module, train, 0, {
      warmupMinutes: 2, minutes: 33, stopOnDeadlock: false, events: [{ type: 'close-exit', port, fromMinute: 14, toMinute: 24 }]
    }),
    judge: (result, job) => {
      const problems = problemsOf(result, undefined, job);
      const [event] = result.events;
      if (event?.type !== 'close-exit') return { passed: false, details: 'no closure report' };
      const first = event.firstDepartureAfterOpenTicks;
      const back = recovery(result) ?? 0;
      return {
        passed: !problems.length && event.insideStoppedMax === 0 && first !== null && first <= 3600 && back >= RECOVERED_ONCE,
        details: [
          `stopped inside ${event.insideStoppedMax} ticks`,
          `first train out ${first === null ? 'never' : `${(first / 60).toFixed(1)} s`} after opening`,
          `flow ${event.tpmBefore?.toFixed(1)} -> ${event.tpmAfter?.toFixed(1)} (${percent(back)})`, ...problems
        ].join(', ')
      };
    }
  }));
}

/** Verdict per design over all closures. */
export function judgeClosures(records: readonly TrialRecord[]): Array<{ design: string; passed: boolean; details: string }> {
  return [...new Set(records.map(({ design }) => design))].map((design) => {
    const own = records.filter((record) => record.design === design);
    const mean = own.reduce((sum, record) => sum + (recovery(record) ?? 0), 0) / own.length;
    return {
      design, passed: own.every(({ passed }) => passed) && mean >= RECOVERED,
      details: `${own.filter(({ passed }) => passed).length} of ${own.length} exits, flow back to ${percent(mean)}`
    };
  });
}

/** Every chain signal replaced by a rail signal: the typical mistake. */
export function breakSignals(module: RailJunctionModule): RailJunctionModule {
  return {
    ...module,
    blueprint: {
      ...module.blueprint, id: `${module.blueprint.id}-broken`,
      rails: module.blueprint.rails!.map((rail) => isChainSignal(rail, catalog) ? { ...rail, prototypeId: 'rail-signal' } : rail)
    }
  };
}

/**
 * Deliberately wrong signals under full load. Passes when the game agrees with the analysis: a deadlock where one is
 * possible, none where the analysis rules it out.
 */
export function controlTrial(design: RailJunctionDesign, train: TrainSpec = BENCH_TRAIN): Trial {
  const module = breakSignals(assembleRailJunction(catalog, design));
  const { deadlock } = analyseRailTraffic(module.blueprint.rails!, module.ports, trainTiles(train, catalog), catalog, { routes: module.routes });
  return {
    design: design.id,
    job: standJob(`control-${design.id}`, module, train, 0, { minutes: 30, warmupMinutes: 2 }),
    judge: (result) => ({
      passed: (result.deadlock !== null) === (deadlock !== undefined),
      details: `analysis: ${deadlock ? `${deadlock.trains} trains can block each other` : 'no deadlock possible'}; game: `
        + (result.deadlock ? `${result.deadlock.kind} after ${(result.deadlock.tick / 3600).toFixed(1)} min` : 'no deadlock')
    })
  };
}

/**
 * Stations vanish for two minutes, one exit after another, while trains are on the way and under full load. All exits
 * share one name, so the game sends trains elsewhere even when they are already inside. With `both` the exit loses its
 * last station: a train that has only this way left can do nothing but wait for it to come back.
 */
export function stationTrial(design: RailJunctionDesign, both: boolean, train: TrainSpec = BENCH_TRAIN): Trial {
  const module = assembleRailJunction(catalog, design);
  const exits = module.ports.filter(({ role }) => role === 'out').map(({ id }) => id);
  const minutes = 30;
  return {
    design: design.id,
    job: standJob(`stations-${design.id}-${both ? 'both' : 'near'}`, module, train, 0, {
      warmupMinutes: 2, minutes, stopNames: 'shared', events: Array.from({ length: 8 }, (_, index) => ({
        type: 'remove-stop' as const, port: exits[index % exits.length]!, fromMinute: 4 + 3 * index, toMinute: 6 + 3 * index, both
      }))
    }),
    judge: (result, job) => {
      const problems = problemsOf(result, undefined, job).filter((text) => !both || !text.includes('lost their path inside'));
      const removals = result.events.flatMap((event) => event.type === 'remove-stop' ? [event] : []);
      const inside = Math.max(0, ...removals.map(({ insideStoppedMax }) => insideStoppedMax));
      const total = (pick: (event: typeof removals[number]) => number | undefined) => removals.reduce((sum, event) => sum + (pick(event) ?? 0), 0);
      return {
        // Two minutes without a station plus the time to leave.
        passed: !problems.length && inside < (both ? 7200 + 1800 : 1800),
        details: [
          `${removals.length} removals, ${total(({ rerouted }) => rerouted)} trains rerouted, ${total(({ noPathTrains }) => noPathTrains)} without a path`,
          `longest stop inside ${(inside / 60).toFixed(1)} s`, `${result.tpm.toFixed(1)} trains/min`, ...problems
        ].join(', ')
      };
    }
  };
}

/** Four junctions in a square, `pitch` tiles apart, joined by double track. */
export function squareNetwork(design: RailJunctionDesign, pitch: number, train: TrainSpec): RailNetwork {
  const module = assembleRailJunction(catalog, design);
  const at = (id: string, x: number, y: number) => ({ id, module, tx: x * pitch, ty: y * pitch });
  return connectRailJunctions(catalog, [at('A', 0, 0), at('B', 1, 0), at('C', 0, 1), at('D', 1, 1)], {
    id: `net-${design.id}-${pitch}`, blockTiles: trainTiles(train, catalog) + BLOCK_MARGIN_TILES
  });
}

export function networkJob(network: RailNetwork, train: TrainSpec, extra: Partial<RailTrafficJob> & { readonly minutes: number }): RailTrafficJob {
  const ins = network.ports.filter(({ role }) => role === 'in');
  const outs = network.ports.filter(({ role }) => role === 'out');
  const arm = (id: string) => id.slice(0, id.lastIndexOf('-'));
  const { blueprint } = network;
  const routes = extra.routes
    ?? ins.flatMap((from) => outs.filter((to) => arm(to.id) !== arm(from.id)).map((to) => ({ from: from.id, to: to.id, weight: 1 })));
  return {
    id: blueprint.id, exportString: new BlueprintCodec().encode(blueprint, catalog), expectedCount: blueprint.rails!.length,
    width: blueprint.width, height: blueprint.height,
    // The stand wants a route for every entry that it feeds.
    ports: network.ports.filter(({ id, role }) => role === 'out' || routes.some(({ from }) => from === id))
      .map(({ id, role, x2, y2, dir16 }) => ({ id, role, x2, y2, dir16: dir16 as 0 | 4 | 8 | 12 })),
    train: { front: train.front, wagons: train.wagons, rear: train.rear }, fuel: train.fuel, fuelCount: 50, brakingBonus: 1,
    seed: 1, warmupMinutes: 2, stopOnDeadlock: true, waitingRails: network.links.flatMap(({ waiting }) => waiting), ...extra, routes
  };
}

/** Most trains that can never block each other in the network, or `undefined` when any number is safe. */
export function safeTrains(network: RailNetwork, train: TrainSpec): number | undefined {
  const { deadlock } = analyseRailTraffic(network.blueprint.rails!, network.ports, trainTiles(train, catalog), catalog);
  return deadlock && deadlock.trains - 1;
}

/**
 * The four routes that together fill the ring of a square network: each takes two of its links in the same direction.
 * The worst traffic for a deadlock.
 */
export const RING_ROUTES: RailTrafficJob['routes'] = ([
  ['A:W-in', 'D:S-out'], ['C:S-in', 'B:E-out'], ['D:E-in', 'A:N-out'], ['B:N-in', 'C:W-out']
] as const).map(([from, to]) => ({ from, to, weight: 1 }));

export interface NetworkTrialOptions {
  readonly pitch: number;
  readonly train: TrainSpec;
  readonly minutes: number;
  /** `safe`: as many trains as can never block each other. A number above that is expected to end in a deadlock. */
  readonly trains: number | 'safe';
  /** Only the routes that fill the ring. */
  readonly ring?: boolean;
  /** Stations vanish one after another while trains are on the way. */
  readonly removeStops?: boolean;
}

export function networkTrial(design: RailJunctionDesign, options: NetworkTrialOptions): Trial {
  const { pitch, train, minutes, trains, ring, removeStops } = options;
  const network = squareNetwork(design, pitch, train);
  const safe = safeTrains(network, train);
  const limit = trains === 'safe' ? safe : trains;
  const job = networkJob(network, train, {
    minutes, ...(limit !== undefined && { maxTrains: limit }), ...(ring && { routes: RING_ROUTES }),
    ...(removeStops && { stopNames: 'shared' as const, events: stationEvents(network, minutes) })
  });
  const overloaded = limit !== undefined && safe !== undefined && limit > safe;
  return {
    design: design.id,
    job: { ...job, id: `${job.id}-${train.front}-${train.wagons}-n${limit ?? 'any'}${ring ? '-ring' : ''}${removeStops ? '-stops' : ''}` },
    judge: (result) => {
      const problems = problemsOf(result, undefined, job);
      const inside = Math.max(0, ...result.events.map(({ insideStoppedMax }) => insideStoppedMax));
      return {
        // More trains than the limit must block each other sooner or later, otherwise the limit means nothing.
        passed: overloaded ? result.deadlock !== null : !problems.length && result.departed > 0 && inside < 7200,
        details: [
          `${limit ?? 'any number of'} trains (safe: ${safe ?? 'any'})`, `${result.tpm.toFixed(1)} trains/min`, `${result.totals.departed} trips`,
          ...(removeStops ? [`${result.events.length} stations removed, longest stop inside ${inside} ticks`] : []), ...problems
        ].join(', ')
      };
    }
  };
}

/** All exits share one station name, so the game sends trains on to another exit or to the second station of the same one. */
function stationEvents(network: RailNetwork, minutes: number, every = 5): NonNullable<RailTrafficJob['events']> {
  const outs = network.ports.filter(({ role }) => role === 'out');
  return Array.from({ length: Math.max(1, Math.floor((minutes - 5) / every)) }, (_, index) => ({
    type: 'remove-stop' as const, port: outs[(index * 3) % outs.length]!.id, fromMinute: 3 + index * every, toMinute: 5 + index * every
  }));
}

export async function runTrials(trials: readonly Trial[], games: number, onRecord?: (records: readonly TrialRecord[]) => void): Promise<TrialRecord[]> {
  const records: TrialRecord[] = [];
  await runRailTrafficMany(trials.map(({ job }) => job), {
    concurrency: games,
    onOutcome: (outcome, index) => {
      const { design, job, judge } = trials[index]!;
      const base = { id: job.id, design, blueprint: fingerprint(job.exportString) };
      records[index] = 'error' in outcome
        ? { ...base, passed: false, details: `run failed: ${outcome.error}`, minutes: 0, trainsPerMinute: 0, trips: 0, events: [] }
        : {
          ...base, ...judge(outcome.result, job), minutes: outcome.result.measuredTicks / 3600,
          trainsPerMinute: Number(outcome.result.tpm.toFixed(2)), trips: outcome.result.totals.departed, events: outcome.result.events
        };
      onRecord?.(records.filter(Boolean));
    }
  });
  return records;
}

export function saveTrials(name: string, records: readonly TrialRecord[]): void {
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(path.join(RESULTS, `${name}.json`), `[\n${records.map((record) => ` ${JSON.stringify(record)}`).join(',\n')}\n]\n`);
}

export function readTrials(name: string): TrialRecord[] {
  const file = path.join(RESULTS, `${name}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as TrialRecord[] : [];
}
