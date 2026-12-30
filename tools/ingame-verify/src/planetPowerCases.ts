import { fusionPlantData, hotFluidRecipes, lightningPlantData, loadSpaceAgeDataset } from '@fbs/data';
import {
  buildFusionPlant, createFusionValidation, buildHeatingTowerPlant, buildLightningPlant, buildMiningField, buildRecipeSteamPlant, buildSolarPlant, buildWellField, createLightningValidation,
  createMiningValidation, createNuclearValidation, createPowerPlantValidation, createRecipeSteamValidation
} from '@fbs/engine';
import type { Well, WiredBlueprint } from '@fbs/engine';
import type { ResourcePrototype, ValidationIssue } from '@fbs/ir';
import { spaceAgeCatalog } from './spaceAgeMeasure.js';

/** Scenarios of `planetPower.ts` without running games: site tests check the forms' output against them byte for byte. */

export interface PlanetPowerCase {
  id: string;
  planet: string;
  plannedMW: number;
  blueprint: WiredBlueprint;
  issues: ValidationIssue[];
  warmupTicks: number;
  measureTicks: number;
  /** Fluid tile behind the pumps. */
  shoreTile?: string;
  bootstrapMW?: number;
  loadTick?: number;
  bootstrapFuel?: string;
  bootstrapCount?: number;
  /** Fluid poured once into every such building. */
  pour?: { entity: string; fluid: string; amount: number };
  /** The planet's lightning stays: without this the stand turns it off. */
  lightning?: boolean;
  /** Mining: the deposit under the drills and the planned output per second. */
  resource?: { name: string; amount: number };
  outputs?: Record<string, number>;
  /** Share of accumulator charge at the start. */
  charge?: number;
}

/** Wells in an even grid, as the site form places them (`apps/web/src/kinds/mining/engine.ts`, `wellGrid`). */
function wellGrid({ width, height }: ResourcePrototype, count: number): Well[] {
  const columns = Math.ceil(Math.sqrt(count));
  return Array.from({ length: count }, (_, index) => ({ tx: (index % columns) * (width + 4), ty: Math.floor(index / columns) * (height + 4) }));
}

export async function planetPowerCases(): Promise<Array<() => PlanetPowerCase>> {
  const catalog = await spaceAgeCatalog();
  const dataset = await loadSpaceAgeDataset();
  const [acid] = hotFluidRecipes(dataset);
  const solar = (surfaceId: string, powerMW: number) => (): PlanetPowerCase => {
    const plant = buildSolarPlant({ powerMW, surfaceId }, catalog);
    const day = Math.round(plant.dayCycle.dayLengthSec * 60);
    return {
      id: `power-solar-${surfaceId}-${powerMW}`, planet: surfaceId, plannedMW: powerMW, blueprint: plant.blueprint, warmupTicks: day, measureTicks: day,
      issues: createPowerPlantValidation({ plannedMW: powerMW, dayCycle: plant.dayCycle }).run(plant.blueprint, catalog)
    };
  };
  const steam = (powerMW: number) => (): PlanetPowerCase => {
    const plant = buildRecipeSteamPlant({ powerMW, recipe: acid!, beltTier: 'yellow', surfaceId: 'vulcanus' }, catalog);
    return {
      id: `power-acid-${powerMW}`, planet: 'vulcanus', plannedMW: powerMW, blueprint: plant.blueprint, warmupTicks: 7_200, measureTicks: 36_000,
      bootstrapMW: plant.ownUseMW + 1, loadTick: 1_800,
      issues: createRecipeSteamValidation({ recipe: acid!, plannedMW: powerMW }).run(plant.blueprint, catalog)
    };
  };
  const bolts = lightningPlantData(dataset, 'fulgora')!;
  const lightning = (powerMW: number, days: number, attractorId?: string) => (): PlanetPowerCase => {
    const plant = buildLightningPlant({ powerMW, data: bolts, ...(attractorId && { attractorId }) }, catalog);
    const day = Math.round(plant.dayCycle.dayLengthSec * 60);
    return {
      id: `power-lightning-${attractorId ? `${attractorId}-` : ''}${powerMW}`, planet: 'fulgora', plannedMW: powerMW, blueprint: plant.blueprint, lightning: true,
      warmupTicks: day, measureTicks: days * day, issues: createLightningValidation({ data: bolts, plannedMW: powerMW }).run(plant.blueprint, catalog)
    };
  };
  const towers = (powerMW: number, surfaceId = 'gleba') => (): PlanetPowerCase => {
    const plant = buildHeatingTowerPlant({ powerMW, surfaceId, fuelItemId: 'rocket-fuel', beltTier: 'yellow' }, catalog);
    return {
      id: `power-tower-${surfaceId}-${powerMW}`, planet: surfaceId, plannedMW: powerMW, blueprint: plant.blueprint, warmupTicks: 36_000, measureTicks: 36_000,
      shoreTile: 'water', bootstrapMW: 1, bootstrapFuel: 'rocket-fuel', bootstrapCount: 5, loadTick: 28_800,
      issues: createNuclearValidation({ plannedMW: powerMW, fuelItemId: 'rocket-fuel', noSpentFuel: true }).run(plant.blueprint, catalog)
    };
  };
  const wells = (surfaceId: string, resourceId: string, count: number) => (): PlanetPowerCase => {
    const resource = catalog.getResource!(resourceId)!;
    const field = buildWellField({ resourceId, surfaceId, wells: wellGrid(resource, count), heatingFuelItemId: 'rocket-fuel' }, catalog);
    return {
      id: `wells-${surfaceId}-${resourceId}-${count}`, planet: surfaceId, plannedMW: 0, blueprint: field.blueprint, warmupTicks: 72_000, measureTicks: 36_000,
      resource: { name: resourceId, amount: resource.infinite?.normal ?? 10_000_000 }, outputs: { [resource.results[0]!.itemId]: field.ratePerSecond },
      ...(field.heatingFuel && { bootstrapFuel: 'rocket-fuel', bootstrapCount: 10 }),
      issues: createMiningValidation({ resourceId, surfaceId, productivityBonus: 0, yields: field.yields }).run(field.blueprint, catalog)
    };
  };
  const ore = (surfaceId: string, resourceId: string, ratePerSecond: number, drillId?: string) => (): PlanetPowerCase => {
    const field = buildMiningField({ resourceId, surfaceId, ratePerSecond, beltTier: 'red', ...(drillId && { drillId }) }, catalog);
    return {
      id: `mine-${surfaceId}-${resourceId}-${ratePerSecond}`, planet: surfaceId, plannedMW: 0, blueprint: field.blueprint, warmupTicks: 18_000, measureTicks: 36_000,
      resource: { name: resourceId, amount: 1_000_000 }, outputs: { [catalog.getResource!(resourceId)!.results[0]!.itemId]: ratePerSecond },
      issues: createMiningValidation({ resourceId, surfaceId, productivityBonus: 0 }).run(field.blueprint, catalog)
    };
  };
  const fusionData = fusionPlantData(dataset)!;
  const fusion = (powerMW: number, surfaceId = 'aquilo') => (): PlanetPowerCase => {
    const plant = buildFusionPlant({ powerMW, surfaceId, data: fusionData, heatingFuelItemId: 'rocket-fuel' }, catalog);
    return {
      id: `power-fusion-${surfaceId}-${powerMW}`, planet: surfaceId, plannedMW: powerMW, blueprint: plant.blueprint, warmupTicks: 54_000, measureTicks: 36_000,
      bootstrapMW: plant.plan.selfMW + 1, loadTick: 45_000, bootstrapFuel: 'rocket-fuel', bootstrapCount: 10,
      pour: { entity: plant.reactorId, fluid: plant.coolantFluidId, amount: 1000 },
      issues: createFusionValidation({ data: fusionData, plannedMW: powerMW, surfaceId }).run(plant.blueprint, catalog)
    };
  };
  return [
    fusion(85), fusion(200),
    towers(5), towers(39), towers(100), wells('aquilo', 'crude-oil', 3), wells('aquilo', 'fluorine-vent', 12), wells('aquilo', 'lithium-brine', 6),
    wells('vulcanus', 'sulfuric-acid-geyser', 6), ore('fulgora', 'scrap', 15), ore('vulcanus', 'calcite', 15), ore('vulcanus', 'coal', 15), ore('gleba', 'stone', 15),
    lightning(2, 30), lightning(10, 30), lightning(50, 30),
    lightning(2, 30, 'lightning-rod'), lightning(11, 30, 'lightning-rod'), lightning(20, 30, 'lightning-rod'), solar('vulcanus', 5), solar('gleba', 5), solar('fulgora', 5), solar('aquilo', 0.5), solar('nauvis', 5), steam(5), steam(40), steam(400)];
}
