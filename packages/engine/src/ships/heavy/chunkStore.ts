import type { CardinalDir, EntityPrototype, IGameDataCatalog } from '@fbs/ir';
import { isUndergroundBelt } from '../../grid/entityRoles.js';
import type { ShipCanvas } from '../shipCanvas.js';
import { ShipRequestError } from '../types.js';

/**
 * A chunk store in underground belts. A chunk takes a whole hub slot, so a 4×4 bay holds only 20, while a belt tile holds
 * 8. Underground belts of different speeds do not see each other, so three snakes go through the same rows: on every tile
 * one of them is outside, the other two under it. This is how large player ships store promethium.
 *
 * The snakes are connected in series: the first goes by rows downwards, the second upwards, the third downwards again. The
 * turns of the first and second take one row each above and below the store.
 */
const chains = 3;
/** Exit and entrance side by side, then as much room for each of the other two snakes. */
const period = 2 * chains;
const hiddenTiles = period - 2;
const periods = 3;
/** Width of the interwoven rows. The feed is to their right. */
export const storeWidth = period * periods;
/** Items per belt tile, on both lanes. */
const itemsPerTile = 8;
/** Turns and gaps between items: this much of the full capacity remains. */
const filled = 0.9;

/** An even number of rows: then the second snake ends at the entrance and the third at the exit. The underground ammo feed cannot reach deeper. */
export const maxStoreRows = 8;
const joints = 2;

export const storeHeight = (rows: number) => rows && rows + joints;

/** Chunks in the store. */
export function storeCapacity(rows: number): number {
  return Math.floor(rows * chains * (storeWidth - hiddenTiles) * itemsPerTile * filled / 10) * 10;
}

/** The smallest store for `count` chunks, or the largest possible. */
export function storeRowsFor(count: number): number {
  let rows = 2;
  while (rows < maxStoreRows && storeCapacity(rows) < count) rows += 2;
  return rows;
}

/** The three slowest underground belts that reach over a period: the store needs no more expensive ones. */
function storeTunnels(catalog: IGameDataCatalog): EntityPrototype[] {
  const found = (catalog.listEntities?.() ?? []).filter((entity) => isUndergroundBelt(entity) && (entity.maxUndergroundDistance ?? 0) >= hiddenTiles)
    .sort((a, b) => (a.beltCapacity ?? 0) - (b.beltCapacity ?? 0)).slice(0, chains);
  if (found.length < chains) throw new ShipRequestError('SHIP_NO_PROTOTYPE', 'The data set has too few kinds of underground belts for the chunk store', { what: 'underground belts' });
  return found;
}

/**
 * A store with left edge `left` and first interwoven row `top`. Chunks enter westward at `(left + storeWidth, top)` and
 * leave eastward at `(left + storeWidth, top + rows - 1)`.
 */
export function layChunkStore(canvas: ShipCanvas, catalog: IGameDataCatalog, left: number, top: number, rows: number): void {
  storeTunnels(catalog).forEach((tunnel, chain) => {
    const down = chain % 2 === 0;
    for (let row = 0; row < rows; row++) {
      // The first and third snakes go west on even rows, the second goes east because it rises.
      const west = (row % 2 === 0) === down;
      const flow: CardinalDir = west ? 'W' : 'E';
      // Turn into a row and out of it: in the west rows 1–2, 3–4… are connected, in the east 0–1, 2–3….
      for (let at = 0; at < periods; at++) {
        const x = left + at * period + 2 * chain;
        const [first, second] = west ? [x + 1, x] : [x, x + 1];
        const comesIn = at === (west ? periods - 1 : 0);
        const goesOut = at === (west ? 0 : periods - 1);
        // The first snake starts underground: its entrance already stands past the store. The third leaves straight east.
        const last = chain === chains - 1 && row === rows - 1;
        if (comesIn && (chain || row)) canvas.belt([[first, top + row], [first, top + row]], flow);
        else canvas.place(tunnel, first, top + row, flow, { undergroundType: 'output' });
        if (goesOut) canvas.belt([[second, top + row], [second, top + row]], last ? 'E' : down ? 'S' : 'N');
        else canvas.place(tunnel, second, top + row, flow, { undergroundType: 'input' });
      }
    }
  });
  const [first] = storeTunnels(catalog);
  canvas.place(first!, left + storeWidth, top, 'W', { undergroundType: 'input' });
  const east = left + storeWidth - period;
  canvas.belt([[east + 1, top + rows], [east + 3, top + rows], [east + 3, top + rows]], 'N');
  canvas.belt([[east + 3, top - 1], [east + 5, top - 1], [east + 5, top - 1]], 'S');
}
