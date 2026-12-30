import type { PlacedEntity } from '@fbs/ir';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import type { ShipCanvas } from './shipCanvas.js';
import { frame, narrowThrusters, pumpsFor } from './shipFrame.js';
import type { ShipRows, ShipSize } from './shipFrame.js';
import type { PropellantPart } from './shipParts.js';

/** Chemistry, tanks, pumps and thrusters. Fuel goes through the left half, oxidizer through the right; only the thrusters are between them. */
export function layStern(canvas: ShipCanvas, size: ShipSize, rows: ShipRows, hub: PlacedEntity): void {
  layChemistry(canvas, size, rows, hub);
  layThrusters(canvas, size, rows);
}

function layChemistry(canvas: ShipCanvas, size: ShipSize, rows: ShipRows, hub: PlacedEntity): void {
  const { parts } = canvas;
  const { chemistryBottom: bottom } = rows;
  const { fuel, oxidizer, melting } = parts;
  const sides = [
    // Hub -> belt: two inserters, the second puts onto a short branch.
    { part: fuel, melter: -6, meltDir: 'W', meltArm: -4, plant: -6, plantDir: 'E', water: -3, long: -2, from: 'E', product: -7, belt: 0, branch: 1 },
    { part: oxidizer, melter: 3, meltDir: 'E', meltArm: 3, plant: 3, plantDir: 'W', water: 2, long: 1, from: 'W', product: 6, belt: -1, branch: -2 }
  ] as const;
  for (const side of sides) {
    // A full tank does not eat the ore and coal needed for other things: the inserter sees the stock over the same wire.
    const wanted = { controlBehavior: {
      circuit_enabled: true,
      circuit_condition: { first_signal: { type: 'fluid', name: side.part.fluidId }, constant: size.propellantStock / size.propellantStores, comparator: '<' }
    } } as const;
    canvas.arm(parts.fastArm, side.meltArm, 8, 'N', { inserterFilterItemId: melting.solidId });
    const melter = canvas.place(parts.chemicalPlant, side.melter, 9, side.meltDir, { recipeId: melting.recipe.id });
    const outlet = getActiveFluidPorts(parts.chemicalPlant, melting.recipe, side.meltDir).find(({ role }) => role === 'output')!;
    canvas.pipes([[side.water, melter.ty + outlet.dy], [side.water, bottom]]);

    canvas.belt([[side.belt, 9], [side.belt, bottom - 1]]);
    canvas.belt([[side.branch, 9]], side.branch > side.belt ? 'W' : 'E');
    const chain: PlacedEntity[] = [side.belt, side.branch].map((tx) =>
      canvas.arm(parts.fastArm, tx, 8, 'N', { inserterFilterItemId: side.part.solidId, ...wanted }));
    canvas.wire(chain[0]!, chain[1]!);

    let first = bottom;
    for (let index = 0; index < size.propellantPlants; index++) {
      const ty = frame.chemistryTop + 3 * index;
      canvas.place(parts.chemicalPlant, side.plant, ty, side.plantDir, { recipeId: side.part.recipe.id });
      const port = getActiveFluidPorts(parts.chemicalPlant, side.part.recipe, side.plantDir).find(({ role }) => role === 'output')!;
      first = Math.min(first, ty + port.dy);
      chain.push(canvas.arm(parts.longArm, side.long, ty + 1, side.from));
    }
    canvas.pipes([[side.product, first], [side.product, bottom]]);

    const store = layTanks(canvas, size, rows, side.part);
    // The fuel stock is visible to the schedule through the hub: the wire runs over the inserters along the chemistry.
    const relay = [hub, chain[0]!, ...chain.slice(2), store];
    for (let i = 1; i < relay.length; i++) canvas.wire(relay[i - 1]!, relay[i]!);
  }
  // Both waters are one network; underground, because the second storage tanks are open to this row from above.
  canvas.tunnel([-2, bottom], [1, bottom]);
}

/** Storage -> pump -> working tank, from which the thrusters draw. The pump keeps a set share in it. */
function layTanks(canvas: ShipCanvas, size: ShipSize, rows: ShipRows, part: PropellantPart): PlacedEntity {
  const { parts } = canvas;
  const ty = rows.chemistryBottom + 1;
  const left = part === parts.fuel;
  const store = canvas.place(parts.tank, left ? -7 : 4, ty, left ? 'N' : 'E');
  // Fluid in connected tanks stands at one level, so the wire reads only the first.
  if (size.propellantStores > 1) canvas.place(parts.tank, left ? -4 : 1, ty, left ? 'E' : 'N');
  if (size.propellantStores > 2) {
    canvas.place(parts.tank, left ? -7 : 4, ty + 3, left ? 'E' : 'N');
    canvas.place(parts.tank, left ? -4 : 1, ty + 3, left ? 'N' : 'E');
  }
  const working = canvas.place(parts.tank, left ? -12 : 9, ty, left ? 'E' : 'N');
  // The second pump pumps from the lower storage row straight into the pipe from the working tank to the thrusters.
  for (const pumpTy of [ty, ty + 5].slice(0, pumpsFor(size.propellantStores))) {
    const pump = canvas.place(parts.pump, left ? -9 : 7, pumpTy, left ? 'W' : 'E', {
      controlBehavior: {
        circuit_enabled: true,
        circuit_condition: {
          first_signal: { type: 'fluid', name: part.fluidId },
          constant: Math.round(tankVolume * size.thrusterFill),
          comparator: '<'
        }
      }
    });
    canvas.wire(working, pump);
  }
  if (size.propellantStores > 2) canvas.pipes([[left ? -10 : 9, ty + 5], [left ? -11 : 10, ty + 5]]);
  return store;
}

/** Capacity of a storage tank (`storage-tank`): the catalog does not have it, a constant of game 2.1. */
export const tankVolume = 25_000;

/** The left column of each thruster and whether it stands higher than its neighbors. */
export function thrusterPlaces(count: number): Array<{ tx: number; high: boolean }> {
  return Array.from({ length: count }, (_, index) => ({ tx: -2 * count + 4 * index, high: index % 2 === 0 }));
}

/**
 * Thrusters packed tight with a two-row offset: a tall one passes fuel to its right neighbor and oxidizer to its left
 * one. So only the tall ones need pipes: fuel from above on the left, oxidizer from the right, through the gaps above the
 * low ones.
 */
function layThrusters(canvas: ShipCanvas, size: ShipSize, rows: ShipRows): void {
  const { parts } = canvas;
  const { thrusterRail: rail } = rows;
  const top = rail + 1;
  const places = thrusterPlaces(size.thrusters);
  for (const { tx, high } of places) canvas.place(parts.thruster, tx, high ? top : top + 2, 'N', size.thrusterQualityId ? { quality: size.thrusterQualityId } : {});
  const highs = places.filter(({ high }) => high).map(({ tx }) => tx);
  const right = 2 * size.thrusters;

  // Fuel: from the working tank to the left, then by underground pipes over the gaps.
  const outlet = frame.hullLeft;
  const firstTap = highs[0]! - 1;
  const drain = rows.chemistryBottom + 4;
  // A wide row sticks out past the sides, so both pipes reach its edges above the fuel underground pipes.
  const wide = size.thrusters > narrowThrusters;
  const trunk = wide ? rail - 2 : rail;
  canvas.pipes([[outlet, drain], [outlet, trunk], [firstTap, trunk], [firstTap, rail]]);
  canvas.pipes([[firstTap, top]]);
  highs.slice(1).forEach((tx, index) => {
    const entry = wide ? highs[index]! : Math.max(highs[index]!, index === 0 ? outlet + 1 : -Infinity);
    canvas.tunnel([entry, rail], [tx - 2, rail]);
    canvas.pipes([[tx - 1, rail], [tx - 1, top]]);
  });

  // Oxidizer: from the working tank to the right, down the side and then by underground pipes under the tall thrusters.
  const lastHigh = places.at(-1)!.high;
  const gaps = highs.map((tx) => tx + 4).reverse();
  if (lastHigh) {
    canvas.pipes([[frame.hullRight, drain], [frame.hullRight, trunk], [right + 1, trunk], [right + 1, top + 1]]);
    canvas.pipes([[right, top]]);
  } else {
    canvas.pipes([[frame.hullRight, drain], [frame.hullRight, trunk], [right, trunk], [right, top + 2]]);
  }
  gaps.forEach((gap, index) => {
    if (index > 0 || !lastHigh) {
      const outside = index === 0;
      canvas.pipes([[outside ? gap + 3 : gap + 2, top + 1], [gap + 1, top + 1], [gap + 1, top], [gap, top]]);
    }
    const next = gaps[index + 1];
    if (next !== undefined) canvas.tunnel([gap, top + 1], [next + 3, top + 1]);
  });
}
