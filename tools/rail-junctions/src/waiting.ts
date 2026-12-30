import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BlueprintCodec, RailSignallingRule, buildRailDepot, buildRailPassingTrack, buildRailStacker, createRailwayValidation, rotateRailWaitingModule,
  type RailDriveSide, type RailWaitingModule
} from '@fbs/engine';
import { runRailTrafficMany, type RailTrafficJob, type RailTrafficResult } from '../../ingame-verify/src/railTraffic.js';
import { catalog } from './evaluate.js';
import { blockMismatches } from './standJob.js';
import { RESULTS, fingerprint, problemsOf } from './stand.js';
import { trainName, trainTiles, type TrainSpec } from './train.js';

export type WaitingKind = 'stacker' | 'depot' | 'passing';

/** A run of a waiting place with a verdict, as it lies in `results/waiting.json`. */
export interface WaitingRecord {
  readonly id: string;
  readonly kind: WaitingKind;
  readonly blueprint: string;
  readonly factorioVersion: string;
  readonly train: string;
  readonly fuel: string;
  readonly rotation: number;
  readonly width: number;
  readonly height: number;
  /** Tiles of the blueprint per waiting train. */
  readonly areaPerTrain: number;
  readonly minutes: number;
  readonly trainsPerMinute: number;
  readonly passed: boolean;
  readonly details: string;
}

export interface WaitingTrial {
  readonly kind: WaitingKind;
  readonly module: RailWaitingModule;
  readonly train: TrainSpec;
  readonly rotation: 0 | 1 | 2 | 3;
  readonly job: RailTrafficJob;
}

const DEPOT = 'FBS Depot';
const SIDING = 'FBS Siding';
const CLOSED_FROM = 14;
const CLOSED_TO = 24;
/** A stop for a moment, shorter than this, is a train that brakes and starts again. */
const SHORT_STOP_TICKS = 60;

/** Builds the module, checks it and prepares the run. Every variant gets another rotation, so all four go through the game. */
export function waitingTrial(
  kind: WaitingKind, tracks: number, drive: RailDriveSide, train: TrainSpec, rotation: 0 | 1 | 2 | 3
): WaitingTrial {
  const tiles = trainTiles(train, catalog);
  const built = kind === 'stacker' ? buildRailStacker(catalog, { tracks, trainTiles: tiles, drive })
    : kind === 'depot' ? buildRailDepot(catalog, { tracks, trainTiles: tiles, drive, station: DEPOT })
      : buildRailPassingTrack(catalog, { trainTiles: tiles, drive, station: SIDING });
  const module = rotateRailWaitingModule(built, catalog, rotation);
  const { blueprint, ports, routes, waiting } = module;
  const errors = [
    ...createRailwayValidation().run(blueprint, catalog), ...new RailSignallingRule({ ports, routes, trainTiles: tiles }).validate(blueprint, catalog)
  ].filter(({ severity }) => severity === 'error');
  if (errors.length) throw new Error(`${blueprint.label}: ${errors.map(({ code, message }) => `${code} ${message}`).join('; ')}`);
  const way = { from: 'entry', to: 'exit' };
  return {
    kind, module, train, rotation,
    job: {
      id: `${kind}-${drive}-${tracks}-${trainName(train)}`, exportString: new BlueprintCodec().encode(blueprint, catalog),
      expectedCount: blueprint.rails!.length + blueprint.entities.length, width: blueprint.width, height: blueprint.height,
      ports: ports.map(({ id, role, x2, y2, dir16 }) => ({ id, role, x2, y2, dir16: dir16 as 0 | 4 | 8 | 12 })),
      routes: kind === 'stacker' ? [{ ...way, weight: 1 }]
        : kind === 'depot' ? [{ ...way, weight: 1, via: { station: DEPOT, ticks: 1800 } }]
          : [{ ...way, weight: 1, via: { station: SIDING, ticks: 3600 } }, { ...way, weight: 9 }],
      train: { front: train.front, wagons: train.wagons, rear: train.rear }, fuel: train.fuel, fuelCount: 50, brakingBonus: 1, seed: 1,
      warmupMinutes: 2, dumpBlocks: true, waitingRails: waiting.map(({ x2, y2 }) => ({ x2, y2 })),
      ...(kind === 'stacker'
        ? { minutes: 33, events: [{ type: 'close-exit' as const, port: 'exit', fromMinute: CLOSED_FROM, toMinute: CLOSED_TO }] }
        : { minutes: 20 })
    }
  };
}

export function judgeWaiting({ kind, module, job }: WaitingTrial, result: RailTrafficResult): { passed: boolean; details: string } {
  const problems = problemsOf(result, blockMismatches(module, result), job);
  const facts: string[] = [];
  const tracks = module.waiting.length;
  if (result.longestStop.across > SHORT_STOP_TICKS) problems.push(`a train stood ${result.longestStop.across} ticks across the fork or the merge`);
  if (kind === 'stacker') {
    const [event] = result.events;
    if (event?.type !== 'close-exit') return { passed: false, details: 'no closure report' };
    facts.push(`${event.waitingTrains} of ${tracks} trains wait while the exit is closed`);
    if (event.waitingTrains !== tracks || event.waitingBlocks !== tracks) problems.push(`${event.waitingTrains} trains in ${event.waitingBlocks} blocks`);
    if (event.waitingClearedTicks === null) problems.push('the waiting trains did not all leave');
    else facts.push(`all of them out ${(event.waitingClearedTicks / 60).toFixed(0)} s after opening`);
    facts.push(`flow ${event.tpmBefore?.toFixed(1)} -> ${event.tpmAfter?.toFixed(1)}`);
  } else {
    const visits = result.viaStops.map((stop) => stop.visits);
    facts.push(`visits ${visits.join('/')}`);
    if (visits.length !== (kind === 'depot' ? tracks : 1) || visits.some((count) => count === 0)) problems.push('a stop without trains');
    if (kind === 'passing') {
      facts.push(`${result.overtakes} overtakes`);
      if (!result.overtakes) problems.push('nobody overtook the waiting train');
    }
  }
  facts.push(`longest stop across ${result.longestStop.across} ticks`);
  return { passed: !problems.length, details: [...facts, ...problems].join(', ') };
}

export async function runWaiting(
  trials: readonly WaitingTrial[], games: number, onRecord?: (records: readonly WaitingRecord[]) => void
): Promise<WaitingRecord[]> {
  const records: WaitingRecord[] = [];
  await runRailTrafficMany(trials.map(({ job }) => job), {
    concurrency: games,
    onOutcome: (outcome, index) => {
      const trial = trials[index]!;
      const { kind, module, train, rotation, job } = trial;
      const { width, height } = module.blueprint;
      const verdict = 'error' in outcome ? { passed: false, details: `run failed: ${outcome.error}` } : judgeWaiting(trial, outcome.result);
      records[index] = {
        id: job.id, kind, blueprint: fingerprint(job.exportString), factorioVersion: 'error' in outcome ? '' : outcome.result.factorioVersion,
        train: trainName(train), fuel: train.fuel, rotation: 90 * rotation, width, height,
        areaPerTrain: width * height / (kind === 'passing' ? 1 : module.waiting.length),
        minutes: 'error' in outcome ? 0 : job.minutes, trainsPerMinute: 'error' in outcome ? 0 : Number(outcome.result.tpm.toFixed(2)), ...verdict
      };
      onRecord?.(records.filter(Boolean));
    }
  });
  return records;
}

export function saveWaiting(name: string, records: readonly WaitingRecord[]): void {
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(path.join(RESULTS, `${name}.json`), `[\n${records.map((record) => ` ${JSON.stringify(record)}`).join(',\n')}\n]\n`);
}
