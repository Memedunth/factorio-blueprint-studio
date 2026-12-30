import type { DatasetCatalog } from '@fbs/data';
import { ResearchState } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR, TechnologyPrototype } from '@fbs/ir';
import { countBuildings } from './billOfMaterials';
import { distinctDrawings } from './drawingMetrics';
import { packedBlocks } from './pollution';

type ResearchCatalog = Pick<DatasetCatalog, 'dataset' | 'profile'> & Required<Pick<IGameDataCatalog,
  'getTechnology' | 'listTechnologies' | 'getTechnologiesUnlockingRecipe' | 'getRequiredTechnologies' | 'isRecipeEnabledAtStart'>>
  & IGameDataCatalog;

export interface PackAmount {
  itemId: string;
  amount: number;
}

export interface ResearchedTechnology {
  id: string;
  /** Factory recipes that this technology unlocks; empty means it is only a prerequisite. */
  unlocks: string[];
  /** Packs for the whole technology: `count × amount`. A levelled technology with a formula has none. */
  packs?: PackAmount[];
  /** Seconds of research by one lab of speed 1: `count × time`. */
  labSeconds?: number;
  /** Count formula of a levelled technology: the total is not computed. */
  countFormula?: string;
}

export interface TriggeredTechnology {
  id: string;
  unlocks: string[];
  trigger: NonNullable<TechnologyPrototype['researchTrigger']>;
}

export interface ResearchReport {
  /** Technologies researched in labs, in research order: each after its prerequisites. */
  technologies: ResearchedTechnology[];
  /** Technologies unlocked by a trigger (craft, mine), without packs. */
  triggered: TriggeredTechnology[];
  /** Total packs for all technologies researched in labs, in the item order of the dataset. */
  packs: PackAmount[];
  labSeconds: number;
  /** Factory recipes that no technology unlocks and that are not available from the start. */
  unknown: string[];
  /** The report took the player's research level into account: it lists only what is still missing. */
  missingOnly: boolean;
}

interface Need {
  /** Recipe ID; for a building item with several recipes, the smallest ID among them. */
  recipeId: string;
  candidates: readonly TechnologyPrototype[];
}

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Packs of a technology without a formula: `count × amount` of each ingredient. */
function technologyPacks(technology: TechnologyPrototype): PackAmount[] | undefined {
  const count = technology.unit?.count;
  if (!technology.unit || count === undefined) return undefined;
  return technology.unit.ingredients.map(({ itemId, amount }) => ({ itemId, amount: amount * count }));
}

function packCount(technology: TechnologyPrototype): number {
  return (technologyPacks(technology) ?? []).reduce((sum, { amount }) => sum + amount, 0);
}

/**
 * What has to be unlocked: the recipes of the blocks, the recipes of the entities and the recipes of the items that place
 * buildings and modules. A block's recipe comes from the production nodes of the generation result: `production` of a
 * blueprint in a modular book, or `composition.blocks[].production` of a single factory and a main bus. Entities cannot
 * be used for this: furnaces in a blueprint have no `recipeId`, because the game picks a furnace recipe from its input.
 */
function needs(
  blueprints: readonly SpatialBlueprintIR[], catalog: ResearchCatalog, level: ResearchState
): { needs: Need[]; unknown: string[] } {
  const pseudo = new Set(catalog.profile.extraRecipes.map(({ id }) => id));
  const result = new Map<string, Need>();
  const unknown = new Set<string>();
  const addRecipes = (recipeIds: readonly string[]) => {
    const real = recipeIds.filter((id) => !pseudo.has(id)).sort(compareIds);
    if (!real.length || real.some((id) => catalog.isRecipeEnabledAtStart(id))) return;
    // A recipe already unlocked at the player's level adds nothing.
    if (level.restricted && real.some((id) => level.isRecipeResearched(id))) return;
    const seen = new Set<string>();
    const candidates = real.flatMap((id) => catalog.getTechnologiesUnlockingRecipe(id))
      .filter(({ id }) => !seen.has(id) && seen.add(id));
    if (!candidates.length) {
      for (const id of real) unknown.add(id);
      return;
    }
    if (!result.has(real[0]!)) result.set(real[0]!, { recipeId: real[0]!, candidates });
  };
  const distinct = distinctDrawings(blueprints);
  for (const blueprint of blueprints) {
    for (const { recipeId } of blueprint.production ?? []) addRecipes([recipeId]);
    for (const { production } of packedBlocks(blueprint) ?? []) for (const { recipeId } of production) addRecipes([recipeId]);
  }
  for (const { entities } of distinct) for (const recipeId of new Set(entities.map((entity) => entity.recipeId))) if (recipeId) addRecipes([recipeId]);
  // The count is not needed here, only which items are placed.
  const { buildings, modules } = countBuildings(distinct, catalog);
  for (const { itemId } of [...buildings, ...modules]) addRecipes(catalog.getRecipesProducing(itemId).map(({ id }) => id));
  return { needs: [...result.values()], unknown: [...unknown].sort(compareIds) };
}

/**
 * Technologies for all recipes and buildings of the blueprints, with transitive prerequisites, and the total of science
 * packs. With the player's research level (`sciencePacks`, the engine's `ResearchState` model) only the unavailable
 * technologies remain: what is already researched is in neither the list nor the pack total.
 * A recipe available from the start needs no technology; pseudo-recipes of the profile (`research`) are skipped.
 *
 * A recipe unlocked by several technologies: if one of them is already needed, it is taken; otherwise the one that adds
 * the fewest packs together with its not yet needed prerequisites, and dataset order breaks ties.
 * The traversal order is fixed so that the result does not depend on the order of entities: first recipes with a single
 * technology, then recipes with several, by ascending recipe ID.
 */
export function researchReport(
  blueprints: readonly SpatialBlueprintIR[], catalog: ResearchCatalog, sciencePacks?: readonly string[]
): ResearchReport {
  const level = new ResearchState(catalog, sciencePacks);
  const open = (technology: TechnologyPrototype) => level.restricted && level.isTechnologyAvailable(technology.id);
  const { needs: list, unknown } = needs(blueprints, catalog, level);
  const datasetOrder = new Map(catalog.listTechnologies().map(({ id }, index) => [id, index]));
  const required = new Set<string>();
  const unlocks = new Map<string, string[]>();
  const unlock = (technology: string, recipeId: string) => unlocks.set(technology, [...unlocks.get(technology) ?? [], recipeId]);
  const require = (technology: TechnologyPrototype) => {
    for (const next of [technology, ...catalog.getRequiredTechnologies(technology.id)]) if (!open(next)) required.add(next.id);
  };
  const marginal = (technology: TechnologyPrototype) => [technology, ...catalog.getRequiredTechnologies(technology.id)]
    .filter((next) => !required.has(next.id) && !open(next)).reduce((sum, next) => sum + packCount(next), 0);

  const single = list.filter(({ candidates }) => candidates.length === 1).sort((a, b) => compareIds(a.recipeId, b.recipeId));
  const several = list.filter(({ candidates }) => candidates.length > 1).sort((a, b) => compareIds(a.recipeId, b.recipeId));
  for (const { recipeId, candidates } of single) {
    require(candidates[0]!);
    unlock(candidates[0]!.id, recipeId);
  }
  for (const { recipeId, candidates } of several) {
    const chosen = candidates.find(({ id }) => required.has(id)) ?? [...candidates].sort((a, b) =>
      marginal(a) - marginal(b) || (datasetOrder.get(a.id) ?? 0) - (datasetOrder.get(b.id) ?? 0))[0]!;
    require(chosen);
    unlock(chosen.id, recipeId);
  }

  const ordered: TechnologyPrototype[] = [];
  const emitted = new Set<string>();
  const emit = (technology: TechnologyPrototype) => {
    if (emitted.has(technology.id)) return;
    emitted.add(technology.id);
    ordered.push(technology);
  };
  for (const technology of catalog.listTechnologies()) {
    if (!required.has(technology.id)) continue;
    for (const prerequisite of catalog.getRequiredTechnologies(technology.id)) if (required.has(prerequisite.id)) emit(prerequisite);
    emit(technology);
  }

  const technologies: ResearchedTechnology[] = [];
  const triggered: TriggeredTechnology[] = [];
  const totals = new Map<string, number>();
  let labSeconds = 0;
  for (const technology of ordered) {
    const own = [...unlocks.get(technology.id) ?? []].sort(compareIds);
    if (technology.researchTrigger) {
      triggered.push({ id: technology.id, unlocks: own, trigger: technology.researchTrigger });
      continue;
    }
    const packs = technologyPacks(technology);
    const seconds = technology.unit?.count !== undefined ? technology.unit.count * technology.unit.timeSec : undefined;
    for (const { itemId, amount } of packs ?? []) totals.set(itemId, (totals.get(itemId) ?? 0) + amount);
    labSeconds += seconds ?? 0;
    technologies.push({
      id: technology.id, unlocks: own,
      ...(packs ? { packs } : {}), ...(seconds !== undefined ? { labSeconds: seconds } : {}),
      ...(technology.unit?.countFormula ? { countFormula: technology.unit.countFormula } : {})
    });
  }
  const itemOrder = new Map(catalog.dataset.items.map(({ id }, index) => [id, index]));
  const packs = [...totals].map(([itemId, amount]) => ({ itemId, amount }))
    .sort((a, b) => (itemOrder.get(a.itemId) ?? itemOrder.size) - (itemOrder.get(b.itemId) ?? itemOrder.size) || compareIds(a.itemId, b.itemId));
  return { technologies, triggered, packs, labSeconds, unknown, missingOnly: level.restricted };
}
