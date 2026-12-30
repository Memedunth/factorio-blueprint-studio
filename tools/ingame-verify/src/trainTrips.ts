import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from './factorio.js';
import { toLua } from './job.js';

/** One trip on a straight track from stop to stop. `distance` — an even number of tiles between them. */
export interface TrainTripRun {
  front: number;
  wagons: number;
  rear: number;
  wagon: string;
  fuel: string;
  /** Fuel items per locomotive. */
  fuelCount: number;
  distance: number;
  /** Record speed every tick. */
  trace: boolean;
}

export interface TrainTripResult {
  ticks?: number;
  travelled?: number;
  burnedMJ?: number;
  /** Tiles per tick. */
  trace: number[];
}

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** All trips run at once, each on its own track. `brakingBonus`: 0 without research, 1 with all brake levels. */
export async function runTrainTrips(
  id: string, runs: readonly TrainTripRun[], brakingBonus: number, timeoutMs = 110_000
): Promise<{ factorioVersion: string; runs: TrainTripResult[] }> {
  const workDir = path.join(TOOL_DIR, '.work', 'train-trips', id.replace(/[^\w.-]+/g, '_'));
  const maxTicks = 20_000;
  const job = { runs, brakingBonus, longest: Math.max(...runs.map(({ distance }) => distance)), maxTicks, outputFile: RESULT_FILE };
  const files = prepareWorkDir(workDir, locateFactorio(), path.join(TOOL_DIR, 'lua', 'trainTrips.lua'), `return ${toLua(job)}\n`, ['base']);
  const outcome = await runTestScenario(locateFactorio(), files, maxTicks + 600, timeoutMs);
  if (!existsSync(files.resultFile)) throw new Error(`${id}: Factorio wrote no result\n${outcome.logTail}`);
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as { fatal?: string; message?: string; factorioVersion: string; runs: TrainTripResult[] };
  if (raw.fatal) throw new Error(`${id}: ${raw.fatal}: ${raw.message ?? ''}`);
  rmSync(workDir, { recursive: true, force: true });
  // An empty Lua table arrives as {}.
  return { factorioVersion: raw.factorioVersion, runs: raw.runs.map((run) => ({ ...run, trace: Array.isArray(run.trace) ? run.trace : [] })) };
}
