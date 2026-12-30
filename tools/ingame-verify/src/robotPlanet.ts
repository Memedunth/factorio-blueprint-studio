import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BlueprintCodec } from '@fbs/engine';
import { RESULT_FILE } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule, toLua } from './job.js';
import { compareScenario, formatScenarioReport } from './report.js';
import type { GameResult } from './report.js';
import { judgeKeptProduct, withRobotPipes } from './robotPipes.js';
import { buildRobotPlanetCase, robotPlanetCases } from './robotPlanetCases.js';
import { TOLERANCE, spaceAgeCatalog } from './spaceAgeMeasure.js';
import { PLANET_FILE, runSpaceAgeGame } from './spaceAgeStand.js';

/**
 * Robot factories on planet surfaces: the stand puts robots into roboports, feeds exactly the plan into the west chests
 * and measures output from the east ones (`setup_robots` in `lua/control.lua`); `lua/planet.lua` gives the surface.
 * Lightning is off.
 *
 *   FBS_GAME_SLOTS=6 npx vite-node -c vitest.config.ts tools/ingame-verify/src/robotPlanet.ts -- [id…] [--dry]
 */
const TIMING = {
  warmupTicks: 36_000, maxWarmupTicks: 108_000, measureTicks: 72_000, sampleTicks: 60, windowTicks: 1_800, settleWindows: 10, settleTolerance: 0.02
};

async function main(args: readonly string[]): Promise<number> {
  const wanted = args.filter((arg) => !arg.startsWith('--'));
  const catalog = await spaceAgeCatalog();
  const results = await Promise.all(robotPlanetCases.filter(({ id }) => !wanted.length || wanted.includes(id)).map(async (item, index) => {
    const { factory, robots, production, issues } = await buildRobotPlanetCase(item);
    const { blueprint } = factory;
    const errors = issues.filter(({ severity }) => severity === 'error');
    console.log(`${item.id}: ${blueprint.entities.length} entities, ${blueprint.width}×${blueprint.height}, ${robots.count} robots, ${errors.length} errors`);
    if (args.includes('--dry')) return !errors.length;
    await new Promise((resolve) => setTimeout(resolve, index * 7_000));
    const blueprintString = new BlueprintCodec().encode(blueprint, catalog);
    const job = withRobotPipes(buildJob({ mode: 'compact-factory', blueprintString, blocks: [{ blockId: blueprint.id, label: blueprint.label, blueprintString, spatial: blueprint }] },
      production, TIMING, RESEARCH_PRESETS['engine-model'], RESULT_FILE, false, undefined, { plannedSupply: true }, undefined, robots), robots, (tx, ty) => blueprint.entities.find((entity) => entity.tx === tx && entity.ty === ty)?.prototypeId);
    const { files, outcome } = await runSpaceAgeGame({
      name: item.id, lua: 'planet.lua', jobLua: jobToLuaModule(job), copies: { 'stand_control.lua': 'control.lua' },
      files: { 'planet_job.lua': `return ${toLua({ planet: item.planet, outputFile: PLANET_FILE, seeds: [] })}\n` },
      maxTicks: job.maxWarmupTicks + job.measureTicks + 600, timeoutMs: 60 * 60_000
    });
    if (!existsSync(files.resultFile)) {
      console.log(`${item.id}: no result (exit ${outcome.exitCode})\n${outcome.logTail}`);
      return false;
    }
    const game = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
    const planetFile = path.join(path.dirname(files.resultFile), 'planet.json');
    const surfaces = existsSync(planetFile) ? (JSON.parse(readFileSync(planetFile, 'utf8')) as { surfaces?: unknown }).surfaces : undefined;
    const report = judgeKeptProduct(compareScenario({ id: item.id, label: item.id }, job, game, TOLERANCE, catalog), job);
    const text = `${formatScenarioReport(report, true)}\nsurface: ${JSON.stringify(surfaces)}`;
    writeFileSync(path.join(files.workDir, 'report.txt'), `${text}\n`);
    console.log(text);
    return report.passed && !errors.length;
  }));
  return results.every(Boolean) ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2).filter((arg) => arg !== '--'));
