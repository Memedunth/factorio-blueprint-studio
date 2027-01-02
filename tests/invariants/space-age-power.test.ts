import { fusionPlantData, hotFluidRecipes, lightningPlantData, loadSpaceAgeCatalog, loadSpaceAgeDataset } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildFusionPlant, buildHeatingTowerPlant, buildLightningPlant, buildNuclearPlant, buildRecipeSteamPlant, buildSolarPlant,
  buildSteamPlant, buildWellField, createFusionValidation, createLightningValidation, createMiningValidation, createNuclearValidation, createPowerPlantValidation,
  createRecipeSteamValidation, renderGridToAscii
} from '@fbs/engine';
import type { HotFluidRecipe, LightningPlantData, WiredBlueprint } from '@fbs/engine';
import type { ValidationIssue } from '@fbs/ir';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Power and wells of the planets. The numbers held here were measured in the game on the planets' own surfaces
 * (`tools/ingame-verify/src/planetPower.ts`, Factorio 2.1.28).
 */
let catalog: DatasetCatalog;
let bolts: LightningPlantData;
let steam: HotFluidRecipe;

beforeAll(async () => {
  catalog = await loadSpaceAgeCatalog();
  const dataset = await loadSpaceAgeDataset();
  bolts = lightningPlantData(dataset, 'fulgora')!;
  steam = hotFluidRecipes(dataset)[0]!;
});

const errors = (issues: readonly ValidationIssue[]) => issues.filter(({ severity }) => severity === 'error');

/** Entities, places, recipes and ports survive the codec. */
function roundTrip(blueprint: WiredBlueprint) {
  const codec = new BlueprintCodec();
  const back = codec.fromDto(codec.decode(codec.encode(blueprint, catalog)), catalog, blueprint.id);
  const keys = (entities: WiredBlueprint['entities']) => entities.map(({ prototypeId, tx, ty, dir, recipeId }) => {
    const { rotatable } = catalog.getEntity(prototypeId);
    return [prototypeId, tx, ty, rotatable === false ? '' : dir, recipeId ?? ''].join();
  }).sort();
  const left = Math.min(...back.entities.map(({ tx }) => tx)) - Math.min(...blueprint.entities.map(({ tx }) => tx));
  const top = Math.min(...back.entities.map(({ ty }) => ty)) - Math.min(...blueprint.entities.map(({ ty }) => ty));
  expect(keys(back.entities.map((entity) => ({ ...entity, tx: entity.tx - left, ty: entity.ty - top })))).toEqual(keys(blueprint.entities));
}

describe('solar plants take the day and the sun of their planet', () => {
  it.each([
    ['nauvis', 120, 101], ['vulcanus', 30, 22], ['gleba', 239, 144], ['fulgora', 596, 44]
  ])('5 MW on %s: %i panels, %i accumulators', (surfaceId, panels, accumulators) => {
    const plant = buildSolarPlant({ powerMW: 5, surfaceId }, catalog);
    expect([plant.panelCount, plant.accumulatorCount]).toEqual([panels, accumulators]);
    expect(errors(createPowerPlantValidation({ plannedMW: 5, dayCycle: plant.dayCycle }).run(plant.blueprint, catalog))).toEqual([]);
  });

  it('a plant sized for Nauvis fails the check of Fulgora', () => {
    const plant = buildSolarPlant({ powerMW: 5 }, catalog);
    const { dayCycle } = buildSolarPlant({ powerMW: 0.1, surfaceId: 'fulgora' }, catalog);
    expect(errors(createPowerPlantValidation({ plannedMW: 5, dayCycle }).run(plant.blueprint, catalog))).not.toEqual([]);
  });

  it('without a surface the plant is the one of the base game', () => {
    const plain = buildSolarPlant({ powerMW: 5 }, catalog);
    const nauvis = buildSolarPlant({ powerMW: 5, surfaceId: 'nauvis' }, catalog);
    expect(nauvis.blueprint.entities).toEqual(plain.blueprint.entities);
  });

  it('an orbit has no day to size for', () => {
    expect(() => buildSolarPlant({ powerMW: 1, surfaceId: 'space-platform' }, catalog)).toThrow(/no day-night cycle/);
  });
});

describe('plants that cannot work on a surface are refused', () => {
  it.each(['vulcanus', 'fulgora', 'aquilo'])('no water on %s', (surfaceId) => {
    const message = /takes water from shore pumps/;
    expect(() => buildSteamPlant({ powerMW: 5, beltTier: 'yellow', surfaceId }, catalog)).toThrow(message);
    expect(() => buildNuclearPlant({ powerMW: 40, beltTier: 'yellow', surfaceId }, catalog)).toThrow(message);
    expect(() => buildHeatingTowerPlant({ powerMW: 5, beltTier: 'yellow', fuelItemId: 'rocket-fuel', surfaceId }, catalog)).toThrow(message);
  });

  it('fusion on Aquilo stands with its own heating tower, elsewhere it is the plain plant', async () => {
    const data = fusionPlantData(await loadSpaceAgeDataset())!;
    const build = (powerMW: number, surfaceId?: string) =>
      buildFusionPlant({ powerMW, data, heatingFuelItemId: 'rocket-fuel', ...(surfaceId && { surfaceId }) }, catalog);
    const check = (blueprint: WiredBlueprint, plannedMW: number) =>
      errors(createFusionValidation({ data, plannedMW, surfaceId: 'aquilo' }).run(blueprint, catalog)).map(({ code }) => code);
    for (const powerMW of [50, 85, 150, 200, 250]) {
      const plant = build(powerMW, 'aquilo');
      expect(check(plant.blueprint, powerMW)).toEqual([]);
      expect(plant.heatingFuel).toEqual({ itemId: 'rocket-fuel', ratePerSecond: 0.16 });
      roundTrip(plant.blueprint);
    }
    expect(check(build(85).blueprint, 85)).toContain('HEATING_COVERAGE');
    expect(build(85, 'gleba').blueprint).toEqual(build(85).blueprint);
    expect(() => build(1000, 'aquilo')).toThrow(/several smaller plants/);
    // The heat pipes cross the coolant loop over an underground pair: without one end the hot coolant has no way back.
    const { blueprint } = build(85, 'aquilo');
    const tunnel = blueprint.entities.find(({ prototypeId }) => prototypeId === 'pipe-to-ground')!;
    expect(check({ ...blueprint, entities: blueprint.entities.filter(({ id }) => id !== tunnel.id) }, 85)).toContain('FUSION_COOLANT_BLOCKED');
  });

  it('a boiler takes no fuel of another category', () => {
    const build = (fuelItemId: string) => () => buildSteamPlant({ powerMW: 5, beltTier: 'yellow', fuelItemId, surfaceId: 'gleba' }, catalog);
    for (const fuel of ['nutrients', 'bioflux', 'fusion-power-cell']) expect(build(fuel)).toThrow(/does not burn/);
    expect(build('jellynut-seed')).not.toThrow();
  });

  it('steam from acid is a recipe of Vulcanus only', () => {
    expect(() => buildRecipeSteamPlant({ powerMW: 5, recipe: steam, beltTier: 'yellow', surfaceId: 'nauvis' }, catalog)).toThrow(/does not allow the recipe/);
  });
});

describe('steam from acid and calcite', () => {
  it.each([[5, 1, 1], [40, 1, 7], [194, 2, 34], [400, 3, 69]])('%i MW: %i machines, %i turbines', (powerMW, machines, turbines) => {
    const plant = buildRecipeSteamPlant({ powerMW, recipe: steam, beltTier: 'yellow', surfaceId: 'vulcanus' }, catalog);
    expect([plant.machineCount, plant.generatorCount]).toEqual([machines, turbines]);
    expect(createRecipeSteamValidation({ recipe: steam, plannedMW: powerMW }).run(plant.blueprint, catalog)).toEqual([]);
    roundTrip(plant.blueprint);
  });

  it('lays one machine between its ports and the pipe of the turbines', () => {
    const { blueprint } = buildRecipeSteamPlant({ powerMW: 5, recipe: steam, beltTier: 'yellow', surfaceId: 'vulcanus' }, catalog);
    expect(renderGridToAscii(blueprint, catalog)).toBe(['......P', '....GGG', '>>>.GGG', '..iPGGG', '.CCCGGG', '.CCCGGG', 'oCCCoo.'].join('\n'));
  });

  it('the rule finds a cut steam pipe, a missing arm and too few turbines', () => {
    const { blueprint } = buildRecipeSteamPlant({ powerMW: 40, recipe: steam, beltTier: 'yellow', surfaceId: 'vulcanus' }, catalog);
    const without = (drop: (entity: WiredBlueprint['entities'][number]) => boolean, plannedMW = 40) =>
      errors(createRecipeSteamValidation({ recipe: steam, plannedMW }).run({ ...blueprint, entities: blueprint.entities.filter((entity) => !drop(entity)) }, catalog))
        .map(({ code }) => code);
    expect(without(({ prototypeId, tx }) => prototypeId === 'pipe' && tx === 8)).toEqual(expect.arrayContaining(['POWER_GENERATOR_DRY', 'POWER_OUTPUT_SHORTFALL']));
    expect(without(({ prototypeId }) => prototypeId === 'fast-inserter')).toContain('POWER_FUEL_MISSING');
    expect(without(() => false, 41)).toContain('POWER_OUTPUT_SHORTFALL');
  });
});

describe('heating towers', () => {
  it.each([[5, 1, 1], [39, 1, 4], [100, 3, 12], [1500, 38, 152]])('%i MW: %i towers, %i exchangers', (powerMW, towers, exchangers) => {
    const plant = buildHeatingTowerPlant({ powerMW, fuelItemId: 'rocket-fuel', beltTier: 'yellow', surfaceId: 'gleba' }, catalog);
    expect([plant.reactorCount, plant.exchangerCount]).toEqual([towers, exchangers]);
    expect(createNuclearValidation({ plannedMW: powerMW, fuelItemId: 'rocket-fuel', noSpentFuel: true }).run(plant.blueprint, catalog)).toEqual([]);
    roundTrip(plant.blueprint);
  });

  it.each([5, 30])('heating towers feed steam engines by volume too: %i MW', (powerMW) => {
    const plant = buildHeatingTowerPlant({ powerMW, fuelItemId: 'rocket-fuel', beltTier: 'yellow', surfaceId: 'gleba', turbineId: 'steam-engine' }, catalog);
    const options = { plannedMW: powerMW, fuelItemId: 'rocket-fuel', noSpentFuel: true };
    expect(createNuclearValidation(options).run(plant.blueprint, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(plant.capacityMW).toBeGreaterThanOrEqual(powerMW);
  });

  it('keeps water and steam apart', () => {
    const { blueprint } = buildHeatingTowerPlant({ powerMW: 39, fuelItemId: 'rocket-fuel', beltTier: 'yellow', surfaceId: 'gleba' }, catalog);
    expect(renderGridToAscii(blueprint, catalog)).toMatchInlineSnapshot(`
      "..........PGGGGGGGGGGGGGGGGGGGG...
      >>...ooooooGGGGGGGGGGGGGGGGGGGG...
      .i.PHHHHHH.GGGGGGGGGGGGGGGGGGGG...
      NNN.HHHHHHo.......P........P......
      NNN++++++.oooooooooooooooooooooooW
      NNN.HHHHHHo.......................
      ....HHHHHH.GGGGGGGGGGGGGGGGGGGG...
      .....ooooooGGGGGGGGGGGGGGGGGGGG...
      ...........GGGGGGGGGGGGGGGGGGGG..."
    `);
  });

  it('refuses a fuel the tower does not burn and one no arm can carry', () => {
    const build = (fuelItemId: string) => () => buildHeatingTowerPlant({ powerMW: 40, fuelItemId, beltTier: 'yellow', surfaceId: 'gleba' }, catalog);
    expect(build('uranium-fuel-cell')).toThrow(/does not burn/);
    expect(build('spoilage')).toThrow(/fuel\/s from a belt/);
  });
});

describe('lightning', () => {
  it('reads the range and the drain of the attractors', () => {
    expect(bolts.attractors.map(({ entityId, rangeTiles, capturedMJ, drainMJPerTick }) => [entityId, rangeTiles, capturedMJ, drainMJPerTick]))
      .toEqual([['lightning-collector', 35, 400, 2.5], ['lightning-rod', 25, 200, 2.5]]);
  });

  it.each([[2, 1], [10, 4], [50, 6]])('%i MW: %i collectors', (powerMW, collectors) => {
    const plant = buildLightningPlant({ powerMW, data: bolts }, catalog);
    expect(plant.attractorCount).toBe(collectors);
    expect(createLightningValidation({ data: bolts, plannedMW: powerMW }).run(plant.blueprint, catalog)).toEqual([]);
    expect(buildLightningPlant({ powerMW, data: bolts }, catalog)).toEqual(plant);
    roundTrip(plant.blueprint);
  });

  // The rule once refused the builder's own rod plants of 1, 2 and 11 MW: they counted different strikes for a one-tile rod.
  it.each(['lightning-collector', 'lightning-rod'])('%s: the rule takes every plant the builder makes', (attractorId) => {
    for (const powerMW of [1, 2, 11, 23.5]) {
      const plant = buildLightningPlant({ powerMW, data: bolts, attractorId }, catalog);
      expect([powerMW, createLightningValidation({ data: bolts, plannedMW: powerMW }).run(plant.blueprint, catalog)]).toEqual([powerMW, []]);
      roundTrip(plant.blueprint);
    }
  }, 180_000);

  it('the rule finds a plant without enough storage and one out of range', () => {
    const { blueprint } = buildLightningPlant({ powerMW: 10, data: bolts }, catalog);
    const check = (bp: WiredBlueprint) => errors(createLightningValidation({ data: bolts, plannedMW: 10 }).run(bp, catalog)).map(({ code }) => code);
    const stores = blueprint.entities.filter(({ prototypeId }) => prototypeId === 'accumulator');
    const half = new Set(stores.slice(stores.length / 2).map(({ id }) => id));
    expect(check({ ...blueprint, entities: blueprint.entities.filter(({ id }) => !half.has(id)) })).toContain('POWER_OUTPUT_SHORTFALL');
    const far = blueprint.entities.map((entity) => (entity.id === stores[0]!.id ? { ...entity, tx: 90 } : entity));
    expect(check({ ...blueprint, width: 92, entities: far })).toContain('POWER_LIGHTNING_EXPOSED');
  });
});

describe('wells on Aquilo', () => {
  const wells = (count: number, pitch = 7) => Array.from({ length: count }, (_, index) => ({ tx: index % 4 * pitch, ty: Math.floor(index / 4) * pitch }));

  it.each(['crude-oil', 'fluorine-vent', 'lithium-brine'])('%s fields are heated by their own tower', (resourceId) => {
    for (const count of [1, 2, 3, 6, 12]) {
      const field = buildWellField({ resourceId, wells: wells(count), surfaceId: 'aquilo', heatingFuelItemId: 'rocket-fuel' }, catalog);
      const options = { resourceId, productivityBonus: 0, yields: field.yields, surfaceId: 'aquilo' };
      expect(errors(createMiningValidation(options).run(field.blueprint, catalog))).toEqual([]);
      expect(field.heatingFuel).toEqual({ itemId: 'rocket-fuel', ratePerSecond: 0.16 });
      roundTrip(field.blueprint);
    }
  });

  it('a heat pipe outside the edge keeps the yields and the origin on their wells', () => {
    // Two vents of a generated Aquilo map.
    const vents = [{ tx: 0, ty: 15, yieldPercent: 66 }, { tx: 22, ty: 0, yieldPercent: 205 }];
    const field = buildWellField({ resourceId: 'fluorine-vent', wells: vents, surfaceId: 'aquilo', heatingFuelItemId: 'rocket-fuel' }, catalog);
    const pumps = field.blueprint.entities.filter(({ prototypeId }) => prototypeId === field.drillId);
    expect(pumps.map(({ tx, ty }) => [tx + field.origin.tx, ty + field.origin.ty, field.yields.get(`${tx},${ty}`)]).sort()).toEqual([[0, 15, 0.66], [22, 0, 2.05]]);
    expect(errors(createMiningValidation({ resourceId: 'fluorine-vent', yields: field.yields, surfaceId: 'aquilo' }).run(field.blueprint, catalog))).toEqual([]);
  });

  it('wells too close for heat pipes are refused, not left to freeze', () => {
    const build = (pitch: number) => () => buildWellField({ resourceId: 'crude-oil', wells: wells(9, pitch), surfaceId: 'aquilo', heatingFuelItemId: 'rocket-fuel' }, catalog);
    expect(build(6)).not.toThrow();
    expect(build(5)).toThrow(/three free tiles/);
  });

  it('a field without heat is an error there, and stays as it was elsewhere', () => {
    const plain = buildWellField({ resourceId: 'crude-oil', wells: wells(3) }, catalog);
    const codes = (surfaceId?: string) => errors(createMiningValidation({ resourceId: 'crude-oil', yields: plain.yields, ...(surfaceId && { surfaceId }) })
      .run(plain.blueprint, catalog)).map(({ code }) => code);
    expect(codes()).toEqual([]);
    expect(codes('aquilo')).toContain('HEATING_COVERAGE');
    expect(buildWellField({ resourceId: 'crude-oil', wells: wells(3), surfaceId: 'nauvis' }, catalog).blueprint).toEqual(plain.blueprint);
    expect(() => buildWellField({ resourceId: 'crude-oil', wells: wells(3), surfaceId: 'fulgora' }, catalog)).toThrow(/no crude-oil deposits/);
  });

  it('a finite deposit gives its full rate whatever yield is asked', () => {
    const field = buildWellField({ resourceId: 'lithium-brine', wells: [{ tx: 0, ty: 0, yieldPercent: 250 }], surfaceId: 'aquilo' }, catalog);
    expect(field.ratePerSecond).toBe(1);
  });
});
