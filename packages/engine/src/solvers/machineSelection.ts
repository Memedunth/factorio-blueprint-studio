import type { EntityPrototype, IGameDataCatalog, ProductionIntent, RecipePrototype } from '@fbs/ir';
import { constraintScopeOf } from '../constraints/constrainedCatalog.js';

/** Machines the intent prefers: an explicit list or the legacy tiers expanded by the catalog. */
export function preferredMachines({ options }: ProductionIntent, catalog: IGameDataCatalog): readonly string[] {
  if (options.preferredMachines) return options.preferredMachines;
  const { assemblerTiers, furnaceTiers } = catalog.defaults ?? {};
  return [
    options.assemblerTier === undefined ? undefined : assemblerTiers?.[options.assemblerTier],
    options.furnaceTier === undefined ? undefined : furnaceTiers?.[options.furnaceTier]
  ].filter((id): id is string => id !== undefined);
}

/**
 * Chooses a machine for a recipe from data: candidates are all catalog machines that can do the recipe category. The
 * first preferred one among the candidates is taken. If no preferred one can do the recipe (assembler 1 and a recipe
 * with a fluid), the slowest suitable one is taken.
 *
 * With player constraints the candidates are only researched machines. If a preferred machine can do the recipe but is
 * not researched yet, the best (fastest) available one is taken; the replacement warning comes from the constraint
 * analysis.
 *
 * A recipe that makes fuel from the spoilage product of that same fuel (`nutrients-from-spoilage`) takes a machine that
 * does not burn this fuel: otherwise the fuel producer would wait for its own fuel, and the cold start would need one
 * more machine with the same recipe.
 */
export function productionMachineId(recipe: RecipePrototype, intent: ProductionIntent, catalog: IGameDataCatalog): string {
  const all = catalog.getMachinesForRecipe(recipe);
  const selfStarting = all.filter((machine) => !waitsForOwnFuel(machine, recipe, catalog));
  const candidates = selfStarting.length ? selfStarting : all;
  const first = candidates[0];
  if (!first) throw new Error(`No machine can craft ${recipe.id} (category ${recipe.category})`);
  const preferred = preferredMachines(intent, catalog);
  for (const id of preferred) {
    if (candidates.some((machine) => machine.id === id)) return id;
  }
  const scope = constraintScopeOf(catalog);
  if (scope && preferred.some((id) => scope.base.getMachinesForRecipe(recipe).some((machine) => machine.id === id))) {
    return candidates[candidates.length - 1]!.id;
  }
  return first.id;
}

/** The machine burns the recipe's product, and all the recipe's ingredients are only what this product spoils into. */
function waitsForOwnFuel(machine: EntityPrototype, recipe: RecipePrototype, catalog: IGameDataCatalog): boolean {
  if (machine.burnerPowerKW === undefined || !catalog.getSpoilage) return false;
  const fuel = defaultFuelItemId(machine, catalog);
  const spoiled = fuel === undefined ? undefined : catalog.getSpoilage(fuel)?.resultItemId;
  return spoiled !== undefined && recipe.results.some(({ itemId }) => itemId === fuel)
    && recipe.ingredients.every(({ itemId }) => itemId === spoiled);
}

/** The item burns in the machine: both fuel categories are known and intersect. Without category data, it is assumed to. */
export function acceptsFuel(machine: EntityPrototype, itemId: string, catalog: IGameDataCatalog): boolean {
  const kinds = catalog.getFuelCategories?.(itemId);
  return kinds === undefined || !machine.fuelCategories || kinds.some((kind) => machine.fuelCategories!.includes(kind));
}

/**
 * The default fuel of a burner machine: `defaults.fuelItemIds` of the first of the machine's `fuelCategories` for which
 * the catalog sets a fuel; otherwise `defaults.fuelItemId`, if the machine accepts it. A catalog without `fuelItemIds`
 * (vanilla) gives `fuelItemId`. The same rule as in `DatasetCatalog` (`coalPerSecond`).
 */
export function defaultFuelItemId(machine: EntityPrototype, catalog: IGameDataCatalog): string | undefined {
  const { fuelItemId, fuelItemIds } = catalog.defaults ?? {};
  if (!fuelItemIds) return fuelItemId;
  for (const kind of machine.fuelCategories ?? []) {
    const itemId = fuelItemIds[kind];
    if (itemId !== undefined) return itemId;
  }
  return fuelItemId !== undefined && acceptsFuel(machine, fuelItemId, catalog) ? fuelItemId : undefined;
}

/**
 * The fuel a burner machine burns in a request: the request fuel (`options.fuelItemId`), if the machine accepts it; in a
 * catalog with fuel by category (`defaults.fuelItemIds`) a machine that does not accept the request fuel burns its
 * default one. Without `fuelItemIds` the request fuel is taken as is (vanilla). `undefined` means the machine is not a
 * burner or there is no fuel.
 */
export function burnerFuelItemId(machine: EntityPrototype, catalog: IGameDataCatalog, requested?: string): string | undefined {
  if (machine.burnerPowerKW === undefined) return undefined;
  if (requested === undefined) return defaultFuelItemId(machine, catalog);
  return !catalog.defaults?.fuelItemIds || acceptsFuel(machine, requested, catalog) ? requested : defaultFuelItemId(machine, catalog);
}

/**
 * Fuel consumption of a burner machine per second of work: power times the consumption multiplier of modules and beacons
 * (`consumption`, 1 by default), divided by the fuel value.
 */
export function fuelDemand(
  machine: EntityPrototype, intent: ProductionIntent, catalog: IGameDataCatalog, consumption = 1
): { itemId: string; perSecond: number } | undefined {
  if (machine.burnerPowerKW === undefined) return;
  const standard = defaultFuelItemId(machine, catalog);
  const itemId = burnerFuelItemId(machine, catalog, intent.options.fuelItemId);
  // Stamps and validators so far lay only the default fuel of the data set.
  if (itemId === undefined || itemId !== standard) throw new Error(`Unsupported furnace fuel: ${itemId}`);
  const fuelValueMJ = catalog.getFuelValueMJ?.(itemId);
  if (!fuelValueMJ) throw new Error(`Catalog has no fuel value for ${itemId}`);
  return { itemId, perSecond: machine.burnerPowerKW * consumption / (fuelValueMJ * 1000) };
}
