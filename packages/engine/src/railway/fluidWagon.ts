import type { IGameDataCatalog, PlacedEntity, PlacedRail, RailwayPrototype } from '@fbs/ir';
import { directionStep, getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { getRailBlockedTiles, getRailPrototypeType } from './geometry.js';

/**
 * Facts about pumps at a standing fluid wagon that the catalogue does not describe. Measured in Factorio 2.1.25 with
 * every pump place, direction and triple in all four rotations: tests/fixtures/fluid-wagon.json.
 *
 * A pump works when it stands against the rail, across the track, on either side. Each of the wagon's three valves
 * serves one pump at a time, so more pumps than that (also on the far side) do not make it faster. All three valves
 * work exactly when each one has a pump on one of the two tiles next to it.
 */
export const FLUID_WAGON_VALVE_OFFSETS = [-2, 0, 2] as const;
/** From the moment the wagon stands to the first fluid: the arm of the pump needs 64 ticks to reach the valve. */
export const FLUID_WAGON_CONNECT_SECONDS = 64 / 60;
/** A pump is slower than its nominal rate, in proportion, when its source network is less full than this. */
export const PUMP_FULL_RATE_LEVEL = 0.25;
/** Volume of one storage tank. The catalogue has no field for it. */
export const STORAGE_TANK_VOLUME = 25_000;

/** The rail vehicle that carries fluid. */
export function findFluidWagon(catalog: IGameDataCatalog): RailwayPrototype | undefined {
  return catalog.listRailways?.().find(({ rollingStock }) => rollingStock?.fluidCapacity !== undefined);
}

/** Whether one end of a pump is against a straight rail it stands across, where a fluid wagon can connect to it. */
export function isPumpEndAtTrack(
  pump: PlacedEntity, end: 'input' | 'output', rails: readonly PlacedRail[], catalog: IGameDataCatalog
): boolean {
  const prototype = catalog.getEntity(pump.prototypeId);
  const box = prototype.fluidBoxes?.find(({ role }) => role === end);
  if (!box) return false;
  const { dx, dy, side } = getRotatedFluidBox(prototype, box, pump.dir);
  const tx = pump.tx + dx + directionStep[side][0];
  const ty = pump.ty + dy + directionStep[side][1];
  const across = side === 'N' || side === 'S' ? 4 : 0;
  return rails.some((rail) => rail.direction === across && getRailPrototypeType(rail.prototypeId, catalog) === 'straight-rail'
    && getRailBlockedTiles(rail, catalog).some((tile) => tile.tx === tx && tile.ty === ty));
}
