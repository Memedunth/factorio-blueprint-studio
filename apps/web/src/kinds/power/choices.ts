import { discoverNuclearFuel, isAccumulatorProfile, isFluidGenerator, isHeatConductor, isHeatExchanger, isNuclearReactor } from '@fbs/engine';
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
  const electric = (entity: EntityPrototype) => entity.energySourceType === 'electric';
  const poles = ids(all.filter(({ category, powerSupplyRadius }) => category === 'power-pole' && (powerSupplyRadius ?? 0) > 0));
  const reactors = all.filter(isNuclearReactor);
  const nuclearFuels = reactors.flatMap((reactor) => {
    const fuel = discoverNuclearFuel(catalog, reactor);
    return fuel ? [fuel] : [];
  });
  const inserters = ids(all.filter((entity) => entity.category === 'inserter' && electric(entity)));
  const pumps = ids(all.filter(({ offshorePump }) => !!offshorePump));
  /** Boiler and heating tower fuel without what spoils: on a belt it turns into spoilage, and eggs into enemies. */
  const chemical = items.filter((id) => (catalog.getFuelValueMJ?.(id) ?? 0) > 0
    && (catalog.getFuelCategories?.(id) ?? []).includes('chemical') && !catalog.getSpoilage?.(id));
  switch (plant) {
    case 'steam': {
      return {
        fuelItemId: chemical,
        heaterId: ids(all.filter(({ powerSource, energySourceType }) => powerSource?.kind === 'fluid-heater' && energySourceType === 'burner')),
        generatorId: ids(all.filter(isFluidGenerator)),
        pumpId: pumps, inserterId: inserters, poleId: poles
      };
    }
    case 'solar':
      return {
        panelId: ids(all.filter(({ category }) => category === 'solar-panel')),
        accumulatorId: ids(all.filter(({ powerSource }) => isAccumulatorProfile(powerSource))),
        poleId: poles
      };
    case 'nuclear':
      return {
        fuelItemId: [...new Set(nuclearFuels.map(({ fuelItemId }) => fuelItemId))],
        spentFuelItemId: [...new Set(nuclearFuels.flatMap(({ spentFuelItemId }) => spentFuelItemId ? [spentFuelItemId] : []))],
        reactorId: ids(reactors), heatPipeId: ids(all.filter(isHeatConductor)), exchangerId: ids(all.filter(isHeatExchanger)),
        turbineId: ids(all.filter(isFluidGenerator)), pumpId: pumps, inserterId: inserters, poleId: poles
      };
    case 'fusion':
      return { inserterId: inserters, poleId: poles };
    case 'tower':
      return {
        fuelItemId: chemical,
        exchangerId: ids(all.filter(isHeatExchanger)), turbineId: ids(all.filter(isFluidGenerator)), pumpId: pumps, inserterId: inserters, poleId: poles
      };
    case 'lightning':
      return {
        attractorId: ids(all.filter(({ category }) => category === 'lightning-attractor')),
        accumulatorId: ids(all.filter(({ powerSource }) => isAccumulatorProfile(powerSource))),
        poleId: ids(all.filter(({ category, baseWidth }) => category === 'power-pole' && baseWidth === 2))
      };
    case 'acid':
      return {
        machineId: catalog.getMachinesForRecipe(catalog.getRecipe('acid-neutralisation')).map(({ id }) => id),
        generatorId: ids(all.filter(isFluidGenerator)), inserterId: inserters, poleId: poles
      };
  }
}
