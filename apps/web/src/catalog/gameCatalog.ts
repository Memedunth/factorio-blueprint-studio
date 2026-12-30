import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import type { BeltTier, IGameDataCatalog } from '@fbs/ir';

/** The catalog the application works with. A single point of replacement when a game choice (Space Age) appears. */
export const catalog = new VanillaCatalog();

export interface CatalogItem {
  id: string;
  isFluid: boolean;
}

/**
 * All `BeltTier` tiers in order of speed. The type from `packages/ir` does not exist at run time, so
 * the candidate list lives here, and the catalog decides the availability of each.
 */
const candidateBeltTiers = ['yellow', 'red', 'blue', 'turbo'] as const satisfies readonly BeltTier[];

/** Belt tiers whose speed the catalog knows: three in vanilla, turbo comes with Space Age. */
export function availableBeltTiers(source: Pick<IGameDataCatalog, 'getBeltThroughput'>): BeltTier[] {
  return candidateBeltTiers.filter((tier) => {
    try {
      return source.getBeltThroughput(tier) > 0;
    } catch {
      return false;
    }
  });
}

/**
 * Items and fluids that are produced by at least one non-hidden game recipe or profile pseudo-recipe and that the
 * solver can choose (the recipe is not disabled by the profile). The item's own `hidden` flag does not matter:
 * the game hides the rocket part although its recipe is ordinary.
 */
export function producibleItems(source: Pick<DatasetCatalog, 'dataset' | 'profile' | 'getRecipesProducing'>): CatalogItem[] {
  const visible = new Set<string>();
  for (const { hidden, parameter, results } of source.dataset.recipes) {
    if (!hidden && !parameter) for (const { id } of results) visible.add(id);
  }
  for (const { results } of source.profile.extraRecipes) for (const { itemId } of results) visible.add(itemId);
  const result: CatalogItem[] = [];
  const seen = new Set<string>();
  const add = (id: string, isFluid: boolean) => {
    if (seen.has(id) || !visible.has(id) || !source.getRecipesProducing(id).length) return;
    seen.add(id);
    result.push({ id, isFluid });
  };
  for (const { id } of source.dataset.items) add(id, false);
  for (const { id } of source.dataset.fluids) add(id, true);
  for (const { results } of source.profile.extraRecipes) {
    for (const { itemId, isFluid } of results) add(itemId, isFluid);
  }
  return result;
}

export const catalogItems: readonly CatalogItem[] = producibleItems(catalog);
const fluids = new Set(catalogItems.filter(({ isFluid }) => isFluid).map(({ id }) => id));

export function isFluidItem(id: string): boolean {
  return fluids.has(id);
}

const knownIds = new Set<string>([
  ...catalogItems.map(({ id }) => id),
  ...catalog.dataset.items.map(({ id }) => id),
  ...catalog.dataset.fluids.map(({ id }) => id),
  ...catalog.dataset.recipes.map(({ id }) => id),
  ...catalog.profile.extraRecipes.map(({ id }) => id)
]);

/** An ID the interface can name (item, fluid or recipe), as opposed to an arbitrary engine label. */
export function isKnownId(id: string): boolean {
  return knownIds.has(id);
}

const spmItems = new Set<string>([...vanillaSciencePacks, 'research']);

/** Items whose rate is shown in SPM. */
export function isScienceItem(id: string): boolean {
  return spmItems.has(id);
}
