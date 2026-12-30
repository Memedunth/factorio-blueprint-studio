import { vanillaDataset } from '@fbs/data';
import type { TrainPhysics } from '@fbs/engine';
import { FUELS } from './train.js';

/** Slots of the locomotive's fuel inventory in Factorio 2.1.25; the dataset does not carry them. */
const FUEL_SLOTS = 3;

/** Forces from the dataset, fuel multipliers from `data/base/prototypes`. `brakingBonus`: 0 without research, 1 with all of it. */
export function vanillaTrainPhysics(fuelId = 'coal', brakingBonus = 1): TrainPhysics {
  const stock = (id: string) => {
    const found = vanillaDataset.railway!.find((entity) => entity.id === id)?.rollingStock;
    if (!found) throw new Error(`No rolling stock ${id}`);
    return { frictionForce: found.frictionForce, brakingForce: found.brakingForce, airResistance: found.airResistance };
  };
  const fuel = FUELS[fuelId];
  if (!fuel) throw new Error(`Unknown fuel ${fuelId}`);
  return {
    locomotive: { ...stock('locomotive'), fuelSlots: FUEL_SLOTS }, wagon: stock('cargo-wagon'),
    fuel: {
      itemId: fuelId, accelerationMultiplier: fuel.acceleration, topSpeedMultiplier: fuel.topSpeed, stackSize: stackSize(fuelId)
    },
    brakingBonus
  };
}

export function stackSize(itemId: string): number {
  const item = vanillaDataset.items.find(({ id }) => id === itemId);
  if (!item) throw new Error(`Unknown item ${itemId}`);
  return item.stackSize;
}
