import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { VanillaCatalog } from '@fbs/data';
import { surfaceCatalogFor } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { aquiloCase } from './aquilo.js';
import { seedsOf } from './catalystLoops.js';
import { RESULT_FILE } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule, toLua } from './job.js';
import type { JobBlueprint, VerifyJob, VerifyTiming } from './job.js';
import { buildPlatformJob, summarizeBlock } from './platformStand.js';
import type { PlatformMeasureResult } from './platformStand.js';
import { asArray, compareScenario, formatScenarioReport, plannedCraftsByRecipe } from './report.js';
import type { GameBlueprintResult, GameMachineGroup, GameResult, ScenarioReport } from './report.js';
import type { GroupState, Measured, ProductFlow, StandRequest } from './requestCases.js';
import type { GeneratedRequest } from './requestGenerate.js';
import { LATE_SEED_SEC, TIMING, TOLERANCE, measureTicksFor, onPlanet, recipeProblems, spaceAgeCatalog } from './spaceAgeMeasure.js';
import type { MachineSeed, PlanetInfo } from './spaceAgeMeasure.js';
import { PLANET_FILE, runSpaceAgeGame } from './spaceAgeStand.js';
import type { SpaceAgeRun } from './spaceAgeStand.js';

/** Game runs for `verify:requests`: job, launch on the request's surface and reduction of the report to `Measured`. */

/** A loop with a constant stock (Kovarex) reaches steady state in over an hour: warm-up limit of a seeded request, 4 game h. */
const SEEDED_WARMUP_TICKS = 864_000;
/** Rare by-products would ask for days of measurement; two game hours are enough for the target. */
const MAX_MEASURE_TICKS = 432_000;
const QUICK = { maxWarmupTicks: 108_000, measureTicks: 54_000 };
/** How long in game time a factory may make no product before the run stops: quick trace and full measurement. */
/** `FBS_SILENT_MIN`: how long a silent factory is waited for, game minutes; slow starts need more than the usual 90. */
const SILENT_TICKS = { quick: 108_000, full: (Number(process.env.FBS_SILENT_MIN) || 90) * 3_600 };
/** `FBS_MEASURE_MIN`: a longer full measurement, game minutes; random yields (crushers, recyclers) spread by several per cent in two hours. */
const MEASURE_TICKS = (Number(process.env.FBS_MEASURE_MIN) || 0) * 3_600;
/** How long a factory has to come back to its plan after its outputs were closed. */
const RECOVER_TICKS = 108_000;
/** At low rates silence between crafts is usual: at least this many planned product cycles. */
const SILENT_CRAFTS = 20;

/** `aquilo.lua` has a fixed warm-up: the factory thaws and fuel takes long to reach the towers (the bus lacked 50 min). */
const AQUILO_TICKS = { quick: { warmup: 180_000, measure: 54_000 }, full: { warmup: 288_000, measure: 216_000 } };
/** A Kovarex loop gives product only after gathering its stock: as much as `measurePlanet` gets is added after thawing. */
const AQUILO_SEEDED_WARMUP = { quick: 432_000, full: SEEDED_WARMUP_TICKS };

/** Request targets and what one book block makes for another; other outputs are by-products and do not decide the verdict. */
function productsOf(artifact: ExportArtifact, targets: ReadonlySet<string>): string[][] {
  const taken = artifact.blocks.map(({ spatial }) => new Set((spatial.ports ?? []).filter(({ direction }) => direction === 'in').map(({ resourceId }) => resourceId)));
  return artifact.blocks.map(({ spatial }, index) => [...new Set((spatial.ports ?? [])
    .filter(({ direction, resourceId }) => direction === 'out' && (targets.has(resourceId) || taken.some((set, other) => other !== index && set.has(resourceId))))
    .map(({ resourceId }) => resourceId))]);
}

/** Seed from blueprint descriptions; the same machine with the same recipe in two book blocks gets it once. */
function seedsOfBook(artifact: Pick<ExportArtifact, 'blocks'>, nodesOf: (spatial: SpatialBlueprintIR) => readonly ProductionNode[], catalog: IGameDataCatalog): MachineSeed[] {
  const seeds = new Map<string, MachineSeed>();
  for (const { spatial } of artifact.blocks) {
    if (!spatial.description?.split('\n').some((line) => line.startsWith('Seed per '))) continue;
    for (const seed of seedsOf(spatial, nodesOf(spatial)[0]?.recipeId ?? '', catalog)) {
      const key = [seed.machine, seed.recipe, seed.item, seed.inventory].join('|');
      if ((seeds.get(key)?.count ?? 0) < seed.count) seeds.set(key, seed);
    }
  }
  return [...seeds.values()];
}

function timingFor(quick: boolean, seeds: readonly MachineSeed[], nodes: readonly ProductionNode[], catalog: IGameDataCatalog, reseedSec = 0): VerifyTiming {
  const seededTicks = Math.ceil(Math.max(reseedSec, seeds.some(({ wait }) => wait) ? LATE_SEED_SEC : 0) * 60 / TIMING.windowTicks) * TIMING.windowTicks;
  if (quick) {
    // Measurement starts no earlier than the stand stopped adding seed.
    const warmupTicks = Math.max(TIMING.warmupTicks, seededTicks);
    return { ...TIMING, ...QUICK, warmupTicks, maxWarmupTicks: Math.max(QUICK.maxWarmupTicks, warmupTicks) };
  }
  const warmupTicks = Math.max(TIMING.warmupTicks, 2 * seededTicks);
  return {
    ...TIMING, warmupTicks, maxWarmupTicks: Math.max(seeds.length ? SEEDED_WARMUP_TICKS : TIMING.maxWarmupTicks, warmupTicks),
    measureTicks: MEASURE_TICKS || Math.min(MAX_MEASURE_TICKS, measureTicksFor(nodes, catalog))
  };
}

/** Planned silence of the slowest product: a rare craft must not be mistaken for a stop. */
function silentTicksFor(quick: boolean, job: VerifyJob, products: readonly string[][], catalog: IGameDataCatalog): number {
  const crafts = job.blueprints.flatMap(({ production }, index) => production.flatMap(({ recipeId, outputs }) =>
    outputs.filter(({ itemId, ratePerSec }) => ratePerSec > 0 && products[index]!.includes(itemId)).map(({ itemId, ratePerSec }) => {
      const amount = catalog.getRecipe(recipeId).results.find((result) => result.itemId === itemId)?.amount ?? 1;
      return ratePerSec / amount;
    })));
  return Math.max(SILENT_TICKS[quick ? 'quick' : 'full'], crafts.length ? Math.ceil(SILENT_CRAFTS / Math.min(...crafts) * 60) : 0);
}

function flowsOf(report: ScenarioReport, products: readonly string[][], targets: ReadonlySet<string>): ProductFlow[] {
  return report.blueprints.flatMap(({ id, totals, ports }, index) => totals
    .filter(({ direction, resource, ports: count }) => direction === 'out' && (count === 0 ? targets.has(resource) : products[index]!.includes(resource)))
    .map((row): ProductFlow => {
      const foreign = [...new Set(ports.filter(({ port }) => port.direction === 'out' && port.resource === row.resource)
        .flatMap(({ foreign: others }) => Object.entries(others).filter(([, rate]) => rate > 0).map(([name]) => name)))];
      return {
        block: id, resource: row.resource, planned: row.planned, delivered: row.actual, fluid: row.kind === 'fluid', short: row.status === 'short',
        ...(row.statistics !== undefined && { made: row.statistics }), ...(foreign.length && { foreign })
      };
    }));
}

/** The game set every recipe and surface, and no entity disappeared (as in `measureBlock`). */
function planetProblems(artifact: ExportArtifact, game: GameResult, planetFile: string, surfaceId: string | undefined, catalog: IGameDataCatalog): string[] {
  const planet = (existsSync(planetFile) ? JSON.parse(readFileSync(planetFile, 'utf8')) : {}) as PlanetInfo;
  const results = asArray<GameBlueprintResult>(game.blueprints);
  return artifact.blocks.flatMap(({ blockId, spatial }, index) => {
    const surface = planet.surfaces?.find(({ name }) => name === `fbs-${index + 1}`);
    const counts = (planet.samples ?? []).map(({ surfaces }) => surfaces[`fbs-${index + 1}`]?.player).filter((count): count is number => count !== undefined);
    return [
      ...recipeProblems(spatial, asArray<GameMachineGroup>(results[index]?.machines)),
      ...(!surfaceId || onPlanet(surface, surfaceId, catalog) ? [] : [`surface ${surface?.name}: ${surface?.mode}, planet ${surface?.planet ?? 'none'}`]),
      ...(counts.length > 1 && Math.min(...counts) !== Math.max(...counts) ? [`entities on the surface changed: ${Math.max(...counts)} → ${Math.min(...counts)}`] : [])
    ].map((problem) => (artifact.blocks.length > 1 ? `${blockId}: ${problem}` : problem));
  });
}

/** What a request run gave: answer for `judge`, machine groups and how long it took. */
export interface RequestRun extends Measured {
  groups: readonly GroupState[];
  /** Shortfalls and foreign items by the stand report, together with side outputs. */
  notes: readonly string[];
  gameMinutes: number;
  wallMs: number;
  workDir: string;
}

interface Context {
  id: string;
  name: string;
  quick: boolean;
  reseedSec?: number;
  surfaceId?: string;
  catalog: IGameDataCatalog;
  artifact: ExportArtifact;
  nodes: readonly ProductionNode[];
  nodesOf: (spatial: SpatialBlueprintIR) => readonly ProductionNode[];
  targets: ReadonlySet<string>;
  /** Products of each blueprint (`productsOf`). */
  products: readonly string[][];
  /** For this long all outputs take nothing after the measurement; then the factory has to come back to its plan. */
  blockTicks?: number;
  /** The part of its plan that is taken of every product; without it, all that comes. */
  takenShare?: number;
  /** Inputs take as much as their belts carry instead of exactly the plan. */
  fullBelts?: boolean;
}

/** What the player does differently from giving exactly the plan and taking everything. */
export type RequestPlayer = Pick<Context, 'blockTicks' | 'takenShare' | 'fullBelts'>;

/**
 * Fluids an offshore pump takes on the surface. The player puts it at the shore and it gives hundreds of times the plan,
 * so the stand keeps such an input full. Feeding exactly the plan does not show this: the first machine on the pipe
 * takes everything until it fills its own pipes (`supercapacitor` 0.1/s on Fulgora: cracking held electrolyte back
 * without heavy oil for 205 game minutes).
 */
function pumpedFluids(surfaceId: string | undefined, catalog: IGameDataCatalog): ReadonlySet<string> {
  return new Set(surfaceId ? catalog.getSurface?.(surfaceId)?.pumpableFluidIds : []);
}

const plannedCrafts = (production: readonly ProductionNode[], catalog: IGameDataCatalog) => plannedCraftsByRecipe({ production } as JobBlueprint, catalog);

/** Runs the game and reads its result; a game without a result or with a Lua error is an exception. */
async function play<T extends { fatal?: string; message?: string }>(run: Omit<SpaceAgeRun, 'timeoutMs'>, quick: boolean): Promise<{ raw: T; workDir: string; resultFile: string; wallMs: number }> {
  const { files, outcome } = await runSpaceAgeGame({ ...run, timeoutMs: (quick ? 60 : 180) * 60_000 });
  if (!existsSync(files.resultFile)) {
    throw new Error(`the game wrote no result (exit ${outcome.exitCode}, timedOut ${outcome.timedOut}): ${outcome.logTail.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
  }
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as T;
  if (raw.fatal) throw new Error(`${raw.fatal}: ${raw.message ?? ''}`);
  return { raw, workDir: files.workDir, resultFile: files.resultFile, wallMs: outcome.wallMs };
}

/** Vanilla, Nauvis, Vulcanus, Fulgora and Gleba: `control.lua` wrapped by `planet.lua`, the whole book in one game. */
async function measurePlanet({ id, name, quick, reseedSec, surfaceId, catalog, artifact, nodes, nodesOf, targets, products, blockTicks, takenShare, fullBelts }: Context): Promise<RequestRun> {
  const seeds = seedsOfBook(artifact, nodesOf, catalog);
  const lateSeed = seeds.some(({ wait }) => wait);
  const job = buildJob(artifact, nodes, timingFor(quick, seeds, artifact.blocks.flatMap(({ spatial }) => nodesOf(spatial)), catalog, reseedSec),
    RESEARCH_PRESETS['engine-model'], RESULT_FILE, process.env.FBS_PROBE === '1', undefined, { plannedSupply: !fullBelts, ...(blockTicks && { block: { blockTicks, recoverTicks: RECOVER_TICKS } }) });
  const pumped = pumpedFluids(surfaceId, catalog);
  for (const port of job.blueprints.flatMap(({ ports }) => ports)) {
    if (port.direction === 'in' && port.kind === 'fluid' && pumped.has(port.resource)) port.plannedSupply = undefined;
  }
  const taken = job.blueprints.map(({ ports }, index) => {
    const outputs = ports.filter(({ direction, resource }) => direction === 'out' && products[index]!.includes(resource));
    if (takenShare && outputs.some(({ kind }) => kind === 'fluid')) throw new Error('the stand cannot take a part of a fluid');
    return takenShare ? Object.fromEntries(outputs.map(({ resource }) => {
      const same = outputs.filter((port) => port.resource === resource);
      return [resource, takenShare * same.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0) / same.length];
    })) : {};
  });
  const { raw: game, workDir, resultFile, wallMs } = await play<GameResult>({
    name, lua: 'requests.lua', jobLua: jobToLuaModule(job), copies: { 'planet.lua': 'planet.lua', 'stand_control.lua': 'control.lua' },
    files: {
      'watch_job.lua': `return ${toLua({ silentTicks: silentTicksFor(quick, job, products, catalog) + (blockTicks ?? 0), products, ...(takenShare && { taken }) })}\n`,
      'planet_job.lua': `return ${toLua({
        planet: surfaceId, outputFile: PLANET_FILE, seeds, ...(reseedSec && { reseed_until: reseedSec * 60 }), ...(lateSeed && { late_until: LATE_SEED_SEC * 60 })
      })}\n`
    },
    gameVersion: surfaceId ? 'space-age' : 'vanilla-2.0', maxTicks: job.maxWarmupTicks + job.measureTicks + 600 + (blockTicks ? blockTicks + RECOVER_TICKS + job.measureTicks : 0)
  }, quick);
  // An early-stopped run measured less than requested: rates are computed over the actual time.
  const stopped = !!game.ticks && game.ticks.measure < job.measureTicks;
  if (stopped) job.measureTicks = game.ticks!.measure;
  // What is not taken is not missing.
  for (const [index, { ports }] of job.blueprints.entries()) {
    for (const port of ports) if (port.direction === 'out' && port.resource in taken[index]!) port.ratePerSecond = taken[index]![port.resource]!;
  }
  const report = compareScenario({ id, label: id }, job, game, TOLERANCE, catalog);
  writeFileSync(path.join(workDir, 'report.txt'), `${formatScenarioReport(report, true)}\n`);
  return {
    buildProblems: [...(report.fatal ? [report.fatal] : []), ...report.blueprints.flatMap(({ buildProblems }) => buildProblems),
      ...planetProblems(artifact, game, path.join(path.dirname(resultFile), 'planet.json'), surfaceId, catalog)],
    products: flowsOf(report, products, targets), pumped, settled: report.settled, unsettledReason: report.unsettledReason, stopped,
    groups: report.blueprints.flatMap(({ id: block, machines }) => machines.map(({ recipe, machine, count, plannedCrafts: planned, actualCrafts, status }) =>
      ({ block, recipe, machine, count, planned, actual: actualCrafts, status }))),
    notes: report.blueprints.flatMap(({ failures }) => failures),
    gameMinutes: Math.round((report.warmupSeconds + report.measureSeconds) / 60), wallMs, workDir
  };
}

interface AquiloResult {
  fatal?: string;
  blocks: Array<{
    delivered: number; frozen: number; first?: { name: string; tick: number };
    probe?: Array<{ name: string; recipe?: string; rate?: number; status: Record<string, number> }>;
  }>;
}

/** Aquilo: the `aquilo.lua` stand (only the blueprint gives heat). The book's blueprints stand side by side in one game. */
async function measureAquilo({ name, quick, catalog, artifact, nodesOf, targets, products }: Context): Promise<RequestRun> {
  const mode = quick ? 'quick' : 'full';
  const cases = artifact.blocks.map((block, index) => {
    const { blockId, spatial } = block;
    const seeds = seedsOfBook({ blocks: [block] }, nodesOf, catalog);
    if (seeds.some(({ wait }) => wait)) throw new Error(`${blockId}: the Aquilo stand cannot seed a machine later than at the start`);
    // A target that stays in the machine (rocket parts): no port, crafts are counted.
    const kept = nodesOf(spatial).flatMap(({ recipeId, outputs }) => outputs.filter(({ itemId }) => targets.has(itemId)
      && spatial.entities.some((entity) => entity.recipeId === recipeId)));
    if (!products[index]!.length && kept.length) {
      const rate = kept.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
      return { blockId, fluid: false, seeds, internal: true, ...aquiloCase({ product: kept[0]!.itemId, rate }, spatial, catalog) };
    }
    const product = products[index]!.find((resource) => targets.has(resource)) ?? products[index]![0];
    if (!product) throw new Error(`${blockId}: no output for the Aquilo stand to count`);
    const ports = spatial.ports!.filter(({ direction, resourceId }) => direction === 'out' && resourceId === product);
    return { blockId, fluid: ports[0]!.kind === 'fluid', seeds, ...aquiloCase({ product, rate: ports.reduce((sum, port) => sum + port.ratePerSecond, 0) }, spatial, catalog) };
  });
  const { measure } = AQUILO_TICKS[mode];
  const warmup = cases.some(({ seeds }) => seeds.length) ? AQUILO_SEEDED_WARMUP[mode] : AQUILO_TICKS[mode].warmup;
  const { raw, workDir, wallMs } = await play<AquiloResult>({
    name, lua: 'aquilo.lua', jobLua: `return ${toLua({ cases, warmup, measure, tolerance: TOLERANCE, probe: true, outputFile: RESULT_FILE })}\n`,
    maxTicks: warmup + measure + 600
  }, quick);
  const groups = artifact.blocks.flatMap(({ blockId, spatial }, index): GroupState[] => {
    const planned = plannedCrafts(nodesOf(spatial), catalog);
    const byRecipe = new Map<string, { machine: string; count: number; actual: number; status: Record<string, number> }>();
    for (const { name: machine, recipe, rate = 0, status } of asArray<NonNullable<AquiloResult['blocks'][number]['probe']>[number]>(raw.blocks[index]?.probe)) {
      if (!recipe) continue;
      const group = byRecipe.get(recipe) ?? { machine, count: 0, actual: 0, status: {} };
      group.count++;
      // The game also counts the machine's built-in productivity cycles, the plan does not.
      group.actual += rate / (1 + (catalog.getEntity(machine).baseProductivity ?? 0));
      for (const [key, seconds] of Object.entries(status)) group.status[key] = (group.status[key] ?? 0) + seconds;
      byRecipe.set(recipe, group);
    }
    return [...byRecipe].map(([recipe, group]) => ({ block: blockId, recipe, planned: planned.get(recipe), ...group }));
  });
  return {
    buildProblems: [], settled: true, groups, workDir, wallMs, gameMinutes: Math.round((warmup + measure) / 3600),
    products: cases.map(({ blockId, product, rate, fluid }, index) => {
      const { delivered } = raw.blocks[index]!;
      return { block: blockId, resource: product, planned: rate, delivered, fluid, short: delivered < rate * (1 - TOLERANCE) };
    }),
    notes: raw.blocks.flatMap(({ frozen, first }, index) => (frozen > 0 ? [`${cases[index]!.blockId}: frozen entities after the warm-up, first ${first?.name}`] : []))
  };
}

/** Space platform: the `platformStand.lua` stand, one blueprint per game. */
async function measurePlatform({ id, name, quick, catalog, artifact, nodesOf, products }: Context): Promise<RequestRun> {
  const runs: RequestRun[] = [];
  for (const [index, { blockId, spatial }] of artifact.blocks.entries()) {
    const job = buildPlatformJob(id, spatial, nodesOf(spatial), catalog, quick ? { warmupTicks: QUICK.maxWarmupTicks, measureTicks: QUICK.measureTicks } : MEASURE_TICKS ? { measureTicks: MEASURE_TICKS } : {});
    const { raw, workDir, wallMs } = await play<PlatformMeasureResult & { fatal?: string }>({
      name: artifact.blocks.length > 1 ? path.join(name, String(index + 1)) : name, lua: 'platformStand.lua', jobLua: `return ${toLua(job)}\n`,
      maxTicks: job.warmupTicks + job.measureTicks + 600
    }, quick);
    const outputs = asArray<PlatformMeasureResult['before']['outputs'][number]>(raw.before.outputs);
    const flows = products[index]!.map((resource): ProductFlow => {
      const ports = outputs.filter((port) => port.resource === resource);
      const planned = ports.reduce((sum, port) => sum + port.planned, 0);
      const delivered = ports.reduce((sum, port) => sum + port.rate, 0);
      // The crusher returns the chunk at random: the tolerance of such a blueprint is three errors, as in the platform stand.
      const { sePct } = summarizeBlock(raw, job.probabilistic, resource);
      const foreign = [...new Set(ports.flatMap((port) => Object.keys(port.foreign ?? {})))];
      return {
        block: blockId, resource, planned, delivered, fluid: ports[0]?.kind === 'fluid',
        short: delivered < planned * (1 - Math.max(TOLERANCE, 3 * (sePct ?? 0) / 100)), ...(foreign.length && { foreign })
      };
    });
    const planned = plannedCrafts(nodesOf(spatial), catalog);
    const { importProblems } = summarizeBlock(raw, job.probabilistic);
    const running = (problem: string) => /^(0 crafts|foreign items)/.test(problem);
    runs.push({
      buildProblems: importProblems.filter((problem) => !running(problem)), notes: importProblems.filter(running), products: flows, settled: true,
      groups: asArray<PlatformMeasureResult['before']['machines'][number]>(raw.before.machines).filter(({ recipe }) => recipe).map(({ machine, recipe, count, crafts, statuses }) =>
        ({ block: blockId, recipe: recipe!, machine, count, planned: planned.get(recipe!), actual: crafts / raw.before.seconds, status: statuses })),
      gameMinutes: Math.round((job.warmupTicks + job.measureTicks) / 3600), wallMs, workDir
    });
  }
  const sum = (value: (run: RequestRun) => number) => runs.reduce((total, run) => total + value(run), 0);
  return {
    buildProblems: runs.flatMap(({ buildProblems }) => buildProblems), products: runs.flatMap((run) => run.products), settled: true,
    groups: runs.flatMap(({ groups }) => groups), notes: runs.flatMap(({ notes }) => notes),
    gameMinutes: sum(({ gameMinutes }) => gameMinutes), wallMs: sum(({ wallMs }) => wallMs), workDir: runs[0]!.workDir
  };
}

let vanilla: IGameDataCatalog | undefined;

/** The catalog the request was planned with (for Aquilo — with surface heating). */
export async function catalogOf(request: StandRequest, { intent }: GeneratedRequest): Promise<IGameDataCatalog> {
  if (request.gameVersion === 'vanilla') return vanilla ??= new VanillaCatalog();
  const base = await spaceAgeCatalog();
  return intent?.options.surfaceId === 'aquilo' ? surfaceCatalogFor(intent, base) : base;
}

/** Places the request's blueprints in the game on the stand of its surface. */
export async function measureRequest(request: StandRequest, generated: GeneratedRequest, quick: boolean, name: string, player: RequestPlayer = {}): Promise<RequestRun> {
  const { artifact, nodes, intent } = generated as Required<GeneratedRequest>;
  const surfaceId = request.gameVersion === 'space-age' ? intent.options.surfaceId ?? 'nauvis' : undefined;
  const targets = new Set(intent.targets?.map(({ itemId }) => itemId) ?? [intent.targetItem!]);
  const context: Context = {
    id: request.id, name, quick, ...player, reseedSec: request.reseedSec, surfaceId, catalog: await catalogOf(request, generated), artifact, nodes, targets,
    nodesOf: (spatial) => (spatial.production?.length ? spatial.production : nodes), products: productsOf(artifact, targets)
  };
  if (Object.values(player).some(Boolean) && (surfaceId === 'aquilo' || surfaceId === 'space-platform')) throw new Error(`the stand of ${surfaceId} gives the plan and takes everything`);
  return surfaceId === 'aquilo' ? measureAquilo(context) : surfaceId === 'space-platform' ? measurePlatform(context) : measurePlanet(context);
}
