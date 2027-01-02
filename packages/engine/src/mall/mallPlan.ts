import type { IGameDataCatalog, RecipePrototype } from '@fbs/ir';
import { ResearchState } from '../constraints/researchState.js';
import { productiveAmount, totalProductivity } from '../productionEffects.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { MallRequestError, selectMallMachine, trunkLanes, usualRowLength } from './mallModel.js';
import type { MallItem, MallMachine, MallRequest } from './mallModel.js';

/** Why an item is not in the mall. `items` of the refusal name what stands in the way. */
export type MallRefusalCode =
  /** No recipe makes it, or the recipe gives something else too. */
  | 'MALL_ITEM_UNKNOWN'
  /** The player has not researched it: the science packs it needs. */
  | 'MALL_ITEM_RESEARCH'
  /** The fluids the mall cannot bring: this machine has no single pipe for them on its outer side. */
  | 'MALL_ITEM_FLUID'
  /** The chosen machine cannot craft it: a machine that can. */
  | 'MALL_ITEM_MACHINE'
  /** More materials than the lanes of a trunk and the belt behind its upper row: all of them. */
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

/** What comes from behind a machine, on the side of its chest: a fluid in a pipe, or the one material that found no lane. */
export interface MallOuter {
  itemId: string;
  isFluid: boolean;
}

/** One machine of the mall. */
export interface MallCell {
  /** Index in `MallTrunk.cells`. */
  index: number;
  recipe: RecipePrototype;
  itemId: string;
  /** Items the recipe gives per craft. */
  amount: number;
  /** Chest slots of the item; a machine without them makes parts for a neighbour or a material for the belts. */
  stacks?: number;
  /** The product goes to the belts of the mall. */
  isMaker?: true;
  /** Ingredients from the belts of the trunk. */
  materials: ReadonlyArray<{ itemId: string; amount: number }>;
  /** The ingredient from behind the machine. */
  outer?: MallOuter & { amount: number };
  /** Ingredients from the neighbouring machines. */
  parts: Array<{ itemId: string; amount: number; maker: MallCell }>;
}

export interface MallTrunk {
  /** Materials on the lanes. */
  materials: readonly string[];
  /** What the line behind the upper row brings. */
  outer?: MallOuter;
  cells: readonly MallCell[];
  /** Machines that hand parts to each other, in the order they stand: every part comes from the next machine. */
  chains: ReadonlyArray<readonly MallCell[]>;
}

export interface MallPlan {
  machine: MallMachine;
  research: ResearchState;
  /** Trunks with chests. */
  trunks: readonly MallTrunk[];
  /** Materials the mall makes for itself, each after those it is made of. */
  made: ReadonlyArray<{ itemId: string; recipe: RecipePrototype; machines?: number }>;
  /** Solid materials and fluids the player brings. */
  brought: readonly string[];
  refused: readonly MallRefusal[];
}

type Reason = Omit<MallRefusal, 'itemId'>;
/** What the recipe of an item asks for, or why the mall cannot make it. */
type Examined = { recipe: RecipePrototype; refusal?: undefined } | { recipe?: undefined; refusal: Reason };
/** What the trunk of an item must bring. One of `spare` may come from behind the machine when the lanes are full. */
interface Needs {
  materials: readonly string[];
  spare: readonly string[];
  fluid?: string;
}

export const solidOf = (recipe: RecipePrototype) => recipe.ingredients.filter(({ isFluid }) => !isFluid);

/** Reasons that go away when a part comes by belt. */
const relaxable: ReadonlySet<MallRefusalCode> = new Set(['MALL_ITEM_MATERIALS', 'MALL_ITEM_PARTS', 'MALL_ITEM_FLUID']);

/** Items one craft gives on average, with the built-in productivity of the machine. */
export const productPerCraft = (machine: MallMachine, recipe: RecipePrototype) => productiveAmount(recipe.results[0]!, totalProductivity(machine, 0));

/** Recipes of the mall: which items the machine makes, from which materials and from which parts. */
export class MallRecipes {
  private readonly examined = new Map<string, Examined>();
  private readonly parts = new Map<string, boolean>();
  /** Items a neighbour may make: the chosen ones and everything the player places with the item of the same ID. */
  private readonly candidates: Set<string>;
  /** Chosen items that the player does not place: a belt may bring them as well. */
  private readonly loose: readonly string[];

  constructor(
    private readonly catalog: IGameDataCatalog, private readonly machine: MallMachine, private readonly research: ResearchState, chosen: readonly string[],
    { make = [], bring = [] }: Pick<MallRequest, 'make' | 'bring'> = {}
  ) {
    const buildings = new Set([...(catalog.listEntities?.() ?? []), ...(catalog.listRailways?.() ?? [])].map(({ id }) => id));
    this.candidates = new Set([...chosen, ...buildings]);
    for (const itemId of [...make.map(({ itemId: id }) => id), ...bring]) this.candidates.delete(itemId);
    this.loose = chosen.filter((itemId) => !buildings.has(itemId) && this.candidates.has(itemId));
  }

  /**
   * Chosen items that are no buildings, such as gears or concrete, come by belt to all who take them when a machine next door
   * would ask too much of a trunk.
   */
  relax(itemIds: readonly string[]): this {
    // What one item gives up can change another one that was looked at before.
    for (let before = -1; before !== this.candidates.size;) {
      before = this.candidates.size;
      for (const itemId of itemIds) this.relaxOne(itemId);
    }
    return this;
  }

  private relaxOne(itemId: string): void {
    for (let { refusal } = this.accept(itemId); refusal && relaxable.has(refusal.code); { refusal } = this.accept(itemId)) {
      const { recipe } = this.examine(itemId);
      // The recipe itself is out of reach, whatever its parts are.
      if (!recipe) break;
      const chain = this.chainOf(recipe);
      const part = this.loose.find((id) => this.isPart(id) && chain.some(({ ingredients }) => ingredients.some((ingredient) => ingredient.itemId === id)));
      if (part === undefined) break;
      this.candidates.delete(part);
      this.parts.clear();
    }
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
    const categories = [recipe.category, ...recipe.additionalCategories ?? []];
    if (!categories.some((category) => this.machine.craftingCategories!.includes(category))) {
      return refuse('MALL_ITEM_MACHINE', this.catalog.getMachinesForRecipe(recipe).slice(0, 1).map(({ id }) => id));
    }
    const fluids = recipe.ingredients.filter(({ isFluid }) => isFluid).map(({ itemId: id }) => id);
    if (fluids.length && !this.hasOuterPipe(recipe, fluids)) return refuse('MALL_ITEM_FLUID', fluids);
    return { recipe };
  }

  /** One pipe brings the fluid to the middle of the machine's upper side, and the chest stands beside it. */
  private hasOuterPipe(recipe: RecipePrototype, fluids: readonly string[]): boolean {
    if (fluids.length > 1 || !this.machine.fluidBoxes?.length) return false;
    const ports = getActiveFluidPorts(this.machine, recipe, 'N');
    return ports.length === 1 && ports[0]!.side === 'N' && ports[0]!.dx > 0;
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
    return recipe.ingredients.filter(({ itemId, isFluid }) => !isFluid && this.isPart(itemId)).map(({ itemId }) => itemId);
  }

  /** The recipe itself and those of all the parts it takes. */
  private chainOf(recipe: RecipePrototype): RecipePrototype[] {
    return [recipe, ...this.partsOf(recipe).flatMap((itemId) => this.chainOf(this.examine(itemId).recipe!))];
  }

  /** Solid materials of some recipes, in recipe order. */
  private solidMaterials(recipes: readonly RecipePrototype[]): string[] {
    return [...new Set(recipes.flatMap((recipe) => solidOf(recipe).filter(({ itemId }) => !this.isPart(itemId)).map(({ itemId }) => itemId)))];
  }

  /** What an item needs, or the reason the mall cannot hold it at all. */
  accept(itemId: string): { needs: Needs; refusal?: undefined } | { needs?: undefined; refusal: Reason } {
    const { recipe, refusal } = this.examine(itemId);
    if (!recipe) return { refusal: refusal! };
    const parts = this.partsOf(recipe);
    if (parts.length > 2) return { refusal: { code: 'MALL_ITEM_PARTS', items: parts } };
    const chain = this.chainOf(recipe);
    const fluids = [...new Set(chain.flatMap(({ ingredients }) => ingredients.filter(({ isFluid }) => isFluid).map(({ itemId: id }) => id)))];
    if (fluids.length > 1) return { refusal: { code: 'MALL_ITEM_FLUID', items: fluids } };
    const materials = this.solidMaterials(chain);
    const ofParts = new Set(this.solidMaterials(chain.slice(1)));
    const spare = materials.length === trunkLanes + 1 && !fluids.length ? solidOf(recipe).map(({ itemId: id }) => id).filter((id) => materials.includes(id) && !ofParts.has(id)) : [];
    if (materials.length > trunkLanes && !spare.length) return { refusal: { code: 'MALL_ITEM_MATERIALS', items: materials } };
    return { needs: { materials, spare, ...(fluids[0] !== undefined && { fluid: fluids[0] }) } };
  }
}

type RequestRules = Pick<MallRequest, 'machineId' | 'sciencePacks' | 'make' | 'bring'>;

/**
 * The items the mall cannot make with this machine and research, whatever its trunks carry, and why. `chosen` are the other
 * items of the mall: a neighbour may make them, which changes what an item needs.
 */
export function mallRefusals(itemIds: readonly string[], request: RequestRules, catalog: IGameDataCatalog, chosen: readonly string[] = itemIds): MallRefusal[] {
  const machine = selectMallMachine(catalog, request.machineId);
  const research = new ResearchState(catalog, request.sciencePacks);
  const create = () => new MallRecipes(catalog, machine, research, chosen, request).relax(chosen);
  const recipes = create();
  return itemIds.flatMap((itemId) => {
    let { refusal } = recipes.accept(itemId);
    // What this item asks of the others counts only for itself.
    if (refusal && relaxable.has(refusal.code) && !chosen.includes(itemId)) ({ refusal } = create().relax([itemId]).accept(itemId));
    return refusal ? [{ itemId, ...refusal }] : [];
  });
}

/** Of some materials, those the mall can make for its own belts: solid, researched, and for this machine. */
export function mallMakeable(itemIds: readonly string[], request: RequestRules, catalog: IGameDataCatalog): string[] {
  const recipes = new MallRecipes(catalog, selectMallMachine(catalog, request.machineId), new ResearchState(catalog, request.sciencePacks), []);
  return itemIds.filter((itemId) => canStandAlone(recipes.examine(itemId).recipe));
}

/** A maker takes all its ingredients from the belts of its trunk. */
function canStandAlone(recipe: RecipePrototype | undefined): recipe is RecipePrototype {
  return recipe !== undefined && solidOf(recipe).length === recipe.ingredients.length && recipe.ingredients.length <= trunkLanes;
}

/** Bits of a number that stay clear of its sign. */
const bitsPerWord = 30;
/** All fours of more materials than this take too long: only the ones that most items need are compared. */
const mostCompared = 28;

/**
 * The materials of the next trunk: the `trunkLanes` of them that serve the most items. All sets are compared, and ties go to
 * the materials asked for first.
 */
function pickMaterials(wanted: ReadonlyArray<readonly string[]>): string[] {
  const uses = new Map<string, number>();
  for (const material of wanted.flat()) uses.set(material, (uses.get(material) ?? 0) + 1);
  const found = [...uses.keys()];
  if (found.length <= trunkLanes) return found;
  const often = new Set([...found].sort((a, b) => uses.get(b)! - uses.get(a)!).slice(0, mostCompared));
  const all = found.filter((material) => often.has(material));
  // Sets of materials as bits, equal ones counted once: a long list has tens of thousands of fours to compare.
  const words = Math.ceil(all.length / bitsPerWord);
  const sets = new Map<string, { bits: number[]; items: number }>();
  for (const materials of wanted) {
    if (!materials.every((material) => often.has(material))) continue;
    const bits = Array.from({ length: words }, () => 0);
    for (const index of materials.map((material) => all.indexOf(material))) bits[Math.floor(index / bitsPerWord)]! |= 1 << index % bitsPerWord;
    const known = sets.get(bits.join());
    if (known) known.items++;
    else sets.set(bits.join(), { bits, items: 1 });
  }
  const needs = [...sets.values()];
  const taken = Array.from({ length: words }, () => 0);
  let best: { served: number; lanes: number[] } = { served: -1, lanes: [] };
  const choose = (from: number, lanes: number[]) => {
    if (lanes.length === trunkLanes) {
      let served = 0;
      for (const { bits, items } of needs) {
        let word = 0;
        while (word < words && (bits[word]! & ~taken[word]!) === 0) word++;
        if (word === words) served += items;
      }
      if (served > best.served) best = { served, lanes: [...lanes] };
      return;
    }
    for (let index = from; index < all.length; index++) {
      const word = Math.floor(index / bitsPerWord);
      const bit = 1 << index % bitsPerWord;
      taken[word]! |= bit;
      lanes.push(index);
      choose(index + 1, lanes);
      lanes.pop();
      taken[word]! &= ~bit;
    }
  };
  choose(0, []);
  // Every item left needs something rare: the first one gets its trunk.
  if (best.served <= 0) return [...wanted[0]!];
  return best.lanes.map((index) => all[index]!);
}

/**
 * Machines of one trunk. Every part comes from the machine next door, and a machine has two neighbours: a maker serves two
 * followers at most, less when it takes a part itself. Another follower gets a maker of its own, which has no chest.
 */
function chainCells(items: readonly MallItem[], recipes: MallRecipes, machine: MallMachine, outer: MallOuter | undefined): Pick<MallTrunk, 'cells' | 'chains'> {
  const stacks = new Map(items.map((item) => [item.itemId, item.stacks]));
  const cells: MallCell[] = [];
  let chains: MallCell[][] = [];
  const chainOf = (cell: MallCell) => chains.find((chain) => chain.includes(cell))!;
  const freeSide = (cell: MallCell) => { const chain = chainOf(cell); return chain[0] === cell || chain.at(-1) === cell; };
  const made = new Map<string, MallCell>();

  /** `followers` wait for the new machine: their chains must not meet, or one machine would stand in two places. */
  const create = (itemId: string, slots?: number, followers: readonly MallCell[] = []): MallCell => {
    const recipe = recipes.examine(itemId).recipe!;
    const parts = new Set(recipes.partsOf(recipe));
    // Parts first: their makers then stand ready, and the makers of chosen items are used before new ones.
    for (const part of parts) main(part, followers);
    const behind = recipe.ingredients.find(({ itemId: id }) => id === outer?.itemId);
    const cell: MallCell = {
      index: cells.length, recipe, itemId, amount: productPerCraft(machine, recipe), ...(slots !== undefined && { stacks: slots }),
      materials: solidOf(recipe).filter((ingredient) => ingredient !== behind && !parts.has(ingredient.itemId)).map(({ itemId: id, amount }) => ({ itemId: id, amount })),
      ...(behind && { outer: { ...outer!, amount: behind.amount } }), parts: []
    };
    cells.push(cell);
    chains.push([cell]);
    for (const { itemId: part, amount } of recipe.ingredients) {
      if (!parts.has(part)) continue;
      const taken = [cell, ...followers].map(chainOf);
      const maker = cells.find((candidate) => candidate.itemId === part && freeSide(candidate) && !taken.includes(chainOf(candidate))) ?? create(part, undefined, [cell, ...followers]);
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
  const main = (itemId: string, followers: readonly MallCell[] = []) => {
    const slots = stacks.get(itemId);
    if (slots !== undefined && !made.has(itemId)) made.set(itemId, create(itemId, slots, followers));
  };
  for (const { itemId } of items) main(itemId);
  return { cells, chains };
}

/** A chain with a machine that takes something from behind: that line runs along the upper row only. */
export const needsUpperRow = (chain: readonly MallCell[]) => chain.some(({ outer }) => outer !== undefined);

/** Whether both rows of a trunk stay within the limit, each chain going to the shorter row as `splitRows` of the layout does. */
function fitsRows(chains: MallTrunk['chains'], rowLength: number): boolean {
  let upper = 0;
  let lower = 0;
  for (const chain of [...chains].sort((a, b) => Number(needsUpperRow(b)) - Number(needsUpperRow(a)) || b.length - a.length)) {
    if (needsUpperRow(chain) || upper <= lower) upper += chain.length;
    else lower += chain.length;
  }
  return Math.max(upper, lower) <= rowLength;
}

interface Waiting {
  item: MallItem;
  needs: Needs;
}

/** The next trunk: its lanes, what comes from behind, and the items it has room for, in the order they were asked for. */
function nextTrunk(waiting: readonly Waiting[], recipes: MallRecipes, machine: MallMachine, rowLength: number): { trunk: MallTrunk; served: Set<Waiting> } {
  const uses = new Map<string, number>();
  for (const { needs } of waiting) for (const material of needs.materials) uses.set(material, (uses.get(material) ?? 0) + 1);
  /** Spare materials, the one fewest others need first: a lane is for what many machines take. */
  const spareOf = ({ spare }: Needs) => [...spare].sort((a, b) => uses.get(a)! - uses.get(b)!);
  const lanes = new Set(pickMaterials(waiting.map(({ needs }) => (needs.spare.length ? needs.materials.filter((id) => id !== spareOf(needs)[0]) : needs.materials))));
  let outer: MallOuter | undefined;
  const served = new Set<Waiting>();
  let built = chainCells([], recipes, machine, undefined);
  for (const entry of waiting) {
    const { needs } = entry;
    const missing = needs.materials.filter((id) => !lanes.has(id));
    const wanted: MallOuter | undefined = needs.fluid !== undefined ? { itemId: needs.fluid, isFluid: true }
      : missing.length === 1 && needs.spare.includes(missing[0]!) ? { itemId: missing[0]!, isFluid: false } : undefined;
    if (missing.length > (wanted && !wanted.isFluid ? 1 : 0) || (wanted && outer && wanted.itemId !== outer.itemId)) continue;
    const next = chainCells([...served, entry].map(({ item }) => item), recipes, machine, wanted ?? outer);
    // A single item always gets its trunk, however long its chain is.
    if (served.size && !fitsRows(next.chains, rowLength)) continue;
    served.add(entry);
    outer = wanted ?? outer;
    built = next;
  }
  const used = new Set(built.cells.flatMap(({ materials }) => materials.map(({ itemId }) => itemId)));
  return { trunk: { materials: [...lanes].filter((material) => used.has(material)), ...(outer && { outer }), ...built }, served };
}

/** Of the materials the trunks take, what the mall makes itself, each after what it is made of, and what the player brings. */
function splitMaterials(
  wanted: readonly string[], make: NonNullable<MallRequest['make']>, recipes: MallRecipes
): Pick<MallPlan, 'made' | 'brought'> {
  const makers = new Map(make.map((maker) => [maker.itemId, maker]));
  const made: Array<MallPlan['made'][number]> = [];
  const brought = new Set<string>();
  const done = new Set<string>();
  const open = new Set<string>();
  const visit = (itemId: string): boolean => {
    if (done.has(itemId)) return true;
    const maker = makers.get(itemId);
    const recipe = maker && recipes.examine(itemId).recipe;
    // In a ring of recipes the player brings the item that closes it.
    if (!canStandAlone(recipe) || open.has(itemId)) {
      brought.add(itemId);
      return false;
    }
    open.add(itemId);
    for (const { itemId: id } of recipe.ingredients) visit(id);
    open.delete(itemId);
    done.add(itemId);
    made.push({ itemId, recipe, ...(maker!.machines !== undefined && { machines: maker!.machines }) });
    return true;
  };
  for (const itemId of wanted) visit(itemId);
  return { made: made.filter(({ itemId }) => !brought.has(itemId)), brought: [...brought] };
}

/** Which items the mall makes, from which belts, and which machines stand next to each other. Refused items carry the reason. */
export function planMall(request: MallRequest, catalog: IGameDataCatalog): MallPlan {
  const machine = selectMallMachine(catalog, request.machineId);
  const research = new ResearchState(catalog, request.sciencePacks);
  const ids = request.items.map(({ itemId }) => itemId);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice !== undefined) throw new MallRequestError('MALL_ITEM_TWICE', `${twice} is listed twice`);
  const recipes = new MallRecipes(catalog, machine, research, ids, request).relax(ids);

  const refusals = new Map<string, MallRefusal>();
  let waiting = request.items.flatMap((item): Waiting[] => {
    const { needs, refusal } = recipes.accept(item.itemId);
    if (needs) return [{ item, needs }];
    refusals.set(item.itemId, { itemId: item.itemId, ...refusal });
    return [];
  });
  const trunks: MallTrunk[] = [];
  while (waiting.length && trunks.length < (request.trunks ?? Infinity)) {
    const { trunk, served } = nextTrunk(waiting, recipes, machine, Math.max(1, request.rowLength ?? usualRowLength));
    trunks.push(trunk);
    waiting = waiting.filter((entry) => !served.has(entry));
  }
  for (const { item: { itemId }, needs } of waiting) refusals.set(itemId, { itemId, code: 'MALL_ITEM_TRUNKS', items: needs.materials });
  // The trunk with what the player asked for first stands first and gets its materials first.
  const rank = ({ cells }: MallTrunk) => Math.min(...cells.flatMap(({ itemId, stacks }) => (stacks === undefined ? [] : [ids.indexOf(itemId)])));
  trunks.sort((a, b) => rank(a) - rank(b));
  const wanted = new Set(trunks.flatMap(({ materials, outer }) => [...materials, ...(outer ? [outer.itemId] : [])]));
  return { machine, research, trunks, ...splitMaterials([...wanted], request.make ?? [], recipes), refused: ids.flatMap((id) => refusals.get(id) ?? []) };
}
