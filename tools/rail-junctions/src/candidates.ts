import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildJunctionTrack, type JunctionTrackOptions, type RailDriveSide, type RailJunctionDesign, type RailJunctionKind } from '@fbs/engine';
import { catalog, estimateFlow } from './evaluate.js';
import { rankShapes, searchSignals, setsOf, type SearchResult } from './search.js';
import type { TrainSpec } from './train.js';

/** The train of the community test bench (2-4, nuclear fuel), in which the junctions are compared with published ones. */
export const BENCH_TRAIN: TrainSpec = { front: 2, wagons: 4, rear: 0, fuel: 'nuclear-fuel' };

export interface Candidate {
  readonly design: RailJunctionDesign;
  /** Trains per minute per traffic set in the flow model over two game hours. */
  readonly flows: readonly number[];
  readonly score: number;
}

export interface CandidateRequest {
  readonly kind: RailJunctionKind;
  readonly drive: RailDriveSide;
  readonly trackGap: number;
  readonly shapes: number;
  readonly starts: number;
}

/**
 * Prices of a signal in the search. The low one keeps every useful signal, the high one gives simple layouts, which the
 * flow model sometimes underrates.
 */
const PRICES = [0.03, 0.4] as const;

const here = path.dirname(fileURLToPath(import.meta.url));
export const WORK = path.join(here, '..', '.work');
const requestName = ({ kind, drive, trackGap }: CandidateRequest) => `${kind}-${drive}-g${trackGap}`;

type Job = { readonly request: CandidateRequest } & (
  | { readonly step: 'rank'; readonly part: number; readonly parts: number }
  | { readonly step: 'search'; readonly track: JunctionTrackOptions; readonly firstStart: number; readonly starts: number; readonly minGain: number }
);

function runJob(job: Job): unknown {
  const { kind, drive, trackGap } = job.request;
  if (job.step === 'rank') return rankShapes(kind, drive, trackGap, BENCH_TRAIN, job.part, job.parts).slice(0, job.request.shapes);
  return {
    track: job.track,
    result: searchSignals(buildJunctionTrack(catalog, kind, drive, job.track), {
      sets: setsOf(kind), starts: job.starts, firstStart: job.firstStart, train: BENCH_TRAIN, minutes: 60, warmupMinutes: 2, limit: 12_000, minGain: job.minGain
    })
  };
}

/** One child process per list of jobs: the search is single-threaded. */
export function workerMain(file: string): void {
  const jobs = JSON.parse(readFileSync(file, 'utf8')) as Job[];
  writeFileSync(`${file}.out`, JSON.stringify(jobs.map(runJob)));
}

async function runJobs<T>(jobs: readonly Job[], workers: number): Promise<T[]> {
  const dir = path.join(WORK, 'jobs', String(process.pid));
  mkdirSync(dir, { recursive: true });
  const viteNode = path.resolve(here, '../../../node_modules/vite-node/vite-node.mjs');
  const shares = Array.from({ length: Math.min(workers, jobs.length) }, (_, share) => jobs.flatMap((job, index) =>
    index % workers === share ? [{ job, index }] : []));
  const answers: T[] = [];
  await Promise.all(shares.map((share, number) => new Promise<void>((resolve, reject) => {
    const file = path.join(dir, `${jobs[0]!.step}-${number}.json`);
    writeFileSync(file, JSON.stringify(share.map(({ job }) => job)));
    const child = spawn(process.execPath, [viteNode, path.join(here, 'cli.ts'), 'worker', file], { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Search worker stopped with code ${code}`));
        return;
      }
      (JSON.parse(readFileSync(`${file}.out`, 'utf8')) as T[]).forEach((answer, at) => {
        answers[share[at]!.index] = answer;
      });
      resolve();
    });
  })));
  return answers;
}

/** Ranks the track shapes, searches the signals of the best ones and then spends the other starts on the winners. */
export async function findCandidates(request: CandidateRequest, workers: number, keep = 6, perTrack = 2): Promise<Candidate[]> {
  const ranked = (await runJobs<ReturnType<typeof rankShapes>>(
    Array.from({ length: workers }, (_, part) => ({ request, step: 'rank' as const, part, parts: workers })), workers
  )).flat().sort((a, b) => b.bound - a.bound).slice(0, request.shapes);
  type Found = { track: JunctionTrackOptions; result: SearchResult };
  const first = await runJobs<Found>(ranked.flatMap(({ track }) => PRICES.map((minGain) => ({ request, step: 'search' as const, track, firstStart: 0, starts: 1, minGain }))), workers);
  const best = [...new Map([...first].sort((a, b) => b.result.score - a.result.score).map((found) => [JSON.stringify(found.track), found])).values()]
    .slice(0, Math.max(2, Math.ceil(request.shapes / 6)));
  const more = await runJobs<Found>(best.flatMap(({ track }) => PRICES.flatMap((minGain) => Array.from({ length: request.starts }, (_, start) => (
    { request, step: 'search' as const, track, firstStart: start + 1, starts: 1, minGain })))), workers);
  const seen = new Set<string>();
  const candidates = [...first, ...more].flatMap(({ track, result }): Candidate[] => {
    const key = JSON.stringify([track, result.signals]);
    if (seen.has(key)) return [];
    seen.add(key);
    const flows = estimateFlow(
      buildJunctionTrack(catalog, request.kind, request.drive, track), result.signals, setsOf(request.kind), { train: BENCH_TRAIN, minutes: 120 }
    );
    if (!flows) return [];
    const design = { id: requestName(request), kind: request.kind, drive: request.drive, track, signals: result.signals };
    return [{ design, flows, score: flows.reduce((sum, flow) => sum + flow, 0) / flows.length }];
  }).sort((a, b) => b.score - a.score || a.design.signals.length - b.design.signals.length)
    // The flow model is only approximate: hand several different tracks to the game, not copies of one.
    .filter((candidate, index, all) => all.slice(0, index).filter((other) => JSON.stringify(other.design.track) === JSON.stringify(candidate.design.track)).length < perTrack)
    .slice(0, keep)
    .map((candidate, index) => ({ ...candidate, design: { ...candidate.design, id: `${candidate.design.id}-${index + 1}` } }));
  mkdirSync(path.join(WORK, 'candidates'), { recursive: true });
  writeFileSync(path.join(WORK, 'candidates', `${requestName(request)}.json`), `${JSON.stringify(candidates, null, 1)}\n`);
  return candidates;
}
