import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlueprintCodec } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { exportable } from '../../../packages/engine/src/rows/exportable.js';
import { RESULT_FILE, SCENARIO_NAME, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from '../../ingame-verify/src/factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule } from '../../ingame-verify/src/job.js';
import type { VerifyModes } from '../../ingame-verify/src/job.js';
import { asArray, compareScenario, formatScenarioReport } from '../../ingame-verify/src/report.js';
import type { GameBlueprintResult, GameResult, ScenarioReport } from '../../ingame-verify/src/report.js';

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const workRoot = path.join(toolDir, '.work');

/** Minimum stand warm-up: 10 min of game. Longer (`ingame --warmup-ticks`) when an intermediate belt fills longer. */
export const DEFAULT_WARMUP_TICKS = 36_000;

export interface InGameOptions {
  research?: keyof typeof RESEARCH_PRESETS;
  /** Minimum warm-up; for a blueprint with fluids the stand itself raises it to 3600 s (`perPort` mode). */
  warmupTicks?: number;
  modes?: VerifyModes;
  /** Directory of run working directories; parallel runs must have different `id`s or directories. */
  root?: string;
  timeoutMinutes?: number;
}

export interface InGameRun {
  passed: boolean;
  text: string;
  report: ScenarioReport;
  /** SHA-256 of the string that actually lies in `job.lua`. */
  sha256: string;
  /** Power networks of each blueprint in the game. */
  networks: number[];
  wallMs: number;
}

/** Stand fingerprint: scenario, job, verdict and this file. A verdict given by another stand does not count. */
export function standHash(): string {
  const files = ['../ingame-verify/lua/control.lua', '../ingame-verify/src/job.ts', '../ingame-verify/src/report.ts', 'src/ingame.ts'];
  const text = files.map((file) => readFileSync(path.join(toolDir, file), 'utf8').replace(/\r\n/g, '\n')).join('\0');
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/**
 * Runs a blueprint on the `tools/ingame-verify` stand with its default parameters (warm-up 10 min – 2 h, tolerance
 * 2.5 %). By default each output port (copy or group) settles and is judged separately (`perPort`): the port sum hides
 * a starved copy. `modes` extends the stand modes: `{ plannedSupply: true }` supplies raw material at the ports' planned
 * flow.
 */
export async function verifyInGame(id: string, blueprint: WiredBlueprint, catalog: IGameDataCatalog, options: InGameOptions = {}): Promise<InGameRun> {
  const { research = 'engine-model', warmupTicks = DEFAULT_WARMUP_TICKS, modes, root = path.join(workRoot, 'ingame'), timeoutMinutes = 30 } = options;
  const install = locateFactorio();
  const spatial = exportable(blueprint, catalog);
  const blueprintString = new BlueprintCodec().encode(spatial, catalog);
  const job = buildJob({
    mode: 'compact-factory', blueprintString, blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }]
  }, spatial.production ?? [], {
    warmupTicks, maxWarmupTicks: Math.max(warmupTicks, 432_000), measureTicks: 36_000, sampleTicks: 60, windowTicks: 1_800, settleWindows: 20, settleTolerance: 0.01
  }, RESEARCH_PRESETS[research], RESULT_FILE, false, undefined, { perPort: true, ...modes });
  const workDir = path.join(root, id);
  const files = prepareWorkDir(workDir, install, path.join(toolDir, '..', 'ingame-verify', 'lua', 'control.lua'), jobToLuaModule(job), modsForGameVersion('vanilla-2.0'));
  const written = readFileSync(path.join(workDir, 'scenarios', SCENARIO_NAME, 'job.lua'), 'utf8');
  const sha256 = createHash('sha256').update(/\bexportString="([^"]*)"/.exec(written)![1]!).digest('hex');
  const outcome = await runTestScenario(install, files, job.maxWarmupTicks + job.measureTicks + 600, timeoutMinutes * 60_000);
  if (outcome.timedOut || !existsSync(files.resultFile)) throw new Error(`Factorio gave no result (${outcome.timedOut ? 'timed out' : `exit ${outcome.exitCode}`}), log: ${files.logFile}`);
  const game = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
  const report = compareScenario({ id, label: spatial.label }, job, game, 0.025, catalog);
  const text = formatScenarioReport(report, false);
  writeFileSync(path.join(workDir, 'report.txt'), `${text}\n`);
  const networks = asArray<GameBlueprintResult>(game.blueprints).map(({ networkCount }) => networkCount ?? 0);
  return { passed: report.passed, text, report, sha256, networks, wallMs: outcome.wallMs };
}
