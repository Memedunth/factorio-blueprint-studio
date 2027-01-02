import { chestArms, discoverNuclearFuel, isAccumulatorProfile, isFluidGenerator, isHeatConductor, isHeatExchanger, isNuclearReactor } from '@fbs/engine';
import type { EntityPrototype, IGameDataCatalog, SurfacePrototype } from '@fbs/ir';
import type { GameDataId } from '../../catalog/gameDataId';

export const powerPlants = ['steam', 'solar', 'nuclear', 'fusion', 'tower', 'lightning', 'acid'] as const;
export type PowerPlantType = typeof powerPlants[number];

/**
 * The data set without which the plant does not exist: fusion power is only in Space Age. Plants without an entry are built
 * with any set.
 */
export const plantGameData: Readonly<Partial<Record<PowerPlantType, GameDataId>>> = {
  fusion: 'space-age', tower: 'space-age', lightning: 'space-age', acid: 'space-age'
};

/** Plants that make sense on one surface only: lightning is on Fulgora, the acid steam recipe is allowed on Vulcanus. */
export const plantSurface: Readonly<Partial<Record<PowerPlantType, string>>> = { lightning: 'fulgora', acid: 'vulcanus' };

/** Plants on an offshore water pump. */
const usesWater = (plant: PowerPlantType) => plant === 'steam' || plant === 'nuclear' || plant === 'tower';

/** Surfaces where at least some plant can be placed: orbit has no day cycle, and there is neither water nor pressure. */
export const powerSurfaces = (surfaceIds: readonly string[]): string[] => surfaceIds.filter((id) => id !== 'space-platform');

/**
 * Plants the form offers with this data set and on this surface: without shore water there is no steam, nuclear or heating
 * tower plant. Without a surface (base game, old link), all plants of the set.
 */
export function plantsFor(game: GameDataId, surface?: SurfacePrototype, waterId = 'water'): PowerPlantType[] {
  return powerPlants.filter((plant) => (plantGameData[plant] ?? game) === game
    && (!surface || ((plantSurface[plant] ?? surface.id) === surface.id
      && (!usesWater(plant) || surface.pumpableFluidIds.includes(waterId)))));
}

/** Optional IDs accepted by each plant's request (`SteamPlantRequest`, `SolarPlantRequest`, `NuclearPlantRequest`). */
export const plantFields = {
  steam: ['fuelItemId', 'heaterId', 'generatorId', 'pumpId', 'inserterId', 'poleId'],
  solar: ['panelId', 'accumulatorId', 'poleId'],
  nuclear: ['fuelItemId', 'spentFuelItemId', 'reactorId', 'heatPipeId', 'exchangerId', 'turbineId', 'pumpId', 'inserterId', 'poleId'],
  // `FusionPlantRequest`: the engine takes reactor, generator and cooler from the data set's pair, there is no choice.
  fusion: ['inserterId', 'poleId'],
  tower: ['fuelItemId', 'exchangerId', 'turbineId', 'pumpId', 'inserterId', 'poleId'],
  lightning: ['attractorId', 'accumulatorId', 'poleId'],
  acid: ['machineId', 'generatorId', 'inserterId', 'poleId']
} as const satisfies Readonly<Record<PowerPlantType, readonly string[]>>;

export type PowerChoiceField = typeof plantFields[PowerPlantType][number];

/** Fuel or calcite belts: solar and lightning plants have none. */
export const usesBelt = (plant: PowerPlantType) => plant !== 'solar' && plant !== 'lightning';

const entities = (catalog: IGameDataCatalog) => catalog.listEntities?.() ?? [];
const ids = (list: readonly EntityPrototype[]) => list.map(({ id }) => id);

/**
 * Candidates for choice in advanced mode; no React or DOM. The criteria are the same as in the engine
 * (`packages/engine/src/power`): the engine checks the choice itself and answers `PowerRequestError` if the machine does
 * not fit. `items` are catalog items for the fuel list: `IGameDataCatalog` has no item list.
 */
export function powerChoices(catalog: IGameDataCatalog, plant: PowerPlantType, items: readonly string[]): Readonly<Partial<Record<PowerChoiceField, readonly string[]>>> {
  const all = entities(catalog);
  const poles = all.filter(({ category, powerSupplyRadius }) => category === 'power-pole' && (powerSupplyRadius ?? 0) > 0);
  /** Rows of machines leave one tile for a pole. */
  const narrowPoles = ids(poles.filter(({ baseWidth, baseHeight }) => baseWidth === 1 && baseHeight === 1));
  /** In the field of a lightning plant a pole takes a slot of 2×2, and its area and wires have to span three of them. */
  const fieldPoles = ids(poles.filter(({ baseWidth, baseHeight, powerSupplyRadius, wireReach }) => baseWidth === 2 && baseHeight === 2
    && Math.min(2 * (powerSupplyRadius ?? 0), wireReach ?? 0) >= 3 * 2));
  // A heating tower is a reactor too, but it has no fuel cell of its own.
  const reactors = all.filter(isNuclearReactor).flatMap((reactor) => {
    const fuel = discoverNuclearFuel(catalog, reactor);
    return fuel ? [{ reactor, fuel }] : [];
  });
  /** The fuel belt runs beside the machines: only arms of reach one take from it. */
  const near = new Set(ids(chestArms(catalog)));
  const arms = all.filter(({ id }) => near.has(id));
  const inserters = ids(arms);
  const heaters = all.filter(({ powerSource, energySourceType }) => powerSource?.kind === 'fluid-heater' && energySourceType === 'burner');
  /** Generators that give their full power on what one of these heaters makes. */
  const generatorsOn = (sources: readonly EntityPrototype[]) => ids(all.filter((entity) => isFluidGenerator(entity)
    && sources.some(({ powerSource }) => powerSource?.kind === 'fluid-heater' && powerSource.outputFluidId === entity.powerSource.fluidId
      && powerSource.targetTemperature >= entity.powerSource.maximumTemperature)));
  const pumps = ids(all.filter(({ offshorePump }) => !!offshorePump));
  /** Boiler and heating tower fuel without what spoils: on a belt it turns into spoilage, and eggs into enemies. */
  const chemical = items.filter((id) => (catalog.getFuelValueMJ?.(id) ?? 0) > 0
    && (catalog.getFuelCategories?.(id) ?? []).includes('chemical') && !catalog.getSpoilage?.(id));
  switch (plant) {
    case 'steam': {
      return {
        fuelItemId: chemical,
        heaterId: ids(heaters),
        generatorId: generatorsOn(heaters),
        pumpId: pumps, inserterId: inserters, poleId: narrowPoles
      };
    }
    case 'solar':
      return {
        panelId: ids(all.filter(({ category }) => category === 'solar-panel')),
        accumulatorId: ids(all.filter(({ powerSource }) => isAccumulatorProfile(powerSource))),
        poleId: ids(poles)
      };
    case 'nuclear':
      return {
        fuelItemId: [...new Set(reactors.map(({ fuel }) => fuel.fuelItemId))],
        spentFuelItemId: [...new Set(reactors.flatMap(({ fuel: { spentFuelItemId } }) => spentFuelItemId ? [spentFuelItemId] : []))],
        reactorId: reactors.map(({ reactor }) => reactor.id), heatPipeId: ids(all.filter(isHeatConductor)), exchangerId: ids(all.filter(isHeatExchanger)),
        turbineId: generatorsOn(all.filter(isHeatExchanger)), pumpId: pumps, inserterId: inserters, poleId: narrowPoles
      };
    case 'fusion':
      return { inserterId: inserters, poleId: narrowPoles };
    case 'tower':
      return {
        fuelItemId: chemical,
        exchangerId: ids(all.filter(isHeatExchanger)), turbineId: generatorsOn(all.filter(isHeatExchanger)), pumpId: pumps, inserterId: inserters, poleId: narrowPoles
      };
    case 'lightning':
      return {
        attractorId: ids(all.filter(({ category }) => category === 'lightning-attractor')),
        accumulatorId: ids(all.filter(({ powerSource }) => isAccumulatorProfile(powerSource))),
        poleId: fieldPoles
      };
    case 'acid': {
      const recipe = catalog.getRecipe('acid-neutralisation');
      const machines = catalog.getMachinesForRecipe(recipe);
      // One arm brings the solid ingredient of a whole machine: what is too slow for the slowest machine suits none.
      const solid = recipe.ingredients.find(({ isFluid }) => !isFluid)?.amount ?? 0;
      const least = solid * Math.min(...machines.map(({ craftingSpeed }) => craftingSpeed ?? 1)) / recipe.craftTimeSec;
      return {
        machineId: ids(machines), generatorId: ids(all.filter(isFluidGenerator)),
        inserterId: ids(arms.filter(({ beltItemsPerSecond }) => (beltItemsPerSecond ?? 0) >= least)), poleId: narrowPoles
      };
    }
  }
}
