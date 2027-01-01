import { analyzeSurface, LinearProductionSolver } from '@fbs/engine';
import type { DatasetCatalog } from '@fbs/data';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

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
const tileItems: Readonly<Record<string, string>> = { 'stone-path': 'stone-brick', 'refined-hazard-concrete-left': 'refined-hazard-concrete' };
export const tileItem = (prototypeId: string): string => tileItems[prototypeId] ?? prototypeId;

/** Number of buildings and modules in the blueprints. */
export function countBuildings(blueprints: readonly SpatialBlueprintIR[], source: ItemSource): BuildingList {
  const placing = placingItems(source);
  const modules = new Set(source.dataset.items.filter((item) => item.module).map(({ id }) => id));
  const buildings = new Map<string, number>();
  const moduleCounts = new Map<string, number>();
  const unplaceable = new Map<string, number>();
  const add = (map: Map<string, number>, id: string, count: number) => map.set(id, (map.get(id) ?? 0) + count);
  for (const blueprint of blueprints) {
    for (const { prototypeId } of blueprint.tiles ?? []) add(buildings, tileItem(prototypeId), 1);
    for (const entity of blueprint.entities) {
      const item = placing.get(entity.prototypeId);
      if (item) add(buildings, item, 1);
      else add(unplaceable, entity.prototypeId, 1);
      for (const { id, items } of entity.items ?? []) {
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
  /** Raw materials the catalog does not produce: ore, coal, stone, oil, water, wood. */
  raw: MaterialAmount[];
  /** Intermediate items that have to be made along the way (plates, gears, circuits). */
  intermediates: MaterialAmount[];
  /** Items with no recipe in the catalog. */
  unresolved: CountedItem[];
}

/**
 * Total raw materials for construction. The amount of each item becomes an engine solver target "items per second",
 * so raw material flows for one second equal the amounts for the whole list. The solver picks recipes and expands oil
 * chains (lubricant, plastic) itself. Machines are electric only and without modules: furnace fuel and
 * productivity do not change construction cost. With `surfaceId`, by that surface's recipes: ship parts are made on a planet.
 */
export async function buildCost(items: readonly CountedItem[], catalog: DatasetCatalog, surfaceId?: string): Promise<BuildCost> {
  const unresolved: CountedItem[] = [];
  const targets: Array<{ itemId: string; ratePerSecond: number }> = [];
  for (const { itemId, count } of items) {
    if (count <= 0) continue;
    if (catalog.getRecipesProducing(itemId).length) targets.push({ itemId, ratePerSecond: count });
    else unresolved.push({ itemId, count });
  }
  if (!targets.length) return { raw: [], intermediates: [], unresolved };
  const preferredMachines = catalog.dataset.entities
    .filter(({ energy, craftingCategories }) => energy?.type === 'electric' && craftingCategories?.length)
    .map(({ id }) => id);
  const intent: ProductionIntent = {
    targets,
    options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', outputMode: 'blueprint-book', preferredMachines, modulePreset: 'none' }
  };
  if (surfaceId !== undefined) intent.options = { ...intent.options, gameVersion: 'space-age', surfaceId };
  const graph = await new LinearProductionSolver({ outlets: false }).solve(intent, analyzeSurface(intent, catalog)?.catalog ?? catalog);
  const intermediates = new Map<string, MaterialAmount>();
  for (const { fromNodeId, toNodeId, itemId, ratePerSec, isFluid } of graph.edges) {
    if (fromNodeId === 'RAW_INPUT' || toNodeId === 'FINAL_OUTPUT' || toNodeId === 'SURPLUS_OUTPUT') continue;
    const entry = intermediates.get(itemId) ?? { itemId, amount: 0, isFluid };
    entry.amount += ratePerSec;
    intermediates.set(itemId, entry);
  }
  const raw = graph.rawInputs.filter(({ ratePerSec }) => ratePerSec > 1e-9)
    .map(({ itemId, ratePerSec, isFluid }) => ({ itemId, amount: ratePerSec, isFluid }));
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
