import { createHash } from 'node:crypto';
import type { ExportArtifact, IGameDataCatalog, PlacedEntity, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Distinct blocks of Space Age books (`npm run verify:blocks`, `blocks.ts`): content key, choice of what to measure,
 * and run time. No game and no engine.
 */

/** A book block in the form the stand measures it. */
export interface BlockVariant {
  /** The book the block was taken from: `iron-plate@0.1`. */
  book: string;
  spatial: SpatialBlueprintIR;
  /** Sum of planned port rates: the same content with a larger load is harder to measure. */
  load: number;
  production: readonly ProductionNode[];
}

/** One blueprint content on one surface: how many books have it and at what rates. */
export interface DistinctBlock {
  key: string;
  surface: string;
  recipes: readonly string[];
  stamp: string;
  /** Books (`target@rate`) that contain this block. */
  books: string[];
  /** Products the book depends on: targets and what other blocks take. */
  products: string[];
  max: BlockVariant;
  min: BlockVariant;
}

const round = (value: number) => Number(value.toPrecision(9));

/** Block content without names, descriptions, IDs and planned rates: surface, entities, wires and ports. */
export function contentKey(surface: string, spatial: SpatialBlueprintIR): string {
  const index = new Map(spatial.entities.map(({ id }, position) => [id, position]));
  const entities = spatial.entities.map(({ id: _id, ...entity }: PlacedEntity) => Object.entries(entity).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1)));
  const wires = (spatial.wires ?? []).map(([from, a, to, b]) => [index.get(from), a, index.get(to), b]);
  const ports = (spatial.ports ?? []).map(({ tx, ty, side, direction, kind, resourceId }) => [tx, ty, side, direction, kind, resourceId].join(' ')).sort();
  return createHash('sha256').update(JSON.stringify([surface, entities, wires, ports])).digest('hex').slice(0, 12);
}

export const loadOf = (spatial: SpatialBlueprintIR): number => round((spatial.ports ?? []).reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0));

/** What the book depends on, for each of its blocks: the request's targets and what other blocks take. */
export function productsOf(artifact: ExportArtifact, targets: ReadonlySet<string>): string[][] {
  const taken = artifact.blocks.map(({ spatial }) => new Set((spatial.ports ?? []).filter(({ direction }) => direction === 'in').map(({ resourceId }) => resourceId)));
  return artifact.blocks.map(({ spatial }, index) => [...new Set((spatial.ports ?? [])
    .filter(({ direction, resourceId }) => direction === 'out' && (targets.has(resourceId) || taken.some((set, other) => other !== index && set.has(resourceId))))
    .map(({ resourceId }) => resourceId))]);
}

/** Adds a block to the distinct ones: the same content stays with the largest and smallest rate. */
export function addBlock(blocks: Map<string, DistinctBlock>, surface: string, stamp: string, products: readonly string[], variant: BlockVariant): string {
  const key = contentKey(surface, variant.spatial);
  const known = blocks.get(key);
  if (!known) {
    const recipes = [...new Set(variant.production.map(({ recipeId }) => recipeId))].sort();
    blocks.set(key, { key, surface, recipes, stamp, books: [variant.book], products: [...products], max: variant, min: variant });
    return key;
  }
  if (!known.books.includes(variant.book)) known.books.push(variant.book);
  for (const product of products) if (!known.products.includes(product)) known.products.push(product);
  if (variant.load > known.max.load) known.max = variant;
  if (variant.load < known.min.load) known.min = variant;
  return key;
}

/** Kind of block: surface, recipes and stamp. Blueprints of one kind differ only in size. */
export const kindOf = ({ surface, recipes, stamp }: Pick<DistinctBlock, 'surface' | 'recipes' | 'stamp'>): string => `${surface}|${recipes.join('+')}|${stamp}`;

/** Targets whose books contain the block (without the rate). */
export const targetsOf = ({ books }: Pick<DistinctBlock, 'books'>): string[] => [...new Set(books.map((book) => book.split('@')[0]!))].sort();

const byTargets = (a: DistinctBlock, b: DistinctBlock) => targetsOf(b).length - targetsOf(a).length || b.books.length - a.books.length || (a.key < b.key ? -1 : 1);

export type Wave = 'used' | 'largest' | 'smallest' | 'rest';

/**
 * Who is in which wave; a block gets only into the first of its own. Blueprints with more than `limit` entities are not
 * taken. On Gleba a block is measured at both the largest and smallest rate: the lower the rate, the older the material.
 */
export function wavesOf(all: readonly DistinctBlock[], limit = Infinity): Record<Wave, Array<{ block: DistinctBlock; which: 'max' | 'min' }>> {
  const blocks = all.filter(({ max }) => max.spatial.entities.length <= limit);
  const kinds = new Map<string, DistinctBlock[]>();
  for (const block of blocks) kinds.set(kindOf(block), [...kinds.get(kindOf(block)) ?? [], block]);
  const waves: ReturnType<typeof wavesOf> = { used: [], largest: [], smallest: [], rest: [] };
  const taken = new Set<DistinctBlock>();
  const take = (wave: Wave, block: DistinctBlock, which: 'max' | 'min') => {
    if (taken.has(block)) return;
    taken.add(block);
    waves[wave].push({ block, which });
    if (block.surface === 'gleba' && block.max.load > 1.2 * block.min.load) waves[wave].push({ block, which: which === 'max' ? 'min' : 'max' });
  };
  const lists = [...kinds.values()];
  for (const list of lists) take('used', [...list].sort(byTargets)[0]!, 'max');
  for (const list of lists) take('largest', [...list].sort((a, b) => b.max.load - a.max.load)[0]!, 'max');
  for (const list of lists) take('smallest', [...list].sort((a, b) => a.min.load - b.min.load)[0]!, 'min');
  for (const block of blocks) take('rest', block, 'max');
  for (const wave of Object.values(waves)) wave.sort((a, b) => byTargets(a.block, b.block));
  return waves;
}

/** Crafts per second of the block's slowest recipe. */
export function slowestCrafts(production: readonly ProductionNode[], catalog: IGameDataCatalog): number {
  return Math.min(...production.map(({ recipeId, inputs, outputs }) => {
    const { ingredients, results } = catalog.getRecipe(recipeId);
    const flows = [...inputs.map((flow) => ({ flow, amount: ingredients.find(({ itemId }) => itemId === flow.itemId)?.amount })),
      ...outputs.map((flow) => ({ flow, amount: results.find(({ itemId }) => itemId === flow.itemId)?.amount }))];
    const known = flows.find(({ flow, amount }) => flow.ratePerSec > 0 && amount);
    return known ? known.flow.ratePerSec / known.amount! : Infinity;
  }));
}

// ---- Run time and verdict ----

/** Planned product of a block: rate on the ports, batch of one craft and relative spread of random output. */
export interface PlannedProduct {
  name: string;
  /** Planned rate of all output ports of the product, units/s. */
  rate: number;
  fluid: boolean;
  /** Units per craft of the main recipe: output comes in batches. */
  batch: number;
  /** Output variance per second (random recipes: recycler, chunks), units²/s. */
  variance: number;
  /** Machines making the product: when they run in step, a segment edge shifts by one batch of each. */
  machines: number;
  /** Useful items the product spoils into on the way (bacteria → ore): also output. Spoilage itself does not count. */
  spoilsTo?: string;
  /** A target without a port: research or rocket parts. */
  internal?: boolean;
}

const WASTE = 'spoilage';

const placedOf = ({ entities }: SpatialBlueprintIR, recipeId: string) => entities.filter((entity) => entity.recipeId === recipeId).length;

/** A fractional amount in the catalog is the integer part plus the probability of one more unit. */
const varianceOf = (amount: number) => (amount - Math.floor(amount)) * (1 - (amount - Math.floor(amount)));

export function plannedProducts({ spatial, production }: BlockVariant, products: readonly string[], catalog: IGameDataCatalog): PlannedProduct[] {
  const ports = (spatial.ports ?? []).filter(({ direction }) => direction === 'out');
  // A block with no known consumers (by-product) is judged by all its outputs.
  const names = products.length ? products : [...new Set(ports.map(({ resourceId }) => resourceId))];
  return names.map((name) => {
    const own = ports.filter(({ resourceId }) => resourceId === name);
    let batch = 0;
    let variance = 0;
    let machines = 0;
    const spoilsTo = catalog.getSpoilage?.(name)?.resultItemId;
    for (const { recipeId, outputs } of production) {
      const { ingredients, results } = catalog.getRecipe(recipeId);
      const amount = results.find(({ itemId }) => itemId === name)?.amount;
      const flow = outputs.find(({ itemId }) => itemId === name);
      if (!amount || !flow) continue;
      batch = Math.max(batch, amount);
      // A row of many machines may stand on a plan for one: a reactor needs that many inserters, not that much crafting.
      machines += placedOf(spatial, recipeId);
      const crafts = flow.ratePerSec / amount;
      if (!flow.isFluid) variance += crafts * varianceOf(amount);
      // A recipe that randomly returns part of its own ingredient (crusher: chunk with probability 0.3): feed equals the plan,
      // so the number of crafts itself is random.
      for (const { itemId, amount: taken } of ingredients) {
        const back = (results.find((result) => result.itemId === itemId)?.amount ?? 0) / taken;
        if (back > 0 && back < 1 && itemId !== name) variance += crafts * amount * amount * varianceOf(back * taken) / (taken * (1 - back)) ** 2;
      }
    }
    return { name, rate: own.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0), fluid: own[0]?.kind === 'fluid', batch: Math.max(1, batch), variance, machines, ...(spoilsTo && spoilsTo !== WASTE && { spoilsTo }) };
  }).filter(({ rate }) => rate > 0);
}

export const WINDOW_TICKS = 1_800;
/** Shortest block run, 30 game minutes; an hour on Gleba: blocks with spoilage die late. */
const MIN_TICKS = 108_000;
const GLEBA_TICKS = 216_000;
/**
 * A Gleba recipe with only fluid output: there is nothing for an inserter to take from the machine, so spoiled fuel
 * piles up in it up to a stack of spoilage. `biolubricant` at 0.1/s stopped at minute 70, at 0.5/s at 197, at 1.33/s at 374.
 */
const FLUID_ONLY_GLEBA_TICKS = 1_728_000;
/** A reseed lasts half an hour: judge the half of the run it did not touch. */
const SEEDED_TICKS = 324_000;
/** How many crafts of the slowest recipe the run must hold: half goes to warm-up, the rest to measurement. */
const WANTED_CRAFTS = 100;
/** How many cycles of one machine the run holds: it gathers ingredients for two crafts before the row meets the rate. */
const WANTED_CYCLES = 40;
const ITEMS_PER_BELT = 8;
export const LONGEST_TICKS = 1_728_000;

export function ticksFor(surface: string, variant: BlockVariant, catalog: IGameDataCatalog): number {
  const seeded = variant.spatial.description?.includes('once it holds its other ingredients') ? SEEDED_TICKS : 0;
  // A loop gives up its surplus only once its belts are full: six kovarex centrifuges took 175 minutes to fill them.
  const surplus = Math.min(...(variant.spatial.ports ?? []).filter(({ direction }) => direction === 'out').map(({ ratePerSecond }) => ratePerSecond));
  const loop = variant.spatial.description?.includes('Catalyst loop') && surplus > 0 && Number.isFinite(surplus)
    ? 2 * ITEMS_PER_BELT * variant.spatial.entities.filter(({ prototypeId }) => prototypeId.endsWith('transport-belt')).length / surplus * 60 : 0;
  const crafts = WANTED_CRAFTS / slowestCrafts(variant.production, catalog) * 60;
  const cycle = Math.max(0, ...variant.production.map((node) => Math.max(node.ceilMachineCount, placedOf(variant.spatial, node.recipeId)) / slowestCrafts([node], catalog))) * 60;
  const wanted = Math.max(MIN_TICKS, seeded, loop, Number.isFinite(cycle) ? WANTED_CYCLES * cycle : 0, surface !== 'gleba' ? 0 : variant.production.some(({ outputs }) => outputs.every(({ isFluid }) => isFluid)) ? FLUID_ONLY_GLEBA_TICKS : GLEBA_TICKS, Number.isFinite(crafts) ? crafts : 0);
  return Math.min(LONGEST_TICKS, Math.ceil(wanted / WINDOW_TICKS) * WINDOW_TICKS);
}

/** Constant counting error per segment: two batches at the edges and three sigmas of random output. */
export const slackOf = ({ batch, variance }: PlannedProduct, seconds: number): number => 2 * batch + 3 * Math.sqrt(variance * seconds);

export type BlockVerdict = 'OK' | 'SHORT' | 'DEAD' | 'RISING' | 'NOT_BUILT' | 'ERROR';

export interface ProductSeries {
  product: PlannedProduct;
  /** Taken by the ports and made by the machines in each window. */
  delivered: readonly number[];
  made: readonly number[];
}

const LEAST_PROVEN_SHARE = 0.9;
const sum = (list: readonly number[], from: number, to: number) => list.slice(from, to).reduce((total, value) => total + value, 0);

/**
 * Product verdict from the window series: the second half of the run and its last quarter must hold the plan within
 * `tolerance` plus the counting error. `RISING` — the plan is not there, but the last quarter is above the previous one
 * or the shortfall is under one batch per machine, or the time is too short for this product: a longer run is needed.
 */
export function judgeSeries({ product, delivered, made }: ProductSeries, tolerance: number): { verdict: BlockVerdict; share: number } {
  const n = delivered.length;
  const count = (from: number, to: number) => (product.fluid ? Math.max(sum(delivered, from, to), sum(made, from, to)) : sum(delivered, from, to));
  const want = (from: number, to: number) => product.rate * (to - from) * WINDOW_TICKS / 60;
  const slack = (from: number, to: number) => slackOf(product, (to - from) * WINDOW_TICKS / 60);
  const [half, quarter] = [Math.floor(n / 2), Math.floor(n * 3 / 4)];
  const holds = (from: number, to: number) => count(from, to) >= want(from, to) * (1 - tolerance) - slack(from, to);
  const share = count(half, n) / want(half, n);
  // The tolerance of a rare product can exceed the plan itself: then "within the error" is not proof yet.
  if (holds(half, n) && holds(quarter, n)) return { verdict: share < LEAST_PROVEN_SHARE ? 'RISING' : 'OK', share };
  const [last, before] = [count(quarter, n), count(half, quarter)];
  if (count(half, n) >= want(half, n) * (1 - tolerance) - slack(half, n) - product.machines * product.batch && last > 0.5 * want(quarter, n)) return { verdict: 'RISING', share };
  if (last > before + Math.max(tolerance * want(quarter, n), slack(quarter, n))) return { verdict: 'RISING', share };
  if (last <= Math.max(0.05 * want(quarter, n), 0) && want(quarter, n) > 2 * product.batch) return { verdict: 'DEAD', share };
  return { verdict: 'SHORT', share };
}

/** The worst verdict of a block. */
export const worstOf = <T extends { verdict: BlockVerdict; share: number }>(rows: readonly T[]): T | undefined => {
  const order: BlockVerdict[] = ['ERROR', 'NOT_BUILT', 'DEAD', 'SHORT', 'RISING', 'OK'];
  return [...rows].sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || a.share - b.share)[0];
};
