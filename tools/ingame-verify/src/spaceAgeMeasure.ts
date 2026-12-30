import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { RESULT_FILE } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule, toLua } from './job.js';
import type { VerifyJob } from './job.js';
import { asArray, compareScenario, formatScenarioReport } from './report.js';
import type { GameBlueprintResult, GameMachineGroup, GameResult, ScenarioReport } from './report.js';
import { PLANET_FILE, runSpaceAgeGame } from './spaceAgeStand.js';

/**
 * Space Age measurements: the request is planned as the site plans Space Age requests (`HighsProductionSolver` with
 * `selectLoadouts`, catalog `loadSpaceAgeCatalog()`, `options.surfaceId`), and each book block is run separately on its
 * planet's surface: a planet has only one surface (`LuaPlanet.associate_surface`).
 */

/** The same timing parameters as the default stand (`cli.ts`). */
export const TIMING = {
  warmupTicks: 36_000, maxWarmupTicks: 432_000, measureTicks: 36_000,
  sampleTicks: 60, windowTicks: 1_800, settleWindows: 20, settleTolerance: 0.01
};
export const TOLERANCE = 0.025;
/** How long the stand repeats a bacteria seed that a stopped loop lost: the half hour the description names. */
export const LATE_SEED_SEC = 1_800;

export interface SpaceAgeScenario {
  id: string;
  label: string;
  planet: string;
  intent: ProductionIntent;
  /** Measure only blocks with these machines (the rest of the book, oil processing, is not placed). Without it — all. */
  machines?: readonly string[];
  /** The product the summary reports, and the length of the measurement when rare by-products would stretch it. */
  measure?: Pick<MeasureOptions, 'product' | 'measureTicks'>;
}

const options = (surfaceId: string, extra: Partial<ProductionIntent['options']> = {}): ProductionIntent['options'] => ({
  gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId, ...extra
});

export const ironPlate = (rate: number): ProductionIntent => ({ targets: [{ itemId: 'iron-plate', ratePerSecond: rate }], options: options('vulcanus') });

export function spaceAgeScenarios(ironMax: number): SpaceAgeScenario[] {
  return [
    ...(['iron', 'copper'] as const).map((metal) => {
      const rate = metal === 'iron' ? 1 : 30;
      return {
        id: `gleba-${metal}-buffer`, label: `Gleba ${metal} bacteria ${rate}/s`, planet: 'gleba',
        intent: {
          targets: [{ itemId: `${metal}-ore`, ratePerSecond: rate }],
          options: options('gleba', { suppliedItems: [{ itemId: `${metal}-bacteria` }] })
        }
      };
    }),
    { id: 'vulcanus-iron-1.01', label: 'Vulcanus iron-plate 1.01/s (one foundry per block)', planet: 'vulcanus', intent: ironPlate(1.01) },
    { id: 'vulcanus-iron-3.17', label: 'Vulcanus iron-plate 3.17/s', planet: 'vulcanus', intent: ironPlate(3.17) },
    { id: `vulcanus-iron-${ironMax}`, label: `Vulcanus iron-plate ${ironMax}/s (largest one-row casting block)`, planet: 'vulcanus', intent: ironPlate(ironMax) },
    {
      id: 'nauvis-cryo-plastic-7.83', label: 'Nauvis plastic-bar 7.83/s in cryogenic plants', planet: 'nauvis',
      intent: {
        targets: [{ itemId: 'plastic-bar', ratePerSecond: 7.83 }],
        // A request does not accept a fluid as supplied (`SUPPLIED_FLUID_UNSUPPORTED`), so the book's refinery gives the gas; the plastic block is measured.
        options: options('nauvis', { preferredMachines: ['cryogenic-plant'], suppliedItems: [{ itemId: 'coal' }] })
      },
      machines: ['cryogenic-plant']
    },
    {
      id: 'fulgora-em-circuit-7.83', label: 'Fulgora electronic-circuit 7.83/s in electromagnetic plants', planet: 'fulgora',
      intent: {
        targets: [{ itemId: 'electronic-circuit', ratePerSecond: 7.83 }],
        options: options('fulgora', { preferredMachines: ['electromagnetic-plant'], suppliedItems: [{ itemId: 'iron-plate' }, { itemId: 'copper-cable' }] })
      }
    },
    // The Space Age science packs as one blueprint (the gate), with the surface's machines as the
    // site sends them.
    ...(['compact-factory', 'main-bus'] as const).map((layoutMode) => ({
      id: `vulcanus-metallurgic-${layoutMode === 'main-bus' ? 'bus' : 'compact'}-0.1`,
      label: `Vulcanus metallurgic-science-pack 0.1/s, ${layoutMode}`, planet: 'vulcanus',
      intent: {
        layoutMode, targets: [{ itemId: 'metallurgic-science-pack', ratePerSecond: 0.1 }],
        options: options('vulcanus', { preferredMachines: [...spaceAgePreferredMachines.vulcanus] })
      }
    })),
    // One game hour, as for the other packs: the rarest recycler fraction would ask for days.
    ...(['compact-factory', 'main-bus'] as const).map((layoutMode) => ({
      id: `fulgora-electromagnetic-${layoutMode === 'main-bus' ? 'bus' : 'compact'}-0.1`,
      label: `Fulgora electromagnetic-science-pack 0.1/s, ${layoutMode}`, planet: 'fulgora',
      measure: { product: 'electromagnetic-science-pack', measureTicks: 216_000 },
      intent: {
        layoutMode, targets: [{ itemId: 'electromagnetic-science-pack', ratePerSecond: 0.1 }],
        options: options('fulgora', { preferredMachines: [...spaceAgePreferredMachines.fulgora] })
      }
    })),
    // The same two over ten game hours: 335 holmium ores an hour are a random draw of ±5.5 % (one sigma), ten hours ±1.7 %.
    // And the ten modules of 1/s, where an hour holds ten times the ore.
    ...([['compact-factory', 0.1, 10], ['main-bus', 0.1, 10], ['compact-factory', 1, 1]] as const).map(([layoutMode, rate, hours]) => ({
      id: `fulgora-electromagnetic-${layoutMode === 'main-bus' ? 'bus' : 'compact'}-${rate}${hours > 1 ? `-${hours}h` : ''}`,
      label: `Fulgora electromagnetic-science-pack ${rate}/s, ${layoutMode}, ${hours} h`, planet: 'fulgora',
      measure: { product: 'electromagnetic-science-pack', measureTicks: hours * 216_000 },
      intent: {
        layoutMode, targets: [{ itemId: 'electromagnetic-science-pack', ratePerSecond: rate }],
        options: options('fulgora', { preferredMachines: [...spaceAgePreferredMachines.fulgora] })
      }
    })),
    // Neighbours of the 0.1/s main-bus shortfall on the Vulcanus main bus.
    ...[0.05, 0.2, 0.5].map((rate) => ({
      id: `vulcanus-metallurgic-bus-${rate}`, label: `Vulcanus metallurgic-science-pack ${rate}/s, main-bus`, planet: 'vulcanus',
      intent: {
        layoutMode: 'main-bus' as const, targets: [{ itemId: 'metallurgic-science-pack', ratePerSecond: rate }],
        options: options('vulcanus', { preferredMachines: [...spaceAgePreferredMachines.vulcanus] })
      }
    })),
    {
      id: 'vulcanus-circuit-bus-1', label: 'Vulcanus electronic-circuit 1/s from molten iron and copper, main-bus', planet: 'vulcanus',
      intent: {
        layoutMode: 'main-bus', targets: [{ itemId: 'electronic-circuit', ratePerSecond: 1 }],
        options: options('vulcanus', { preferredMachines: [...spaceAgePreferredMachines.vulcanus] })
      }
    }
  ];
}

let engine: EngineOrchestrator | undefined;
let catalogPromise: Promise<IGameDataCatalog> | undefined;
export const spaceAgeCatalog = (): Promise<IGameDataCatalog> => (catalogPromise ??= loadSpaceAgeCatalog());

/** As on the site: HiGHS with loadout choice, composer's `fastFirst`. */
export async function plan(intent: ProductionIntent): Promise<{ artifact: ExportArtifact; nodes: readonly ProductionNode[] }> {
  engine ??= new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } });
  const { artifact, trace } = await engine.run(intent, await spaceAgeCatalog());
  return { artifact, nodes: trace.graph.nodes };
}

const machineRows = (spatial: SpatialBlueprintIR, machineId: string) =>
  new Set(spatial.entities.filter(({ prototypeId }) => prototypeId === machineId).map(({ ty }) => ty)).size;

/** Highest rate (to 1 %) at which the recipe block still has one machine row; as `largestOneRowRate` in the tests. */
export async function largestOneRow(intentOf: (rate: number) => ProductionIntent, recipeId: string, machineId: string): Promise<number> {
  const oneRow = async (rate: number) => {
    try {
      const { artifact } = await plan(intentOf(rate));
      const block = artifact.blocks.find(({ spatial }) => spatial.entities.some((entity) => entity.recipeId === recipeId));
      return !!block && machineRows(block.spatial, machineId) === 1;
    } catch {
      return false;
    }
  };
  let low = 1;
  let high = 2;
  if (!await oneRow(low)) throw new Error(`${recipeId}: not one row even at ${low}/s`);
  while (await oneRow(high) && high < 1e4) [low, high] = [high, high * 2];
  while (high / low > 1.01) {
    const middle = Math.sqrt(low * high);
    if (await oneRow(middle)) low = middle;
    else high = middle;
  }
  return Math.floor(low * 100) / 100;
}

export interface PlanetInfo {
  surfaces?: Array<{ name: string; mode: string; planet?: string; properties?: Record<string, number>; ignoreSurfaceConditions?: boolean }>;
  damage?: Record<string, number>;
  died?: Record<string, number>;
  samples?: Array<{ tick: number; surfaces: Record<string, { player: number; enemy: number }> }>;
  /** Items the stand put into machines before the run (`seeds`), by machine, item and inventory. */
  seeded?: Record<string, number>;
  /** Items put in again during the start (`MeasureOptions.reseedSec`) and the last tick it happened. */
  reseeded?: { items: Record<string, number>; last_tick?: number };
}

export interface Productivity {
  recipe: string;
  machine: string;
  /** From the engine plan: output per cycle per input ingredient. */
  planned: number;
  /** From game counters over the measurement: main product made / (first ingredient used / amount) / amount − 1. */
  observed?: number;
  /** `LuaEntity.productivity_bonus` of the group's machines. */
  entityBonus?: number;
  crafts?: number;
}

export interface BlockMeasurement {
  scenario: string;
  supply: 'planned' | 'unlimited';
  block: string;
  planet: string;
  surfaceMode?: string;
  properties?: Record<string, number>;
  product: string;
  planned: number;
  made?: number;
  delivered?: number;
  productivity: Productivity[];
  /** Entities, recipes and surface: an empty list means the game placed all that is in the blueprint. */
  importProblems: string[];
  damage: Record<string, number>;
  /** Items the stand seeded into machines (`MeasureOptions.seeds`). */
  seeded?: Record<string, number>;
  /** Items put in again during the start (`MeasureOptions.reseedSec`) and the last tick it happened. */
  reseeded?: { items: Record<string, number>; last_tick?: number };
  passed: boolean;
  report: ScenarioReport;
  text: string;
}

type Flows = Partial<Record<'item' | 'fluid', Record<string, { produced?: number; consumed?: number }>>>;

function productivity(node: ProductionNode, catalog: IGameDataCatalog, flows: Flows | undefined, groups: GameMachineGroup[], seconds: number): Productivity {
  const recipe = catalog.getRecipe(node.recipeId);
  const ingredient = recipe.ingredients[0]!;
  const result = recipe.results[0]!;
  const inputRate = node.inputs.find(({ itemId }) => itemId === ingredient.itemId)!.ratePerSec;
  const outputRate = node.outputs.find(({ itemId }) => itemId === result.itemId)!.ratePerSec;
  const planned = outputRate / (inputRate / ingredient.amount) / result.amount - 1;
  const kind = (fluid: boolean | undefined) => (fluid ? 'fluid' : 'item');
  const consumed = flows?.[kind(ingredient.isFluid)]?.[ingredient.itemId]?.consumed;
  const produced = flows?.[kind(result.isFluid)]?.[result.itemId]?.produced;
  const crafts = consumed !== undefined ? consumed / ingredient.amount : undefined;
  const group = groups.find(({ recipe: id }) => id === node.recipeId);
  return {
    recipe: node.recipeId, machine: node.machineId, planned,
    ...(crafts && produced !== undefined && { observed: produced / crafts / result.amount - 1, crafts: crafts / seconds }),
    ...(group && { entityBonus: group.productivityBonus })
  };
}

/** Whether the game placed every machine with the blueprint's recipe: it silently drops a recipe with a surface condition (`env` probe). */
export function recipeProblems(spatial: SpatialBlueprintIR, groups: GameMachineGroup[]): string[] {
  const expected = new Map<string, number>();
  for (const { prototypeId, recipeId } of spatial.entities) if (recipeId) expected.set(`${prototypeId}|${recipeId}`, (expected.get(`${prototypeId}|${recipeId}`) ?? 0) + 1);
  const actual = new Map(groups.map(({ machine, recipe, count }) => [`${machine}|${recipe ?? ''}`, count]));
  return [...expected].filter(([key, count]) => actual.get(key) !== count).map(([key, count]) => `${key}: ${actual.get(key) ?? 0} of ${count} machines have the recipe in the game`);
}

/**
 * Fewest cycles of the block's slowest recipe over the measurement. A `molten-iron-from-lava` foundry at 1.01 plates/s
 * does one cycle every 56 s: 11 cycles over 600 s, and product comes in batches of 250 and 125 (+50 % bonus), so phase
 * alone gave −7.2 %. 100 cycles is at most one batch in 100, i.e. ≤ 1 %.
 */
const MIN_CRAFTS = 100;

export function measureTicksFor(production: readonly ProductionNode[], catalog: IGameDataCatalog): number {
  const crafts = production.map((node) => {
    const [ingredient] = catalog.getRecipe(node.recipeId).ingredients;
    const input = ingredient && node.inputs.find(({ itemId }) => itemId === ingredient.itemId);
    return input ? input.ratePerSec / ingredient.amount : Infinity;
  });
  const slowest = Math.min(...crafts);
  const ticks = Number.isFinite(slowest) ? MIN_CRAFTS / slowest * 60 : 0;
  return Math.max(TIMING.measureTicks, Math.ceil(ticks / TIMING.windowTicks) * TIMING.windowTicks);
}

/**
 * The blueprint surface is the planet surface. Nauvis already has the game surface (`nauvis`), so the stand's lab surface
 * gets only its properties; they are checked against the dataset (the planet's `surfaceProperties` over defaults).
 */
export function onPlanet(surface: NonNullable<PlanetInfo['surfaces']>[number] | undefined, planet: string, catalog: IGameDataCatalog): boolean {
  if (!surface) return false;
  if (surface.mode === 'associated') return surface.planet === planet;
  const wanted = catalog.getSurface?.(planet)?.properties;
  return surface.mode === 'properties-copied' && !!wanted && !!surface.properties
    && Object.entries(wanted).every(([name, value]) => surface.properties![name] === value);
}

/** A seed the stand puts into every machine of a recipe before the run (a catalyst loop's start). */
export interface MachineSeed {
  machine: string;
  recipe: string;
  item: string;
  count: number;
  inventory: 'input' | 'fuel';
  /** Put in only once the machine holds its other solid ingredients for two crafts; again if it runs out during the first half hour. */
  wait?: boolean;
}

/** Options of `measureBlock` beyond the Space Age defaults. */
export interface MeasureOptions {
  /** Catalog the block was planned with (default: Space Age). */
  catalog?: IGameDataCatalog;
  /** Game mods (default: Space Age). */
  gameVersion?: 'vanilla-2.0' | 'space-age';
  seeds?: readonly MachineSeed[];
  /**
   * Put a seed again, once a minute until this second, into every machine that has run out of it, as a blueprint's
   * description may ask. The measurement starts no earlier than twice this time, so nothing it counts was put in by hand.
   */
  reseedSec?: number;
  /** Investigations only: seconds of the start for which `planet.json` records every burner machine each 10 s. */
  traceSec?: number;
  /** With `traceSec`: items whose places on belts are recorded once a minute. */
  traceItems?: readonly string[];
  /** Block every output after the first measurement, then reopen it and measure again. */
  block?: { blockTicks: number; recoverTicks: number };
  /** Longest warm-up before the measurement starts (default `TIMING.maxWarmupTicks`). */
  maxWarmupTicks?: number;
  /** The product the summary reports (default: the first product of the block's first recipe). */
  product?: string;
  /** Length of the measurement (default: 100 crafts of the slowest recipe). */
  measureTicks?: number;
}

export async function measureBlock(
  scenario: SpaceAgeScenario, artifact: ExportArtifact, index: number, nodes: readonly ProductionNode[], supply: 'planned' | 'unlimited' = 'planned',
  options: MeasureOptions = {}
): Promise<BlockMeasurement> {
  const catalog = options.catalog ?? await spaceAgeCatalog();
  const block = artifact.blocks[index]!;
  const single: ExportArtifact = { mode: 'compact-factory', blueprintString: block.blueprintString, blocks: [block] };
  const production = block.spatial.production?.length ? block.spatial.production : nodes;
  // Planned supply (`--supply planned` of the default stand): every input gets exactly the plan. With unlimited supply one
  // machine of a row works at full cap and output above plan says nothing about the plan; here the planned inputs must
  // give the planned outputs, so a shortfall shows if the game gives less productivity than the plan assumes.
  const job: VerifyJob = buildJob(single, production, TIMING, RESEARCH_PRESETS['engine-model'], RESULT_FILE, process.env.FBS_PROBE === '1', undefined,
    { plannedSupply: supply === 'planned', ...(options.block && { block: options.block }) });
  job.measureTicks = options.measureTicks ?? measureTicksFor(production, catalog);
  if (options.maxWarmupTicks) job.maxWarmupTicks = options.maxWarmupTicks;
  const lateSeed = options.seeds?.some(({ wait }) => wait);
  const seededSec = Math.max(options.reseedSec ?? 0, lateSeed ? LATE_SEED_SEC : 0);
  if (seededSec) {
    job.warmupTicks = Math.max(job.warmupTicks, Math.ceil(seededSec * 120 / TIMING.windowTicks) * TIMING.windowTicks);
    job.maxWarmupTicks = Math.max(job.maxWarmupTicks, job.warmupTicks);
  }
  const name = `${scenario.id}-${index + 1}-${block.blockId}${supply === 'planned' ? '+planned' : ''}${options.block ? `+block-${options.block.blockTicks}` : ''}`;
  const blocking = options.block ? options.block.blockTicks + options.block.recoverTicks + job.measureTicks : 0;
  const { files, outcome } = await runSpaceAgeGame({
    name, lua: 'planet.lua', jobLua: jobToLuaModule(job), copies: { 'stand_control.lua': 'control.lua' },
    files: { 'planet_job.lua': `return ${toLua({ planet: scenario.planet, outputFile: PLANET_FILE, ...(scenario.intent.options.beltStackSize && { belt_stack_size: scenario.intent.options.beltStackSize }), seeds: [...options.seeds ?? []], ...(options.reseedSec && { reseed_until: options.reseedSec * 60 }), ...(lateSeed && { late_until: LATE_SEED_SEC * 60 }), ...(options.traceSec && { trace_until: options.traceSec * 60, trace_items: [...options.traceItems ?? []] }) })}\n` },
    ...(options.gameVersion && { gameVersion: options.gameVersion }),
    maxTicks: job.maxWarmupTicks + job.measureTicks + blocking + 600, timeoutMs: 90 * 60_000
  });
  if (!existsSync(files.resultFile)) throw new Error(`${name}: no result (exit ${outcome.exitCode}, timedOut ${outcome.timedOut})\n${outcome.logTail}`);
  const game = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
  const planetFile = path.join(path.dirname(files.resultFile), 'planet.json');
  const planet = (existsSync(planetFile) ? JSON.parse(readFileSync(planetFile, 'utf8')) : {}) as PlanetInfo;
  const report = compareScenario({ id: name, label: `${scenario.label}: ${block.label}` }, job, game, TOLERANCE, catalog);
  const text = formatScenarioReport(report, true);
  writeFileSync(path.join(files.workDir, 'report.txt'), `${text}\n`);
  const result = asArray<GameBlueprintResult>(game.blueprints)[0];
  const groups = asArray<GameMachineGroup>(result?.machines);
  const seconds = job.measureTicks / 60;
  const [surface] = planet.surfaces ?? [];
  const samples = (planet.samples ?? []).map(({ surfaces }) => surfaces['fbs-1']?.player).filter((count): count is number => count !== undefined);
  // The block's main product is the first product of the recipe of its first node (`casting-iron` → `iron-plate`).
  const main = options.product ?? catalog.getRecipe(production[0]!.recipeId).results[0]!.itemId;
  const out = job.blueprints[0]!.ports.find(({ direction, resource }) => direction === 'out' && resource === main)
    ?? job.blueprints[0]!.ports.find(({ direction }) => direction === 'out')!;
  const total = report.blueprints[0]?.totals.find(({ direction, resource }) => direction === 'out' && resource === out.resource);
  const importProblems = [
    ...(report.blueprints[0]?.buildProblems ?? []),
    ...recipeProblems(block.spatial, groups),
    ...(onPlanet(surface, scenario.planet, catalog) ? [] : [`surface ${surface?.name}: ${surface?.mode}, planet ${surface?.planet ?? 'none'}`]),
    ...(samples.length > 1 && Math.min(...samples) !== Math.max(...samples) ? [`player entities on the surface changed: ${Math.max(...samples)} → ${Math.min(...samples)}`] : [])
  ];
  const measurement: BlockMeasurement = {
    scenario: scenario.id, supply, block: block.blockId, planet: scenario.planet, surfaceMode: surface?.mode, properties: surface?.properties,
    product: out.resource, planned: total?.planned ?? out.ratePerSecond, made: total?.statistics, delivered: total?.actual,
    productivity: production.map((node) => productivity(node, catalog, result?.flows as Flows | undefined, groups, seconds)),
    importProblems, damage: planet.damage ?? {}, ...(planet.seeded && { seeded: planet.seeded }), ...(planet.reseeded && { reseeded: planet.reseeded }), passed: report.passed && importProblems.length === 0, report, text
  };
  writeFileSync(path.join(files.workDir, 'measurement.json'), JSON.stringify({ ...measurement, report: undefined }, null, 2));
  return measurement;
}
