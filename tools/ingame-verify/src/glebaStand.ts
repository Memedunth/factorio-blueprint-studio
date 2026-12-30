import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spaceAgePreferredMachines } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import type {
  ExportArtifact, IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR
} from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { LOOP_BLOCK, seedsOf } from './catalystLoops.js';
import { RESULT_FILE } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule, toLua } from './job.js';
import type { VerifyJob, VerifyTiming } from './job.js';
import { linkBook } from './link.js';
import { asArray, compareScenario, formatScenarioReport } from './report.js';
import type {
  GameBlueprintResult, GameMachineGroup, GameResult, RecoveryReport, ScenarioReport
} from './report.js';
import { onPlanet, spaceAgeCatalog, TOLERANCE } from './spaceAgeMeasure.js';
import type { MachineSeed } from './spaceAgeMeasure.js';
import { PLANET_FILE, runSpaceAgeGame } from './spaceAgeStand.js';
import { TOOL_DIR } from './stand.js';

/**
 * Stand for Gleba blocks (and `fish-breeding` on Nauvis, where pressure = 1000 allows it):
 *   1. Fueled biochamber blocks: bioflux, yumako-processing, jellynut-processing, heavy-oil-cracking;
 *   2. Bacteria cultivation closed loops: iron-bacteria-cultivation, copper-bacteria-cultivation;
 *   3. Full `agricultural-science-pack` blueprint book (linked), 60 minutes of game time, spoilage audit;
 *   4. `fish-breeding` in biochamber: verify whether `ignored_by_productivity` applies on a recipe closed to
 *      productivity (plan = 1.5 net fish/craft; if game gives 2.5 net fish/craft, record as discrepancy);
 *   5. Every scenario repeated with outputs blocked for 10 minutes (36 000 ticks) and reopened.
 *
 * Does not touch `control.lua`, `job.ts`, `report.ts`, or `planet.lua`.
 */

const BASE_TIMING: VerifyTiming = {
  warmupTicks: 36_000,
  maxWarmupTicks: 432_000,
  measureTicks: 36_000,
  sampleTicks: 60,
  windowTicks: 1_800,
  settleWindows: 20,
  settleTolerance: 0.01
};

const LOOP_MAX_WARMUP_TICKS = 864_000;
const AG_SCIENCE_MEASURE_TICKS = 216_000; // 60 minutes of game time
const MIN_CRAFTS = 100;
const LINK_MOD = path.join(TOOL_DIR, 'lua', 'link-mod');
const OUT = path.join(TOOL_DIR, '.work', 'space-age');

export type GlebaGroup = 'biochamber' | 'bacteria' | 'book' | 'fish';

export interface GlebaScenario {
  id: string;
  label: string;
  group: GlebaGroup;
  /** Planet surface on which the block(s) run in the game. */
  planet: string;
  intent: ProductionIntent;
  /** Primary output item ID to judge against plan (explicit because e.g. yumako-processing results[0] is seed). */
  primaryProduct: string;
  /** Extract only the block whose entities use this recipe (e.g. heavy-oil-cracking from oil plan). */
  extractRecipe?: string;
  /** Optional stochastic byproduct items (e.g. yumako-seed, jellynut-seed at 2% per craft). */
  byproductSeeds?: readonly { itemId: string; chancePerCraft: number }[];
  /** Link all blocks of the book into a single game run via `linkBook`. */
  linkedBook?: boolean;
  /** Override measure ticks when unblocked (60 min for agricultural-science-pack book). */
  measureTicks?: number;
  /** Override max warmup ticks (up to 4 h for hold loops). */
  maxWarmupTicks?: number;
  /**
   * Optional minimal cold-start kickstart seeds used only if the block descriptions do not already seed
   * the cross-block dependency (e.g. `nutrients-from-bioflux` needing 5 bioflux to kickstart the book).
   */
  kickstartSeeds?: readonly MachineSeed[];
  /** Recipe ID whose per-craft fish balance is explicitly checked against `ignored_by_productivity`. */
  fishBreedingCheck?: boolean;
}

const glebaOpts = (extra: Partial<ProductionIntent['options']> = {}): ProductionIntent['options'] => ({
  gameVersion: 'space-age',
  beltTier: 'red',
  outputMode: 'blueprint-book',
  surfaceId: 'gleba',
  preferredMachines: [...spaceAgePreferredMachines.gleba],
  ...extra
});

export const AG_SCIENCE_KICKSTART_SEEDS: readonly MachineSeed[] = [
  { machine: 'biochamber', recipe: 'nutrients-from-bioflux', item: 'bioflux', count: 5, inventory: 'input' }
];

export function glebaScenarios(): GlebaScenario[] {
  return [
    {
      id: 'gleba-bioflux',
      label: 'Gleba bioflux 3.17/s in fueled biochamber',
      group: 'biochamber',
      planet: 'gleba',
      primaryProduct: 'bioflux',
      intent: {
        targets: [{ itemId: 'bioflux', ratePerSecond: 3.17 }],
        options: glebaOpts({
          suppliedItems: [{ itemId: 'yumako-mash' }, { itemId: 'jelly' }, { itemId: 'nutrients' }]
        })
      }
    },
    {
      id: 'gleba-yumako',
      label: 'Gleba yumako-processing (7.83 yumako-mash/s) in fueled biochamber',
      group: 'biochamber',
      planet: 'gleba',
      primaryProduct: 'yumako-mash',
      byproductSeeds: [{ itemId: 'yumako-seed', chancePerCraft: 0.02 }],
      intent: {
        targets: [{ itemId: 'yumako-mash', ratePerSecond: 7.83 }],
        options: glebaOpts({
          suppliedItems: [{ itemId: 'nutrients' }]
        })
      }
    },
    {
      id: 'gleba-jellynut',
      label: 'Gleba jellynut-processing (14.37 jelly/s) in fueled biochamber',
      group: 'biochamber',
      planet: 'gleba',
      primaryProduct: 'jelly',
      byproductSeeds: [{ itemId: 'jellynut-seed', chancePerCraft: 0.02 }],
      intent: {
        targets: [{ itemId: 'jelly', ratePerSecond: 14.37 }],
        options: glebaOpts({
          suppliedItems: [{ itemId: 'nutrients' }]
        })
      }
    },
    {
      id: 'gleba-cracking',
      label: 'Gleba heavy-oil-cracking in fueled biochamber with cracking control',
      group: 'biochamber',
      planet: 'gleba',
      primaryProduct: 'light-oil',
      extractRecipe: 'heavy-oil-cracking',
      // Fluids cannot be passed via `suppliedItems` (`SUPPLIED_FLUID_UNSUPPORTED`), so plan oil on Nauvis
      // with biochamber preferred and extract the `heavy-oil-cracking` block to run on Gleba (no surfaceConditions).
      intent: {
        targets: [{ itemId: 'petroleum-gas', ratePerSecond: 250 }],
        options: {
          gameVersion: 'space-age',
          beltTier: 'red',
          outputMode: 'blueprint-book',
          surfaceId: 'nauvis',
          preferredMachines: ['biochamber', 'oil-refinery', 'chemical-plant'],
          suppliedItems: [{ itemId: 'nutrients' }]
        }
      }
    },
    {
      id: 'gleba-iron-bacteria',
      label: 'Gleba iron-bacteria-cultivation 3.17/s closed loop',
      group: 'bacteria',
      planet: 'gleba',
      primaryProduct: 'iron-bacteria',
      maxWarmupTicks: LOOP_MAX_WARMUP_TICKS,
      intent: {
        targets: [{ itemId: 'iron-bacteria', ratePerSecond: 3.17 }],
        options: glebaOpts({
          suppliedItems: [{ itemId: 'bioflux' }, { itemId: 'nutrients' }]
        })
      }
    },
    {
      id: 'gleba-copper-bacteria',
      label: 'Gleba copper-bacteria-cultivation 3.17/s closed loop',
      group: 'bacteria',
      planet: 'gleba',
      primaryProduct: 'copper-bacteria',
      maxWarmupTicks: LOOP_MAX_WARMUP_TICKS,
      intent: {
        targets: [{ itemId: 'copper-bacteria', ratePerSecond: 3.17 }],
        options: glebaOpts({
          suppliedItems: [{ itemId: 'bioflux' }, { itemId: 'nutrients' }]
        })
      }
    },
    {
      id: 'gleba-ag-science-book',
      label: 'Gleba agricultural-science-pack 1/s full linked book (60 min)',
      group: 'book',
      planet: 'gleba',
      primaryProduct: 'agricultural-science-pack',
      byproductSeeds: [
        { itemId: 'yumako-seed', chancePerCraft: 0.02 },
        { itemId: 'jellynut-seed', chancePerCraft: 0.02 }
      ],
      linkedBook: true,
      measureTicks: AG_SCIENCE_MEASURE_TICKS,
      maxWarmupTicks: LOOP_MAX_WARMUP_TICKS,
      kickstartSeeds: AG_SCIENCE_KICKSTART_SEEDS,
      intent: {
        targets: [{ itemId: 'agricultural-science-pack', ratePerSecond: 1 }],
        options: glebaOpts()
      }
    },
    {
      id: 'nauvis-fish-breeding',
      label: 'Nauvis fish-breeding 0.2 raw-fish/s in biochamber (ignored_by_productivity check)',
      group: 'fish',
      planet: 'nauvis',
      primaryProduct: 'raw-fish',
      maxWarmupTicks: LOOP_MAX_WARMUP_TICKS,
      fishBreedingCheck: true,
      intent: {
        targets: [{ itemId: 'raw-fish', ratePerSecond: 0.2 }],
        options: {
          gameVersion: 'space-age',
          beltTier: 'red',
          outputMode: 'blueprint-book',
          surfaceId: 'nauvis',
          preferredMachines: ['biochamber'],
          suppliedItems: [{ itemId: 'nutrients' }]
        }
      }
    }
  ];
}

export interface PlannedGlebaScenario {
  artifact: ExportArtifact;
  nodes: readonly ProductionNode[];
  catalog: IGameDataCatalog;
  seeds: MachineSeed[];
  kickstartApplied: MachineSeed[];
  links?: ReturnType<typeof linkBook>['links'];
  linkNotes: string[];
  /** Extracted block index within the original book when `extractRecipe` is used. */
  originalBlockIndex?: number;
}

type Flows = Partial<Record<'item' | 'fluid', Record<string, { produced?: number; consumed?: number }>>>;

interface PlanetInfo {
  surfaces?: Array<{ name: string; mode: string; planet?: string; properties?: Record<string, number>; ignoreSurfaceConditions?: boolean }>;
  damage?: Record<string, number>;
  died?: Record<string, number>;
  samples?: Array<{ tick: number; surfaces: Record<string, { player: number; enemy: number }> }>;
  seeded?: Record<string, number>;
}

interface ProbeEntity {
  name: string;
  type: string;
  tx: number;
  ty: number;
  recipe?: string;
  status?: string;
  held?: string;
  lines?: Record<string, Record<string, number>> | Array<Record<string, number>>;
  craftsPerSecond?: number;
  shortageFraction?: number;
}

interface ProbeFile {
  entities?: ProbeEntity[];
  series?: unknown[];
}

export interface SeedStat {
  itemId: string;
  expected: number;
  actual: number;
  sigma: number;
  zScore?: number;
}

export interface FishBreedingAnalysis {
  crafts: number;
  waterConsumed: number;
  grossFishProduced: number;
  fishConsumed: number;
  netFishProduced: number;
  deliveredFish: number;
  grossFishPerCraft: number;
  consumedFishPerCraft: number;
  netFishPerCraft: number;
  deliveredFishPerCraft: number;
  entityBonus?: number;
  plannedNetPerCraft: number;
  expectedGrossPerCraft: number;
  /** Matches `plan` (1.5), `no-ignored` (2.5), `no-base-prod` (1.0), or `other`. */
  verdict: 'matches-plan-1.5' | 'discrepancy-2.5' | 'discrepancy-1.0' | 'other';
  matchesPlan: boolean;
}

export interface SpoilageProbeAudit {
  spoilageProduced: number;
  foreignAtOutputs: Record<string, number>;
  beltSpoilageItems: Record<string, number>;
  beltOreFromSpoilage: Record<string, number>;
  insertersHoldingSpoilage: number;
  machineStatuses: Record<string, number>;
  stuckMachines: Array<{ name: string; recipe?: string; status: string; tx: number; ty: number; shortageFraction?: number }>;
}

export interface GlebaProductivityRow {
  blockId: string;
  recipe: string;
  machine: string;
  planned: number;
  observed?: number;
  entityBonus?: number;
  craftsPerSec?: number;
}

export interface GlebaMeasurement {
  scenario: string;
  group: GlebaGroup;
  planet: string;
  blocked: boolean;
  measureTicks: number;
  warmupTicks: number;
  settled?: boolean;
  unsettledReason?: string;
  blockIds: string[];
  primaryProduct: string;
  planned: number;
  made?: number;
  delivered?: number;
  firstHalf?: number;
  secondHalf?: number;
  deviationPct?: number;
  productivity: GlebaProductivityRow[];
  seeds: MachineSeed[];
  kickstartApplied: MachineSeed[];
  seeded?: Record<string, number>;
  linkNotes: string[];
  seedStats: SeedStat[];
  fishBreeding?: FishBreedingAnalysis;
  spoilageAudit: SpoilageProbeAudit;
  enemyMax: number;
  importProblems: string[];
  damage: Record<string, number>;
  recovery?: RecoveryReport;
  passed: boolean;
  passedDelivery: boolean;
  /** Why the delivery failed; random by-products are judged by `deliveryVerdict`. */
  deliveryFailures: string[];
  text: string;
}

/** Pure helper: binomial standard deviation and z-score for probabilistic seed byproducts (e.g. yumako-seed). */
export function seedSigma(
  crafts: number,
  chancePerCraft: number,
  productivityBonus: number,
  actual: number
): Omit<SeedStat, 'itemId'> {
  const expected = crafts * chancePerCraft * (1 + productivityBonus);
  // Productivity bonus adds an independent cycle of expected p*prod; variance is approximated as Bernoulli sum.
  const variance = crafts * (1 + productivityBonus) * chancePerCraft * (1 - chancePerCraft);
  const sigma = Math.sqrt(Math.max(0, variance));
  const zScore = sigma > 0 ? (actual - expected) / sigma : undefined;
  return { expected, actual, sigma, ...(zScore !== undefined && { zScore }) };
}

/** A random output passes within this many standard errors, as on the platform stand (`platformStand.ts`). */
export const RANDOM_OUTPUT_SIGMAS = 3;

/**
 * Delivery verdict of a scenario with random by-products (seeds, 2 % per craft). The plain tolerance cannot judge them:
 * in 60 minutes jellynut-processing makes 3 528 draws, so 70.6 ± 8.3 seeds, and 2.5 % is a fifth of that standard
 * error; a perfect factory fails it in about four runs of ten. `compareBlueprint` therefore already judges a random
 * output by the crafts of its recipe (at the plain tolerance) and by delivered = produced; only the totals of a linked
 * factory (`factoryFailures`) still use the plain one. Here such a total passes on those module verdicts, and every
 * random output, linked or not, must also lie within three standard errors of what the measured crafts should give.
 */
export function deliveryVerdict(report: ScenarioReport, seedStats: readonly SeedStat[]): { passed: boolean; failures: string[] } {
  const random = new Set(seedStats.map(({ itemId }) => itemId));
  const factoryShort = (report.factory ?? []).filter(({ direction, status }) => direction === 'out' && status === 'short');
  const failures = [
    ...factoryShort.filter(({ resource }) => !random.has(resource)).map(({ resource }) => `${resource}: factory output below plan`),
    ...seedStats.filter(({ zScore }) => Math.abs(zScore ?? 0) > RANDOM_OUTPUT_SIGMAS)
      .map(({ itemId, actual, expected, zScore }) => `${itemId}: ${actual.toFixed(0)} of ${expected.toFixed(1)} expected (${zScore!.toFixed(2)} sigma)`),
    ...(report.fatal ? [report.fatal] : []),
    ...(report.settleFailures ?? []),
    ...report.blueprints.filter(({ passed }) => !passed).map(({ id }) => `${id}: blueprint failed`)
  ];
  return { passed: report.blueprints.length > 0 && failures.length === 0, failures };
}

/**
 * Pure helper: analyze `fish-breeding` flows per craft against `ignored_by_productivity`.
 * Recipe: `2 raw-fish + 100 nutrients + 100 water -> 3 raw-fish (ignored_by_productivity: 2)`.
 * With biochamber `+50 %` baseProductivity:
 *   - If `ignored_by_productivity` applies: gross = 2 + 1 * 1.5 = 3.5, net = 1.5
 *   - If `ignored_by_productivity` does NOT apply: gross = 3 * 1.5 = 4.5, net = 2.5
 *   - If `baseProductivity` does NOT apply: gross = 3.0, net = 1.0
 */
export function analyzeFishBreeding(
  flows: Flows | undefined,
  deliveredFish: number,
  entityBonus?: number,
  plannedNetPerCraft = 1.5
): FishBreedingAnalysis | undefined {
  const waterConsumed = flows?.fluid?.water?.consumed ?? 0;
  const crafts = waterConsumed / 100;
  if (!(crafts > 0)) return undefined;
  const grossFishProduced = flows?.item?.['raw-fish']?.produced ?? 0;
  const fishConsumed = flows?.item?.['raw-fish']?.consumed ?? 0;
  const netFishProduced = grossFishProduced - fishConsumed;
  const grossFishPerCraft = grossFishProduced / crafts;
  const consumedFishPerCraft = fishConsumed / crafts;
  const netFishPerCraft = netFishProduced / crafts;
  const deliveredFishPerCraft = deliveredFish / crafts;
  const close = (a: number, b: number) => Math.abs(a - b) <= 0.05;
  let verdict: FishBreedingAnalysis['verdict'] = 'other';
  if (close(netFishPerCraft, plannedNetPerCraft)) verdict = 'matches-plan-1.5';
  else if (close(netFishPerCraft, 2.5)) verdict = 'discrepancy-2.5';
  else if (close(netFishPerCraft, 1.0)) verdict = 'discrepancy-1.0';
  return {
    crafts,
    waterConsumed,
    grossFishProduced,
    fishConsumed,
    netFishProduced,
    deliveredFish,
    grossFishPerCraft,
    consumedFishPerCraft,
    netFishPerCraft,
    deliveredFishPerCraft,
    ...(entityBonus !== undefined && { entityBonus }),
    plannedNetPerCraft,
    expectedGrossPerCraft: plannedNetPerCraft + 2,
    verdict,
    matchesPlan: verdict === 'matches-plan-1.5'
  };
}

/** Pure helper: audit spoilage, foreign items, belt backups, and stuck machines from game report + probes. */
export function auditSpoilageAndProbe(
  blueprints: readonly (GameBlueprintResult | undefined)[],
  reportBlueprints: ScenarioReport['blueprints'],
  probes: readonly (ProbeFile | undefined)[]
): SpoilageProbeAudit {
  let spoilageProduced = 0;
  const foreignAtOutputs: Record<string, number> = {};
  const beltSpoilageItems: Record<string, number> = {};
  const beltOreFromSpoilage: Record<string, number> = {};
  let insertersHoldingSpoilage = 0;
  const machineStatuses: Record<string, number> = {};
  const stuckMachines: SpoilageProbeAudit['stuckMachines'] = [];

  const add = (map: Record<string, number>, key: string, amount: number) => {
    if (amount > 0) map[key] = (map[key] ?? 0) + amount;
  };

  for (const bp of blueprints) {
    const flows = bp?.flows as Flows | undefined;
    spoilageProduced += flows?.item?.spoilage?.produced ?? 0;
  }
  for (const bpReport of reportBlueprints) {
    for (const portRow of bpReport.ports) {
      if (portRow.port.direction !== 'out') continue;
      for (const [item, count] of Object.entries(portRow.foreign)) add(foreignAtOutputs, item, count);
    }
  }
  for (const probe of probes) {
    for (const entity of probe?.entities ?? []) {
      if (entity.type === 'transport-belt' || entity.type === 'underground-belt' || entity.type === 'splitter') {
        const lines = entity.lines ? (Array.isArray(entity.lines) ? entity.lines : Object.values(entity.lines)) : [];
        for (const contents of lines) {
          if (!contents) continue;
          add(beltSpoilageItems, 'spoilage', contents.spoilage ?? 0);
          add(beltOreFromSpoilage, 'iron-ore', contents['iron-ore'] ?? 0);
          add(beltOreFromSpoilage, 'copper-ore', contents['copper-ore'] ?? 0);
        }
      } else if (entity.type === 'inserter' && entity.held === 'spoilage') {
        insertersHoldingSpoilage += 1;
      } else if (entity.type === 'machine') {
        const status = entity.status ?? 'unknown';
        add(machineStatuses, status, 1);
        if (status !== 'working') {
          stuckMachines.push({
            name: entity.name,
            ...(entity.recipe && { recipe: entity.recipe }),
            status,
            tx: entity.tx,
            ty: entity.ty,
            ...(entity.shortageFraction !== undefined && { shortageFraction: entity.shortageFraction })
          });
        }
      }
    }
  }
  return {
    spoilageProduced,
    foreignAtOutputs,
    beltSpoilageItems,
    beltOreFromSpoilage,
    insertersHoldingSpoilage,
    machineStatuses,
    stuckMachines
  };
}

function trySeedsForBlock(spatial: SpatialBlueprintIR): MachineSeed[] {
  const line = spatial.description?.split('\n').find((text) => text.startsWith('Seed per '));
  if (!line) return [];
  const recipeId = spatial.production?.[0]?.recipeId
    ?? spatial.entities.find((entity) => entity.recipeId)?.recipeId;
  if (!recipeId) return [];
  return seedsOf(spatial, recipeId);
}

function recipeProblems(spatial: SpatialBlueprintIR, groups: GameMachineGroup[]): string[] {
  const expected = new Map<string, number>();
  for (const { prototypeId, recipeId } of spatial.entities) {
    if (recipeId) expected.set(`${prototypeId}|${recipeId}`, (expected.get(`${prototypeId}|${recipeId}`) ?? 0) + 1);
  }
  const actual = new Map(groups.map(({ machine, recipe, count }) => [`${machine}|${recipe ?? ''}`, count]));
  return [...expected]
    .filter(([key, count]) => actual.get(key) !== count)
    .map(([key, count]) => `${key}: ${actual.get(key) ?? 0} of ${count} machines have the recipe in the game`);
}

function measureTicksFor(production: readonly ProductionNode[], catalog: IGameDataCatalog, minTicks: number): number {
  const crafts = production.map((node) => {
    const [ingredient] = catalog.getRecipe(node.recipeId).ingredients;
    const input = ingredient && node.inputs.find(({ itemId }) => itemId === ingredient.itemId);
    return input ? input.ratePerSec / ingredient.amount : Infinity;
  });
  const slowest = Math.min(...crafts);
  const ticks = Number.isFinite(slowest) && slowest > 0 ? (MIN_CRAFTS / slowest) * 60 : 0;
  return Math.max(minTicks, BASE_TIMING.measureTicks, Math.ceil(ticks / BASE_TIMING.windowTicks) * BASE_TIMING.windowTicks);
}

function productivityRow(
  blockId: string,
  node: ProductionNode,
  catalog: IGameDataCatalog,
  flows: Flows | undefined,
  groups: GameMachineGroup[],
  seconds: number,
  preferredProduct?: string
): GlebaProductivityRow {
  const recipe = catalog.getRecipe(node.recipeId);
  const ingredient = recipe.ingredients[0]!;
  const result = (preferredProduct ? recipe.results.find((r) => r.itemId === preferredProduct) : undefined) ?? recipe.results[0]!;
  const inputRate = node.inputs.find(({ itemId }) => itemId === ingredient.itemId)?.ratePerSec;
  const outputRate = node.outputs.find(({ itemId }) => itemId === result.itemId)?.ratePerSec;
  const planned = inputRate && outputRate !== undefined
    ? outputRate / (inputRate / ingredient.amount) / result.amount - 1
    : 0;
  const kind = (fluid: boolean | undefined) => (fluid ? 'fluid' : 'item');
  const consumed = flows?.[kind(ingredient.isFluid)]?.[ingredient.itemId]?.consumed;
  const produced = flows?.[kind(result.isFluid)]?.[result.itemId]?.produced;
  const crafts = consumed !== undefined ? consumed / ingredient.amount : undefined;
  const group = groups.find(({ recipe: id }) => id === node.recipeId);
  return {
    blockId,
    recipe: node.recipeId,
    machine: node.machineId,
    planned,
    ...(crafts && produced !== undefined && {
      observed: produced / crafts / result.amount - 1,
      craftsPerSec: crafts / seconds
    }),
    ...(group && { entityBonus: group.productivityBonus })
  };
}

let cachedEngine: EngineOrchestrator | undefined;

export async function planGlebaScenario(
  scenario: GlebaScenario,
  options: { applyKickstart?: boolean } = {}
): Promise<PlannedGlebaScenario> {
  const catalog = await spaceAgeCatalog();
  cachedEngine ??= new EngineOrchestrator({
    solver: new HighsProductionSolver({ selectLoadouts: true }),
    compact: { fastFirst: true }
  });
  const { artifact: rawArtifact, trace } = await cachedEngine.run(scenario.intent, catalog);
  const nodes = trace.graph.nodes;

  let artifact = rawArtifact;
  let originalBlockIndex: number | undefined;
  if (scenario.extractRecipe) {
    const idx = rawArtifact.blocks.findIndex(({ spatial }) =>
      spatial.entities.some((entity) => entity.recipeId === scenario.extractRecipe)
    );
    if (idx < 0) throw new Error(`${scenario.id}: no block with recipe ${scenario.extractRecipe}`);
    originalBlockIndex = idx;
    const block = rawArtifact.blocks[idx]!;
    artifact = { mode: 'compact-factory', blueprintString: block.blueprintString, blocks: [block] };
  }

  const seeds: MachineSeed[] = [];
  for (const block of artifact.blocks) seeds.push(...trySeedsForBlock(block.spatial));

  const kickstartApplied: MachineSeed[] = [];
  if (options.applyKickstart !== false && scenario.kickstartSeeds?.length) {
    for (const seed of scenario.kickstartSeeds) {
      const alreadySeeded = seeds.some((existing) =>
        existing.recipe === seed.recipe && existing.item === seed.item && existing.inventory === seed.inventory
      );
      if (!alreadySeeded) {
        seeds.push(seed);
        kickstartApplied.push(seed);
      }
    }
  }

  if (scenario.linkedBook) {
    const linked = linkBook(artifact, catalog, true);
    return {
      artifact: linked.artifact,
      nodes,
      catalog,
      seeds,
      kickstartApplied,
      links: linked.links,
      linkNotes: linked.notes,
      ...(originalBlockIndex !== undefined && { originalBlockIndex })
    };
  }

  return {
    artifact,
    nodes,
    catalog,
    seeds,
    kickstartApplied,
    linkNotes: [],
    ...(originalBlockIndex !== undefined && { originalBlockIndex })
  };
}

export function buildGlebaJob(
  scenario: GlebaScenario,
  planned: PlannedGlebaScenario,
  blocked: boolean
): VerifyJob {
  const { artifact, nodes, catalog, links } = planned;
  const fallback = artifact.blocks.length === 1 && artifact.blocks[0]!.spatial.production?.length
    ? artifact.blocks[0]!.spatial.production
    : nodes;
  const job = buildJob(
    artifact,
    fallback,
    BASE_TIMING,
    RESEARCH_PRESETS['engine-model'],
    RESULT_FILE,
    true,
    undefined,
    {
      plannedSupply: true,
      ...(links && { links }),
      ...(blocked && { block: LOOP_BLOCK })
    }
  );
  const allNodes = artifact.blocks.flatMap(({ spatial }) => spatial.production ?? []);
  const minTicks = blocked ? BASE_TIMING.measureTicks : (scenario.measureTicks ?? BASE_TIMING.measureTicks);
  job.measureTicks = measureTicksFor(allNodes.length ? allNodes : nodes, catalog, minTicks);
  if (scenario.maxWarmupTicks) job.maxWarmupTicks = scenario.maxWarmupTicks;
  return job;
}

export async function measureGlebaScenario(
  scenario: GlebaScenario,
  blocked: boolean,
  options: { applyKickstart?: boolean; suffix?: string } = {}
): Promise<GlebaMeasurement> {
  const planned = await planGlebaScenario(scenario, { applyKickstart: options.applyKickstart });
  const { artifact, catalog, seeds, kickstartApplied, links, linkNotes } = planned;
  const job = buildGlebaJob(scenario, planned, blocked);
  const name = `${scenario.id}${blocked ? '+block' : ''}${options.suffix ? `+${options.suffix}` : ''}`;
  const blocking = blocked ? LOOP_BLOCK.blockTicks + LOOP_BLOCK.recoverTicks + job.measureTicks : 0;
  const extraMods = links ? [LINK_MOD] : [];

  const { files, outcome } = await runSpaceAgeGame({
    name,
    lua: 'planet.lua',
    jobLua: jobToLuaModule(job),
    copies: { 'stand_control.lua': 'control.lua' },
    files: { 'planet_job.lua': `return ${toLua({ planet: scenario.planet, outputFile: PLANET_FILE, seeds })}\n` },
    ...(extraMods.length && { extraMods }),
    maxTicks: job.maxWarmupTicks + job.measureTicks + blocking + 600,
    timeoutMs: 90 * 60_000
  });
  if (!existsSync(files.resultFile)) {
    throw new Error(`${name}: no result (exit ${outcome.exitCode}, timedOut ${outcome.timedOut})\n${outcome.logTail}`);
  }

  const game = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
  const workDir = path.dirname(files.resultFile);
  const planetFile = path.join(workDir, 'planet.json');
  const planet = (existsSync(planetFile) ? JSON.parse(readFileSync(planetFile, 'utf8')) : {}) as PlanetInfo;
  const report = compareScenario({ id: name, label: scenario.label }, job, game, TOLERANCE, catalog);
  const text = formatScenarioReport(report, true);
  writeFileSync(path.join(files.workDir, 'report.txt'), `${text}\n`);

  const gameBlueprints = asArray<GameBlueprintResult>(game.blueprints);
  const probes = artifact.blocks.map((_, idx): ProbeFile | undefined => {
    const file = path.join(workDir, `result-probe-${idx + 1}.json`);
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, 'utf8')) as ProbeFile;
  });

  const seconds = job.measureTicks / 60;
  const importProblems: string[] = [];
  const productivity: GlebaProductivityRow[] = [];
  for (let idx = 0; idx < artifact.blocks.length; idx++) {
    const block = artifact.blocks[idx]!;
    const bpReport = report.blueprints[idx];
    const bpGame = gameBlueprints[idx];
    const groups = asArray<GameMachineGroup>(bpGame?.machines);
    const surface = planet.surfaces?.find((s) => s.name === `fbs-${idx + 1}`);
    importProblems.push(...(bpReport?.buildProblems ?? []));
    importProblems.push(...recipeProblems(block.spatial, groups));
    if (!onPlanet(surface, scenario.planet, catalog)) {
      importProblems.push(`surface ${surface?.name}: ${surface?.mode}, planet ${surface?.planet ?? 'none'}`);
    }
    const entitySeries = (planet.samples ?? [])
      .map(({ surfaces }) => surfaces[`fbs-${idx + 1}`]?.player)
      .filter((count): count is number => count !== undefined);
    if (entitySeries.length > 1 && Math.min(...entitySeries) !== Math.max(...entitySeries)) {
      importProblems.push(`fbs-${idx + 1} player entities changed: ${Math.max(...entitySeries)} → ${Math.min(...entitySeries)}`);
    }
    for (const node of block.spatial.production ?? []) {
      const preferred = node.outputs.some((o) => o.itemId === scenario.primaryProduct) ? scenario.primaryProduct : undefined;
      productivity.push(productivityRow(block.blockId, node, catalog, bpGame?.flows as Flows | undefined, groups, seconds, preferred));
    }
  }

  let enemyMax = 0;
  for (const sample of planet.samples ?? []) {
    for (const stats of Object.values(sample.surfaces)) {
      enemyMax = Math.max(enemyMax, stats.enemy ?? 0);
    }
  }
  if (enemyMax > 0) importProblems.push(`enemies spawned on surface: max ${enemyMax}`);

  // Primary product totals: use factory totals for linked books, else blueprint 0 total.
  const primaryTotal = (report.factory ?? report.blueprints[0]?.totals ?? [])
    .find((row) => row.direction === 'out' && row.resource === scenario.primaryProduct);
  const plannedRate = primaryTotal?.planned ?? 0;
  const deliveredRate = primaryTotal?.actual;
  const madeRate = primaryTotal?.statistics;
  const deviationPct = deliveredRate !== undefined && plannedRate > 0
    ? ((deliveredRate - plannedRate) / plannedRate) * 100
    : undefined;
  // First/second half rates from external output ports carrying the primary product.
  const primaryPorts = report.blueprints.flatMap((bp) => bp.ports)
    .filter((p) => p.port.direction === 'out' && p.port.resource === scenario.primaryProduct);
  const firstHalf = primaryPorts.length ? primaryPorts.reduce((sum, p) => sum + p.firstHalf, 0) : undefined;
  const secondHalf = primaryPorts.length ? primaryPorts.reduce((sum, p) => sum + p.secondHalf, 0) : undefined;

  // Stochastic seed byproducts (yumako-seed, jellynut-seed).
  const seedStats: SeedStat[] = [];
  for (const { itemId, chancePerCraft } of scenario.byproductSeeds ?? []) {
    const recipeName = itemId === 'yumako-seed' ? 'yumako-processing' : 'jellynut-processing';
    let crafts = 0;
    let bonus = 0;
    let actual = 0;
    for (let idx = 0; idx < artifact.blocks.length; idx++) {
      const bpGame = gameBlueprints[idx];
      const flows = bpGame?.flows as Flows | undefined;
      const group = asArray<GameMachineGroup>(bpGame?.machines).find((g) => g.recipe === recipeName);
      if (group) bonus = group.productivityBonus;
      const fruitId = itemId === 'yumako-seed' ? 'yumako' : 'jellynut';
      if (artifact.blocks[idx]!.spatial.entities.some((e) => e.recipeId === recipeName)) {
        crafts += flows?.item?.[fruitId]?.consumed ?? 0;
      }
      for (const portRow of report.blueprints[idx]?.ports ?? []) {
        if (portRow.port.direction === 'out' && portRow.port.resource === itemId) {
          actual += portRow.actual * seconds;
        }
      }
    }
    if (crafts > 0) seedStats.push({ itemId, ...seedSigma(crafts, chancePerCraft, bonus, actual) });
  }

  let fishBreeding: FishBreedingAnalysis | undefined;
  if (scenario.fishBreedingCheck) {
    const bpGame = gameBlueprints[0];
    const group = asArray<GameMachineGroup>(bpGame?.machines).find((g) => g.recipe === 'fish-breeding');
    fishBreeding = analyzeFishBreeding(
      bpGame?.flows as Flows | undefined,
      (deliveredRate ?? 0) * seconds,
      group?.productivityBonus,
      1.5
    );
  }

  const spoilageAudit = auditSpoilageAndProbe(gameBlueprints, report.blueprints, probes);
  const recovery = report.blueprints.find((bp) => bp.recovery)?.recovery;

  const delivery = deliveryVerdict(report, seedStats);
  const passedDelivery = delivery.passed;
  const fishOk = !fishBreeding || fishBreeding.matchesPlan;
  const passed = passedDelivery && importProblems.length === 0 && fishOk;

  const measurement: GlebaMeasurement = {
    scenario: scenario.id,
    group: scenario.group,
    planet: scenario.planet,
    blocked,
    measureTicks: job.measureTicks,
    warmupTicks: game.ticks?.warmup ?? job.warmupTicks,
    ...(game.settled !== undefined && { settled: game.settled }),
    ...(game.unsettledReason && { unsettledReason: game.unsettledReason }),
    blockIds: artifact.blocks.map((b) => b.blockId),
    primaryProduct: scenario.primaryProduct,
    planned: plannedRate,
    ...(madeRate !== undefined && { made: madeRate }),
    ...(deliveredRate !== undefined && { delivered: deliveredRate }),
    ...(firstHalf !== undefined && { firstHalf }),
    ...(secondHalf !== undefined && { secondHalf }),
    ...(deviationPct !== undefined && { deviationPct }),
    productivity,
    seeds,
    kickstartApplied,
    ...(planet.seeded && { seeded: planet.seeded }),
    linkNotes,
    seedStats,
    ...(fishBreeding && { fishBreeding }),
    spoilageAudit,
    enemyMax,
    importProblems,
    damage: planet.damage ?? {},
    ...(recovery && { recovery }),
    passed,
    passedDelivery,
    deliveryFailures: delivery.failures,
    text
  };

  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(measurement, null, 2));
  return measurement;
}

const fmt = (value: number | undefined, digits = 3) => (value === undefined ? '-' : value.toFixed(digits));

export function formatGlebaRow(m: GlebaMeasurement): string {
  const prod = m.productivity
    .map((p) => `${p.recipe} +${fmt(p.planned * 100, 1)}%/${p.observed === undefined ? '-' : `+${fmt(p.observed * 100, 2)}%`}`)
    .join('; ');
  const rec = m.recovery
    ? m.recovery.rows
      .filter((r) => r.resource === m.primaryProduct)
      .map((r) => `low ${fmt(r.lowest)}, rec ${r.recoveredAfter ?? 'never'}s`)
      .join('; ') || '-'
    : '-';
  const verdict = m.passed ? 'OK' : m.fishBreeding && !m.fishBreeding.matchesPlan ? `DISCREPANCY (${m.fishBreeding.verdict})` : 'FAIL';
  return `| ${m.scenario}${m.blocked ? ' (block)' : ''} | ${m.planet} | ${m.primaryProduct} | ${fmt(m.planned)} | ${fmt(m.made)} | ${fmt(m.delivered)} | `
    + `${m.deviationPct === undefined ? '-' : `${m.deviationPct.toFixed(2)}%`} | ${fmt(m.measureTicks / 60, 0)}s | ${prod} | `
    + `${m.spoilageAudit.spoilageProduced} | ${rec} | ${m.importProblems.length ? m.importProblems.join('; ') : '0'} | ${verdict} |`;
}

export async function runGlebaStand(args: readonly string[]): Promise<number> {
  const dry = args.includes('--dry');
  const both = args.includes('--both');
  const onlyBlock = args.includes('--block');
  const noKickstart = args.includes('--no-kickstart');
  const ids = args.filter((arg) => !arg.startsWith('--'));
  const selected = glebaScenarios().filter((s) => !ids.length || ids.includes(s.id));
  if (!selected.length) {
    console.log(`unknown scenario id(s): ${ids.join(', ')}. Available: ${glebaScenarios().map((s) => s.id).join(', ')}`);
    return 2;
  }

  if (dry) {
    for (const scenario of selected) {
      const planned = await planGlebaScenario(scenario, { applyKickstart: !noKickstart });
      const normalJob = buildGlebaJob(scenario, planned, false);
      const blockJob = buildGlebaJob(scenario, planned, true);
      const blocks = planned.artifact.blocks.map((b) => `${b.blockId} (${b.spatial.width}x${b.spatial.height}, ${b.spatial.entities.length} ent)`).join(', ');
      console.log(`${scenario.id} [${scenario.planet}] primary=${scenario.primaryProduct}`);
      console.log(`  blocks (${planned.artifact.blocks.length}): ${blocks}`);
      console.log(`  normal measureTicks=${normalJob.measureTicks} (${normalJob.measureTicks / 60}s), block measureTicks=${blockJob.measureTicks} (${blockJob.measureTicks / 60}s), maxWarmup=${normalJob.maxWarmupTicks}`);
      console.log(`  seeds: ${JSON.stringify(planned.seeds)}`);
      if (planned.kickstartApplied.length) console.log(`  kickstart: ${JSON.stringify(planned.kickstartApplied)}`);
      if (planned.linkNotes.length) console.log(`  links: ${planned.linkNotes.length} notes`);
    }
    return 0;
  }

  const modes: boolean[] = both ? [false, true] : [onlyBlock];
  const rows: string[] = [];
  let failed = 0;

  for (const scenario of selected) {
    for (const blocked of modes) {
      console.log(`\n=== ${scenario.id}${blocked ? ' [block 10m]' : ''}${noKickstart ? ' [no-kickstart]' : ''} ===`);
      const m = await measureGlebaScenario(scenario, blocked, {
        applyKickstart: !noKickstart,
        ...(noKickstart && { suffix: 'no-kickstart' })
      });
      console.log(m.text);
      if (m.fishBreeding) console.log(`FISH BREEDING: ${JSON.stringify(m.fishBreeding)}`);
      if (m.seedStats.length) console.log(`SEED STATS: ${JSON.stringify(m.seedStats)}`);
      if (m.deliveryFailures.length) console.log(`DELIVERY: ${m.deliveryFailures.join('; ')}`);
      if (m.kickstartApplied.length) console.log(`KICKSTART APPLIED: ${JSON.stringify(m.kickstartApplied)}`);
      console.log(`SPOILAGE AUDIT: ${JSON.stringify({
        spoilageProduced: m.spoilageAudit.spoilageProduced,
        foreignAtOutputs: m.spoilageAudit.foreignAtOutputs,
        beltSpoilageItems: m.spoilageAudit.beltSpoilageItems,
        beltOreFromSpoilage: m.spoilageAudit.beltOreFromSpoilage,
        insertersHoldingSpoilage: m.spoilageAudit.insertersHoldingSpoilage,
        machineStatuses: m.spoilageAudit.machineStatuses,
        stuckCount: m.spoilageAudit.stuckMachines.length
      })}`);
      console.log(formatGlebaRow(m));
      rows.push(formatGlebaRow(m));
      if (!m.passed) failed++;
    }
  }

  const header = [
    '| scenario | planet | product | plan/s | made/s | delivered/s | Δ | window | productivity | spoilage | recovery | import | verdict |',
    '|---|---|---|---:|---:|---:|---:|---:|---|---:|---|---|---|',
    ...rows
  ].join('\n');
  console.log(`\n${header}\n`);
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, `gleba-summary-${ids.length ? ids.join('+') : 'all'}${both ? '-both' : onlyBlock ? '-block' : ''}.md`), `${header}\n`);
  return failed ? 1 : 0;
}
