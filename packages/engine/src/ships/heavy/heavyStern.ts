import type { PlacedEntity } from '@fbs/ir';
import type { ShipCanvas } from '../shipCanvas.js';
import type { PropellantPart } from '../shipParts.js';
import { tankVolume, thrusterPlaces } from '../sternSection.js';
import type { HeavyRows, HeavySize } from './heavyLayout.js';

/** Tanks next to the reactor, pumps, working tanks and thrusters of a heavy ship. */

/** Rows from the bottom row of the ring: the thruster pipe; `pump` is how many rows under the tanks the pump and crossover take. */
export const sternRows = { working: 2, rail: 6, pump: 5 } as const;
/** Left columns of the tanks: fuel and oxidizer. */
const stores = { fuel: 3, oxidizer: 6, water: -1 } as const;

/** A column of tanks joined at the corners. Returns the first tank and the column of the bottom opening. */
function layTanks(canvas: ShipCanvas, tx: number, ty: number, count: number): { store: PlacedEntity; outlet: number } {
  const { tank } = canvas.parts;
  const placed = Array.from({ length: count }, (_, i) => canvas.place(tank, tx, ty + tank.baseHeight * i, i % 2 ? 'N' : 'E'));
  return { store: placed[0]!, outlet: count % 2 ? tx : tx + tank.baseWidth - 1 };
}

/** Returns the water tank on the hub's shared wire: the rest of production follows it. */
export function layHeavyStern(
  canvas: ShipCanvas, size: HeavySize, rows: HeavyRows, { fuel, oxidizer }: { fuel: PropellantPart; oxidizer: PropellantPart }, relay: PlacedEntity,
  waterRows: readonly number[]
): PlacedEntity {
  const { parts } = canvas;
  const { strip: top, ringBottom: ring } = rows;
  const { tank, pump } = parts;
  const { store: waterStore } = layTanks(canvas, stores.water, top, size.waterTanks);
  // Reactor water: a pipe from the nearest tank opening to the heat exchangers. The tanks are connected to each other, so a longer pipe is not needed.
  const [exchangers = 0, ...others] = waterRows.map((dy) => top + dy);
  const openings = Array.from({ length: size.waterTanks }, (_, i) => top + tank.baseHeight * i + (i % 2 ? 0 : tank.baseHeight - 1));
  canvas.pipes([[stores.water - 1, Math.max(...openings.filter((ty) => ty <= exchangers))], [stores.water - 1, Math.max(exchangers, ...others)]]);

  const working = ring + sternRows.working;
  const count = size.propellantTanks;
  const line = (part: PropellantPart, tx: number, place: (outlet: number) => PlacedEntity) => {
    const { store, outlet } = layTanks(canvas, tx, top, count);
    canvas.wire(relay, store);
    if (part === fuel) canvas.wire(store, waterStore);
    const bottom = top + tank.baseHeight * count;
    if (bottom <= ring - 4) canvas.pipes([[outlet, bottom], [outlet, ring - 4]]);
    const gate = canvas.place(pump, outlet, ring - 3, 'S', {
      controlBehavior: {
        circuit_enabled: true,
        circuit_condition: { first_signal: { type: 'fluid', name: part.fluidId }, constant: Math.round(tankVolume * size.thrusterFill), comparator: '<' }
      }
    });
    canvas.tunnel([outlet, ring - 1], [outlet, ring + 1]);
    // The wire passes the ring on its own tile: there is no reader on it.
    const middle = canvas.grid.getEntities().find((entity) => entity.ty === ring && entity.tx === (part === fuel ? 0 : 7))!;
    canvas.wire(gate, middle);
    canvas.wire(middle, place(outlet));
  };
  // The working fuel tank stands on the left: the thrusters draw from there.
  line(fuel, stores.fuel, (outlet) => {
    canvas.pipes([[outlet, working]]);
    canvas.tunnel([outlet - 1, working], [-2, working]);
    return canvas.place(tank, -5, working, 'E');
  });
  let right = 0;
  line(oxidizer, stores.oxidizer, (outlet) => {
    right = outlet + tank.baseWidth;
    return canvas.place(tank, outlet, working, 'N');
  });
  layThrusters(canvas, size, ring + sternRows.rail, working + tank.baseHeight - 1, right);
  return waterStore;
}

/**
 * Thrusters packed tight with a two-row offset, as on an inner ship: a tall one passes fuel to its right neighbor and
 * oxidizer to its left one. Fuel arrives at (−5, `rail` − 1), oxidizer at (`right`, `level`).
 */
function layThrusters(canvas: ShipCanvas, size: HeavySize, rail: number, level: number, right: number): void {
  const top = rail + 1;
  const places = thrusterPlaces(size.thrusters);
  for (const { tx, high } of places) canvas.place(canvas.parts.thruster, tx, high ? top : top + 2, 'N', size.thrusterQualityId ? { quality: size.thrusterQualityId } : {});
  const highs = places.filter(({ high }) => high).map(({ tx }) => tx);

  // Fuel: from the bottom opening of the tank to the nearest riser, between risers by underground pipes over the gaps.
  const inlet = -5;
  const risers = highs.map((tx) => tx - 1);
  const nearest = risers.reduce((best, tx) => (Math.abs(tx - inlet) < Math.abs(best - inlet) ? tx : best));
  canvas.pipes([[inlet, rail - 1], [nearest, rail - 1], [nearest, rail]]);
  risers.forEach((tx, index) => {
    if (index) canvas.tunnel([tx - 7, rail], [tx - 1, rail]);
    canvas.pipes([[tx, rail], [tx, top]]);
  });

  // Oxidizer: to the right past the last thruster and back by underground pipes under the tall ones.
  const lastHigh = places.at(-1)!.high;
  const edge = 2 * size.thrusters + (lastHigh ? 1 : 0);
  const out = Math.max(edge, right);
  // When the thrusters are further left than the tank, its bottom opening takes the fluid.
  const start: Array<[number, number]> = edge < right ? [[right - 1, rail - 1]] : [[right, level], [out, level], [out, rail - 1]];
  canvas.pipes([...start, [edge, rail - 1], [edge, lastHigh ? top + 1 : top + 2]]);
  if (lastHigh) canvas.pipes([[edge - 1, top]]);
  highs.map((tx) => tx + 4).reverse().forEach((gap, index, gaps) => {
    if (index > 0 || !lastHigh) canvas.pipes([[index === 0 ? gap + 3 : gap + 2, top + 1], [gap + 1, top + 1], [gap + 1, top], [gap, top]]);
    const next = gaps[index + 1];
    if (next !== undefined) canvas.tunnel([gap, top + 1], [next + 3, top + 1]);
  });
}
