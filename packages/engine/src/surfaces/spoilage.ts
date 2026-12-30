import type { IGameDataCatalog, ProductionNode, RecipePrototype } from '@fbs/ir';

/**
 * A spoilage production step: a recipe without a machine from `IGameDataCatalog.listSpoilageSteps`: one item in, its
 * spoil result out 1:1, `craftTimeSec` is the spoil time. The catalog itself does not offer them as producers of an
 * item: only the surface planner adds them (`SurfaceScope`), so a request without a surface does not see them.
 *
 * In `ProductionGraphIR` the node of such a step has `machineId` = `spoilageMachineId` (an empty string: there is no
 * machine), and `exactMachineCount` is the number of items waiting to spoil at once: rate × spoil time (Little's law;
 * the LP column counts it as a "machine" with crafting speed 1). In a book this step is built by SpoilageBufferStamp.
 */
export const spoilageMachineId = '';

interface SpoilageSteps {
  readonly ids: ReadonlySet<string>;
  readonly byResult: ReadonlyMap<string, readonly RecipePrototype[]>;
}

const cache = new WeakMap<IGameDataCatalog, SpoilageSteps>();
const none: SpoilageSteps = { ids: new Set(), byResult: new Map() };

/** The catalog's spoilage steps by result, in the order of `listSpoilageSteps`. */
export function spoilageSteps(catalog: IGameDataCatalog): SpoilageSteps {
  if (!catalog.listSpoilageSteps) return none;
  let found = cache.get(catalog);
  if (!found) {
    const ids = new Set<string>();
    const byResult = new Map<string, RecipePrototype[]>();
    for (const recipe of catalog.listSpoilageSteps()) {
      ids.add(recipe.id);
      for (const { itemId } of recipe.results) byResult.set(itemId, [...byResult.get(itemId) ?? [], recipe]);
    }
    found = { ids, byResult };
    cache.set(catalog, found);
  }
  return found;
}

/** The recipe is a spoilage step of the catalog. */
export function isSpoilageStep(recipe: Pick<RecipePrototype, 'id'> | string, catalog: IGameDataCatalog): boolean {
  return spoilageSteps(catalog).ids.has(typeof recipe === 'string' ? recipe : recipe.id);
}

/** Spoilage steps that give the item. */
export function spoilageStepsProducing(itemId: string, catalog: IGameDataCatalog): readonly RecipePrototype[] {
  return spoilageSteps(catalog).byResult.get(itemId) ?? [];
}

/** The graph node is a spoilage step (without a machine). */
export function isSpoilageNode(node: Pick<ProductionNode, 'recipeId' | 'machineId'>, catalog: IGameDataCatalog): boolean {
  return node.machineId === spoilageMachineId && isSpoilageStep(node.recipeId, catalog);
}
