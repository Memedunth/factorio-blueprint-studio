import { getEntityFootprint } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { partString } from '../kinds/partString';
import type { Answers } from './blueprintReader';
import { saveAnalysis } from './lastAnalysis';

/**
 * What the generator knows of the inputs and a blueprint does not say: the item of each belt that comes in and the ore under
 * the drills. A belt with an item on each lane is left to the analysis, because a port does not name its lane.
 */
export function knownInputs({ entities, ports = [] }: SpatialBlueprintIR, catalog: IGameDataCatalog, ore: string | undefined): Answers {
  const belts = ports.filter(({ direction, kind }) => direction === 'in' && kind === 'item');
  const answers: Record<string, { items: string[] }> = {};
  for (const { id, prototypeId, tx, ty, dir } of entities) {
    const prototype = catalog.getEntity(prototypeId);
    if (ore && prototype.mining?.dropTile) answers[`drills:${id}`] = { items: [ore] };
    if (!belts.length) continue;
    const { width, height } = getEntityFootprint(prototype, dir);
    const brought = new Set(belts.filter((port) => port.tx >= tx && port.tx < tx + width && port.ty >= ty && port.ty < ty + height).map(({ resourceId }) => resourceId));
    if (brought.size === 1) answers[`belt:${id}`] = { items: [...brought] };
  }
  return answers;
}

/** Leaves a blueprint for the "Analysis" page in the storage of the tab. `false`: it did not fit, even without the rest of its book. */
export function passToAnalysis({ spatial, catalog, ore, label, text, page }: {
  spatial: SpatialBlueprintIR; catalog: IGameDataCatalog; ore: string | undefined; label: string;
  /** A book holds the blueprint under the number `page`. */
  text: string; page: number;
}): boolean {
  const passed = { label, answers: knownInputs(spatial, catalog, ore), isNew: true as const };
  return saveAnalysis({ ...passed, text, page }) || saveAnalysis({ ...passed, text: partString(spatial, catalog), page: 0 });
}
