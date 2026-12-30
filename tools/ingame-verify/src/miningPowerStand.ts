import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { drillResourceDrainShare, fusionPlantData, loadSpaceAgeDataset } from '@fbs/data';
import { BlueprintCodec, buildFusionPlant, buildMiningField } from '@fbs/engine';
import type { FusionPlant, MiningField } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { RESULT_FILE } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule, toLua } from './job.js';
import { compareScenario, formatScenarioReport } from './report.js';
import type { GameResult, ScenarioReport } from './report.js';
import { PLANET_FILE, runSpaceAgeGame, runSpaceAgeProbe } from './spaceAgeStand.js';
import { onPlanet, spaceAgeCatalog, TOLERANCE } from './spaceAgeMeasure.js';
import { TOOL_DIR } from './stand.js';

/**
 * Stand for the big mining drill and the fusion station (a separate file from `spaceAge.ts` and `spaceAgeMeasure.ts`;
 * only the `mining-power` command line in `spaceAge.ts` leads here).
 *
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- mining-power [drill] [fusion-85] [fusion-370] [--dry]
 *
 * - `drill`: a field of big mining drills on tungsten on the real Vulcanus surface through the default `control.lua`
 *   (wrapper `planet.lua`): the stand puts ore under each drill (`get_mining_drill_radius`) and measures output ports.
 * - `fusion-*`: a fusion station on a lab surface with Nauvis properties (`lua/fusionStand.lua`). The stand pours
 *   coolant into each reactor once, gives the network a temporary source for start-up, feeds fuel into the ports and
 *   loads the network exactly to plan; it measures the energy the load received, generator output, own consumption,
 *   neighbour bonus (`LuaEntity.neighbour_bonus`), fuel and coolant in the loop.
 */

const OUT = path.join(TOOL_DIR, '.work', 'space-age');
const TIMING = {
  warmupTicks: 36_000, maxWarmupTicks: 432_000, measureTicks: 36_000,
  sampleTicks: 60, windowTicks: 1_800, settleWindows: 20, settleTolerance: 0.01
};
/** Ore under the drills does not run out during the run. */
const ORE_PER_TILE = 1_000_000;

export const drillScenario = { id: 'vulcanus-tungsten-7.83-big-drill', resourceId: 'tungsten-ore', planet: 'vulcanus', ratePerSecond: 7.83 } as const;

/** Station requests: the largest network one reactor and a pair of reactors give after the station's own consumption. */
export const fusionScenarios = [
  { id: 'fusion-85', powerMW: 85, reactors: 1 },
  { id: 'fusion-370', powerMW: 370, reactors: 2 }
] as const;

function single(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): ExportArtifact {
  const blueprintString = new BlueprintCodec().encode(spatial, catalog);
  return { mode: 'compact-factory', blueprintString, blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }] };
}

export async function bigDrillField(): Promise<MiningField> {
  const catalog = await spaceAgeCatalog();
  const dataset = await loadSpaceAgeDataset();
  return buildMiningField({
    resourceId: drillScenario.resourceId, surfaceId: drillScenario.planet, beltTier: 'red', ratePerSecond: drillScenario.ratePerSecond,
    drillId: 'big-mining-drill', resourceDrainShare: drillResourceDrainShare(dataset, 'big-mining-drill')
  }, catalog);
}

export interface DrillMeasurement {
  scenario: string;
  planet: string;
  surfaceMode?: string;
  drills: number;
  planned: number;
  delivered?: number;
  made?: number;
  importProblems: string[];
  passed: boolean;
  report: ScenarioReport;
}

/** A drill field on a real planet surface through the default stand (`control.lua` in `planet.lua`). */
export async function measureBigDrill(): Promise<DrillMeasurement> {
  const catalog = await spaceAgeCatalog();
  const field = await bigDrillField();
  const artifact = single(field.blueprint, catalog);
  const job = buildJob(artifact, [], TIMING, RESEARCH_PRESETS['engine-model'], RESULT_FILE, false,
    { resource: { name: drillScenario.resourceId, amount: ORE_PER_TILE } }, { plannedSupply: false });
  const name = drillScenario.id;
  const { files, outcome } = await runSpaceAgeGame({
    name, lua: 'planet.lua', jobLua: jobToLuaModule(job), copies: { 'stand_control.lua': 'control.lua' },
    files: { 'planet_job.lua': `return ${toLua({ planet: drillScenario.planet, outputFile: PLANET_FILE })}\n` },
    maxTicks: job.maxWarmupTicks + job.measureTicks + 600, timeoutMs: 60 * 60_000
  });
  if (!existsSync(files.resultFile)) throw new Error(`${name}: no result (exit ${outcome.exitCode}, timedOut ${outcome.timedOut})\n${outcome.logTail}`);
  const game = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
  const planetFile = path.join(path.dirname(files.resultFile), 'planet.json');
  const planet = (existsSync(planetFile) ? JSON.parse(readFileSync(planetFile, 'utf8')) : {}) as { surfaces?: Parameters<typeof onPlanet>[0][] };
  const report = compareScenario({ id: name, label: `Big mining drill field, ${drillScenario.resourceId} ${drillScenario.ratePerSecond}/s` }, job, game, TOLERANCE, catalog);
  writeFileSync(path.join(files.workDir, 'report.txt'), `${formatScenarioReport(report, true)}\n`);
  const [surface] = planet.surfaces ?? [];
  const total = report.blueprints[0]?.totals.find(({ direction }) => direction === 'out');
  const importProblems = [
    ...(report.blueprints[0]?.buildProblems ?? []),
    ...(onPlanet(surface, drillScenario.planet, catalog) ? [] : [`surface ${surface?.name}: ${surface?.mode}, planet ${surface?.planet ?? 'none'}`])
  ];
  return {
    scenario: name, planet: drillScenario.planet, surfaceMode: surface?.mode, drills: field.drillCount,
    planned: total?.planned ?? drillScenario.ratePerSecond, delivered: total?.actual, made: total?.statistics, importProblems,
    passed: report.passed && importProblems.length === 0, report
  };
}

export async function fusionPlant(powerMW: number): Promise<FusionPlant> {
  const catalog = await spaceAgeCatalog();
  const data = fusionPlantData(await loadSpaceAgeDataset());
  if (!data) throw new Error('The Space Age dataset has no fusion pair');
  return buildFusionPlant({ powerMW, data }, catalog);
}

/** Lua job of the fusion station: all the stand must know, without the engine in the game. */
export async function fusionJob(plant: FusionPlant, warmupTicks = 7_200, measureTicks = 36_000) {
  const catalog = await spaceAgeCatalog();
  const { blueprint, plan, rates } = plant;
  const sides = { N: 'top', E: 'right', S: 'bottom', W: 'left' } as const;
  return {
    exportString: new BlueprintCodec().encode(blueprint, catalog),
    width: blueprint.width, height: blueprint.height,
    minTx: Math.min(...blueprint.entities.map(({ tx }) => tx)), minTy: Math.min(...blueprint.entities.map(({ ty }) => ty)),
    expectedEntities: blueprint.entities.length,
    plannedMW: plant.powerMW,
    reactor: plant.reactorId, generator: plant.generatorId, cooler: plant.coolerId, coolingRecipe: plant.coolingRecipeId,
    fuel: plant.fuelItemId, fuelMJ: rates.fuelMJ, coolant: plant.coolantFluidId, hotCoolant: plant.hotCoolantFluidId,
    // This much coolant the stand pours into each reactor (capacity of the `fusion-reactor` input box, 1000).
    coolantPerReactor: 1_000,
    bootstrapMW: plan.selfMW + 1,
    bootstrapTicks: 600,
    plan: {
      reactors: plan.reactors, neighbours: plan.neighbours, generators: plan.generators, coolers: plan.coolers,
      grossMW: plan.grossMW, selfMW: plan.selfMW, plasmaPerSecond: plan.plasmaPerSecond, fuelPerSecond: plan.fuelPerSecond
    },
    ports: (blueprint.ports ?? []).map((port) => ({ id: port.id, tx: port.tx, ty: port.ty, side: sides[port.side], resource: port.resourceId })),
    warmupTicks, measureTicks, sampleTicks: 60, tolerancePct: TOLERANCE * 100
  };
}

export interface FusionMeasurement {
  scenario: string;
  plannedMW: number;
  deliveredMW?: number;
  generatedMW?: number;
  selfMW?: number;
  neighbourBonus?: number[];
  plannedNeighbours: number[];
  fuelPerSecond?: number;
  plannedFuelPerSecond: number;
  coolant?: { start: number; end: number; min: number; max: number };
  importProblems?: string[];
  passed: boolean;
  raw: Record<string, unknown>;
}

export async function measureFusion(id: string, powerMW: number): Promise<FusionMeasurement> {
  const plant = await fusionPlant(powerMW);
  const job = await fusionJob(plant);
  const raw = await runSpaceAgeProbe<Record<string, unknown> & {
    deliveredMW?: number; generatedMW?: number; selfMW?: number; neighbourBonus?: number[]; fuelPerSecond?: number;
    coolant?: FusionMeasurement['coolant']; importProblems?: string[]; passed?: boolean;
  }>(id, 'fusionStand.lua', job, job.warmupTicks + job.measureTicks + 600);
  return {
    scenario: id, plannedMW: job.plannedMW, deliveredMW: raw.deliveredMW, generatedMW: raw.generatedMW, selfMW: raw.selfMW,
    neighbourBonus: raw.neighbourBonus, plannedNeighbours: plant.plan.neighbours, fuelPerSecond: raw.fuelPerSecond,
    plannedFuelPerSecond: plant.plan.fuelPerSecond, coolant: raw.coolant, importProblems: raw.importProblems, passed: raw.passed === true, raw
  };
}

function save(name: string, value: unknown): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, name), JSON.stringify(value, null, 2));
}

/** The `mining-power` command of the Space Age stand: returns the exit code. */
export async function runMiningPower(args: readonly string[]): Promise<number> {
  const dry = args.includes('--dry');
  const ids = args.filter((arg) => !arg.startsWith('--'));
  const wanted = (id: string) => !ids.length || ids.includes(id);
  let failed = 0;
  if (wanted('drill')) {
    const field = await bigDrillField();
    console.log(`${drillScenario.id}: ${field.drillCount} × ${field.drillId}, ${field.blueprint.width}×${field.blueprint.height}`);
    if (!dry) {
      const result = await measureBigDrill();
      save(`${drillScenario.id}.json`, { ...result, report: undefined });
      console.log(formatScenarioReport(result.report, true));
      console.log(JSON.stringify({ ...result, report: undefined }, null, 2));
      if (!result.passed) failed++;
    }
  }
  for (const { id, powerMW } of fusionScenarios) {
    if (!wanted(id)) continue;
    const plant = await fusionPlant(powerMW);
    console.log(`${id}: ${plant.plan.reactors} reactors, ${plant.plan.generators} generators, ${plant.plan.coolers} coolers, ${plant.blueprint.width}×${plant.blueprint.height}`);
    if (dry) {
      save(`${id}-job.json`, await fusionJob(plant));
      continue;
    }
    const result = await measureFusion(id, powerMW);
    save(`${id}.json`, result);
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) failed++;
  }
  return failed ? 1 : 0;
}
