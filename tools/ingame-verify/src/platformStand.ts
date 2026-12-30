import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, renderGridToAscii, seedLines } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { RESULT_FILE } from './factorio.js';
import { RESEARCH_PRESETS, toLua } from './job.js';
import { runSpaceAgeGame } from './spaceAgeStand.js';
import { plan, spaceAgeCatalog, TOLERANCE } from './spaceAgeMeasure.js';
import { TOOL_DIR } from './stand.js';

/**
 * Space Age space platform stand. Works on a real space platform surface with a hub (`space-platform-hub`),
 * `space-platform-foundation` tiles (no lab tiles), gravity 0 and pressure 0. A separate scenario
 * `lua/platformStand.lua` leaves `control.lua` alone (its bytes are part of `standHash`).
 *
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- platform rows
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- platform probe
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- platform measure [id...] [--block] [--dry] [--hours=warmup,measure]
 *
 * Rare random recipes (0.1 space-science-pack/s) do 1–2 cycles in the default two hours, 14 in a day: such a run gets
 * the verdict INCONCLUSIVE and needs `--hours`.
 */

const OUT = path.join(TOOL_DIR, '.work', 'space-age');
const WINDOW_TICKS = 1_800;
const BLOCK_TICKS = 36_000;
const RECOVER_TICKS = 36_000;
/** Target number of crafts for random crusher recipes (SE = 0.6547 / sqrt(1500) ≈ 1.69 %). */
const CRUSHER_TARGET_CRAFTS = 1_500;
/** Fewest warm-up crafts for slow recipes, so the return loop has time to fill. */
const MIN_WARMUP_CRAFTS = 60;
const MIN_WARMUP_TICKS = 18_000;
const MAX_WARMUP_TICKS = 72_000;
const MIN_MEASURE_TICKS = 36_000;
const MAX_CRUSHER_MEASURE_TICKS = 432_000;
const MAX_BLOCKED_MEASURE_TICKS = 216_000;
const DETERMINISTIC_TARGET_CRAFTS = 100;
/** Widest tolerance (3 SE) at which a random recipe still proves anything: wider would let a real shortfall pass. */
const MAX_RANDOM_TOLERANCE = 0.25;

/** Explicit list of entities forbidden on a platform, for checking on top of the catalog's `surfaceConditions`. */
export const EXPLICIT_FORBIDDEN_PLATFORM_ENTITIES = [
  'straight-rail', 'curved-rail-a', 'curved-rail-b', 'half-diagonal-rail',
  'elevated-straight-rail', 'elevated-half-diagonal-rail', 'elevated-curved-rail-a', 'elevated-curved-rail-b',
  'rail-ramp', 'rail-support', 'train-stop', 'rail-signal', 'rail-chain-signal',
  'wooden-chest', 'iron-chest', 'steel-chest',
  'passive-provider-chest', 'active-provider-chest', 'storage-chest', 'buffer-chest', 'requester-chest',
  'stone-furnace', 'steel-furnace'
] as const;

/** Random crusher recipes: recipe → probability of returning the chunk (0.3 or 0.1). */
const PROBABILISTIC_CRUSHER_RECIPES = new Map<string, number>([
  ['metallic-asteroid-crushing', 0.3],
  ['oxide-asteroid-crushing', 0.3],
  ['carbonic-asteroid-crushing', 0.3],
  ['advanced-metallic-asteroid-crushing', 0.1],
  ['advanced-oxide-asteroid-crushing', 0.1],
  ['advanced-carbonic-asteroid-crushing', 0.1]
]);

/** Whether a list of surface conditions is met by space platform properties (gravity=0, pressure=0, ...). */
function satisfiesPlatformConditions(
  conditions: ReadonlyArray<{ property: string; min?: number; max?: number }> | undefined,
  props: Readonly<Record<string, number>>
): boolean {
  if (!conditions || conditions.length === 0) return true;
  return conditions.every(({ property, min, max }) => {
    const value = props[property] ?? 0;
    if (min !== undefined && value < min) return false;
    if (max !== undefined && value > max) return false;
    return true;
  });
}

/** All prototypes forbidden on a space platform (from the catalog's `surfaceConditions` + explicit list). */
export function forbiddenPlatformEntities(catalog: IGameDataCatalog): string[] {
  const props = catalog.getSurface?.('space-platform')?.properties ?? { gravity: 0, pressure: 0, 'magnetic-field': 0 };
  const set = new Set<string>(EXPLICIT_FORBIDDEN_PLATFORM_ENTITIES);
  for (const entity of catalog.listEntities?.() ?? []) {
    if (!satisfiesPlatformConditions(entity.surfaceConditions, props)) set.add(entity.id);
  }
  return [...set].sort();
}

/** Returns the entities of a blueprint that are forbidden on a space platform. */
export function findForbiddenEntities(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): Array<{ id: number; prototypeId: string; tx: number; ty: number }> {
  const forbidden = new Set(forbiddenPlatformEntities(catalog));
  return spatial.entities
    .filter(({ prototypeId }) => forbidden.has(prototypeId))
    .map(({ id, prototypeId, tx, ty }) => ({ id, prototypeId, tx, ty }));
}

export function platformIntent(itemId: string, ratePerSecond: number, extra: Partial<ProductionIntent['options']> = {}): ProductionIntent {
  return {
    targets: [{ itemId, ratePerSecond }],
    options: {
      gameVersion: 'space-age',
      surfaceId: 'space-platform',
      beltTier: 'red',
      outputMode: 'blueprint-book',
      preferredMachines: [...spaceAgePreferredMachines['space-platform']],
      ...extra
    }
  };
}

export function platformFactoryIntent(
  itemId: string,
  ratePerSecond: number,
  layoutMode: 'compact-factory' | 'main-bus',
  extra: Partial<ProductionIntent['options']> = {}
): ProductionIntent {
  return { layoutMode, ...platformIntent(itemId, ratePerSecond, extra) };
}

const PROMETHIUM_SUPPLIED = [{ itemId: 'biter-egg' }, { itemId: 'quantum-processor' }];
export function encodeRawBlueprint(blueprint: {
  label: string;
  entities: Array<{ entity_number: number; name: string; position: { x: number; y: number }; direction?: number; recipe?: string }>;
}): string {
  const payload = {
    blueprint: {
      item: 'blueprint',
      version: 562954250027018,
      label: blueprint.label,
      entities: blueprint.entities
    }
  };
  return `0${deflateSync(JSON.stringify(payload)).toString('base64')}`;
}

export interface PlatformProbeSpec {
  id: string;
  exportString: string;
  expectBuilt: boolean;
  expectedRecipe?: string;
}

/** Set of minimal blueprints to check import: allowed on a platform and forbidden ones. */
export function platformProbeSpecs(): PlatformProbeSpec[] {
  const single = (id: string, name: string, expectBuilt: boolean, recipe?: string): PlatformProbeSpec => ({
    id,
    expectBuilt,
    ...(recipe && { expectedRecipe: recipe }),
    exportString: encodeRawBlueprint({
      label: `probe-${id}`,
      entities: [{ entity_number: 1, name, position: { x: 0.5, y: 0.5 }, ...(recipe && { recipe }) }]
    })
  });
  return [
    single('crusher-metallic', 'crusher', true, 'metallic-asteroid-crushing'),
    single('assembler-space-science', 'assembling-machine-3', true, 'space-science-pack'),
    single('electric-furnace-iron', 'electric-furnace', true, 'iron-plate'),
    single('straight-rail', 'straight-rail', false),
    single('wooden-chest', 'wooden-chest', false),
    single('iron-chest', 'iron-chest', false),
    single('steel-chest', 'steel-chest', false),
    single('requester-chest', 'requester-chest', false),
    single('stone-furnace', 'stone-furnace', false),
    single('steel-furnace', 'steel-furnace', false)
  ];
}

const machineRows = (spatial: SpatialBlueprintIR, machineId: string): number =>
  new Set(spatial.entities.filter(({ prototypeId }) => prototypeId === machineId).map(({ ty }) => ty)).size;

/** Highest rate (to 1 %) at which the block of the given machine still has 1 row. */
export async function largestOneRowPlatformMachine(
  intentOf: (rate: number) => ProductionIntent,
  recipeId: string,
  machineId: string
): Promise<number> {
  const oneRow = async (rate: number) => {
    try {
      const { artifact } = await plan(intentOf(rate));
      const block = artifact.blocks.find(({ spatial }) => spatial.entities.some((e) => e.recipeId === recipeId));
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

/** Highest rate (to 1 %) at which the crusher block still has 1 row of machines. */
export async function largestOneRowCrusher(itemId: string, recipeId: string): Promise<number> {
  return largestOneRowPlatformMachine((rate) => platformIntent(itemId, rate), recipeId, 'crusher');
}

/** Highest rate (to 1 %) at which the promethium science block still has 1 row of cryogenic plants. */
export async function largestOneRowPromethium(): Promise<number> {
  return largestOneRowPlatformMachine(
    (rate) => platformIntent('promethium-science-pack', rate, { suppliedItems: PROMETHIUM_SUPPLIED }),
    'promethium-science-pack',
    'cryogenic-plant'
  );
}

export interface PlatformScenario {
  id: string;
  label: string;
  intent: ProductionIntent;
  /** If set, measure only this recipe (other blocks of the book are skipped). */
  recipeFilter?: string;
}

/** Base measurement scenarios on a space platform (with dynamic maxima for one row). */
export function platformScenarios(metallicMax: number, oxideMax: number, promethiumMax = 4): PlatformScenario[] {
  const promethiumExtra = { suppliedItems: PROMETHIUM_SUPPLIED };
  return [
    { id: 'metallic-min', label: 'Metallic crushing, min rate (1.01/s iron-ore)', intent: platformIntent('iron-ore', 1.01), recipeFilter: 'metallic-asteroid-crushing' },
    { id: 'metallic-3.17', label: 'Metallic crushing, 3.17/s iron-ore', intent: platformIntent('iron-ore', 3.17), recipeFilter: 'metallic-asteroid-crushing' },
    { id: 'metallic-max', label: `Metallic crushing, max one row (${metallicMax}/s iron-ore)`, intent: platformIntent('iron-ore', metallicMax), recipeFilter: 'metallic-asteroid-crushing' },
    { id: 'oxide-min', label: 'Oxide crushing, min rate (1.01/s ice)', intent: platformIntent('ice', 1.01), recipeFilter: 'oxide-asteroid-crushing' },
    { id: 'oxide-3.17', label: 'Oxide crushing, 3.17/s ice', intent: platformIntent('ice', 3.17), recipeFilter: 'oxide-asteroid-crushing' },
    { id: 'oxide-max', label: `Oxide crushing, max one row (${oxideMax}/s ice)`, intent: platformIntent('ice', oxideMax), recipeFilter: 'oxide-asteroid-crushing' },
    { id: 'space-science-book', label: 'Space science pack book (1/s)', intent: platformIntent('space-science-pack', 1) },
    { id: 'promethium-min', label: 'Promethium science pack book (0.1/s)', intent: platformIntent('promethium-science-pack', 0.1, promethiumExtra) },
    { id: 'promethium-1.01', label: 'Promethium science pack book (1.01/s)', intent: platformIntent('promethium-science-pack', 1.01, promethiumExtra) },
    { id: 'promethium-3.17', label: 'Promethium science pack book (3.17/s)', intent: platformIntent('promethium-science-pack', 3.17, promethiumExtra) },
    { id: 'promethium-max', label: `Promethium science pack, max one row (${promethiumMax}/s)`, intent: platformIntent('promethium-science-pack', promethiumMax, promethiumExtra) },
    { id: 'promethium-compact-0.1', label: 'Promethium science pack compact-factory (0.1/s)', intent: platformFactoryIntent('promethium-science-pack', 0.1, 'compact-factory', promethiumExtra) },
    { id: 'promethium-compact-1', label: 'Promethium science pack compact-factory (1/s)', intent: platformFactoryIntent('promethium-science-pack', 1, 'compact-factory', promethiumExtra) },
    { id: 'promethium-bus-0.1', label: 'Promethium science pack main-bus (0.1/s)', intent: platformFactoryIntent('promethium-science-pack', 0.1, 'main-bus', promethiumExtra) },
    { id: 'promethium-bus-1', label: 'Promethium science pack main-bus (1/s)', intent: platformFactoryIntent('promethium-science-pack', 1, 'main-bus', promethiumExtra) },
    { id: 'space-compact-0.1', label: 'Space science pack compact-factory (0.1/s)', intent: platformFactoryIntent('space-science-pack', 0.1, 'compact-factory') },
    { id: 'space-compact-1', label: 'Space science pack compact-factory (1/s)', intent: platformFactoryIntent('space-science-pack', 1, 'compact-factory') },
    { id: 'space-bus-0.1', label: 'Space science pack main-bus (0.1/s)', intent: platformFactoryIntent('space-science-pack', 0.1, 'main-bus') },
    { id: 'space-bus-1', label: 'Space science pack main-bus (1/s)', intent: platformFactoryIntent('space-science-pack', 1, 'main-bus') }
  ];
}

export interface MachineSeed {
  machine: string;
  recipe: string;
  item: string;
  count: number;
  inventory: 'input' | 'fuel';
  /** Put in only once the machine holds its other solid ingredients for two crafts; again if it runs out during the first half hour. */
  wait?: boolean;
}

/** Extracts all seed lines from the description of a block or ring (if any), deduplicated by `machine|recipe|item|inventory`. */
export function parseSeeds(spatial: SpatialBlueprintIR, catalog?: IGameDataCatalog): MachineSeed[] {
  const byKey = new Map<string, MachineSeed>();
  const add = (seed: MachineSeed) => {
    const key = `${seed.machine}|${seed.recipe}|${seed.item}|${seed.inventory}`;
    const prev = byKey.get(key);
    if (!prev || seed.count > prev.count) byKey.set(key, seed);
  };
  for (const { machineId: machine, recipeId: explicitRecipe, late: wait, items } of seedLines(spatial.description)) {
    const late = wait ? { wait } : {};
    for (const { itemId: item, count, fuel } of items) {
      const inventory: 'input' | 'fuel' = fuel ? 'fuel' : 'input';
      if (explicitRecipe) {
        add({ machine, recipe: explicitRecipe, item, count, inventory, ...late });
        continue;
      }
      if (catalog) {
        const matchingRecipes = new Set<string>();
        for (const entity of spatial.entities) {
          if (entity.prototypeId !== machine || !entity.recipeId) continue;
          const recipe = catalog.getRecipe(entity.recipeId);
          const produces = recipe.results.some((r) => !r.isFluid && r.itemId === item);
          const consumes = recipe.ingredients.some((ing) => !ing.isFluid && ing.itemId === item);
          if (produces && (consumes || inventory === 'fuel')) matchingRecipes.add(entity.recipeId);
        }
        if (matchingRecipes.size > 0) {
          for (const recipe of [...matchingRecipes].sort()) {
            add({ machine, recipe, item, count, inventory, ...late });
          }
          continue;
        }
      }
      add({ machine, recipe: spatial.production?.[0]?.recipeId ?? '', item, count, inventory, ...late });
    }
  }
  return [...byKey.values()];
}

function slowestCraftRate(production: readonly ProductionNode[], catalog: IGameDataCatalog): number {
  const crafts = production.map((node) => {
    const [ingredient] = catalog.getRecipe(node.recipeId).ingredients;
    const input = ingredient && node.inputs.find(({ itemId }) => itemId === ingredient.itemId);
    return input ? input.ratePerSec / ingredient.amount : Infinity;
  });
  return Math.min(...crafts);
}

function ticksForBlock(production: readonly ProductionNode[], catalog: IGameDataCatalog): { warmupTicks: number; measureTicks: number; probabilistic: boolean } {
  const probabilistic = production.some(({ recipeId }) => PROBABILISTIC_CRUSHER_RECIPES.has(recipeId));
  const slowest = slowestCraftRate(production, catalog);
  const rawWarmup = Number.isFinite(slowest) && slowest > 0 ? Math.ceil((MIN_WARMUP_CRAFTS / slowest) * 60 / WINDOW_TICKS) * WINDOW_TICKS : MIN_WARMUP_TICKS;
  const warmupTicks = Math.max(MIN_WARMUP_TICKS, Math.min(MAX_WARMUP_TICKS, rawWarmup));
  const targetCrafts = probabilistic ? CRUSHER_TARGET_CRAFTS : DETERMINISTIC_TARGET_CRAFTS;
  const capTicks = probabilistic ? MAX_CRUSHER_MEASURE_TICKS : MIN_MEASURE_TICKS * 10;
  const rawMeasure = Number.isFinite(slowest) && slowest > 0 ? Math.ceil((targetCrafts / slowest) * 60 / WINDOW_TICKS) * WINDOW_TICKS : MIN_MEASURE_TICKS;
  const measureTicks = Math.max(MIN_MEASURE_TICKS, Math.min(capTicks, rawMeasure));
  return { warmupTicks, measureTicks, probabilistic };
}

const asArray = <T>(value: T[] | Record<string, unknown> | undefined): T[] => (Array.isArray(value) ? value : []);

/** Builds the Lua job for one block on a space platform. */
export function buildPlatformJob(
  id: string,
  spatial: SpatialBlueprintIR,
  production: readonly ProductionNode[],
  catalog: IGameDataCatalog,
  options: { blocked?: boolean; warmupTicks?: number; measureTicks?: number } = {}
) {
  const codec = new BlueprintCodec();
  const minTx = Math.min(...spatial.entities.map(({ tx }) => tx));
  const minTy = Math.min(...spatial.entities.map(({ ty }) => ty));
  const expectedRecipes: Record<string, number> = {};
  for (const entity of spatial.entities) {
    if (entity.recipeId) {
      const key = `${entity.prototypeId}|${entity.recipeId}`;
      expectedRecipes[key] = (expectedRecipes[key] ?? 0) + 1;
    }
  }
  const specById = new Map([...spatial.inputs, ...spatial.outputs].map((port) => [port.id, port]));
  const timings = ticksForBlock(production, catalog);
  const warmupTicks = options.warmupTicks ?? timings.warmupTicks;
  const defaultMeasure = options.blocked ? Math.min(timings.measureTicks, MAX_BLOCKED_MEASURE_TICKS) : timings.measureTicks;
  const measureTicks = options.measureTicks ?? defaultMeasure;
  return {
    mode: 'measure' as const,
    id,
    outputFile: RESULT_FILE,
    exportString: codec.encode(spatial, catalog),
    width: spatial.width,
    height: spatial.height,
    minTx,
    minTy,
    expectedEntities: spatial.entities.length,
    expectedRecipes,
    forbiddenEntities: forbiddenPlatformEntities(catalog),
    research: { ...RESEARCH_PRESETS['engine-model'], beltStackSizeBonus: 0, miningProductivityBonus: 0 },
    seeds: parseSeeds(spatial, catalog),
    ports: (spatial.ports ?? []).map((port) => {
      const spec = specById.get(port.id);
      const portEntity = spatial.entities.find(({ tx, ty }) => tx === port.tx && ty === port.ty);
      if (!portEntity) throw new Error(`Port ${port.id} of ${spatial.id} has no entity at (${port.tx}, ${port.ty})`);
      return {
        id: port.id,
        tx: port.tx,
        ty: port.ty,
        side: port.side,
        direction: port.direction,
        kind: port.kind,
        resource: port.resourceId,
        entity: portEntity.prototypeId,
        ratePerSecond: port.ratePerSecond,
        plannedSupply: port.direction === 'in',
        stackSize: spec?.beltStackSize ?? 1
      };
    }),
    warmupTicks,
    measureTicks,
    windowTicks: WINDOW_TICKS,
    ...(options.blocked && { blockTicks: BLOCK_TICKS, recoverTicks: RECOVER_TICKS }),
    probabilistic: timings.probabilistic
  };
}

interface PortSnapshot {
  id: string;
  resource: string;
  kind: string;
  planned: number;
  count: number;
  rate: number;
  foreign: Record<string, number>;
  error?: string;
}

interface MachineGroupSnap {
  machine: string;
  recipe: string | null;
  count: number;
  productsFinished: number;
  crafts: number;
  capacityCrafts: number;
  craftingSpeed: number;
  productivityBonus: number;
  statuses: Record<string, number>;
}

interface Snapshot {
  seconds: number;
  outputs: PortSnapshot[];
  inputs: PortSnapshot[];
  machines: MachineGroupSnap[];
  flows: { item?: Record<string, { produced: number; consumed: number }>; fluid?: Record<string, { produced: number; consumed: number }> };
  belts: Record<string, number>;
  enemies?: number;
}

export interface PlatformMeasureResult {
  mode: 'measure';
  id: string;
  factorioVersion: string;
  platform: {
    platformName: string;
    hubName: string | null;
    hubPosition: { x: number; y: number } | null;
    surfaceName: string;
    foundationTiles: number;
    labTiles: number;
    hasGlobalElectricNetwork: boolean;
    ignoreSurfaceConditions: boolean;
    properties: Record<string, number>;
  };
  importResult: number;
  ghostCount: number;
  revivedCount: number;
  expectedEntities: number;
  failed: unknown[];
  moduleSlotsMissing: number;
  recipeProblems: string[];
  forbiddenFound: Record<string, number>;
  unpowered: unknown[];
  powerErrors: string[];
  harnessErrors: string[];
  seeded: Record<string, number>;
  warmupTicks: number;
  measureTicks: number;
  blockTicks?: number;
  recoverTicks?: number;
  before: Snapshot;
  blocked?: Snapshot;
  recovery?: Array<{ id: string; resource: string; planned: number; windows: Array<Record<string, number>> }>;
  after?: Snapshot;
  enemies?: number;
  damage: Record<string, number>;
  died: Record<string, number>;
}

function save(name: string, value: unknown): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, name), JSON.stringify(value, null, 2));
}

function fmt(value: number | undefined, digits = 3): string {
  return value === undefined ? '-' : value.toFixed(digits);
}

/** Estimates the relative Bernoulli error of a recipe with return probability `returnProb` over `crafts` crafts. */
function bernoulliRelativeSe(crafts: number, returnProb: number): number | undefined {
  return crafts > 0 ? Math.sqrt(returnProb * (1 - returnProb)) / ((1 - returnProb) * Math.sqrt(crafts)) : undefined;
}

function bottleneckSe(groups: readonly MachineGroupSnap[]): { se?: number; zeroCrafts: string[] } {
  let maxSe: number | undefined;
  const zeroCrafts: string[] = [];
  for (const g of groups) {
    const returnProb = g.recipe ? PROBABILISTIC_CRUSHER_RECIPES.get(g.recipe) : undefined;
    if (returnProb === undefined) continue;
    if (g.crafts <= 0) {
      zeroCrafts.push(g.recipe!);
      continue;
    }
    const se = bernoulliRelativeSe(g.crafts, returnProb)!;
    if (maxSe === undefined || se > maxSe) maxSe = se;
  }
  return { se: maxSe, zeroCrafts };
}

export function summarizeBlock(raw: PlatformMeasureResult, probabilistic: boolean, targetItemId?: string) {
  const beforeOutputs = asArray<PortSnapshot>(raw.before.outputs);
  const beforeInputs = asArray<PortSnapshot>(raw.before.inputs);
  const beforeMachines = asArray<MachineGroupSnap>(raw.before.machines);
  const afterOutputs = raw.after ? asArray<PortSnapshot>(raw.after.outputs) : [];
  const afterMachines = raw.after ? asArray<MachineGroupSnap>(raw.after.machines) : [];
  const targetOuts = targetItemId ? beforeOutputs.filter((o) => o.resource === targetItemId) : [];
  const matchedOuts = targetOuts.length > 0 ? targetOuts : beforeOutputs.slice(0, 1);
  const mainResource = matchedOuts[0]?.resource ?? '-';
  const planned = matchedOuts.reduce((sum, o) => sum + o.planned, 0);
  const beforeRate = matchedOuts.reduce((sum, o) => sum + o.rate, 0);
  const deviation = planned > 0 ? (beforeRate - planned) / planned : 0;
  const madeCount = mainResource !== '-' ? raw.before.flows?.item?.[mainResource]?.produced : undefined;
  const madeRate = madeCount !== undefined ? madeCount / raw.before.seconds : undefined;
  const crafts = beforeMachines.reduce((sum, g) => sum + g.crafts, 0);
  const chunkIn = beforeInputs.find((p) => p.resource.endsWith('-asteroid-chunk'));
  const chunksReturned = chunkIn ? (raw.before.flows?.item?.[chunkIn.resource]?.produced ?? 0) : undefined;
  const beforeStat = probabilistic ? bottleneckSe(beforeMachines) : { zeroCrafts: [] as string[] };
  const afterStat = probabilistic && afterMachines.length > 0 ? bottleneckSe(afterMachines) : beforeStat;
  const se = beforeStat.se;
  const afterSe = afterStat.se;
  const z = se && se > 0 ? deviation / se : undefined;
  const foreignBefore = beforeOutputs.some((o) => Object.keys(o.foreign ?? {}).length > 0);
  const foreignAfter = afterOutputs.some((o) => Object.keys(o.foreign ?? {}).length > 0);
  const enemies = Math.max(raw.enemies ?? 0, raw.before.enemies ?? 0, raw.blocked?.enemies ?? 0, raw.after?.enemies ?? 0);
  const recipeProblems = asArray<string>(raw.recipeProblems);
  const unpowered = asArray<unknown>(raw.unpowered);
  const powerErrors = asArray<string>(raw.powerErrors);
  const harnessErrors = asArray<string>(raw.harnessErrors);
  const importProblems = [
    ...(raw.importResult !== 0 ? [`importResult=${raw.importResult}`] : []),
    ...(raw.revivedCount !== raw.expectedEntities ? [`revived ${raw.revivedCount}/${raw.expectedEntities}`] : []),
    ...recipeProblems,
    ...(Object.keys(raw.forbiddenFound ?? {}).length ? [`forbidden: ${JSON.stringify(raw.forbiddenFound)}`] : []),
    ...(unpowered.length ? [`unpowered: ${unpowered.length}`] : []),
    ...powerErrors,
    ...harnessErrors,
    ...(raw.platform.labTiles !== 0 ? [`labTiles=${raw.platform.labTiles}`] : []),
    ...(raw.platform.properties.gravity !== 0 ? [`gravity=${raw.platform.properties.gravity}`] : []),
    ...(foreignBefore ? ['foreign items on output'] : []),
    ...(foreignAfter ? ['foreign items on output (after)'] : []),
    ...beforeStat.zeroCrafts.map((recipe) => `0 crafts: ${recipe}`),
    ...(afterMachines.length > 0 ? afterStat.zeroCrafts.map((recipe) => `0 crafts (after): ${recipe}`) : []),
    ...(enemies > 0 ? [`enemies=${enemies}`] : []),
    ...(Object.keys(raw.damage ?? {}).length ? [`damage: ${JSON.stringify(raw.damage)}`] : []),
    ...(Object.keys(raw.died ?? {}).length ? [`died: ${JSON.stringify(raw.died)}`] : [])
  ];
  const matchedAfter = raw.after
    ? (mainResource !== '-' ? afterOutputs.filter((o) => o.resource === mainResource) : afterOutputs.slice(0, 1))
    : [];
  const afterRate = matchedAfter.length > 0 ? matchedAfter.reduce((sum, o) => sum + o.rate, 0) : undefined;
  const afterPlanned = matchedAfter.length > 0 ? matchedAfter.reduce((sum, o) => sum + o.planned, 0) : undefined;
  const afterDev = afterRate !== undefined && afterPlanned !== undefined && afterPlanned > 0
    ? (afterRate - afterPlanned) / afterPlanned
    : undefined;
  const withinTolerance = (dev: number, refSe: number | undefined) =>
    Math.abs(dev) <= TOLERANCE || (refSe !== undefined && Number.isFinite(refSe) && Math.abs(dev) <= Math.max(TOLERANCE, 3 * refSe));
  const inconclusive = [se, afterDev === undefined ? undefined : afterSe].some((value) => value !== undefined && 3 * value > MAX_RANDOM_TOLERANCE);
  const passed = importProblems.length === 0 && !inconclusive && withinTolerance(deviation, se)
    && (afterDev === undefined || withinTolerance(afterDev, afterSe));
  let recoverSec: number | undefined;
  const recovery = asArray(raw.recovery);
  if (recovery.length > 0) {
    const r = recovery.find((entry) => entry.resource === mainResource) ?? recovery[0]!;
    const idx = asArray<Record<string, number>>(r.windows).findIndex((w) => (w[r.resource] ?? 0) > 0);
    if (idx >= 0) recoverSec = idx * (WINDOW_TICKS / 60);
  }
  return {
    id: raw.id,
    product: mainResource,
    planned,
    madeRate,
    beforeRate,
    beforeDevPct: deviation * 100,
    crafts,
    chunksFedRate: chunkIn?.rate,
    chunksPlannedRate: chunkIn?.planned,
    chunksReturned,
    sePct: se !== undefined ? se * 100 : undefined,
    z,
    afterRate,
    afterDevPct: afterDev !== undefined ? afterDev * 100 : undefined,
    recoverSec,
    importProblems,
    inconclusive,
    passed
  };
}

async function runProbe(): Promise<number> {
  const probes = platformProbeSpecs();
  const job = {
    mode: 'probe',
    outputFile: RESULT_FILE,
    research: { ...RESEARCH_PRESETS['engine-model'], beltStackSizeBonus: 0, miningProductivityBonus: 0 },
    probes
  };
  const { files, outcome } = await runSpaceAgeGame({
    name: 'platform-probe',
    lua: 'platformStand.lua',
    jobLua: `return ${toLua(job)}\n`,
    maxTicks: 120,
    timeoutMs: 10 * 60_000
  });
  if (!existsSync(files.resultFile)) {
    throw new Error(`platform-probe: no result (exit=${outcome.exitCode}, timedOut=${outcome.timedOut})\n${outcome.logTail}`);
  }
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as {
    fatal?: string;
    platform?: Record<string, unknown>;
    harness?: Record<string, unknown>;
    probes?: Array<{ id: string; expectBuilt: boolean; importResult: number; ghostCount: number; revivedCount: number; entities: Array<{ name: string; recipe?: string | null }> }>;
  };
  if (raw.fatal) throw new Error(`platform-probe: ${raw.fatal}`);
  save('platform-probe.json', raw);
  console.log('=== Platform Meta ===');
  console.log(JSON.stringify(raw.platform, null, 2));
  console.log('=== Harness (gravity=0) ===');
  console.log(JSON.stringify(raw.harness, null, 2));
  console.log('=== Import Probes ===');
  let failed = 0;
  for (const p of raw.probes ?? []) {
    const ok = p.expectBuilt ? p.revivedCount === 1 : p.ghostCount === 0 && p.revivedCount === 0;
    if (!ok) failed++;
    console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${p.id}: expectBuilt=${p.expectBuilt} ghosts=${p.ghostCount} revived=${p.revivedCount} entities=${JSON.stringify(p.entities)}`);
  }
  const h = raw.harness ?? {};
  if (!h.infinityChestPlaced || !h.loaderAttachedToInfinityChest || !h.eeiPlaced || !h.chunkInsertedOnBelt) {
    console.log('  FAIL harness check');
    failed++;
  }
  if (raw.platform && (raw.platform.labTiles !== 0 || (raw.platform.properties as Record<string, number>)?.gravity !== 0)) {
    console.log('  FAIL platform surface check');
    failed++;
  }
  return failed ? 1 : 0;
}

async function runRows(): Promise<number> {
  const catalog = await spaceAgeCatalog();
  const metallicMax = await largestOneRowCrusher('iron-ore', 'metallic-asteroid-crushing');
  const oxideMax = await largestOneRowCrusher('ice', 'oxide-asteroid-crushing');
  const promethiumMax = await largestOneRowPromethium();
  console.log(`metallic-asteroid-crushing one-row max: ${metallicMax}/s iron-ore`);
  console.log(`oxide-asteroid-crushing one-row max: ${oxideMax}/s ice`);
  console.log(`promethium-science-pack one-row max: ${promethiumMax}/s`);
  const scenarios = platformScenarios(metallicMax, oxideMax, promethiumMax);
  for (const scenario of scenarios) {
    const { artifact, nodes } = await plan(scenario.intent);
    console.log(`\n=== ${scenario.id}: ${scenario.label} (${artifact.blocks.length} blocks) ===`);
    for (const block of artifact.blocks) {
      const s = block.spatial;
      if (scenario.recipeFilter && !s.entities.some((e) => e.recipeId === scenario.recipeFilter)) continue;
      const forbidden = findForbiddenEntities(s, catalog);
      const production = s.production?.length ? s.production : nodes;
      const timing = ticksForBlock(production, catalog);
      const machines: Record<string, number> = {};
      for (const e of s.entities) if (e.recipeId) machines[`${e.prototypeId}|${e.recipeId}`] = (machines[`${e.prototypeId}|${e.recipeId}`] ?? 0) + 1;
      console.log(`  block ${block.blockId}: ${s.width}x${s.height}, ents=${s.entities.length}, machines=${JSON.stringify(machines)}, forbidden=${forbidden.length}, warmup=${timing.warmupTicks / 60}s, measure=${timing.measureTicks / 60}s`);
      if (s.description) console.log(`    desc: ${s.description.replace(/\n/g, ' | ')}`);
      console.log(`    in:  ${s.inputs.map((p) => `${p.itemId}:${p.ratePerSec.toFixed(4)}@${p.side}`).join(', ')}`);
      console.log(`    out: ${s.outputs.map((p) => `${p.itemId}:${p.ratePerSec.toFixed(4)}@${p.side}`).join(', ')}`);
      if (forbidden.length) console.log(`    FORBIDDEN: ${JSON.stringify(forbidden)}`);
      console.log(renderGridToAscii(s, catalog));
    }
  }
  return 0;
}

async function runMeasure(ids: string[], blocked: boolean, dry: boolean, hours?: { warmup: number; measure: number }): Promise<number> {
  const catalog = await spaceAgeCatalog();
  const metallicMax = await largestOneRowCrusher('iron-ore', 'metallic-asteroid-crushing');
  const oxideMax = await largestOneRowCrusher('ice', 'oxide-asteroid-crushing');
  const promethiumMax = await largestOneRowPromethium();
  const all = platformScenarios(metallicMax, oxideMax, promethiumMax);
  const selected = all.filter(({ id }) => !ids.length || ids.includes(id));
  if (!selected.length) {
    console.log(`no matching scenarios; available: ${all.map((s) => s.id).join(', ')}`);
    return 2;
  }

  let failed = 0;
  const rows: string[] = [];
  for (const scenario of selected) {
    const { artifact, nodes } = await plan(scenario.intent);
    for (let i = 0; i < artifact.blocks.length; i++) {
      const block = artifact.blocks[i]!;
      if (scenario.recipeFilter && !block.spatial.entities.some((e) => e.recipeId === scenario.recipeFilter)) continue;
      const production = block.spatial.production?.length ? block.spatial.production : nodes;
      const runId = selected.length === 1 && artifact.blocks.length === 1
        ? `${scenario.id}${blocked ? '-blocked' : ''}`
        : `${scenario.id}-${block.blockId}${blocked ? '-blocked' : ''}`;
      const job = buildPlatformJob(runId, block.spatial, production, catalog, {
        blocked, ...(hours && { warmupTicks: hours.warmup * 216_000, measureTicks: hours.measure * 216_000 })
      });
      const forbidden = findForbiddenEntities(block.spatial, catalog);
      console.log(`\n[${runId}] ${block.spatial.width}x${block.spatial.height}, ents=${block.spatial.entities.length}, forbidden=${forbidden.length}, warmup=${job.warmupTicks / 60}s, measure=${job.measureTicks / 60}s${blocked ? `, block=${BLOCK_TICKS / 60}s, recover=${RECOVER_TICKS / 60}s` : ''}`);
      if (dry) continue;

      const maxTicks = job.warmupTicks + job.measureTicks + (blocked ? BLOCK_TICKS + RECOVER_TICKS + job.measureTicks : 0) + 600;
      const { files, outcome } = await runSpaceAgeGame({
        name: `platform-${runId}`,
        lua: 'platformStand.lua',
        jobLua: `return ${toLua(job)}\n`,
        maxTicks,
        timeoutMs: (hours ? 240 : 90) * 60_000
      });
      if (!existsSync(files.resultFile)) {
        throw new Error(`${runId}: no result (exit=${outcome.exitCode}, timedOut=${outcome.timedOut})\n${outcome.logTail}`);
      }
      const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as PlatformMeasureResult & { fatal?: string };
      if (raw.fatal) throw new Error(`${runId}: ${raw.fatal}`);
      save(`platform-${runId}.json`, raw);

      const summary = summarizeBlock(raw, job.probabilistic, scenario.intent.targets?.[0]?.itemId);
      if (!summary.passed) failed++;
      const wallSec = (outcome.wallMs / 1000).toFixed(1);
      const line = `| ${runId} | ${summary.product} | ${fmt(summary.planned)} | ${fmt(summary.madeRate)} | ${fmt(summary.beforeRate)} | ${summary.beforeDevPct.toFixed(2)} % | ${fmt(summary.crafts, 0)} | ${summary.sePct !== undefined ? `±${summary.sePct.toFixed(2)} % (z=${summary.z?.toFixed(2)})` : '-'} | ${summary.afterRate !== undefined ? `${fmt(summary.afterRate)} (${summary.afterDevPct?.toFixed(2)} %, rec=${summary.recoverSec ?? '-'}s)` : '-'} | ${summary.importProblems.length ? summary.importProblems.join('; ') : '0'} | ${summary.passed ? 'OK' : summary.inconclusive ? 'INCONCLUSIVE' : 'FAIL'} |`;
      rows.push(line);
      console.log(`  wall=${wallSec}s  ${line}`);
      if (summary.chunksReturned !== undefined) {
        const retShare = summary.crafts > 0 ? (summary.chunksReturned / summary.crafts * 100).toFixed(2) : '-';
        console.log(`  chunks fed=${fmt(summary.chunksFedRate, 4)}/s (plan ${fmt(summary.chunksPlannedRate, 4)}/s), returned=${summary.chunksReturned} (${retShare}% of crafts)`);
      }
      console.log(`  belts before=${JSON.stringify(raw.before.belts)}${raw.blocked ? ` blocked=${JSON.stringify(raw.blocked.belts)}` : ''}${raw.after ? ` after=${JSON.stringify(raw.after.belts)}` : ''}`);
      console.log(`  inputs before=${JSON.stringify(asArray<PortSnapshot>(raw.before.inputs).map((p) => ({ res: p.resource, plan: p.planned, got: Number(p.rate.toFixed(4)) })))}`);
      console.log(`  machines before=${JSON.stringify(asArray<MachineGroupSnap>(raw.before.machines).map((m) => ({ m: m.machine, r: m.recipe, n: m.count, crafts: Number(m.crafts.toFixed(1)), st: m.statuses })))}`);
      if (raw.blocked) console.log(`  machines blocked=${JSON.stringify(asArray<MachineGroupSnap>(raw.blocked.machines).map((m) => ({ m: m.machine, r: m.recipe, st: m.statuses })))}`);
      if (raw.after) console.log(`  machines after=${JSON.stringify(asArray<MachineGroupSnap>(raw.after.machines).map((m) => ({ m: m.machine, r: m.recipe, crafts: Number(m.crafts.toFixed(1)), st: m.statuses })))}`);
    }
  }
  if (rows.length > 0) {
    const table = [
      '| run | product | plan/s | made/s | before/s | Δ | crafts | SE (z) | after blocked (Δ, rec) | import | verdict |',
      '|---|---|---:|---:|---:|---:|---:|---|---|---|---|',
      ...rows
    ].join('\n');
    console.log(`\n${table}`);
    save(`platform-summary${blocked ? '-blocked' : ''}.md`, `${table}\n`);
  }
  return failed ? 1 : 0;
}

export async function runPlatform(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'rows') return runRows();
  if (sub === 'probe') return runProbe();
  if (sub === 'measure') {
    const ids = rest.filter((arg) => !arg.startsWith('--'));
    const hours = rest.map((arg) => /^--hours=(\d+),(\d+)$/.exec(arg)).find(Boolean);
    return runMeasure(ids, rest.includes('--block'), rest.includes('--dry'), hours ? { warmup: Number(hours[1]), measure: Number(hours[2]) } : undefined);
  }
  console.log('usage: spaceAge.ts platform rows | probe | measure [id...] [--block] [--dry]');
  return 2;
}
