import type { CardinalDir } from '@fbs/ir';
import type { CatalogDataset, DatasetEntity, DatasetFluidBox, DatasetLightning } from './dataset.js';

/**
 * Space Age power numbers that `IGameDataCatalog` does not carry yet: deposit drain of the big drill, the fusion pair and
 * lightning. The engine takes them as a narrow parameter object that the caller (test, stand, site) builds from the
 * dataset. Everything comes from `generated/space-age.json`, with no IDs in the logic.
 */

/** Share of the mined resource a deposit loses under a drill: `resource_drain_rate_percent / 100`, 1 without the field. */
export function drillResourceDrainShare(dataset: CatalogDataset, drillId: string): number {
  const drill = dataset.entities.find(({ id }) => id === drillId);
  if (!drill?.mining) throw new Error(`Dataset has no mining drill ${drillId}`);
  return (drill.mining.resourceDrainPercent ?? 100) / 100;
}

/** Fluid connection at direction N from the top-left tile, with its category if set (`connection_category`). */
export interface FusionConnectionData {
  dx: number;
  dy: number;
  side: CardinalDir;
  flow: 'input' | 'output' | 'input-output';
  categories?: readonly string[];
}

export interface FusionReactorData {
  entityId: string;
  /** `power_input`, kW. */
  powerInputKW: number;
  /** `max_fluid_usage × 60`: coolant in and plasma out per second. */
  coolantPerSecond: number;
  /** `neighbour_bonus`: share of output for each working neighbour. */
  neighbourBonus: number;
  /** Fuel categories of the second source (`burner.fuel_categories`) and its efficiency. */
  fuelCategories: readonly string[];
  burnerEffectivity: number;
  coolantFluidId: string;
  plasmaFluidId: string;
  /** Plasma temperature without neighbours: `target_temperature` or the default temperature of the fluid. */
  plasmaTemperature: number;
  coolantConnections: readonly FusionConnectionData[];
  plasmaConnections: readonly FusionConnectionData[];
  /** Neighbour points (`neighbour_connectable`): reactors are neighbours when their points face each other. */
  neighbourConnections: ReadonlyArray<{ dx: number; dy: number; side: CardinalDir }>;
  twoDirectionOnly: boolean;
}

export interface FusionGeneratorData {
  entityId: string;
  /** `max_fluid_usage × 60`. */
  plasmaPerSecond: number;
  /** `energy_source.output_flow_limit`, kW. */
  maxOutputKW: number;
  effectivity: number;
  hotCoolantFluidId: string;
  /** Plasma input and pass-through outputs to other generators. */
  plasmaConnections: readonly FusionConnectionData[];
  /** Hot coolant output. */
  coolantConnections: readonly FusionConnectionData[];
}

export interface FusionPlantData {
  reactor: FusionReactorData;
  generator: FusionGeneratorData;
  /** Plasma `heat_capacity`, kJ per unit per 1 °C. */
  plasmaHeatCapacityKJ: number;
}

function connections(box: DatasetFluidBox | undefined): FusionConnectionData[] {
  return (box?.connections ?? []).map(({ dx, dy, side, flow, categories }) => ({
    dx, dy, side, flow, ...(categories && { categories: [...categories] })
  }));
}

const boxOf = (entity: DatasetEntity, fluidId: string) => entity.fluidBoxes?.find(({ filter }) => filter === fluidId);
const ticksPerSecond = 60;

/**
 * The first fusion reactor of the dataset and a generator that consumes its plasma. `undefined` - the dataset has no such
 * pair (base game). `tests/invariants/fusion-plant.test.ts` checks the numbers against the dump.
 */
export function fusionPlantData(dataset: CatalogDataset): FusionPlantData | undefined {
  const reactorEntity = dataset.entities.find(({ fusionReactor }) => fusionReactor);
  const reactor = reactorEntity?.fusionReactor;
  if (!reactorEntity || !reactor) return undefined;
  const generatorEntity = dataset.entities.find(({ fusionGenerator }) => fusionGenerator?.inputFluid === reactor.outputFluid);
  const generator = generatorEntity?.fusionGenerator;
  const outputLimit = generatorEntity?.energy?.outputFlowLimitKW;
  const plasma = dataset.fluids.find(({ id }) => id === reactor.outputFluid);
  const temperature = reactor.targetTemperature ?? plasma?.defaultTemperature;
  if (!generatorEntity || !generator || outputLimit === undefined || plasma?.heatCapacityKJ === undefined || temperature === undefined) {
    return undefined;
  }
  return {
    reactor: {
      entityId: reactorEntity.id, powerInputKW: reactor.powerInputKW, coolantPerSecond: reactor.maxFluidPerTick * ticksPerSecond,
      neighbourBonus: reactor.neighbourBonus, fuelCategories: [...reactor.burner.fuelCategories],
      burnerEffectivity: reactor.burner.effectivity, coolantFluidId: reactor.inputFluid, plasmaFluidId: reactor.outputFluid,
      plasmaTemperature: temperature,
      coolantConnections: connections(boxOf(reactorEntity, reactor.inputFluid)),
      plasmaConnections: connections(boxOf(reactorEntity, reactor.outputFluid)),
      neighbourConnections: reactor.neighbourConnections.map(({ dx, dy, side }) => ({ dx, dy, side })),
      twoDirectionOnly: reactor.twoDirectionOnly === true
    },
    generator: {
      entityId: generatorEntity.id, plasmaPerSecond: generator.maxFluidPerTick * ticksPerSecond, maxOutputKW: outputLimit,
      effectivity: generator.effectivity, hotCoolantFluidId: generator.outputFluid,
      plasmaConnections: connections(boxOf(generatorEntity, generator.inputFluid)),
      coolantConnections: connections(boxOf(generatorEntity, generator.outputFluid))
    },
    plasmaHeatCapacityKJ: plasma.heatCapacityKJ
  };
}

/** Lightning of the surface (the planet's `lightning_properties`); `undefined` - there is no lightning. */
export function surfaceLightning(dataset: CatalogDataset, surfaceId: string): DatasetLightning | undefined {
  return dataset.planets.find(({ id }) => id === surfaceId)?.lightning;
}

/** A recipe that makes hot fluid for generators (Vulcanus: steam from sulfuric acid), and its temperature. */
export interface HotFluidRecipeData {
  recipeId: string;
  fluidId: string;
  /** `temperature` of the recipe result, °C; the catalog does not carry it. */
  temperature: number;
}

/**
 * Recipes of the dataset whose only result is a fluid with its own temperature that a generator runs on
 * (`generator.fluid`, not colder than its maximum temperature): a generator on it gives full power.
 */
export function hotFluidRecipes(dataset: CatalogDataset): HotFluidRecipeData[] {
  const generators = dataset.entities.flatMap(({ generator }) => (generator?.fluid ? [generator] : []));
  return dataset.recipes.flatMap(({ id, results }) => {
    const [result] = results;
    if (results.length !== 1 || !result?.fluid || result.temperature === undefined) return [];
    const { temperature } = result;
    return generators.some(({ fluid, maximumTemperature }) => fluid === result.id && maximumTemperature <= temperature)
      ? [{ recipeId: id, fluidId: result.id, temperature }] : [];
  });
}

/** Numbers of a lightning power station of a surface: strikes and attractors, farthest reach first; the catalog lacks them. */
export interface LightningPlantData {
  surfaceId: string;
  strikesPerChunkPerTick: number;
  multiplierAtDay: number;
  multiplierAtNight: number;
  strikeMJ: number;
  attractors: Array<{
    entityId: string;
    /** Radius from which an attractor takes strikes: the planet's `search_radius` + `range_elongation`. */
    rangeTiles: number;
    /** Energy of one strike in the buffer. */
    capturedMJ: number;
    bufferMJ: number;
    drainMJPerTick: number;
  }>;
}

/**
 * The attractor `drain` in the prototype is "2.5MJ" without "W", that is energy per tick: in game the buffer loses exactly
 * 2.5 MJ every tick (stand run `kinds-lightning`, Factorio 2.1.28), although the dataset writes the number to `drainKW`.
 */
export function lightningPlantData(dataset: CatalogDataset, surfaceId: string): LightningPlantData | undefined {
  const lightning = surfaceLightning(dataset, surfaceId);
  if (!lightning?.types.length) return undefined;
  const strikeMJ = lightning.types.reduce((sum, { energyMJ }) => sum + energyMJ, 0) / lightning.types.length;
  const attractors = dataset.entities.flatMap(({ id, energy, lightningAttractor }) => (
    !lightningAttractor?.efficiency || energy?.type !== 'electric' || !energy.bufferMJ ? [] : [{
      entityId: id, rangeTiles: lightning.searchRadius + lightningAttractor.rangeElongation,
      capturedMJ: strikeMJ * lightningAttractor.efficiency, bufferMJ: energy.bufferMJ, drainMJPerTick: (energy.drainKW ?? 0) / 1000
    }])).sort((a, b) => b.rangeTiles - a.rangeTiles || (a.entityId < b.entityId ? -1 : 1));
  return attractors.length ? {
    surfaceId, strikesPerChunkPerTick: lightning.lightningsPerChunkPerTick, multiplierAtDay: lightning.multiplierAtDay,
    multiplierAtNight: lightning.multiplierAtNight, strikeMJ, attractors
  } : undefined;
}
