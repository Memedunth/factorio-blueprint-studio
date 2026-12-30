import type { IGameDataCatalog, PlacedEntity, SurfacePrototype } from '@fbs/ir';
import { meetsSurfaceConditions } from '../surfaces/surfaceScope.js';
import { DEFAULT_SOLAR_DAY_CYCLE } from './solarModel.js';
import type { SolarDayCycle } from './solarModel.js';
import { PowerRequestError } from './steamModel.js';

/** Surface properties of the game this module reads (`surface_properties`), not prototype IDs. */
const dayLengthProperty = 'day-night-cycle';
const sunlightProperty = 'solar-power';
const ticksPerSecond = 60;

/** The surface a plant stands on; without an ID there is none and nothing about it is checked. */
export function powerSurface(catalog: IGameDataCatalog, surfaceId: string | undefined): SurfacePrototype | undefined {
  if (surfaceId === undefined) return undefined;
  const surface = catalog.getSurface?.(surfaceId);
  if (!surface) throw new PowerRequestError('POWER_UNKNOWN_SURFACE', `Catalog has no surface ${surfaceId}`);
  return surface;
}

/**
 * Day and sunlight of a surface. Every planet keeps the default shape of the day (`LuaSurface.dusk`, `evening`, `morning`
 * and `dawn` read in the game on Fulgora); its length and the sun differ.
 */
export function surfaceDayCycle(surface: SurfacePrototype): SolarDayCycle {
  const ticks = surface.properties[dayLengthProperty] ?? 0;
  const sunlight = (surface.properties[sunlightProperty] ?? 0) / 100;
  if (surface.kind !== 'planet' || !(ticks > 0) || !(sunlight > 0)) {
    throw new PowerRequestError('POWER_SURFACE_NO_DAY', `${surface.id} has no day-night cycle to size a solar plant for`);
  }
  return { ...DEFAULT_SOLAR_DAY_CYCLE, dayLengthSec: ticks / ticksPerSecond, sunlight };
}

/** A plant on shore pumps needs its fluid in the lakes of the surface. */
export function requirePumpedFluid(surface: SurfacePrototype | undefined, fluidId: string): void {
  if (!surface || surface.pumpableFluidIds.includes(fluidId)) return;
  const found = surface.pumpableFluidIds.length ? `shore pumps give ${surface.pumpableFluidIds.join(', ')} there` : 'there is nothing to pump there';
  throw new PowerRequestError('POWER_SURFACE_NO_WATER', `The plant takes ${fluidId} from shore pumps, and ${surface.id} has none: ${found}`);
}

/** Refuses a plant with an entity the surface forbids, or, unless the generator heats it, one that would freeze. */
export function requirePlaceable(surface: SurfacePrototype | undefined, entities: Iterable<PlacedEntity>, catalog: IGameDataCatalog, heated = false): void {
  if (!surface) return;
  const used = [...new Set([...entities].map(({ prototypeId }) => prototypeId))].map((id) => catalog.getEntity(id));
  const forbidden = used.filter(({ surfaceConditions }) => !meetsSurfaceConditions(surface.properties, surfaceConditions));
  if (forbidden.length) {
    throw new PowerRequestError('POWER_SURFACE_FORBIDS', `${surface.id} does not allow ${forbidden.map(({ id }) => id).join(', ')}`);
  }
  const freezing = surface.requiresHeating && !heated ? used.filter(({ heatingEnergyKW }) => (heatingEnergyKW ?? 0) > 0) : [];
  if (freezing.length) {
    throw new PowerRequestError('POWER_SURFACE_FREEZES',
      `${freezing.map(({ id }) => id).join(', ')} freeze on ${surface.id}, and this plant has no heat pipes`);
  }
}
