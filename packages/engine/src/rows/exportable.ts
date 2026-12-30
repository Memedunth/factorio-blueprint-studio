import type { IGameDataCatalog } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';

/**
 * The blueprint for the game: a furnace recipe cannot be set in the game (the furnace takes it from the ore), while
 * without it the engine validator cannot tell furnaces of different recipes apart in one blueprint, so the field lives
 * only until export.
 */
export function exportable(blueprint: WiredBlueprint, catalog: IGameDataCatalog): WiredBlueprint {
  return {
    ...blueprint,
    entities: blueprint.entities.map((entity) => {
      const prototype = catalog.getEntity(entity.prototypeId);
      if (prototype.category !== 'furnace' && !prototype.retainsProducts) return entity;
      const { recipeId: _recipeId, ...rest } = entity;
      return rest;
    })
  };
}
