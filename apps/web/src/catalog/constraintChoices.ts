import type { DatasetCatalog } from '@fbs/data';
import type { BeltTier, IGameDataCatalog } from '@fbs/ir';
import { ResearchState } from '@fbs/engine';
import { availableBeltTiers, catalog } from './gameCatalog';

type ChoiceCatalog = Pick<DatasetCatalog, 'dataset' | 'profile' | 'getRecipesProducing' | 'getEntity' | 'defaults'>
  & Pick<IGameDataCatalog, 'listTechnologies'>;

/** Machines of one layout role (furnaces, assemblers), among which the player picks one. */
export interface MachineGroup {
  /** The `EntityPrototype.category` role: `furnace`, `assembler`… */
  role: string;
  /** Machines of the role in data set order. */
  machines: readonly string[];
  /** The default machine: the catalog's legacy tier (`defaults`), otherwise the first one. */
  defaultId: string;
}

/**
 * Machine groups that offer a choice: all crafting machines of the data set by role, only roles with several machines.
 * Groups are ordered by the first machine in the data set. Default machines are those that the application's legacy tiers
 * (`steel`, `2`) expand to in the catalog, so a default request gets the same machines as these tiers.
 */
export function machineGroups(source: ChoiceCatalog, legacyDefaults: readonly string[]): MachineGroup[] {
  const groups = new Map<string, string[]>();
  for (const { id } of source.dataset.entities) {
    const entity = source.getEntity(id);
    if (!entity.craftingCategories?.length) continue;
    const list = groups.get(entity.category) ?? [];
    list.push(id);
    groups.set(entity.category, list);
  }
  return [...groups].filter(([, machines]) => machines.length > 1).map(([role, machines]) => ({
    role, machines, defaultId: machines.find((id) => legacyDefaults.includes(id)) ?? machines[0]!
  }));
}

/** Science packs that appear in technology costs, in the order of the data set's items. */
export function sciencePackItems(source: ChoiceCatalog): string[] {
  const packs = new Set((source.listTechnologies?.() ?? []).flatMap(({ unit }) => unit?.ingredients.map(({ itemId }) => itemId) ?? []));
  return source.dataset.items.map(({ id }) => id).filter((id) => packs.has(id));
}

/** A recipe the player can allow or forbid: not hidden, not a parameter, not from a disabled subgroup (barrels). */
export interface RecipeOption {
  id: string;
  /** The catalog profile considers the recipe without the player choosing it. */
  profileAllowed: boolean;
}

/** An item produced by several recipes. */
export interface RecipeChoice {
  itemId: string;
  recipes: readonly RecipeOption[];
}

function selectableRecipes(source: ChoiceCatalog): Array<{ id: string; results: readonly string[]; profileAllowed: boolean }> {
  const subgroups = new Set(source.profile.disabledSubgroups);
  return source.dataset.recipes
    .filter(({ hidden, parameter, subgroup }) => !hidden && !parameter && !(subgroup && subgroups.has(subgroup)))
    .map(({ id, results }) => {
      const itemIds = [...new Set(results.map(({ id: itemId }) => itemId))];
      return { id, results: itemIds, profileAllowed: itemIds.some((itemId) => source.getRecipesProducing(itemId).some((recipe) => recipe.id === id)) };
    });
}

/** Items with several recipes (oil, solid fuel, uranium) and their recipes in data set order. */
export function recipeChoices(source: ChoiceCatalog): RecipeChoice[] {
  const byItem = new Map<string, RecipeOption[]>();
  for (const { id, results, profileAllowed } of selectableRecipes(source)) {
    for (const itemId of results) byItem.set(itemId, [...byItem.get(itemId) ?? [], { id, profileAllowed }]);
  }
  return [...byItem].filter(([, recipes]) => recipes.length > 1).map(([itemId, recipes]) => ({ itemId, recipes }));
}

/** All recipes that can be forbidden: those the profile considers. */
export function forbiddableRecipes(source: ChoiceCatalog): string[] {
  return selectableRecipes(source).filter(({ profileAllowed }) => profileAllowed).map(({ id }) => id);
}

const legacyMachineDefaults = [catalog.defaults?.furnaceTiers?.steel, catalog.defaults?.assemblerTiers?.['2']]
  .filter((id): id is string => id !== undefined);

export const catalogMachineGroups: readonly MachineGroup[] = machineGroups(catalog, legacyMachineDefaults);
export const catalogSciencePacks: readonly string[] = sciencePackItems(catalog);
export const catalogRecipeChoices: readonly RecipeChoice[] = recipeChoices(catalog);
export const catalogForbiddableRecipes: readonly string[] = forbiddableRecipes(catalog);
const profileAllowedRecipes = new Set(catalogForbiddableRecipes);

export function isProfileAllowedRecipe(id: string): boolean {
  return profileAllowedRecipes.has(id);
}

/** Research state for the player's level; `undefined` means everything is researched. */
export function researchStateFor(sciencePacks: readonly string[] | undefined): ResearchState {
  return new ResearchState(catalog, sciencePacks);
}

/** Belt tiers researched at the player's level, in order of speed. */
export function researchedBeltTiers(sciencePacks: readonly string[] | undefined): BeltTier[] {
  const state = researchStateFor(sciencePacks);
  return availableBeltTiers(catalog).filter((tier) => state.entityGap(catalog.getBeltEntityId(tier)) === undefined);
}

/**
 * Simple mode machines: in each group the default one if researched, otherwise the fastest researched (as the engine picks),
 * and if none is researched, the default one, and the engine will say what is missing.
 */
export function automaticMachines(sciencePacks: readonly string[] | undefined): Record<string, string> {
  const state = researchStateFor(sciencePacks);
  return Object.fromEntries(catalogMachineGroups.map(({ role, machines, defaultId }) => {
    if (state.entityGap(defaultId) === undefined) return [role, defaultId];
    const open = machines.filter((id) => state.entityGap(id) === undefined)
      .sort((a, b) => (catalog.getEntity(a).craftingSpeed ?? 0) - (catalog.getEntity(b).craftingSpeed ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
    return [role, open[open.length - 1] ?? defaultId];
  }));
}
