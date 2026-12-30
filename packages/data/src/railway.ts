import type { RailwayPrototype } from '@fbs/ir';
import type { DatasetRailwayEntity } from './dataset.js';

// Actual tile_width / tile_height by normalized direction in rails.json.
// The rail collision boxes in the prototype dump do not describe these sizes.
const square = { width: 2, height: 2 };
const diagonal = { width: 4, height: 4 };
const vertical = { width: 2, height: 4 };
const horizontal = { width: 4, height: 2 };
const railSizes = new Map<string, RailwayPrototype['footprints']>([
  ['straight-rail', { 0: square, 2: diagonal, 4: square, 6: diagonal }],
  ['half-diagonal-rail', { 0: square, 2: square, 4: square, 6: square }],
  ['curved-rail-a', { 0: vertical, 2: vertical, 4: horizontal, 6: horizontal, 8: vertical, 10: vertical, 12: horizontal, 14: horizontal }],
  ['curved-rail-b', { 0: square, 2: square, 4: square, 6: square, 8: square, 10: square, 12: square, 14: square }],
  // elevated-rails.json: the ramp takes one tile more on both sides, which its tile size does not tell.
  ['elevated-straight-rail', { 0: square, 4: square }],
  ['rail-ramp', { 0: { width: 2, height: 16 }, 4: { width: 16, height: 2 }, 8: { width: 2, height: 16 }, 12: { width: 16, height: 2 } }]
]);

/** Railway prototype; surface conditions of the dataset are in `surfaceConditions`, without conditions there is no field. */
export function toRailway(entity: DatasetRailwayEntity, ticksPerSecond: number): RailwayPrototype {
  const prototype = railwayShape(entity, ticksPerSecond);
  const conditions = entity.surfaceConditions;
  return conditions?.length ? { ...prototype, surfaceConditions: conditions.map((condition) => ({ ...condition })) } : prototype;
}

function railwayShape(entity: DatasetRailwayEntity, ticksPerSecond: number): RailwayPrototype {
  const { id, type, rollingStock, width, height } = entity;
  if (rollingStock) {
    const { connectionDistance, jointDistance, weight, maxPowerKW, maxSpeed, inventorySize, fluidCapacity } = rollingStock;
    return {
      id, type, kind: 'rolling-stock',
      rollingStock: {
        lengthTiles: connectionDistance + jointDistance, weight,
        ...(maxPowerKW !== undefined && { maxPowerKW }),
        ...(maxSpeed !== undefined && { maxSpeedTilesPerSecond: maxSpeed * ticksPerSecond }),
        ...(inventorySize !== undefined && { inventorySize }),
        ...(fluidCapacity !== undefined && { fluidCapacity })
      }
    };
  }
  if (type === 'train-stop' || type === 'rail-signal' || type === 'rail-chain-signal') {
    if (!width || !height) throw new Error(`Missing dimensions for ${id}`);
    const size = { width, height };
    const side = { width: height, height: width };
    const cardinal = { 0: size, 4: side, 8: size, 12: side };
    return type === 'train-stop' ? { id, type, kind: 'stop', footprints: cardinal }
      : { id, type, kind: 'signal', footprints: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i, size])) };
  }
  return { id, type, kind: 'rail', footprints: railSizes.get(type) };
}
