import type { PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';

/** The number of the block an entity stands in; 0 outside blocks. */
export function domainIndex(bp: SpatialBlueprintIR): (entity: PlacedEntity) => number {
  const known = new Map(validationDomains(bp).flatMap(({ entities }, index) => entities.map(({ id }) => [id, index] as const)));
  return ({ id }) => known.get(id) ?? 0;
}

/** The planned flow of an item in one machine: an equal share of the recipe flow in its block; `undefined` if there is no plan. */
export function plannedFlows(bp: SpatialBlueprintIR): (machine: PlacedEntity, itemId: string) => number | undefined {
  const domainOf = domainIndex(bp);
  const planned = new Map<string, number>();
  for (const [index, { production, entities }] of validationDomains(bp).entries()) {
    const counts = new Map<string, number>();
    for (const { recipeId } of entities) if (recipeId) counts.set(recipeId, (counts.get(recipeId) ?? 0) + 1);
    for (const { recipeId, inputs, outputs } of production ?? []) for (const { itemId, ratePerSec } of [...inputs, ...outputs]) {
      planned.set(`${index}:${recipeId}:${itemId}`, ratePerSec / Math.max(1, counts.get(recipeId) ?? 1));
    }
  }
  return (machine, itemId) => planned.get(`${domainOf(machine)}:${machine.recipeId}:${itemId}`);
}
