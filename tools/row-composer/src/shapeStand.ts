import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlueprintCodec } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { exportable } from '../../../packages/engine/src/rows/exportable.js';
import { RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from '../../ingame-verify/src/factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule } from '../../ingame-verify/src/job.js';
import { compareScenario, formatScenarioReport } from '../../ingame-verify/src/report.js';
import type { GameResult } from '../../ingame-verify/src/report.js';
import { DEFAULT_WARMUP_TICKS, workRoot } from './ingame.js';

/**
 * Stand for workshop shapes: many workshops in one game, each on its own surface with its own measurement. The validator
 * passes shapes that do not meet the plan in the game, so the measured output of each is in `shape-proofs.json`, and
 * `shapes.ts` selects the shapes.
 */

const proofsFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../shape-proofs.json');
/** Workshops per game. */
const perGame = 20;

/** Blueprint fingerprint with its port flows → output resource → share of the plan its weakest port gave in the game. */
export type ShapeProofs = Record<string, Record<string, number>>;

export const readProofs = (): ShapeProofs => (existsSync(proofsFile) ? JSON.parse(readFileSync(proofsFile, 'utf8')) as ShapeProofs : {});

export function writeProofs(proofs: ShapeProofs): void {
  const sorted = Object.entries(proofs).sort(([a], [b]) => (a < b ? -1 : 1));
  writeFileSync(proofsFile, `${JSON.stringify(Object.fromEntries(sorted), undefined, 1)}\n`);
}

export function proofKey(blueprint: WiredBlueprint, catalog: IGameDataCatalog): string {
  const rates = blueprint.ports!.map(({ id, ratePerSecond }) => `${id}=${ratePerSecond.toFixed(4)}`).sort().join();
  const text = new BlueprintCodec().encode(exportable({ ...blueprint, id: 'shape', label: 'shape' }, catalog), catalog);
  return createHash('sha256').update(`${text}\0${rates}`).digest('hex').slice(0, 16);
}

/** Output of every workshop in the game; `done` is called after each game, so an interrupted run loses nothing done. */
export async function playShapes(shapes: ReadonlyArray<{ name: string; key: string; draw: () => WiredBlueprint }>, catalog: IGameDataCatalog, games: number,
  done: (proofs: ShapeProofs, lines: readonly string[]) => void): Promise<void> {
  const install = locateFactorio();
  const batches = Array.from({ length: Math.ceil(shapes.length / perGame) }, (_, at) => shapes.slice(at * perGame, (at + 1) * perGame));
  const play = async (batch: typeof shapes, slot: number) => {
    const codec = new BlueprintCodec();
    const blocks = batch.map(({ name, key, draw }) => {
      const spatial = exportable({ ...draw(), id: key, label: name }, catalog);
      return { blockId: key, label: name, spatial, blueprintString: codec.encode(spatial, catalog) };
    });
    const job = buildJob({ mode: 'compact-factory', blueprintString: codec.encodeBook('shapes', blocks.map(({ spatial }) => spatial), catalog), blocks }, [], {
      warmupTicks: DEFAULT_WARMUP_TICKS, maxWarmupTicks: 432_000, measureTicks: 36_000, sampleTicks: 60, windowTicks: 1_800, settleWindows: 20, settleTolerance: 0.01
    }, RESEARCH_PRESETS['engine-model'], RESULT_FILE, false, undefined, { perPort: true });
    const files = prepareWorkDir(path.join(workRoot, 'shapes', String(slot)), install, path.resolve(path.dirname(proofsFile), '../ingame-verify/lua/control.lua'), jobToLuaModule(job), modsForGameVersion('vanilla-2.0'));
    const outcome = await runTestScenario(install, files, job.maxWarmupTicks + job.measureTicks + 600, 30 * 60_000);
    if (outcome.timedOut || !existsSync(files.resultFile)) throw new Error(`Factorio gave no result (${outcome.timedOut ? 'timed out' : `exit ${outcome.exitCode}`}), log: ${files.logFile}`);
    const report = compareScenario({ id: `shapes-${slot}`, label: `shapes-${slot}` }, job, JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult, 0.025, catalog);
    if (report.blueprints.length !== batch.length) throw new Error(`Stand answered for ${report.blueprints.length} of ${batch.length} shapes: ${formatScenarioReport(report, false).slice(0, 2_000)}`);
    // A blueprint the game assembled differently from the engine is a stand fault, not a verdict on the shape.
    const broken = report.blueprints.flatMap(({ label, buildProblems }) => buildProblems.map((text) => `${label}: ${text}`));
    if (broken.length || report.fatal) throw new Error(`Stand did not build the shapes: ${report.fatal ?? broken.slice(0, 5).join('; ')}`);
    const proofs: ShapeProofs = {};
    const lines = batch.map(({ name, key }, at) => {
      const outputs: Record<string, number> = {};
      for (const { port, actual } of report.blueprints[at]!.ports) {
        if (port.direction === 'out') outputs[port.resource] = Math.min(outputs[port.resource] ?? Infinity, Number((actual / port.ratePerSecond).toFixed(3)));
      }
      proofs[key] = outputs;
      return `${name} ${key}: ${Object.entries(outputs).map(([resource, share]) => `${resource} ${share}`).join(', ')}`;
    });
    done(proofs, [...lines, `game ${slot}: ${(outcome.wallMs / 1000).toFixed(0)} s, warm-up ${report.warmupSeconds} s`]);
  };
  let next = 0;
  await Promise.all(Array.from({ length: games }, async () => {
    while (next < batches.length) {
      const slot = next++;
      await play(batches[slot]!, slot);
    }
  }));
}
