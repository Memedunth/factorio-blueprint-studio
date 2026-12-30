import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { DagProductionSolver } from '../solvers/dagProductionSolver.js';
import { suppliedView } from './stationModule.js';

/**
 * Which items of a plan get a city block of their own and what every block takes in and gives away.
 *
 * Everything here is counted for one unit of the product per second: the rates of a recipe graph grow with its target, so the
 * sizes come later (`cityBlockSizing.ts`). Nothing is built.
 */

export interface PartitionPolicy {
  /** Items that always get a block, for example the plates and the circuits that many blocks need. */
  readonly ownBlocks: readonly string[];
  /** Items that never get a block: every block makes them for itself. A target gets its block all the same. */
  readonly onSite: readonly string[];
  /** Craft time up to which a part with one recipe, one solid ingredient and one product counts as made on site. */
  readonly onSiteCraftSeconds: number;
  /** Stops of a block. More only where nothing can be taken out of it. */
  readonly maxStops: number;
}

export interface BlockFlow {
  readonly itemId: string;
  readonly isFluid: boolean;
  /** Per unit of the product. */
  readonly perUnit: number;
}

/** What a block for one product exchanges with the outside. All lists are in the order of the item ids. */
export interface BlockRecipe {
  readonly itemId: string;
  readonly isFluid: boolean;
  readonly inputs: readonly BlockFlow[];
  /** Leaves besides the product: nothing in the block uses it. */
  readonly surplus: readonly BlockFlow[];
  /** The part of `surplus` that has to be a target of the block, so that other by-products are turned into it. */
  readonly collected: readonly BlockFlow[];
  /** Other things made in the block. */
  readonly made: readonly string[];
  /** Machines of every recipe, per unit of the product. */
  readonly machines: readonly number[];
  readonly stops: number;
}

export interface Partition {
  /**
   * Recipe of every item with a block, consumers before their suppliers. Where the by-product of a block is an item with a block,
   * the block stands between the consumers of that item and its own block, unless that makes a ring.
   */
  readonly blocks: ReadonlyMap<string, BlockRecipe>;
  /** Solid parts with a recipe of their own that the partition left in the block of their only consumer. */
  readonly absorbed: ReadonlyMap<string, readonly string[]>;
}

export type PartitionRefusal =
  | { readonly kind: 'target'; readonly itemId: string; readonly reason: string }
  | { readonly kind: 'cycle'; readonly itemIds: readonly string[] };

export class PartitionError extends Error {
  constructor(readonly refusal: PartitionRefusal) {
    super(refusal.kind === 'target' ? `${refusal.itemId}: ${refusal.reason}` : refusal.itemIds.join(' -> '));
    this.name = 'PartitionError';
  }
}

export const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byItem = (a: { itemId: string }, b: { itemId: string }) => byText(a.itemId, b.itemId);
/** Flows below this part of the product are rounding of the solver. */
const NOISE = 1e-7;

type Target = { readonly itemId: string; readonly ratePerSecond: number };

export interface BlockIntentRequest {
  readonly targets: readonly Target[];
  /** Everything that trains bring although the catalogue has a recipe for it. */
  readonly supplied: readonly string[];
  readonly options: ProductionIntent['options'];
}

/** The request for one block, in the form that `buildStationModule` and the network take. */
export function blockIntent({ targets, supplied, options }: BlockIntentRequest): ProductionIntent {
  return {
    targets: targets.map(({ itemId, ratePerSecond }) => ({ itemId, ratePerSecond })),
    options: { ...options, suppliedItems: [...supplied].sort(byText).map((itemId) => ({ itemId })) }
  };
}

/** Recipes of blocks, each solved once. */
export class BlockRecipes {
  private readonly cache = new Map<string, BlockRecipe>();
  private readonly known = new Map<string, Promise<ReadonlyMap<string, boolean>>>();

  constructor(private readonly catalog: IGameDataCatalog, private readonly options: ProductionIntent['options']) {}

  async solve(targets: readonly Target[], supplied: readonly string[]): Promise<ProductionGraphIR> {
    const { view, intent } = suppliedView(this.catalog, blockIntent({ targets, supplied, options: this.options }));
    try {
      return await new DagProductionSolver().solve(intent, view);
    } catch (error) {
      throw new PartitionError({ kind: 'target', itemId: targets[0]!.itemId, reason: (error as Error).message });
    }
  }

  /** Everything that recipes make on the way to these items, and whether it is a fluid. The amounts do not matter. */
  outputs(itemIds: readonly string[], supplied: readonly string[]): Promise<ReadonlyMap<string, boolean>> {
    const key = `${itemIds.join()}<${supplied.join()}`;
    const known = this.known.get(key);
    if (known) return known;
    const outputs = this.solve(itemIds.map((itemId) => ({ itemId, ratePerSecond: 1 })), supplied)
      .then(({ nodes }) => new Map(nodes.flatMap((node) => node.outputs).map(({ itemId, isFluid }) => [itemId, isFluid])));
    this.known.set(key, outputs);
    return outputs;
  }

  /** The block for `itemId` when trains bring everything in `supplied` that it needs. */
  async of(itemId: string, supplied: Iterable<string>): Promise<BlockRecipe> {
    const others = [...new Set(supplied)].filter((id) => id !== itemId).sort(byText);
    const key = `${itemId}<${others.join()}`;
    const known = this.cache.get(key);
    if (known) return known;
    const plain = recipeOf(itemId, await this.solve([{ itemId, ratePerSecond: 1 }], others), []);
    // A by-product that has a block elsewhere in the plan may still be made here from another by-product.
    const left = new Set(plain.surplus.map((extra) => extra.itemId).filter((id) => others.includes(id) && !plain.inputs.some((input) => input.itemId === id)));
    const recipe = await this.collectSurplus(plain, others.filter((id) => !left.has(id)), left);
    this.cache.set(key, recipe);
    return recipe;
  }

  /**
   * By-products that a recipe turns into another by-product of the same block are turned into it, when that takes nothing the
   * block does not take already: one outlet less has to stay open, and one stop less has to be served. An item in `wanted`,
   * which the plan needs elsewhere, stays what it is.
   */
  private async collectSurplus(recipe: BlockRecipe, supplied: readonly string[], wanted: ReadonlySet<string>): Promise<BlockRecipe> {
    const amounts = new Map(recipe.surplus.map(({ itemId, perUnit }) => [itemId, perUnit]));
    const taken = new Set(recipe.inputs.map(({ itemId }) => itemId));
    for (let changed = amounts.size > 1; changed;) {
      changed = false;
      for (const into of [...amounts.keys()].sort(byText)) for (const conversion of this.catalog.getRecipesProducing(into)) {
        const { ingredients, results } = conversion;
        const from = ingredients.filter(({ itemId }) => amounts.has(itemId));
        if (changed || results.length !== 1 || from.length !== 1 || from[0]!.itemId === into) continue;
        if (wanted.has(from[0]!.itemId)) continue;
        if (ingredients.some(({ itemId }) => itemId !== from[0]!.itemId && !taken.has(itemId))) continue;
        amounts.set(into, amounts.get(into)! + amounts.get(from[0]!.itemId)! * results[0]!.amount / from[0]!.amount);
        amounts.delete(from[0]!.itemId);
        changed = true;
      }
    }
    if (amounts.size === recipe.surplus.length) return recipe;
    const collected = [...amounts].map(([itemId, perUnit]) => ({ itemId, ratePerSecond: perUnit })).sort(byItem);
    // The solver has the last word: the conversion counts only if it leaves nothing else over.
    const better = recipeOf(recipe.itemId, await this.solve([{ itemId: recipe.itemId, ratePerSecond: 1 }, ...collected], supplied), collected);
    return better.surplus.length === collected.length && better.stops < recipe.stops ? better : recipe;
  }
}

function recipeOf(itemId: string, { nodes, edges, rawInputs }: ProductionGraphIR, collected: readonly Target[]): BlockRecipe {
  const outputs = nodes.flatMap((node) => node.outputs);
  const product = outputs.find((flow) => flow.itemId === itemId);
  if (!product) throw new PartitionError({ kind: 'target', itemId, reason: 'no recipe makes it' });
  const flow = ({ itemId: id, isFluid }: { itemId: string; isFluid: boolean }, perUnit: number): BlockFlow => ({ itemId: id, isFluid, perUnit });
  const inputs = rawInputs.filter(({ ratePerSec }) => ratePerSec > NOISE).map((input) => flow(input, input.ratePerSec)).sort(byItem);
  const left = new Map<string, BlockFlow>();
  for (const edge of edges) {
    if (edge.toNodeId !== 'SURPLUS_OUTPUT') continue;
    const rate = (left.get(edge.itemId)?.perUnit ?? 0) + edge.ratePerSec;
    if (rate > NOISE) left.set(edge.itemId, flow(edge, rate));
  }
  const wanted = collected.map(({ itemId: id, ratePerSecond }) => flow(outputs.find((output) => output.itemId === id)!, ratePerSecond));
  for (const extra of wanted) left.set(extra.itemId, flow(extra, extra.perUnit + (left.get(extra.itemId)?.perUnit ?? 0)));
  const surplus = [...left.values()].sort(byItem);
  return {
    itemId, isFluid: product.isFluid, inputs, surplus, collected: wanted,
    made: [...new Set(outputs.map((output) => output.itemId))].filter((id) => id !== itemId && !left.has(id)).sort(byText),
    machines: nodes.map((node) => node.exactMachineCount).filter((count) => count > 0),
    stops: 1 + inputs.length + surplus.length
  };
}

/** One recipe with one quick step from one solid ingredient: cheaper to make where it is used than to move by train. */
function isSimplePart(catalog: IGameDataCatalog, itemId: string, craftSeconds: number): boolean {
  const recipes = catalog.getRecipesProducing(itemId);
  const [recipe] = recipes;
  return recipes.length === 1 && recipe!.results.length === 1 && recipe!.ingredients.length === 1
    && !recipe!.ingredients[0]!.isFluid && !recipe!.results[0]!.isFluid && recipe!.craftTimeSec <= craftSeconds;
}

export interface PartitionRequest {
  readonly targets: readonly Target[];
  /** Items that the player brings from outside: they never get a block. */
  readonly outside: readonly string[];
  readonly policy: PartitionPolicy;
  /** Items that a repair has taken out of the block of their consumer. */
  readonly forced: ReadonlySet<string>;
  /** Items that a block makes for itself although they have a block of their own, by the product of the block. */
  readonly madeAt?: ReadonlyMap<string, ReadonlySet<string>>;
}

export async function partitionBlocks(catalog: IGameDataCatalog, recipes: BlockRecipes, request: PartitionRequest): Promise<Partition> {
  const { targets, outside, policy, forced } = request;
  const wanted = new Set(targets.map(({ itemId }) => itemId));
  const outputs = await recipes.outputs([...wanted], outside);
  for (const itemId of wanted) if (!outputs.has(itemId)) throw new PartitionError({ kind: 'target', itemId, reason: 'no recipe makes it' });
  const kept = new Set([...wanted, ...policy.ownBlocks, ...forced]);
  const onSite = new Set(policy.onSite);
  const blocks = new Set([...outputs].filter(([itemId, isFluid]) => kept.has(itemId)
    || (!isFluid && !onSite.has(itemId) && !isSimplePart(catalog, itemId, policy.onSiteCraftSeconds))).map(([itemId]) => itemId).sort(byText));
  const madeAt = new Map(request.madeAt);
  const recipe = (itemId: string, items: ReadonlySet<string> = blocks) => (
    recipes.of(itemId, [...[...items].filter((id) => !madeAt.get(itemId)?.has(id)), ...outside]));
  const takes = ({ inputs }: BlockRecipe, itemId: string) => inputs.some((input) => input.itemId === itemId);

  // A part with one consumer stays in its block as long as the stops of that block allow it. One change a time, because
  // each of them may change who takes what.
  const absorbed = new Map<string, string[]>();
  for (let changed = true; changed;) {
    changed = false;
    for (const itemId of blocks) {
      if (kept.has(itemId)) continue;
      const users: string[] = [];
      for (const user of blocks) if (user !== itemId && takes(await recipe(user), itemId)) users.push(user);
      if (users.length > 1) continue;
      const [user] = users;
      const fewer = new Set([...blocks].filter((id) => id !== itemId));
      if (user !== undefined && (await recipe(user, fewer)).stops > policy.maxStops) continue;
      blocks.delete(itemId);
      if (user !== undefined) absorbed.set(user, [...(absorbed.get(user) ?? []), itemId, ...(absorbed.get(itemId) ?? [])].sort(byText));
      absorbed.delete(itemId);
      changed = true;
      break;
    }
  }

  // Too many stops: what lowers them most gets a block of its own. A block goes over the limit only where nothing does.
  const full = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const itemId of [...blocks].sort(byText)) {
      const own = await recipe(itemId);
      if (own.stops <= policy.maxStops || full.has(itemId)) continue;
      const excess = (count: number) => Math.max(0, count - policy.maxStops);
      let best: { itemId: string; cost: readonly number[] } | undefined;
      for (const part of own.made) {
        if (onSite.has(part)) continue;
        const stops = (await recipe(itemId, new Set([...blocks, part]))).stops;
        if (stops >= own.stops) continue;
        const { stops: partStops, made } = await recipe(part);
        // Another block with too many stops, out of which nothing can be taken either, is no help.
        if (!made.length && excess(stops) + excess(partStops) >= excess(own.stops)) continue;
        // First both within the limit, then the fewest stops of the consumer, then of the part.
        const cost = [excess(stops) + excess(partStops), stops, partStops];
        const order = best ? cost.map((value, index) => value - best!.cost[index]!).find((difference) => difference !== 0) ?? 0 : -1;
        if (order < 0) best = { itemId: part, cost };
      }
      if (!best) {
        full.add(itemId);
        continue;
      }
      blocks.add(best.itemId);
      const rest = absorbed.get(itemId)?.filter((id) => id !== best.itemId);
      if (rest) absorbed.set(itemId, rest);
      changed = true;
    }
  }

  // A supplier that leaves over what its consumer makes, as uranium ore does with the rarer isotope: in one block none of it is left.
  for (const itemId of [...blocks].sort(byText)) {
    const own = await recipe(itemId);
    for (const { itemId: input } of own.inputs) {
      const left = blocks.has(input) ? (await recipe(input)).surplus.map((extra) => extra.itemId) : [];
      if (!left.includes(itemId)) continue;
      const before = madeAt.get(itemId);
      madeAt.set(itemId, new Set([...before ?? [], input]));
      const joined = await recipe(itemId);
      if (joined.stops <= policy.maxStops && joined.surplus.every((extra) => left.includes(extra.itemId) || own.surplus.some((old) => old.itemId === extra.itemId))) break;
      if (before) madeAt.set(itemId, before);
      else madeAt.delete(itemId);
    }
  }

  return { blocks: byProductsFirst(await consumersFirst([...wanted].sort(byText), recipe, blocks)), absorbed };
}

/**
 * The same blocks in an order in which a block with a by-product comes after the consumers of that by-product and before its own
 * block: only then the by-product can be planned as their supply. Unchanged where nothing needs a by-product or that makes a ring.
 */
function byProductsFirst(blocks: ReadonlyMap<string, BlockRecipe>): ReadonlyMap<string, BlockRecipe> {
  const after = new Map([...blocks.keys()].map((itemId) => [itemId, new Set<string>()]));
  let changed = false;
  for (const [itemId, { inputs, surplus }] of blocks) {
    for (const input of inputs) after.get(input.itemId)?.add(itemId);
    for (const extra of surplus) {
      if (!blocks.has(extra.itemId)) continue;
      changed = true;
      after.get(extra.itemId)!.add(itemId);
      for (const [other, recipe] of blocks) if (other !== itemId && recipe.inputs.some((input) => input.itemId === extra.itemId)) after.get(itemId)!.add(other);
    }
  }
  if (!changed) return blocks;
  const done = new Map<string, BlockRecipe>();
  while (done.size < blocks.size) {
    const next = [...blocks].find(([itemId]) => !done.has(itemId) && [...after.get(itemId)!].every((other) => done.has(other)));
    if (!next) return blocks;
    done.set(...next);
  }
  return done;
}

/** Every block that a target needs, consumers before suppliers; a ring of blocks is a refusal. */
async function consumersFirst(
  targets: readonly string[], recipe: (itemId: string) => Promise<BlockRecipe>, blocks: ReadonlySet<string>
): Promise<Map<string, BlockRecipe>> {
  const done = new Map<string, BlockRecipe>();
  const path: string[] = [];
  const visit = async (itemId: string): Promise<void> => {
    if (done.has(itemId)) return;
    if (path.includes(itemId)) throw new PartitionError({ kind: 'cycle', itemIds: [...path.slice(path.indexOf(itemId)), itemId] });
    path.push(itemId);
    const own = await recipe(itemId);
    for (const { itemId: input } of own.inputs) if (blocks.has(input)) await visit(input);
    path.pop();
    done.set(itemId, own);
  };
  for (const itemId of targets) await visit(itemId);
  return new Map([...done].reverse());
}
