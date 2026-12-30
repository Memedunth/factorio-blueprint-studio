import type { IGameDataCatalog, ProductionIntent, RecipePrototype } from '@fbs/ir';
import { productionTargets } from '../solvers/productionTargets.js';
import { SurfaceScope } from '../surfaces/surfaceScope.js';

/**
 * The catalog for a factory that gets its fluids by pipe: no recipe makes a fluid in it, so the plan takes every fluid it needs from
 * outside. On a surface only the fluids that can be made there count. `ProductionIntent` cannot say that a fluid is supplied.
 */
export function catalogWithPipedFluids(catalog: IGameDataCatalog, intent: ProductionIntent): IGameDataCatalog {
  const { surfaceId, suppliedItems = [], fuelItemId } = intent.options;
  const surface = surfaceId === undefined ? undefined : catalog.getSurface?.(surfaceId);
  const supplied = new Set(suppliedItems.map(({ itemId }) => itemId));
  const isMade = (itemId: string, recipes: readonly RecipePrototype[]) => recipes.some(({ results }) => results.some((result) => result.isFluid && result.itemId === itemId));
  const view: Partial<IGameDataCatalog> = {
    getRecipesProducing: (itemId) => {
      const recipes = catalog.getRecipesProducing(itemId);
      return isMade(itemId, recipes) ? [] : recipes;
    }
  };
  if (surface) {
    const scope = new SurfaceScope(catalog, surface, { supplied, ...(fuelItemId !== undefined && { fuelItemId }) });
    const pumpable = new Set(surface.pumpableFluidIds);
    const seen = new Set<string>();
    const queue = productionTargets(intent).map(({ itemId }) => itemId);
    for (let itemId = queue.pop(); itemId !== undefined; itemId = queue.pop()) {
      if (seen.has(itemId)) continue;
      seen.add(itemId);
      const recipes = catalog.getRecipesProducing(itemId);
      if (isMade(itemId, recipes) && scope.isProducible(itemId)) pumpable.add(itemId);
      for (const { ingredients } of recipes) for (const ingredient of ingredients) queue.push(ingredient.itemId);
    }
    const piped = { ...surface, pumpableFluidIds: [...pumpable].sort() };
    view.getSurface = (id) => (id === surfaceId ? piped : catalog.getSurface!(id));
  }
  return Object.create(catalog, Object.getOwnPropertyDescriptors(view)) as IGameDataCatalog;
}
