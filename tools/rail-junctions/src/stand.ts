import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleRailJunction, type RailJunctionDesign } from '@fbs/engine';
import { runRailTrafficMany, type RailTrafficJob, type RailTrafficResult } from '../../ingame-verify/src/railTraffic.js';
import { WORK, type Candidate } from './candidates.js';
import { catalog } from './evaluate.js';
import { setsOf } from './search.js';
import { blockMismatches, standJob } from './standJob.js';
import { trainName, type TrainSpec } from './train.js';

export const RESULTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'results');

/** What the library and the reports keep of a game run. */
export interface StandRecord {
  readonly id: string;
  readonly design: string;
  /** Fingerprint of the blueprint, so that a result never passes for another design of the same name. */
  readonly blueprint: string;
  readonly factorioVersion: string;
  readonly train: string;
  readonly fuel: string;
  readonly set: number;
  readonly seed: number;
  readonly minutes: number;
  readonly trainsPerMinute: number;
  /** Share of the samples in which trains pressed on every entry. Below 0.95 the supply limits the number. */
  readonly pressure: number;
  readonly routes: ReadonlyArray<{ readonly from: string; readonly to: string; readonly trainsPerMinute: number; readonly transitSeconds: number; readonly maxWaitSeconds: number }>;
  readonly entries: ReadonlyArray<{ readonly port: string; readonly trainsPerMinute: number; readonly meanQueue: number; readonly maxQueue: number; readonly maxHeadWaitSeconds: number }>;
  readonly closures: RailTrafficResult['events'];
  readonly problems: readonly string[];
}

/** 32-bit FNV-1a of a text, enough to tell designs apart. */
export function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at++) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Longest time that a train may wait at the head of an entry under full load. */
const MAX_HEAD_WAIT_SECONDS = 300;

/** Everything that makes a run a failure. An empty list is a pass. */
export function problemsOf(result: RailTrafficResult, blocksWrong: number | undefined, job: RailTrafficJob): string[] {
  const list: string[] = [];
  const { import: imported, collisions } = result;
  if (imported.failed || imported.built !== imported.expected) list.push(`import ${imported.built}/${imported.expected}`);
  if (imported.unattachedSignals) list.push(`${imported.unattachedSignals} signals without a rail`);
  if (blocksWrong) list.push(`${blocksWrong} rails in other blocks than in the game`);
  if (result.deadlock) list.push(`deadlock ${result.deadlock.kind} at minute ${(result.deadlock.tick / 3600).toFixed(1)}`);
  if (result.blockedDuringClosure) list.push('junction blocked while an exit was closed');
  if (collisions.destroyedStock || collisions.brokenTrains) list.push(`${collisions.destroyedStock} destroyed, ${collisions.brokenTrains} broken trains`);
  if (result.pathLostInside) list.push(`${result.pathLostInside} trains lost their path inside`);
  const closes = job.events?.some(({ type }) => type === 'close-exit') ?? false;
  const vanishes = job.events?.some(({ type }) => type === 'remove-stop') ?? false;
  if (result.noPathTrains && !vanishes) list.push(`${result.noPathTrains} trains without a path`);
  if (result.totals.earlyRemovals) list.push(`${result.totals.earlyRemovals} trains removed too early`);
  // Where every route should have seen dozens of trains, a silent one is blocked, however well the others run.
  const total = result.perRoute.reduce((sum, { departed }) => sum + departed, 0);
  if (job.stopNames !== 'shared' && total >= 40 * result.perRoute.length) {
    for (const { from, to, departed } of result.perRoute) if (!departed) list.push(`no train went ${from} -> ${to}`);
  }
  for (const { port, departed, maxHeadWaitTicks } of result.perEntry) {
    if (!departed) list.push(`no train from ${port} got through`);
    else if (!closes && maxHeadWaitTicks > 60 * MAX_HEAD_WAIT_SECONDS) list.push(`a train waited ${Math.round(maxHeadWaitTicks / 60)} s at ${port}`);
  }
  for (const warning of result.warnings) list.push(`warning: ${warning}`);
  return list;
}

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

export function toRecord(design: string, job: RailTrafficJob, set: number, result: RailTrafficResult, blocksWrong?: number): StandRecord {
  return {
    id: job.id, design, blueprint: fingerprint(job.exportString), factorioVersion: result.factorioVersion, train: trainName({ ...job.train, fuel: job.fuel }), fuel: job.fuel,
    set: set + 1, seed: job.seed, minutes: job.minutes, trainsPerMinute: round(result.tpm), pressure: round(result.approaching),
    routes: result.perRoute.map((route) => ({
      from: route.from, to: route.to, trainsPerMinute: round(route.tpm), transitSeconds: round(route.meanTransitTicks / 60, 1),
      maxWaitSeconds: round(route.maxEntryWaitTicks / 60, 1)
    })),
    entries: result.perEntry.map((entry) => ({
      port: entry.port, trainsPerMinute: round(entry.departed / job.minutes), meanQueue: round(entry.meanQueue, 1), maxQueue: entry.maxQueue,
      maxHeadWaitSeconds: round(entry.maxHeadWaitTicks / 60, 1)
    })),
    closures: result.events, problems: problemsOf(result, blocksWrong, job)
  };
}

export function readCandidates(name: string): Candidate[] {
  return JSON.parse(readFileSync(path.join(WORK, 'candidates', `${name}.json`), 'utf8')) as Candidate[];
}

/** The designs that go through the long runs and into the library. */
export function readDesigns(): RailJunctionDesign[] {
  return JSON.parse(readFileSync(path.join(RESULTS, 'designs.json'), 'utf8')) as RailJunctionDesign[];
}

export interface StandRequest {
  readonly designs: readonly RailJunctionDesign[];
  readonly trains: readonly TrainSpec[];
  readonly sets?: readonly number[];
  readonly seeds: readonly number[];
  readonly minutes: number;
  readonly concurrency: number;
  readonly extra?: (design: RailJunctionDesign) => Partial<RailTrafficJob>;
  /** Gets everything finished so far after every run. */
  readonly onRecord?: (records: readonly StandRecord[]) => void;
}

function failedRecord(design: string, job: RailTrafficJob, set: number, error: string): StandRecord {
  return {
    id: job.id, design, blueprint: fingerprint(job.exportString), factorioVersion: '', train: trainName({ ...job.train, fuel: job.fuel }),
    fuel: job.fuel, set: set + 1, seed: job.seed, minutes: 0, trainsPerMinute: 0, pressure: 0, routes: [], entries: [], closures: [],
    problems: [`run failed: ${error}`]
  };
}

export async function runStand(request: StandRequest): Promise<StandRecord[]> {
  const runs = request.designs.flatMap((design) => {
    const module = assembleRailJunction(catalog, design);
    return request.trains.flatMap((train) => setsOf(design.kind).filter((set) => !request.sets || request.sets.includes(set)).flatMap((set) =>
      request.seeds.map((seed) => ({
        design, module, set,
        job: standJob(`${design.id}-${trainName(train)}-${train.fuel}-s${set + 1}-r${seed}-${request.minutes}m`, module, train, set, {
          minutes: request.minutes, seed, dumpBlocks: true, ...request.extra?.(design)
        })
      }))));
  });
  const records: StandRecord[] = [];
  // A long campaign keeps what it has: a finished run is reported at once, and a failed one becomes a failed record.
  await runRailTrafficMany(runs.map(({ job }) => job), {
    concurrency: request.concurrency,
    onOutcome: (outcome, index) => {
      const { design, module, set, job } = runs[index]!;
      records[index] = 'error' in outcome
        ? failedRecord(design.id, job, set, outcome.error)
        : toRecord(design.id, job, set, outcome.result, blockMismatches(module, outcome.result));
      request.onRecord?.(records.filter(Boolean));
    }
  });
  return records;
}

export function saveRecords(name: string, records: readonly StandRecord[]): void {
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(path.join(RESULTS, `${name}.json`), `[\n${records.map((record) => ` ${JSON.stringify(record)}`).join(',\n')}\n]\n`);
}
