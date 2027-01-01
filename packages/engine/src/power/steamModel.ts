import type { CardinalDir, EntityPrototype, FluidBoxOffset, IGameDataCatalog, PowerSourceProfile } from '@fbs/ir';
import { getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { isPipe } from '../grid/entityRoles.js';
import { acceptsFuel } from '../solvers/machineSelection.js';

/** The request cannot be built; `code` is stable for the UI, the message explains what to change. */
export class PowerRequestError extends Error {
  /** `params` are numbers of the message for the UI to put into its own words. */
  constructor(readonly code: string, message: string, readonly params?: Readonly<Record<string, number>>) {
    super(message);
    this.name = 'PowerRequestError';
  }
}

export const powerEpsilon = 1e-9;

/**
 * Cold-fluid input units consumed per unit of hot fluid produced by a boiler or a heat exchanger in Factorio 2.0/2.1.25.
 * Boiling cold fluid (2 kJ/°C) into hot fluid (0.2 kJ/°C) expands 1 unit into 10 units (0.2 / 2.0 = 0.1).
 * Kept in the engine until PowerSourceProfile exposes inputFluidPerSecond directly.
 */
export const waterPerSteamUnit = 0.1;

type Profile<K extends PowerSourceProfile['kind']> = Extract<PowerSourceProfile, { kind: K }>;

/** A burner heater that turns cold fluid into hot fluid (the boiler of the base game). */
export type SteamHeater = EntityPrototype & { powerSource: Profile<'fluid-heater'> };
/** A generator on hot fluid (the steam engine of the base game). */
export type SteamGenerator = EntityPrototype & { powerSource: Profile<'fluid-generator'> };
/** A pump that stands on the shore and gives fluid without power. */
export type ShorePump = EntityPrototype & { offshorePump: NonNullable<EntityPrototype['offshorePump']> };

/** Every number of a steam plant, read from the catalog. */
export interface SteamRates {
  /** Hot fluid one heater makes at full consumption, units per second. */
  heaterOutputPerSecond: number;
  /** Cold fluid one heater takes at full consumption, units per second. */
  heaterInputPerSecond: number;
  generatorFluidPerSecond: number;
  generatorMW: number;
  /** Generators one heater keeps at full output. */
  generatorsPerHeater: number;
  pumpPerSecond: number;
  /** Heaters one pump keeps at full consumption. */
  heatersPerPump: number;
  fuelMJ: number;
  /** Fuel one heater burns at full consumption, items per second. */
  fuelPerHeater: number;
}

const heaterProfile = (entity: EntityPrototype) => (entity.powerSource?.kind === 'fluid-heater' ? entity.powerSource : undefined);
const generatorProfile = (entity: EntityPrototype) => (entity.powerSource?.kind === 'fluid-generator' ? entity.powerSource : undefined);

/** Entities of the catalog in dataset order, filtered; `id` asks for one after the same check. */
function pick<T extends EntityPrototype>(
  catalog: IGameDataCatalog, fits: (entity: EntityPrototype) => entity is T, id: string | undefined, code: string, what: string
): T[] {
  if (id !== undefined) {
    const entity = catalog.getEntity(id);
    if (!fits(entity)) throw new PowerRequestError(code, `${id} is not ${what}`);
    return [entity];
  }
  const found = (catalog.listEntities?.() ?? []).filter(fits);
  if (!found.length) throw new PowerRequestError(code, `Catalog has no ${what}`);
  return found;
}

/**
 * A heater burning chemical fuel and the generator it feeds at full output. The generator must not need hotter fluid
 * than the heater makes: then it gives its full power at its full fluid use. Ties go to dataset order.
 */
export function selectSteamPair(
  catalog: IGameDataCatalog, heaterId?: string, generatorId?: string
): { heater: SteamHeater; generator: SteamGenerator } {
  const heaters = pick(catalog, (entity): entity is SteamHeater => {
    const profile = heaterProfile(entity);
    return !!profile && entity.energySourceType === 'burner' && profile.outputFluidPerSecond > 0 && !!profile.inputFluidId;
  }, heaterId, 'POWER_HEATER_UNSUITABLE', 'a burner heater of fluid');
  const generators = pick(catalog, (entity): entity is SteamGenerator => {
    const profile = generatorProfile(entity);
    return !!profile && profile.fluidPerSecond > 0 && profile.maxOutputKW > 0;
  }, generatorId, 'POWER_GENERATOR_UNSUITABLE', 'a generator on hot fluid');
  for (const heater of heaters) {
    const matching = generators.filter(({ powerSource }) => powerSource.fluidId === heater.powerSource.outputFluidId
      && powerSource.maximumTemperature <= heater.powerSource.targetTemperature + powerEpsilon)
      .sort((a, b) => b.powerSource.maximumTemperature - a.powerSource.maximumTemperature);
    if (matching[0]) return { heater, generator: matching[0] };
  }
  throw new PowerRequestError('POWER_GENERATOR_UNSUITABLE',
    `No generator runs at full power on the fluid of ${heaters.map(({ id }) => id).join(', ')}`);
}

/** The shore pump that gives the heater's cold fluid, or the requested one. */
export function selectShorePump(catalog: IGameDataCatalog, pumpId?: string): ShorePump {
  const [pump] = pick(catalog, (entity): entity is ShorePump => !!entity.offshorePump && (entity.fluidCapacity ?? 0) > 0
    && (entity.fluidBoxes ?? []).some(({ role }) => role === 'output'), pumpId, 'POWER_PUMP_UNSUITABLE', 'a shore pump');
  return pump!;
}

export function steamRates(catalog: IGameDataCatalog, heater: SteamHeater, generator: SteamGenerator, pump: ShorePump, fuelItemId: string): SteamRates {
  const fuelMJ = catalog.getFuelValueMJ?.(fuelItemId) ?? 0;
  if (!(fuelMJ > 0)) throw new PowerRequestError('POWER_FUEL_UNSUITABLE', `${fuelItemId} has no fuel value in the catalog`);
  if (!acceptsFuel(heater, fuelItemId, catalog)) throw new PowerRequestError('POWER_FUEL_UNSUITABLE', `${heater.id} does not burn ${fuelItemId}`);
  const heaterOutputPerSecond = heater.powerSource.outputFluidPerSecond;
  const heaterInputPerSecond = heaterOutputPerSecond * waterPerSteamUnit;
  const generatorFluidPerSecond = generator.powerSource.fluidPerSecond;
  const pumpPerSecond = pump.fluidCapacity!;
  const generatorsPerHeater = Math.floor(heaterOutputPerSecond / generatorFluidPerSecond + powerEpsilon);
  const heatersPerPump = Math.floor(pumpPerSecond / heaterInputPerSecond + powerEpsilon);
  if (generatorsPerHeater < 1) throw new PowerRequestError('POWER_GENERATOR_UNSUITABLE', `${heater.id} cannot keep one ${generator.id} at full output`);
  if (heatersPerPump < 1) throw new PowerRequestError('POWER_PUMP_UNSUITABLE', `${pump.id} cannot keep one ${heater.id} going`);
  return {
    heaterOutputPerSecond, heaterInputPerSecond, generatorFluidPerSecond,
    generatorMW: generator.powerSource.maxOutputKW / 1000, generatorsPerHeater, pumpPerSecond, heatersPerPump, fuelMJ,
    fuelPerHeater: heater.powerSource.consumptionKW / 1000 / fuelMJ
  };
}

/**
 * The slowest electric arm of reach one that carries a heater's fuel from a belt. The catalog has no reach yet, so the
 * engine's reach table stands in for it.
 */
export function selectFuelInserter(catalog: IGameDataCatalog, fuelPerSecond: number, inserterId?: string): EntityPrototype {
  const fits = (entity: EntityPrototype): entity is EntityPrototype => isInserter(entity) && entity.energySourceType === 'electric'
    && inserterReach(entity.id) === 1 && (entity.beltItemsPerSecond ?? 0) + powerEpsilon >= fuelPerSecond;
  const found = pick(catalog, fits, inserterId, 'POWER_INSERTER_UNSUITABLE', `an electric arm that moves ${fuelPerSecond.toFixed(3)} fuel/s from a belt`);
  return [...found].sort((a, b) => a.beltItemsPerSecond! - b.beltItemsPerSecond! || (a.id < b.id ? -1 : 1))[0]!;
}

/** Electric poles of one tile in dataset order, or only the requested one. */
export function steamPoleCandidates(catalog: IGameDataCatalog, poleId?: string): EntityPrototype[] {
  return pick(catalog, (entity): entity is EntityPrototype => entity.category === 'power-pole' && entity.baseWidth === 1
    && entity.baseHeight === 1 && (entity.powerSupplyRadius ?? 0) > 0 && (entity.wireReach ?? 0) > 0,
  poleId, 'POWER_POLE_UNSUITABLE', 'a one-tile electric pole');
}

/** Fluid connections after rotation. The catalog lists them in the 'N' orientation. */
export function rotatedBoxes(entity: EntityPrototype, dir: CardinalDir): FluidBoxOffset[] {
  return (entity.fluidBoxes ?? []).map((box) => getRotatedFluidBox(entity, box, dir));
}

/** The water tile of a shore pump relative to its top-left tile after rotation. */
export function rotatedWaterTile(pump: ShorePump, dir: CardinalDir): { dx: number; dy: number } {
  const { dx, dy } = getRotatedFluidBox(pump, { ...pump.offshorePump.waterTile, side: 'N', role: 'input' }, dir);
  return { dx, dy };
}

/** Whether an entity prototype is a passive 4-way fluid conduit (layout role). */
export function isFluidPipe(entity: EntityPrototype): boolean {
  return isPipe(entity);
}

/** First passive 4-way fluid conduit in dataset order. */
export function selectFluidPipe(catalog: IGameDataCatalog): EntityPrototype | undefined {
  return (catalog.listEntities?.() ?? []).find(isFluidPipe);
}
