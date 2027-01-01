import type { IGameDataCatalog, RecipePrototype } from '@fbs/ir';
import { ResearchState } from '../constraints/researchState.js';
import { MallRequestError, selectMallMachine, trunkLanes } from './mallModel.js';
import type { MallItem, MallMachine, MallRequest } from './mallModel.js';

/** Why an item is not in the mall. `items` of the refusal name what stands in the way. */
export type MallRefusalCode =
  /** No recipe makes it, or the recipe gives something else too. */
  | 'MALL_ITEM_UNKNOWN'
  /** The player has not researched it: the science packs it needs. */
  | 'MALL_ITEM_RESEARCH'
  /** Arms and belts carry no fluid: the fluid. */
  | 'MALL_ITEM_FLUID'
  /** The chosen machine cannot craft it: a machine that can. */
  | 'MALL_ITEM_MACHINE'
  /** More materials than a trunk has lanes: all of them. */
  | 'MALL_ITEM_MATERIALS'
  /** More parts than a machine has neighbours: the parts. */
  | 'MALL_ITEM_PARTS'
  /** Every trunk the player allows is taken: the materials of the item. */
  | 'MALL_ITEM_TRUNKS';

export interface MallRefusal {
  itemId: string;
  code: MallRefusalCode;
  items: readonly string[];
}

/** One machine of the mall. */
export interface MallCell {
  /** Index in `MallTrunk.cells`. */
  index: number;
  recipe: RecipePrototype;
  itemId: string;
  /** Items the recipe gives per craft. */
  amount: number;
  /** Chest slots of the item; a machine without them only makes parts for a neighbour. */
  stacks?: number;
  /** Ingredients from the belts. */
  materials: ReadonlyArray<{ itemId: string; amount: number }>;
  /** Ingredients from the neighbouring machines. */
  parts: Array<{ itemId: string; amount: number; maker: MallCell }>;
}

export interface MallTrunk {
  materials: readonly string[];
  cells: readonly MallCell[];
  /** Machines that hand parts to each other, in the order they stand: every part comes from the next machine. */
  chains: ReadonlyArray<readonly MallCell[]>;
}

export interface MallPlan {
  machine: MallMachine;
  research: ResearchState;
  trunks: readonly MallTrunk[];
  refused: readonly MallRefusal[];
}

/** What the recipe of an item asks for, or why the mall cannot make it. */
type Examined = { recipe: RecipePrototype; refusal?: undefined } | { recipe?: undefined; refusal: Omit<MallRefusal, 'itemId'> };

/** Recipes of the mall: which items the machine makes, from which materials and from which parts. */
class MallRecipes {
  private readonly examined = new Map<string, Examined>();
  private readonly parts = new Map<string, boolean>();
  /** Items a neighbour may make: the chosen ones and everything the player places with the item of the same ID. */
  private readonly candidates: ReadonlySet<string>;

  constructor(
    private readonly catalog: IGameDataCatalog, private readonly machine: MallMachine, private readonly research: ResearchState, chosen: readonly string[]
  ) {
    this.candidates = new Set([...chosen, ...(catalog.listEntities?.() ?? []).map(({ id }) => id), ...(catalog.listRailways?.() ?? []).map(({ id }) => id)]);
  }

  examine(itemId: string): Examined {
    let found = this.examined.get(itemId);
    if (!found) this.examined.set(itemId, found = this.look(itemId));
    return found;
  }

  private look(itemId: string): Examined {
    const refuse = (code: MallRefusalCode, items: readonly string[] = []): Examined => ({ refusal: { code, items } });
    const recipes = this.catalog.getRecipesProducing(itemId);
    const recipe = recipes.find(({ id }) => id === itemId) ?? recipes[0];
    if (recipe?.results.length !== 1 || recipe.results[0]!.isFluid) return refuse('MALL_ITEM_UNKNOWN');
    const gap = this.research.recipeGap(recipe.id);
    if (gap) return refuse('MALL_ITEM_RESEARCH', this.research.missingPacks(gap));
    const fluid = recipe.ingredients.find(({ isFluid }) => isFluid);
    if (fluid) return refuse('MALL_ITEM_FLUID', [fluid.itemId]);
    const categories = [recipe.category, ...recipe.additionalCategories ?? []];
    if (!categories.some((category) => this.machine.craftingCategories!.includes(category))) {
      return refuse('MALL_ITEM_MACHINE', this.catalog.getMachinesForRecipe(recipe).slice(0, 1).map(({ id }) => id));
    }
    return { recipe };
  }

  /**
   * An ingredient that a neighbour makes instead of a belt bringing it: a chosen item, or a building. A machine hands its
   * product over on a free side, so a part may take at most one part of its own.
   */
  isPart(itemId: string): boolean {
    const known = this.parts.get(itemId);
    if (known !== undefined) return known;
    // Mark before recursing: in a ring of recipes the belts bring the item that closes it.
    this.parts.set(itemId, false);
    const recipe = this.candidates.has(itemId) ? this.examine(itemId).recipe : undefined;
    const part = recipe !== undefined && this.partsOf(recipe).length <= 1;
    this.parts.set(itemId, part);
    return part;
  }

  partsOf(recipe: RecipePrototype): string[] {
    return recipe.ingredients.filter(({ itemId }) => this.isPart(itemId)).map(({ itemId }) => itemId);
  }

  /** Everything the belts must bring for a recipe and for the parts it takes, in recipe order. */
  materialsOf(recipe: RecipePrototype): string[] {
    return [...new Set(recipe.ingredients.flatMap(({ itemId }) => (this.isPart(itemId) ? this.materialsOf(this.examine(itemId).recipe!) : [itemId])))];
  }

  /** The recipe and materials of an item, or the reason the mall cannot hold it at all. */
  accept(itemId: string): { materials: readonly string[]; refusal?: undefined } | { materials?: undefined; refusal: Omit<MallRefusal, 'itemId'> } {
    const { recipe, refusal } = this.examine(itemId);
    if (!recipe) return { refusal: refusal! };
    const parts = this.partsOf(recipe);
    if (parts.length > 2) return { refusal: { code: 'MALL_ITEM_PARTS', items: parts } };
    const materials = this.materialsOf(recipe);
    if (materials.length > trunkLanes) return { refusal: { code: 'MALL_ITEM_MATERIALS', items: materials } };
    return { materials };
  }
}

/** The items the mall cannot make with this machine and research, whatever its trunks carry, and why. */
export function mallRefusals(
  itemIds: readonly string[], { machineId, sciencePacks }: Pick<MallRequest, 'machineId' | 'sciencePacks'>, catalog: IGameDataCatalog
): MallRefusal[] {
  const recipes = new MallRecipes(catalog, selectMallMachine(catalog, machineId), new ResearchState(catalog, sciencePacks), itemIds);
  return itemIds.flatMap((itemId) => {
    const { refusal } = recipes.accept(itemId);
    return refusal ? [{ itemId, ...refusal }] : [];
  });
}

/**
 * The materials of the next trunk: the `trunkLanes` of them that serve the most items. All sets are compared, and ties go to
 * the materials asked for first.
 */
function pickMaterials(wanted: ReadonlyArray<readonly string[]>): string[] {
  const all = [...new Set(wanted.flat())];
  if (all.length <= trunkLanes) return all;
  const needs = wanted.map((materials) => materials.map((material) => all.indexOf(material)));
  const taken = all.map(() => false);
  let best: { served: number; lanes: number[] } = { served: -1, lanes: [] };
  const choose = (from: number, lanes: number[]) => {
    if (lanes.length === trunkLanes) {
      const served = needs.filter((indices) => indices.every((index) => taken[index])).length;
      if (served > best.served) best = { served, lanes: [...lanes] };
      return;
    }
    for (let index = from; index < all.length; index++) {
      taken[index] = true;
      lanes.push(index);
      choose(index + 1, lanes);
      lanes.pop();
      taken[index] = false;
    }
  };
  choose(0, []);
  return best.lanes.map((index) => all[index]!);
}

/**
 * Machines of one trunk. Every part comes from the machine next door, and a machine has two neighbours: a maker serves two
 * followers at most, less when it takes a part itself. Another follower gets a maker of its own, which has no chest.
 */
function chainCells(items: readonly MallItem[], recipes: MallRecipes): Pick<MallTrunk, 'cells' | 'chains'> {
  const stacks = new Map(items.map((item) => [item.itemId, item.stacks]));
  const cells: MallCell[] = [];
  let chains: MallCell[][] = [];
  const chainOf = (cell: MallCell) => chains.find((chain) => chain.includes(cell))!;
  const freeSide = (cell: MallCell) => { const chain = chainOf(cell); return chain[0] === cell || chain.at(-1) === cell; };
  const made = new Map<string, MallCell>();

  const create = (itemId: string, slots?: number): MallCell => {
    const recipe = recipes.examine(itemId).recipe!;
    const parts = new Set(recipes.partsOf(recipe));
    // Parts first: their makers then stand ready, and the makers of chosen items are used before new ones.
    for (const part of parts) main(part);
    const cell: MallCell = {
      index: cells.length, recipe, itemId, amount: recipe.results[0]!.amount, ...(slots !== undefined && { stacks: slots }),
      materials: recipe.ingredients.filter((ingredient) => !parts.has(ingredient.itemId)).map(({ itemId: id, amount }) => ({ itemId: id, amount })), parts: []
    };
    cells.push(cell);
    chains.push([cell]);
    for (const { itemId: part, amount } of recipe.ingredients) {
      if (!parts.has(part)) continue;
      const own = chainOf(cell);
      const maker = cells.find((candidate) => candidate.itemId === part && freeSide(candidate) && chainOf(candidate) !== own) ?? create(part);
      const theirs = chainOf(maker);
      const mine = chainOf(cell);
      if (theirs.at(-1) !== maker) theirs.reverse();
      if (mine[0] !== cell) mine.reverse();
      chains = chains.filter((chain) => chain !== theirs && chain !== mine);
      chains.push([...theirs, ...mine]);
      cell.parts.push({ itemId: part, amount, maker });
    }
    return cell;
  };
  /** The machine with the chest of a chosen item; an item that is not chosen has none. */
  const main = (itemId: string) => {
    const slots = stacks.get(itemId);
    if (slots !== undefined && !made.has(itemId)) made.set(itemId, create(itemId, slots));
  };
  for (const { itemId } of items) main(itemId);
  return { cells, chains };
}

/** Which items the mall makes, from which belts, and which machines stand next to each other. Refused items carry the reason. */
export function planMall(request: MallRequest, catalog: IGameDataCatalog): MallPlan {
  const machine = selectMallMachine(catalog, request.machineId);
  const research = new ResearchState(catalog, request.sciencePacks);
  const ids = request.items.map(({ itemId }) => itemId);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice !== undefined) throw new MallRequestError('MALL_ITEM_TWICE', `${twice} is listed twice`);
  const recipes = new MallRecipes(catalog, machine, research, ids);

  const refusals = new Map<string, MallRefusal>();
  const refuse = (itemId: string, refusal: Omit<MallRefusal, 'itemId'>) => refusals.set(itemId, { itemId, ...refusal });
  let waiting = request.items.flatMap((item) => {
    const { materials, refusal } = recipes.accept(item.itemId);
    if (materials) return [{ item, materials }];
    refuse(item.itemId, refusal);
    return [];
  });
  const trunks: MallTrunk[] = [];
  while (waiting.length && trunks.length < (request.trunks ?? Infinity)) {
    const lanes = new Set(pickMaterials(waiting.map(({ materials }) => materials)));
    const fits = ({ materials }: (typeof waiting)[number]) => materials.every((material) => lanes.has(material));
    const mine = waiting.filter(fits);
    const used = new Set(mine.flatMap(({ materials }) => materials));
    trunks.push({ materials: [...lanes].filter((material) => used.has(material)), ...chainCells(mine.map(({ item }) => item), recipes) });
    waiting = waiting.filter((entry) => !fits(entry));
  }
  for (const { item, materials } of waiting) refuse(item.itemId, { code: 'MALL_ITEM_TRUNKS', items: materials });
  return { machine, research, trunks, refused: ids.flatMap((id) => refusals.get(id) ?? []) };
}
