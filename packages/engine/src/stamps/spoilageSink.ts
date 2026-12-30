import type { EntityPrototype, IGameDataCatalog, PlacedEntity, RecipePrototype } from '@fbs/ir';
import { entityPrototype } from '../entityQuality.js';

/** The spoil result item for `itemId` (e.g. `spoilage` for nutrients), or `undefined` if there is none. */
export function spoilageResultOf(catalog: IGameDataCatalog, itemId: string): string | undefined {
  return catalog.getSpoilage?.(itemId)?.resultItemId;
}

/**
 * Finds a burner reactor that burns `spoilageItemId` (on Gleba `heating-tower`; absent on platforms because of
 * `surfaceConditions`, absent in vanilla). A deterministic choice by `id`.
 */
export function findSpoilageBurner(catalog: IGameDataCatalog, spoilageItemId: string): EntityPrototype | undefined {
  const fuelCats = catalog.getFuelCategories?.(spoilageItemId);
  if (!fuelCats?.length) return undefined;
  const candidates = (catalog.listEntities?.() ?? []).filter((proto) =>
    proto.powerSource?.kind === 'reactor'
    && proto.energySourceType === 'burner'
    && (proto.fuelCategories?.some((c) => fuelCats.includes(c)) ?? false)
  );
  candidates.sort((a, b) => a.id.localeCompare(b.id));
  return candidates[0];
}

/**
 * Finds a cold-start recipe that turns the single solid ingredient `spoilageItemId` into fuel `fuelItemId`, and an
 * electric machine for it (on Gleba `nutrients-from-spoilage` in the fastest available assembling machine).
 */
export function findColdStartRecipe(
  catalog: IGameDataCatalog,
  fuelItemId: string,
  spoilageItemId: string,
  preferredMachines: readonly string[] = []
): { recipe: RecipePrototype; machine: EntityPrototype } | undefined {
  const recipes = [...catalog.getRecipesProducing(fuelItemId)]
    .filter((recipe) =>
      recipe.ingredients.length === 1
      && !recipe.ingredients[0]!.isFluid
      && recipe.ingredients[0]!.itemId === spoilageItemId
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const recipe of recipes) {
    const electric = catalog.getMachinesForRecipe(recipe)
      .filter((proto) => proto.electricPowerKW !== undefined && proto.burnerPowerKW === undefined);
    if (electric.length === 0) continue;
    let chosen: EntityPrototype | undefined;
    for (const id of preferredMachines) {
      chosen = electric.find((proto) => proto.id === id);
      if (chosen) break;
    }
    // `getMachinesForRecipe` is sorted by ascending speed, then by ID; take the fastest available.
    chosen ??= electric[electric.length - 1]!;
    return { recipe, machine: chosen };
  }
  return undefined;
}

/**
 * Whether a machine is an auxiliary cold-start assembler: its recipe is not part of the domain plan, has at least one
 * solid ingredient, and ALL its ingredients are spoil results of the products of this same recipe (e.g.
 * `spoilage → nutrients`). With empty `plannedRecipes` it returns `false`.
 */
export function isColdStartMachine(
  entity: PlacedEntity,
  plannedRecipes: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  catalog: IGameDataCatalog
): boolean {
  if (!entity.recipeId || plannedRecipes.size === 0 || plannedRecipes.has(entity.recipeId)) return false;
  if (!catalog.getSpoilage) return false;
  const proto = entityPrototype(catalog, entity);
  if (!proto.craftingSpeed) return false;
  const recipe = catalog.getRecipe(entity.recipeId);
  if (recipe.ingredients.length === 0 || recipe.results.length === 0) return false;
  const spoilResults = new Set(
    recipe.results
      .filter((res) => !res.isFluid)
      .map((res) => catalog.getSpoilage!(res.itemId)?.resultItemId)
      .filter((id): id is string => id !== undefined)
  );
  if (spoilResults.size === 0) return false;
  return recipe.ingredients.every((ing) => !ing.isFluid && spoilResults.has(ing.itemId));
}
