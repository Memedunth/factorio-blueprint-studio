import { analyzeSurface, externalIngredients, LinearProductionSolver, netResults } from '@fbs/engine';
import type { SurfaceScope } from '@fbs/engine';
import type { DatasetCatalog } from '@fbs/data';
import type { ProductionIntent, RecipePrototype, SpatialBlueprintIR } from '@fbs/ir';
import { defaultSurfaceId } from '../catalog/gameDataId';

export interface CountedItem {
  itemId: string;
  count: number;
}

export interface MaterialAmount {
  itemId: string;
  amount: number;
  isFluid: boolean;
}

export interface BuildingList {
  /** Items that place the blueprint's buildings and tiles (an underground belt end is a separate item). */
  buildings: CountedItem[];
  modules: CountedItem[];
  /** Entities for which the catalog has no item that places them. */
  unplaceable: CountedItem[];
}

type ItemSource = Pick<DatasetCatalog, 'dataset'>;

const byCount = (a: CountedItem, b: CountedItem) => b.count - a.count || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);

function toList(counts: ReadonlyMap<string, number>): CountedItem[] {
  return [...counts].map(([itemId, count]) => ({ itemId, count })).sort(byCount);
}

/** The item that places an entity: the first non-hidden catalog item with such a `placeResult`. */
export function placingItems(source: ItemSource): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const { id, placeResult, hidden } of source.dataset.items) {
    if (placeResult && !hidden && !map.has(placeResult)) map.set(placeResult, id);
  }
  return map;
}

/** Tiles named differently from the item that places them (`place_as_tile` in game prototypes); the rest have their item's name. */
const tileItems: Readonly<Record<string, string>> = {
  'stone-path': 'stone-brick', 'hazard-concrete-left': 'hazard-concrete', 'hazard-concrete-right': 'hazard-concrete',
  'refined-hazard-concrete-left': 'refined-hazard-concrete', 'refined-hazard-concrete-right': 'refined-hazard-concrete'
};
export const tileItem = (prototypeId: string): string => tileItems[prototypeId] ?? prototypeId;

/** Rails per piece of track (`placeable_by` of game prototypes): the catalog lacks it, the rest is placed by one item. */
const railPieces: Readonly<Record<string, number>> = {
  'straight-rail': 1, 'half-diagonal-rail': 2, 'curved-rail-a': 3, 'curved-rail-b': 3, 'legacy-straight-rail': 1, 'legacy-curved-rail': 4,
  'elevated-straight-rail': 1, 'elevated-half-diagonal-rail': 2, 'elevated-curved-rail-a': 3, 'elevated-curved-rail-b': 3
};

/** The items that place one entity; `undefined`: the catalog has none. */
export function itemsToPlace(placing: ReadonlyMap<string, string>, prototypeId: string): CountedItem | undefined {
  const rails = Object.hasOwn(railPieces, prototypeId) ? railPieces[prototypeId] : undefined;
  const itemId = placing.get(rails ? 'straight-rail' : prototypeId);
  return itemId === undefined ? undefined : { itemId, count: rails ?? 1 };
}

/** Number of buildings, rails, signals, trains and modules in the blueprints. */
export function countBuildings(blueprints: readonly SpatialBlueprintIR[], source: ItemSource): BuildingList {
  const placing = placingItems(source);
  const modules = new Set(source.dataset.items.filter((item) => item.module).map(({ id }) => id));
  const buildings = new Map<string, number>();
  const moduleCounts = new Map<string, number>();
  const unplaceable = new Map<string, number>();
  const add = (map: Map<string, number>, id: string, count: number) => map.set(id, (map.get(id) ?? 0) + count);
  for (const blueprint of blueprints) {
    for (const { prototypeId } of blueprint.tiles ?? []) add(buildings, tileItem(prototypeId), 1);
    const { entities, rails = [], rollingStock = [] } = blueprint;
    for (const { prototypeId } of [...entities, ...rails, ...rollingStock]) {
      const item = itemsToPlace(placing, prototypeId);
      if (item) add(buildings, item.itemId, item.count);
      else add(unplaceable, prototypeId, 1);
    }
    for (const { items: inserted = [] } of [...entities, ...rollingStock]) {
      for (const { id, items } of inserted) {
        if (!modules.has(id.name)) continue;
        add(moduleCounts, id.name, (items.in_inventory ?? []).reduce((sum, slot) => sum + (slot.count ?? 1), 0));
      }
    }
  }
  return { buildings: toList(buildings), modules: toList(moduleCounts), unplaceable: toList(unplaceable) };
}

/** Space platform: a blueprint with foundation tiles. A field with rails on concrete is not a platform. */
export const isPlatform = (layouts: readonly SpatialBlueprintIR[]): boolean => layouts.length > 0 && layouts.every(({ tiles, rails }) => !!tiles?.length && !rails?.length);

export interface BuildCost {
  /** Raw materials of Nauvis (ore, coal, stone, oil, water, wood) and, for what needs them, of other planets. */
  raw: MaterialAmount[];
  /** Intermediate items that have to be made along the way (plates, gears, circuits). */
  intermediates: MaterialAmount[];
  /** Items with no recipe in the catalog. */
  unresolved: CountedItem[];
}

/** The recipe for an item that this surface cannot make: the one that lacks the least here. Recycling is not a way to build. */
function recipeElsewhere(itemId: string, catalog: DatasetCatalog, scope: SurfaceScope, above: ReadonlySet<string>): RecipePrototype | undefined {
  const lack = (id: string) => {
    const { rawMaterials, forbiddenRecipes, forbiddenMachines, noRoute } = scope.shortfall(id);
    return noRoute ? Infinity : rawMaterials.length + forbiddenRecipes.length + forbiddenMachines.length;
  };
  let best: { recipe: RecipePrototype; lacks: number } | undefined;
  for (const recipe of catalog.getRecipesProducing(itemId)) {
    const ingredients = externalIngredients(recipe);
    if (recipe.category === 'recycling' || !netResults(recipe).includes(itemId) || ingredients.some(({ itemId: id }) => above.has(id))) continue;
    const lacks = ingredients.reduce((sum, { itemId: id }) => sum + lack(id), 0);
    if (!best || lacks < best.lacks) best = { recipe, lacks };
  }
  return best?.recipe;
}

/**
 * Total raw materials for construction. The amount of each item becomes an engine solver target "items per second",
 * so raw material flows for one second equal the amounts for the whole list. The solver picks recipes and expands oil
 * chains (lubricant, plastic) itself. Machines are electric only and without modules: furnace fuel and
 * productivity do not change construction cost.
 *
 * With Space Age data by the recipes of one surface, Nauvis by default: without a surface the solver would take lava, scrap
 * and asteroids wherever they are cheaper. What the surface cannot make goes down its recipes until it can, or until a
 * material of another planet, which is raw.
 */
export async function buildCost(items: readonly CountedItem[], catalog: DatasetCatalog, surfaceId: string = defaultSurfaceId): Promise<BuildCost> {
  const unresolved: CountedItem[] = [];
  const counts = new Map<string, number>();
  const rawAmounts = new Map<string, MaterialAmount>();
  const intermediates = new Map<string, MaterialAmount>();
  const add = (to: Map<string, MaterialAmount>, itemId: string, amount: number, isFluid: boolean) =>
    to.set(itemId, { itemId, amount: (to.get(itemId)?.amount ?? 0) + amount, isFluid });
  const want = (itemId: string, count: number) => counts.set(itemId, (counts.get(itemId) ?? 0) + count);
  const preferredMachines = catalog.dataset.entities
    .filter(({ energy, craftingCategories }) => energy?.type === 'electric' && craftingCategories?.length)
    .map(({ id }) => id);
  const options: ProductionIntent['options'] = {
    beltTier: 'yellow', outputMode: 'blueprint-book', preferredMachines, modulePreset: 'none',
    ...(catalog.getSurface?.(surfaceId) ? { gameVersion: 'space-age', surfaceId } : { gameVersion: 'vanilla-2.0' })
  };
  const surface = analyzeSurface({ targets: [], options }, catalog)?.catalog;
  const expand = (itemId: string, amount: number, isFluid: boolean, scope: SurfaceScope, above: ReadonlySet<string>) => {
    const isPart = above.size > 0;
    if (isPart && scope.isRaw(itemId)) {
      add(rawAmounts, itemId, amount, isFluid);
      return;
    }
    if (scope.isProducible(itemId)) {
      if (isPart) add(intermediates, itemId, amount, isFluid);
      want(itemId, amount);
      return;
    }
    const { rawMaterials } = scope.shortfall(itemId);
    const path = new Set(above).add(itemId);
    const recipe = isPart && rawMaterials.includes(itemId) ? undefined : recipeElsewhere(itemId, catalog, scope, path);
    if (!recipe) {
      add(rawAmounts, itemId, amount, isFluid);
      return;
    }
    if (isPart) add(intermediates, itemId, amount, isFluid);
    const sum = (list: RecipePrototype['results'], id: string) => list.reduce((total, entry) => total + (entry.itemId === id ? entry.amount : 0), 0);
    const crafts = amount / (sum(recipe.results, itemId) - sum(recipe.ingredients, itemId));
    for (const ingredient of externalIngredients(recipe)) {
      expand(ingredient.itemId, crafts * (ingredient.amount - sum(recipe.results, ingredient.itemId)), ingredient.isFluid, scope, path);
    }
  };
  for (const { itemId, count } of items) {
    if (count <= 0) continue;
    if (!catalog.getRecipesProducing(itemId).length) unresolved.push({ itemId, count });
    else if (surface) expand(itemId, count, false, surface.scope, new Set());
    else want(itemId, count);
  }

  const solve = async (targets: ReadonlyArray<readonly [string, number]>, times = 1) => {
    const intent: ProductionIntent = { targets: targets.map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), options };
    const graph = await new LinearProductionSolver({ outlets: false }).solve(intent, surface ?? catalog);
    for (const { fromNodeId, toNodeId, itemId, ratePerSec, isFluid } of graph.edges) {
      if (fromNodeId !== 'RAW_INPUT' && toNodeId !== 'FINAL_OUTPUT' && toNodeId !== 'SURPLUS_OUTPUT') add(intermediates, itemId, ratePerSec * times, isFluid);
    }
    for (const { itemId, ratePerSec, isFluid } of graph.rawInputs) add(rawAmounts, itemId, ratePerSec * times, isFluid);
  };
  if (counts.size) {
    try {
      await solve([...counts]);
    } catch {
      // Thousands of one item beside one of another are too far apart for the solver's tolerance. One by one costs a little more oil.
      for (const [itemId, count] of counts) await solve([[itemId, 1]], count);
    }
  }
  const raw = [...rawAmounts.values()].filter(({ amount }) => amount > 1e-9);
  const byAmount = (a: MaterialAmount, b: MaterialAmount) => Number(a.isFluid) - Number(b.isFluid) || b.amount - a.amount
    || (a.itemId < b.itemId ? -1 : 1);
  return { raw: raw.sort(byAmount), intermediates: [...intermediates.values()].sort(byAmount), unresolved };
}

/** List text for the clipboard: section heading and "name × count" lines. */
export function formatMaterialList(sections: ReadonlyArray<{ title: string; rows: ReadonlyArray<{ name: string; value: string }> }>): string {
  return sections.filter(({ rows }) => rows.length)
    .map(({ title, rows }) => [title, ...rows.map(({ name, value }) => `${name} × ${value}`)].join('\n'))
    .join('\n\n');
}
