import { getEntityFootprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { spoilageStepsOf } from '../catalog/spoilage';

/**
 * Space Age service buildings that the blueprint places other than as plan machines: the legend and tooltip name them after
 * what they do. A surplus recycler (`PlacedEntity.overflowRecycler`) recycles what does not fit onto the output belts; the
 * chest next to it collects its products to return them to the input. A spoilage buffer chest holds items while they spoil:
 * its output inserter has a filter on the spoil result (`inserterFilterItemId`).
 */
export type EntityRole = 'overflow-recycler' | 'overflow-chest' | 'spoilage-chest';

interface Box { x0: number; y0: number; x1: number; y1: number }

function boxOf(entity: PlacedEntity, catalog: IGameDataCatalog): Box {
  const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
  return { x0: entity.tx, y0: entity.ty, x1: entity.tx + width - 1, y1: entity.ty + height - 1 };
}

/** Rectangles touch by a side or a corner. */
const touches = (a: Box, b: Box) => a.x0 <= b.x1 + 1 && b.x0 <= a.x1 + 1 && a.y0 <= b.y1 + 1 && b.y0 <= a.y1 + 1;
/** Rectangles share a side (an inserter takes from a chest only this way). */
const sideBySide = (a: Box, b: Box) => touches(a, b)
  && ((a.x0 <= b.x1 && b.x0 <= a.x1) || (a.y0 <= b.y1 && b.y0 <= a.y1));

const cache = new WeakMap<SpatialBlueprintIR, ReadonlyMap<number, EntityRole>>();

/** Roles of a blueprint's service buildings by entity ID; empty in a blueprint without them. */
export function entityRoles(blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog): ReadonlyMap<number, EntityRole> {
  const cached = cache.get(blueprint);
  if (cached) return cached;
  const roles = new Map<number, EntityRole>();
  const recyclers = blueprint.entities.filter(({ overflowRecycler }) => overflowRecycler);
  const results = new Set([...spoilageStepsOf(catalog).values()].map(({ toItemId }) => toItemId));
  const drains = blueprint.entities.filter(({ inserterFilterItemId }) => inserterFilterItemId !== undefined
    && results.has(inserterFilterItemId));
  if (recyclers.length || drains.length) {
    const recyclerBoxes = recyclers.map((entity) => boxOf(entity, catalog));
    const drainBoxes = drains.map((entity) => boxOf(entity, catalog));
    for (const entity of recyclers) roles.set(entity.id, 'overflow-recycler');
    for (const entity of blueprint.entities) {
      if (roles.has(entity.id)) continue;
      let prototype;
      try {
        prototype = catalog.getEntity(entity.prototypeId);
      } catch {
        continue;
      }
      if (!prototype.container) continue;
      const box = boxOf(entity, catalog);
      if (drainBoxes.some((drain) => sideBySide(box, drain))) roles.set(entity.id, 'spoilage-chest');
      else if (recyclerBoxes.some((recycler) => touches(box, recycler))) roles.set(entity.id, 'overflow-chest');
    }
  }
  cache.set(blueprint, roles);
  return roles;
}
