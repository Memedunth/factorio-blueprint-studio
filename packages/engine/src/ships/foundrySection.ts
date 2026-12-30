import { hubBelow, hubFull } from './shipCanvas.js';
import type { ShipCanvas } from './shipCanvas.js';
import type { ShipRows, ShipSize } from './shipFrame.js';
import { oreReserve } from './shipLoads.js';
import { undergroundBeltOf } from './shipParts.js';

/**
 * Cargo bays and the ammo foundry above the hub. Ore rises by belt, turns and goes down past the furnaces:
 * ore on the lane near the furnaces, plates on the far one. Both lanes are pure and have an end, so they cannot clog.
 */
export function layFoundry(canvas: ShipCanvas, size: ShipSize, rows: ShipRows): void {
  const { parts } = canvas;
  const { ammo } = parts;
  for (let bay = 0; bay < size.cargoBays; bay++) {
    // The left column is higher: the upper crusher is under it. The game places bays only two tiles from the hub.
    canvas.place(parts.bay, bay % 2 ? -8 : -4, (bay % 2 ? -6 : -4) - 4 * Math.floor(bay / 2));
  }

  canvas.arm(parts.bulkArm, 4, 0, 'W', { inserterFilterItemId: ammo.oreId, controlBehavior: hubFull(ammo.oreId, oreReserve) });
  canvas.belt([[5, 0], [6, 0]], 'N');
  const tunnel = undergroundBeltOf(canvas.catalog, parts.belt);
  canvas.place(tunnel, 6, -1, 'N', { undergroundType: 'input' });
  canvas.place(tunnel, 6, -3, 'N', { undergroundType: 'output' });
  // The last tile is turned sideways, otherwise ore would flow onto the magazine feed belt.
  canvas.belt([[6, -4], [6, rows.foundryTop], [5, rows.foundryTop], [5, -3]], 'W');
  for (let furnace = 0; furnace < size.furnaces; furnace++) {
    const ty = -8 - 3 * furnace;
    canvas.place(parts.furnace, 1, ty);
    // Without a filter the furnace would take plates too.
    canvas.arm(parts.fastArm, 4, ty, 'E', { inserterFilterItemId: ammo.oreId });
    canvas.arm(parts.fastArm, 4, ty + 2, 'W');
  }
  canvas.place(size.assembler, 1, -5, 'N', { recipeId: ammo.recipe.id });
  for (const ty of [-5, -4, -3]) canvas.arm(parts.fastArm, 4, ty, 'E', { inserterFilterItemId: ammo.plateId });
  canvas.arm(parts.longArm, 1, -2, 'N', { controlBehavior: hubBelow(ammo.itemId, size.stock.get(ammo.itemId)!) });
}
