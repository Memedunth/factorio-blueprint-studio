import type { PlacedEntity } from '@fbs/ir';
import { hubBelow } from './shipCanvas.js';
import type { ShipCanvas } from './shipCanvas.js';
import type { CrushingPart, ShipParts } from './shipParts.js';
import { frame } from './shipFrame.js';
import type { ShipSize } from './shipFrame.js';

/** Chunks of one kind in the hub: the ones returned by the crusher wait for that same crusher. */
const chunkStock = 4;

interface CrusherPlace { tx: number; ty: number; river: number; ring: number; crushing: CrushingPart; out: readonly number[]; back?: number }

/**
 * Crushers on the side of the hub. `out` are the inserter rows into the hub: the most for ore. `back` is the inserter
 * that returns chunks of its kind from the hub; one per kind is enough. Ore crushers are the last downstream: when ore is
 * short the river stops and metallic chunks wait for them, and near them the rest is thrown out by an inserter
 * (`oreGate`).
 */
export function crusherPlaces({ oxidizer, fuel, melting }: ShipParts): readonly CrusherPlace[] {
  const left = { tx: -7, river: -8, ring: -5 };
  const right = { tx: 5, river: 7, ring: 4 };
  return [
    // There is the least ice, so it is taken from both rivers.
    { ...left, ty: -1, crushing: melting.crushing, out: [0, 1] },
    { ...left, ty: 2, crushing: fuel.crushing, out: [2, 4], back: 3 },
    { ...left, ty: oreGate - 1, crushing: oxidizer.crushing, out: [5, 7], back: 6 },
    { ...right, ty: 2, crushing: melting.crushing, out: [2, 4], back: 3 },
    { ...right, ty: oreGate - 1, crushing: oxidizer.crushing, out: [5, 6, 7] }
  ];
}

/** The row in which the ore crushers take chunks from both rivers. */
export const oreGate = 6;

/** Hub and crushers. Every inserter putting into the hub has a stock limit, so the hub does not overfill. */
export function layHub(canvas: ShipCanvas, size: ShipSize): PlacedEntity {
  const { parts } = canvas;
  const hub = canvas.place(parts.hub, frame.hubLeft, 0, 'N', { hubSettings: { requestMissingMaterials: true } });
  for (const { tx, ty, river, ring, crushing, out, back } of crusherPlaces(parts)) {
    const [outward, inward] = ring < 0 ? ['W', 'E'] as const : ['E', 'W'] as const;
    const { chunkId, productId, recipe } = crushing;
    canvas.place(parts.crusher, tx, ty, 'N', { recipeId: recipe.id });
    canvas.arm(parts.fastArm, river, ty + 1, outward, { inserterFilterItemId: chunkId, controlBehavior: hubBelow(chunkId, chunkStock) });
    if (back !== undefined) canvas.arm(parts.fastArm, ring, back, inward, { inserterFilterItemId: chunkId });
    // Inserters carry both the product and the returned chunk: with a full stock the crusher simply waits.
    const limit = hubBelow(productId, size.stock.get(productId)!);
    for (const row of out) canvas.arm(parts.bulkArm, ring, row, outward, { controlBehavior: limit });
  }
  return hub;
}
