import type { EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';

/** Prototype of a placed entity with its quality applied when non-normal and supported by the catalog. */
export function entityPrototype(
  catalog: IGameDataCatalog,
  entity: Pick<PlacedEntity, 'prototypeId' | 'quality'>
): EntityPrototype {
  if (entity.quality && entity.quality !== 'normal' && catalog.getEntityOfQuality) {
    return catalog.getEntityOfQuality(entity.prototypeId, entity.quality);
  }
  return catalog.getEntity(entity.prototypeId);
}
