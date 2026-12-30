import type { EntityPrototype, IGameDataCatalog, PlacedEntity, ProductionNode } from '@fbs/ir';
import { getEntityFootprint } from './tileGrid.js';

/**
 * Whether the node's machine puts its products on the tile in front of it by itself. In the game files only the machine
 * that recycles does so among crafting machines (`vector_to_place_result` in `recycler/data.lua`, Factorio 2.1.28; the
 * other entities with that field are mining drills), and the catalog does not carry the field, so recycling is what tells it.
 */
export function ejectsProducts(node: Pick<ProductionNode, 'recipeId' | 'inputs'>, catalog: IGameDataCatalog): boolean {
  return node.inputs.some(({ itemId }) => catalog.getRecyclingRecipe?.(itemId)?.id === node.recipeId);
}

/**
 * The tile a machine that ejects its products drops them on: in front of it, left of its middle line as it faces. Measured
 * for all four directions (`tools/ingame-verify/fixtures/recycler-probe-2.1.25.json`, `dropTile`).
 */
export function ejectionTile(prototype: EntityPrototype, { tx, ty, dir }: Pick<PlacedEntity, 'tx' | 'ty' | 'dir'>): { tx: number; ty: number } {
  const { width, height } = getEntityFootprint(prototype, dir);
  switch (dir) {
    case 'N': return { tx: tx + Math.floor((width - 1) / 2), ty: ty - 1 };
    case 'E': return { tx: tx + width, ty: ty + Math.floor((height - 1) / 2) };
    case 'S': return { tx: tx + Math.ceil((width - 1) / 2), ty: ty + height };
    case 'W': return { tx: tx - 1, ty: ty + Math.ceil((height - 1) / 2) };
  }
}
