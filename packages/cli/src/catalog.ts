import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import { BlueprintError } from './request.js';

let baseCatalog: DatasetCatalog | undefined;
let spaceAgeCatalog: Promise<DatasetCatalog> | undefined;
export const catalogOf = async (spaceAge: boolean): Promise<DatasetCatalog> =>
  spaceAge ? spaceAgeCatalog ??= loadSpaceAgeCatalog() : baseCatalog ??= new VanillaCatalog();

export function requestableItems(catalog: DatasetCatalog): string[] {
  const made = new Set(catalog.dataset.recipes.filter(({ hidden, parameter }) => !hidden && !parameter)
    .flatMap(({ results }) => results.map(({ id }) => id)));
  const extra = catalog.profile.extraRecipes.flatMap(({ results }) => results.map(({ itemId }) => itemId));
  return [...new Set([...catalog.dataset.items, ...catalog.dataset.fluids].map(({ id }) => id).filter((id) => made.has(id)).concat(extra))]
    .filter((id) => catalog.getRecipesProducing(id).length > 0);
}

/** Recipes the player can allow or forbid, as on the site; `usual` ones are considered without being asked for. */
export function selectableRecipes(catalog: DatasetCatalog): Array<{ id: string; usual: boolean }> {
  const disabled = new Set(catalog.profile.disabledSubgroups);
  return catalog.dataset.recipes
    .filter(({ hidden, parameter, subgroup }) => !hidden && !parameter && !(subgroup && disabled.has(subgroup)))
    .map(({ id, results }) => ({ id, usual: results.some((item) => catalog.getRecipesProducing(item.id).some((recipe) => recipe.id === id)) }));
}

/** Science packs that technologies use, in the order of the game data. */
export function sciencePacksOf(catalog: DatasetCatalog): string[] {
  const spent = new Set(catalog.listTechnologies().flatMap(({ unit }) => unit?.ingredients.map(({ itemId }) => itemId) ?? []));
  return catalog.dataset.items.map(({ id }) => id).filter((id) => spent.has(id));
}

/** Names of items, fluids and recipes; the site tells by them what is from *Space Age* (`isKnownId` in `apps/web/src/catalog/gameData.ts`). */
export const knownIds = ({ dataset: { items, fluids, recipes }, profile }: DatasetCatalog): Set<string> =>
  new Set([...items, ...fluids, ...recipes, ...profile.extraRecipes].map(({ id }) => id));

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

/** Names a person could have meant: a typing mistake away, or with a word in common. */
export function similar(name: string, known: readonly string[], limit = 5): string[] {
  // A longer name is not a typing mistake, and comparing it with every known one takes time.
  const text = name.toLowerCase().replace(/[\s_]+/g, '-').slice(0, 60);
  const words = text.split('-').filter((word) => word.length > 2);
  return known.map((id) => ({ id, steps: distance(text, id), shared: words.filter((word) => id.includes(word)).length }))
    .filter(({ steps, shared }) => shared > 0 || steps <= Math.max(1, Math.floor(text.length / 4)))
    .sort((a, b) => Math.min(a.steps, 3) - Math.min(b.steps, 3) || b.shared - a.shared || a.steps - b.steps)
    .slice(0, limit).map(({ id }) => id);
}

/** A list of names short enough to print whole. */
const shortList = 20;

/** Refuses a value that is not known and says what could have been meant. */
export function oneOf(what: string, value: string | number, known: ReadonlyArray<string | number>): void {
  if (known.includes(value)) return;
  const near = known.length > shortList ? similar(String(value), known.map(String)) : [];
  const hint = known.length <= shortList ? ` Known: ${known.join(', ')}.` : near.length ? ` Similar: ${near.join(', ')}.` : '';
  throw new BlueprintError(`Unknown ${what} "${value}".${hint}`);
}
