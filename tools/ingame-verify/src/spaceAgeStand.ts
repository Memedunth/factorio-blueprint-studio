import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  SCENARIO_NAME, RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario, type RunFiles, type RunOutcome
} from './factorio.js';
import { toLua } from './job.js';
import { TOOL_DIR } from './stand.js';

/**
 * In-game stand with the Space Age mod. The default stand (`cli.ts`, `control.lua`) is unchanged: Space Age mode enables
 * the built-in mods (`modsForGameVersion('space-age')`) and the stand's no-lightning mod, and the blueprint scenario is
 * wrapped by `lua/planet.lua`, which puts every blueprint surface on the job's planet.
 */

/** Wrapper file in `script-output`: surfaces, environment neutralization, damage and entities by window. */
export const PLANET_FILE = `${SCENARIO_NAME}/planet.json`;
/** The stand's mod: Fulgora lightning is turned off at the data stage (`lua/neutral-mod`). */
export const NEUTRAL_MOD = path.join(TOOL_DIR, 'lua', 'neutral-mod');
const WORK_ROOT = path.join(TOOL_DIR, '.work', 'space-age');
const POLL_MS = 5_000;

/**
 * How many games may run at once: default one (on a laptop the railway stand runs one too). `FBS_GAME_SLOTS=8` allows
 * up to eight Space Age runs at once: each has its own `write-data` folder and takes about 0.4 GB of memory.
 */
const gameSlots = () => Math.max(1, Math.min(8, Number(process.env.FBS_GAME_SLOTS ?? 1) || 1));

/** Whether all game slots are taken. */
function gameRunning(): boolean {
  if (process.platform !== 'win32') return false;
  const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq factorio.exe', '/NH'], { encoding: 'utf8' });
  return (out.match(/factorio\.exe/gi)?.length ?? 0) >= gameSlots();
}

export async function waitForFreeGame(): Promise<void> {
  let said = false;
  while (gameRunning()) {
    if (!said) console.log('  … another game is already running, waiting for it to finish');
    said = true;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export interface SpaceAgeRun {
  /** Folder in `.work/space-age`. */
  name: string;
  /** File in `lua/` that becomes the scenario's `control.lua`. */
  lua: string;
  /** Text of `job.lua`. */
  jobLua: string;
  /** Other scenario files: name → text. */
  files?: Record<string, string>;
  /** Files from `lua/` put into the scenario under another name: name in scenario → file in `lua/`. */
  copies?: Record<string, string>;
  /** No-lightning mod (`neutral-mod`). On by default. */
  neutral?: boolean;
  /** Extra stand mods (e.g. `lua/link-mod` for a linked book). */
  extraMods?: readonly string[];
  /** Game mods: default Space Age; `vanilla-2.0` — only `base` (a base game blueprint with the `planet.lua` wrapper). */
  gameVersion?: 'vanilla-2.0' | 'space-age';
  maxTicks: number;
  timeoutMs: number;
}

/** Runs a scenario with Space Age mods. The stand does not substitute a game without Space Age: it is an error. */
export async function runSpaceAgeGame(run: SpaceAgeRun): Promise<{ files: RunFiles; outcome: RunOutcome }> {
  const install = locateFactorio();
  const gameVersion = run.gameVersion ?? 'space-age';
  if (gameVersion === 'space-age' && !install.hasSpaceAge) {
    throw new Error(`Factorio ${install.version} in ${install.executable} has no data/space-age: Space Age is not installed`);
  }
  const extraMods = [
    ...(run.neutral === false || gameVersion !== 'space-age' ? [] : [NEUTRAL_MOD]),
    ...(run.extraMods ?? [])
  ];
  const files = prepareWorkDir(
    path.join(WORK_ROOT, run.name), install, path.join(TOOL_DIR, 'lua', run.lua), run.jobLua, modsForGameVersion(gameVersion),
    extraMods
  );
  const scenarioDir = path.join(files.workDir, 'scenarios', SCENARIO_NAME);
  for (const [name, text] of Object.entries(run.files ?? {})) writeFileSync(path.join(scenarioDir, name), text);
  for (const [name, source] of Object.entries(run.copies ?? {})) copyFileSync(path.join(TOOL_DIR, 'lua', source), path.join(scenarioDir, name));
  await waitForFreeGame();
  const outcome = await runTestScenario(install, files, run.maxTicks, run.timeoutMs);
  return { files, outcome };
}

/** Result of scenarios on `stand.lua` (`stand.finish`): `fatal` — a Lua error. */
export async function runSpaceAgeProbe<T>(name: string, lua: string, job: Record<string, unknown>, maxTicks: number, neutral = true): Promise<T> {
  const { files, outcome } = await runSpaceAgeGame({
    name, lua, jobLua: `return ${toLua({ ...job, outputFile: RESULT_FILE })}\n`, neutral, maxTicks, timeoutMs: 30 * 60_000
  });
  if (!existsSync(files.resultFile)) {
    throw new Error(`${name}: Factorio wrote no result (exit=${outcome.exitCode}, timedOut=${outcome.timedOut})\n${outcome.logTail}`);
  }
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as T & { fatal?: string };
  if (raw.fatal) throw new Error(`${name}: ${raw.fatal}`);
  return raw;
}
