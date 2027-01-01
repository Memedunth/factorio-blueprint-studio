import type { CatalogDataset } from './dataset.js';

/** What the game's own upgrade puts in place of a building (`next_upgrade`): from its ID to the next one. */
export function upgradeLadder({ entities }: Pick<CatalogDataset, 'entities'>): Readonly<Record<string, string>> {
  return Object.fromEntries(entities.flatMap(({ id, nextUpgrade }) => (nextUpgrade ? [[id, nextUpgrade]] : [])));
}
