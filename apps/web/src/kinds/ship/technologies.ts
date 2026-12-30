import type { ShipBuild } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import type { ShipArea } from './request';

/** A technology with which a ship can depart on this route: together with prerequisites the player already has it. */
const goals: Readonly<Partial<Record<ShipArea, string>>> = { aquilo: 'planet-discovery-aquilo', promethium: 'stellar-discovery-solar-system-edge' };

/** The route does not formally require them, but nobody gets that far without them: naming them is superfluous. */
const everyday: ReadonlySet<string> = new Set(['gun-turret', 'solar-energy']);

/**
 * Technologies needed by the ship's parts but not by the route itself: by the recipes of machines, buildings, modules and
 * imports. Prerequisites of the named technologies are not named separately. Data set order; empty without technologies in
 * the catalog.
 */
export function extraTechnologies({ plan, spatial }: ShipBuild, area: ShipArea, catalog: IGameDataCatalog): readonly string[] {
  const goal = goals[area];
  const technologies = catalog.listTechnologies?.() ?? [];
  if (!goal || !technologies.length) return [];
  const byId = new Map(technologies.map((technology) => [technology.id, technology]));
  const collect = (id: string, into: Set<string>) => {
    for (const next of byId.get(id)?.prerequisites ?? []) if (!into.has(next)) collect(next, into.add(next));
    return into;
  };
  const known = collect(goal, new Set([goal]));
  const items = new Set(plan.imports?.keys());
  const recipes = new Set<string>();
  for (const { prototypeId, recipeId, items: inside } of spatial.entities) {
    items.add(prototypeId);
    if (recipeId) recipes.add(recipeId);
    for (const { id } of inside ?? []) items.add(id.name);
  }
  const needed = new Set<string>();
  const need = (recipeIds: readonly string[]) => {
    const unlocking = technologies.filter(({ unlocksRecipes }) => unlocksRecipes.some((id) => recipeIds.includes(id)));
    // A recipe without a technology is not researched: it is unlocked from the start.
    const free = recipeIds.some((id) => !technologies.some(({ unlocksRecipes }) => unlocksRecipes.includes(id)));
    if (!free && unlocking.length && !unlocking.some(({ id }) => known.has(id) || needed.has(id))) needed.add(unlocking[0]!.id);
  };
  for (const id of recipes) need([id]);
  for (const id of items) need(catalog.getRecipesProducing(id).map((recipe) => recipe.id));
  const implied = new Set<string>();
  for (const id of needed) collect(id, implied);
  return technologies.flatMap(({ id }) => needed.has(id) && !implied.has(id) && !everyday.has(id) ? [id] : []);
}
