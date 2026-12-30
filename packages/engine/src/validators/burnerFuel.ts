import type { EntityPrototype, IGameDataCatalog, ProductionNode } from '@fbs/ir';
import { defaultFuelItemId } from '../solvers/machineSelection.js';

/** Fuel a burner machine burns while it works, in items per second. */
export interface BurnerFuel {
  itemId: string;
  perSecond: number;
}

/**
 * The fuel that the plan feeds a recipe: a solid plan input that is not one of the recipe's ingredients and burns
 * (`solvers/machineSelection.ts`, `fuelDemand`, adds it so).
 */
export function planFuelItem(node: Pick<ProductionNode, 'recipeId' | 'inputs'> | undefined,
  catalog: IGameDataCatalog): string | undefined {
  if (!node || !catalog.getFuelValueMJ) return undefined;
  const ingredients = new Set(catalog.getRecipe(node.recipeId).ingredients.map(({ itemId }) => itemId));
  return node.inputs.find(({ itemId, isFluid }) => !isFluid && !ingredients.has(itemId) && catalog.getFuelValueMJ!(itemId))?.itemId;
}

/**
 * Fuel of a burner machine: the plan's fuel of its recipe, otherwise the catalog's default fuel of the machine's fuel
 * kind (`defaultFuelItemId`: `defaults.fuelItemIds` by `fuelCategories`, else `defaults.fuelItemId`), at its burner
 * power times `consumption` (the module and beacon consumption multiplier, 1 by default) over the fuel value
 * (`fuelDemand` in `solvers/machineSelection.ts`). Electric machines, and fuel without a known value, burn nothing.
 */
export function burnerFuel(prototype: EntityPrototype, catalog: IGameDataCatalog,
  node?: Pick<ProductionNode, 'recipeId' | 'inputs'>, consumption = 1): BurnerFuel | undefined {
  if (prototype.burnerPowerKW === undefined) return undefined;
  const itemId = planFuelItem(node, catalog) ?? defaultFuelItemId(prototype, catalog);
  const fuelValueMJ = itemId === undefined ? undefined : catalog.getFuelValueMJ?.(itemId);
  if (!itemId || !fuelValueMJ) return undefined;
  return { itemId, perSecond: prototype.burnerPowerKW * consumption / (fuelValueMJ * 1000) };
}
