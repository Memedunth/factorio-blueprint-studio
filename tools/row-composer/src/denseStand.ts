import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlueprintCodec, createStampValidation } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from '../../ingame-verify/src/factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule } from '../../ingame-verify/src/job.js';
import { compareScenario, formatScenarioReport } from '../../ingame-verify/src/report.js';
import type { GameResult } from '../../ingame-verify/src/report.js';
import { exportable } from '../../../packages/engine/src/rows/exportable.js';
import { candidateDirectory, denseBlueprint, denseEntry, denseFiles, denseIds, readDense } from './dense.js';
import { denseWork } from './denseSearch.js';
import { writeJson } from './problem.js';

/**
 * Stand for dense factories (`npm run rows:dense -- stand`). A candidate from `.work/dense/` plays for long: large
 * factories fill intermediate belts for hours of game time, and the usual short window shows warm-up as steady output.
 * One that met the plan and is no larger than the recorded factory of the same request in either area or entities moves
 * to `candidates/dense/` with the stand record.
 */
export interface DenseStandOptions {
  games: number;
  /** Minimum warm-up and measurement window, game seconds. */
  warmup: number;
  measure: number;
  /** Limit of one run, wall-clock minutes. */
  minutes: number;
  date: string;
  log: (line: string) => void;
}

const tolerance = 0.025;
/** With less free memory a new game waits for another to finish, GB. */
const minFree = 2;
const controlScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../ingame-verify/lua/control.lua');

const sleep = (ms: number) => new Promise((done) => { setTimeout(done, ms); });

async function play(id: string, catalog: IGameDataCatalog, { warmup, measure, minutes, date, log }: DenseStandOptions): Promise<boolean> {
  const factory = readDense(id, denseWork);
  const blueprint = await denseBlueprint(id, catalog, denseWork);
  const errors = createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error');
  if (errors.length) throw new Error(`${id}: ${errors[0]!.code} ${errors[0]!.message}`);
  const spatial = exportable(blueprint, catalog);
  const blueprintString = new BlueprintCodec().encode(spatial, catalog);
  const sha = createHash('sha256').update(blueprintString).digest('hex');
  if (sha !== factory.sha256) throw new Error(`${id}: the stand would play SHA-256 ${sha}, the candidate pins ${factory.sha256}`);
  const warmupTicks = warmup * 60;
  const job = buildJob({ mode: 'compact-factory', blueprintString, blocks: [{ blockId: spatial.id, label: id, spatial, blueprintString }] }, spatial.production ?? [], {
    warmupTicks, maxWarmupTicks: Math.max(warmupTicks, 432_000), measureTicks: measure * 60, sampleTicks: 60, windowTicks: 1_800, settleWindows: 20, settleTolerance: 0.01
  }, RESEARCH_PRESETS['engine-model'], RESULT_FILE);
  const files = prepareWorkDir(path.join(denseWork, 'stand', id), locateFactorio(), controlScript, jobToLuaModule(job), modsForGameVersion('vanilla-2.0'));
  const outcome = await runTestScenario(locateFactorio(), files, job.maxWarmupTicks + job.measureTicks + 600, minutes * 60_000);
  if (outcome.timedOut || !existsSync(files.resultFile)) throw new Error(`${id}: Factorio gave no result (${outcome.timedOut ? 'timed out' : `exit ${outcome.exitCode}`}), log: ${files.logFile}`);
  const game = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
  const report = compareScenario({ id, label: id }, job, game, tolerance, catalog);
  writeFileSync(path.join(denseWork, 'stand', id, 'report.txt'), `${formatScenarioReport(report, false)}\n`);
  const out = report.blueprints[0]!.totals.find(({ direction, resource }) => direction === 'out' && resource === factory.request.itemId);
  const share = out ? `${(100 * out.actual / out.planned).toFixed(1)} %` : 'no output';
  const wall = `${(outcome.wallMs / 1000).toFixed(0)} s`;
  if (!report.passed || !out) {
    log(`${id}: FAILED, ${share}, ${wall}; ${path.join(denseWork, 'stand', id, 'report.txt')}`);
    return false;
  }
  const round = (value: number) => Math.round(value * 1e4) / 1e4;
  writeJson(path.join(denseWork, `${id}.factory.json`), {
    ...factory, stand: {
      itemId: out.resource, planned: round(out.planned), measured: round(out.actual), tolerance, game: game.gameVersion ?? '',
      warmupTicks: report.warmupSeconds * 60, date, blueprintSha256: sha
    }
  });
  log(`${id}: ${share} of plan after ${report.warmupSeconds} s, ${wall}; ${await adopt(id, catalog)}`);
  return true;
}

/** Moves a verified factory to `candidates/dense/`; one larger than the recorded one stays in `.work`. */
async function adopt(id: string, catalog: IGameDataCatalog): Promise<string> {
  const { expect } = await denseEntry(id, catalog, denseWork);
  const area = expect.width * expect.height;
  if (denseIds().includes(id)) {
    const { expect: old } = await denseEntry(id, catalog);
    if (area > old.width * old.height || expect.entities > old.entities) return `stays in .work: ${area} tiles and ${expect.entities} entities against ${old.width * old.height} and ${old.entities}`;
    for (const file of denseFiles(id, readDense(id))) rmSync(path.join(candidateDirectory, file));
  }
  for (const file of denseFiles(id, readDense(id, denseWork))) writeFileSync(path.join(candidateDirectory, file), readFileSync(path.join(denseWork, file), 'utf8'));
  return `recorded, ${expect.width}x${expect.height} = ${area}, ${expect.entities} entities; now npm run rows:library`;
}

/** Plays the candidates, `games` games at a time; `true` — all met the plan. */
export async function standDense(ids: readonly string[], catalog: IGameDataCatalog, options: DenseStandOptions): Promise<boolean> {
  const queue = [...ids];
  let running = 0;
  let ok = true;
  await Promise.all(Array.from({ length: Math.min(options.games, ids.length) }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      while (running && freemem() / 2 ** 30 < minFree) await sleep(3_000);
      running++;
      try {
        ok = await play(id, catalog, options) && ok;
      } catch (error) {
        ok = false;
        options.log((error as Error).message);
      } finally {
        running--;
      }
    }
  }));
  return ok;
}
