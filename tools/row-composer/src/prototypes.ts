import type { RowPrototypes } from '../../../packages/engine/src/rows/model.js';

/**
 * Vanilla prototypes of the row composer (Factorio 2.0 / 2.1.25): pole, pipes, beacon and three inserters. The engine
 * knows no ids and receives them through this value; sizes, reach and speed come from the catalog.
 */
export const VANILLA_ROW_PROTOTYPES: Readonly<RowPrototypes> = {
  pole: 'medium-electric-pole',
  pipe: 'pipe',
  pipeToGround: 'pipe-to-ground',
  beacon: 'beacon',
  fastArm: 'fast-inserter',
  bulkArm: 'bulk-inserter',
  longArm: 'long-handed-inserter'
};
