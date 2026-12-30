import type { FieldFinish } from '@fbs/engine';
import type { RailFinish } from './request';

const lampId = 'small-lamp';
const solar = { panelId: 'solar-panel', storageId: 'accumulator', poleId: 'substation' };

/** Items and tiles of the finish: the engine does not know the names. A tile is named differently from the item that places it (`billOfMaterials.ts`). */
export const finishes: Readonly<Record<RailFinish, FieldFinish>> = {
  lights: { lampId },
  paved: { lampId, tileId: 'concrete' },
  avenue: { lampId, tileId: 'concrete', border: { tileId: 'stone-path', tiles: 2 }, yardTileId: 'stone-path' },
  industrial: { lampId, tileId: 'refined-concrete', border: { tileId: 'refined-hazard-concrete-left', tiles: 1 }, yardTileId: 'concrete' },
  solar: { lampId, solar },
  'solar-paved': { lampId, tileId: 'refined-concrete', border: { tileId: 'stone-path', tiles: 1 }, yardTileId: 'stone-path', solar }
};
