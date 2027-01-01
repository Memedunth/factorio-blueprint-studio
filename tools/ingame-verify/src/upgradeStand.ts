import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { upgradeBlueprint } from '../../../packages/cli/src/upgrade.js';
import { RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule } from './job.js';
import { compareScenario, formatScenarioReport } from './report.js';
import type { GameResult } from './report.js';
import { TOOL_DIR } from './stand.js';

/**
 * The upgrade in place in the real game: factories of slow parts, each as it is, with the largest useful upgrade and with the
 * smallest one for half as much again. Full belts at every input; the product has to come at least as fast as the page says.
 *
 *   npm run verify:upgrades
 */
const TOLERANCE = 0.05;
const slow = { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'stone', assemblerTier: 1, outputMode: 'blueprint-book' } as const;
const requests: ReadonlyArray<readonly [item: string, rate: number, assembler?: 1 | 2]> = [
  ['iron-plate', 6], ['steel-plate', 1], ['iron-gear-wheel', 4], ['electronic-circuit', 3, 2], ['automation-science-pack', 0.5], ['logistic-science-pack', 0.5],
  ['military-science-pack', 0.25, 2], ['inserter', 1], ['transport-belt', 3], ['stone-wall', 1], ['advanced-circuit', 0.25, 2], ['lab', 0.1]
];

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

interface Case { id: string; item: string; before: number; said: number; changed: number; spatial: SpatialBlueprintIR }

/** The same factory with the parts of the upgraded string; the ports keep their places and get the new rate of the product. */
function withParts(source: SpatialBlueprintIR, text: string, id: string, item: string, rate: number): SpatialBlueprintIR {
  const parts = codec.fromDto(codec.decode(text), catalog, id).entities;
  if (parts.length !== source.entities.length) throw new Error(`${id}: the upgrade has another number of buildings`);
  const at = new Map(parts.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
  const outputs = source.ports!.filter((port) => port.direction === 'out' && port.resourceId === item);
  const planned = outputs.reduce((sum, port) => sum + port.ratePerSecond, 0);
  return {
    ...source, id, label: id, production: [],
    entities: source.entities.map((entity) => {
      const part = at.get(`${entity.tx},${entity.ty}`);
      if (!part) throw new Error(`${id}: nothing at ${entity.tx},${entity.ty} after the upgrade`);
      return { ...entity, prototypeId: part.prototypeId };
    }),
    ports: source.ports!.map((port) => ({ ...port, ratePerSecond: port.ratePerSecond * rate / planned }))
  };
}

const cases: Case[] = [];
for (const [item, rate, assemblerTier = 1] of requests) {
  const intent: ProductionIntent = { targetItem: item, targetRate: rate, layoutMode: 'compact-factory', options: { ...slow, assemblerTier } };
  const { artifact } = await new EngineOrchestrator().run(intent, catalog);
  const { spatial } = artifact.blocks[0]!;
  const text = codec.encode(spatial, catalog);
  for (const [kind, goal] of [['largest', {}], ['half more', { ratePerSecond: rate * 1.5 }]] as const) {
    const upgrade = await upgradeBlueprint(text, { ...goal, product: item, raiseFeeds: true });
    const { beforePerSecond, afterPerSecond } = upgrade.rates.find((entry) => entry.item === item)!;
    if (kind === 'largest') cases.push({ id: `${item} as it is`, item, before: rate, said: beforePerSecond, changed: 0, spatial: withParts(spatial, text, `${item} as it is`, item, beforePerSecond) });
    cases.push({ id: `${item} ${kind}`, item, before: beforePerSecond, said: afterPerSecond, changed: upgrade.changed, spatial: withParts(spatial, upgrade.blueprint, `${item} ${kind}`, item, afterPerSecond) });
  }
}

const layouts = cases.map(({ spatial }) => spatial);
const artifact: ExportArtifact = {
  mode: 'blueprint-book', blueprintString: codec.encodeBook('Upgrades', layouts, catalog),
  blocks: layouts.map((spatial) => ({ blockId: spatial.id, label: spatial.label, spatial, blueprintString: codec.encode(spatial, catalog) }))
};
const job = buildJob(artifact, [], {
  warmupTicks: 72_000, maxWarmupTicks: 288_000, measureTicks: 36_000, sampleTicks: 60, windowTicks: 1_800, settleWindows: 20, settleTolerance: 0.01
}, RESEARCH_PRESETS['engine-model'], RESULT_FILE);
const files = prepareWorkDir(path.join(TOOL_DIR, '.work', 'upgrades'), locateFactorio(), path.join(TOOL_DIR, 'lua', 'control.lua'), jobToLuaModule(job), modsForGameVersion('vanilla-2.0'));
const outcome = await runTestScenario(locateFactorio(), files, job.maxWarmupTicks + job.measureTicks + 600, 60 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`Factorio wrote no result (exit ${outcome.exitCode}, timed out ${outcome.timedOut})\n${outcome.logTail}`);
const report = compareScenario({ id: 'upgrades', label: 'Upgrades in place' }, job, JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult, TOLERANCE, catalog);
writeFileSync(path.join(files.workDir, 'report.txt'), `${formatScenarioReport(report, true)}\n`);

let wrong = 0;
for (const [index, { id, item, before, said, changed }] of cases.entries()) {
  const { totals, buildProblems } = report.blueprints[index]!;
  const made = totals.find(({ direction, resource }) => direction === 'out' && resource === item)?.actual ?? 0;
  const off = made / said - 1;
  const isWrong = buildProblems.length > 0 || off < -TOLERANCE;
  if (isWrong) wrong++;
  console.log(`${id}: ${changed} parts, ${before.toFixed(3)} → said ${said.toFixed(3)}/s, in the game ${made.toFixed(3)}/s (${(off * 100).toFixed(1)} %)${isWrong ? ' — SHORT' : ''} ${buildProblems.join('; ')}`.trimEnd());
}
console.log(`Factorio ${report.gameVersion}, settled ${report.settled}: ${wrong} of ${cases.length} give over ${TOLERANCE * 100} % less than said`);
process.exitCode = wrong ? 1 : 0;
