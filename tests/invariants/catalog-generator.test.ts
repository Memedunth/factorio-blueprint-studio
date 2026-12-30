import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DatasetCatalog, loadSpaceAgeCatalog, loadSpaceAgeDataset, vanillaDataset, vanillaProfile } from '@fbs/data';
import { productionMachineId } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { buildDataset, formatDataset, parseEnergy } from '../../tools/catalog-gen/src/transform.js';

const root = path.resolve(__dirname, '../..');
const read = (file: string): unknown => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
/** Excerpt of a real Factorio 2.1.25 dump: `npm run catalog:gen -- --dump … --excerpt tests/fixtures/data-raw-excerpt.json`. */
const excerpt = buildDataset(read('tests/fixtures/data-raw-excerpt.json'), 'excerpt');
const entity = (id: string) => excerpt.entities.find((candidate) => candidate.id === id)!;
const recipe = (id: string) => excerpt.recipes.find((candidate) => candidate.id === id)!;
// Raw dumps are not in the repository; checks against them run only on the machine where they were taken.
const baseDump = 'tools/catalog-gen/dumps/base-2.1.25/data-raw-dump.json';
const spaceAgeDump = 'tools/catalog-gen/dumps/space-age-2.1.25/data-raw-dump.json';

describe('catalog generator on a real dump excerpt', () => {
  it('parses energy strings into the requested unit', () => {
    expect(parseEnergy('90kW', 3)).toBe(90);
    expect(parseEnergy('0.4kW', 3)).toBe(0.4);
    expect(parseEnergy('5kJ', 3)).toBe(5);
    expect(parseEnergy('4MJ', 6)).toBe(4);
    expect(parseEnergy('1.21GJ', 6)).toBe(1210);
    expect(parseEnergy('250W', 3)).toBe(0.25);
    expect(parseEnergy(undefined, 3)).toBeUndefined();
  });

  it('reads recipe categories, defaults, fluids and probabilities', () => {
    expect(recipe('iron-gear-wheel')).toEqual({
      id: 'iron-gear-wheel', categories: ['crafting'], time: 0.5, allowProductivity: true,
      ingredients: [{ id: 'iron-plate', amount: 2 }], results: [{ id: 'iron-gear-wheel', amount: 1 }]
    });
    expect(recipe('engine-unit').categories).toEqual(['advanced-crafting']);
    expect(recipe('processing-unit').ingredients).toContainEqual({ id: 'sulfuric-acid', amount: 5, fluid: true });
    expect(recipe('advanced-oil-processing').results.map(({ id, amount }) => [id, amount]))
      .toEqual([['heavy-oil', 25], ['light-oil', 45], ['petroleum-gas', 55]]);
    // shared_probability {min, max} gives an expected amount of max − min.
    expect(recipe('uranium-processing').results).toEqual([{ id: 'uranium-235', amount: 0.007 }, { id: 'uranium-238', amount: 0.993 }]);
    expect(recipe('kovarex-enrichment-process').results[0]).toEqual({ id: 'uranium-235', amount: 41, ignoredByProductivity: 40 });
    expect(recipe('water-barrel').subgroup).toBe('fill-barrel');
    // An empty Lua table arrives as `{}`, service recipes have no ingredients at all.
    expect(recipe('recipe-unknown')).toMatchObject({ ingredients: [], results: [], hidden: true });
    expect(recipe('parameter-0')).toMatchObject({ ingredients: [], results: [], parameter: true });
  });

  it('derives integer tile footprints from collision boxes', () => {
    const size = (id: string) => [entity(id).width, entity(id).height];
    expect(size('stone-furnace')).toEqual([2, 2]);
    expect(size('assembling-machine-2')).toEqual([3, 3]);
    expect(size('oil-refinery')).toEqual([5, 5]);
    expect(size('rocket-silo')).toEqual([9, 9]);
    expect(size('splitter')).toEqual([2, 1]);
    expect(size('pump')).toEqual([1, 2]);
    expect(size('substation')).toEqual([2, 2]);
    expect(size('inserter')).toEqual([1, 1]);
  });

  it('places fluid connections on integer tiles from the top-left corner', () => {
    const connections = (id: string) => entity(id).fluidBoxes!.flatMap((box) => box.connections);
    expect(connections('assembling-machine-2')).toEqual([
      { dx: 1, dy: 0, side: 'N', flow: 'input' }, { dx: 1, dy: 2, side: 'S', flow: 'output' }
    ]);
    expect(connections('oil-refinery')).toEqual([
      { dx: 1, dy: 4, side: 'S', flow: 'input' }, { dx: 3, dy: 4, side: 'S', flow: 'input' },
      { dx: 0, dy: 0, side: 'N', flow: 'output' }, { dx: 2, dy: 0, side: 'N', flow: 'output' }, { dx: 4, dy: 0, side: 'N', flow: 'output' }
    ]);
    expect(connections('pump')).toEqual([{ dx: 0, dy: 0, side: 'N', flow: 'output' }, { dx: 0, dy: 1, side: 'S', flow: 'input' }]);
    expect(connections('pipe-to-ground')).toContainEqual({ dx: 0, dy: 0, side: 'S', flow: 'input-output', underground: 10 });
    expect(entity('assembling-machine-1').fluidBoxes).toBeUndefined();
  });

  it('reads machine, logistics and power parameters', () => {
    expect(entity('assembling-machine-1')).toMatchObject({
      type: 'assembling-machine', craftingCategories: ['crafting', 'advanced-crafting'], craftingSpeed: 0.5,
      energy: { type: 'electric', usageKW: 75 }, nextUpgrade: 'assembling-machine-2'
    });
    expect(entity('assembling-machine-1').moduleSlots).toBeUndefined();
    expect(entity('stone-furnace').energy).toEqual({
      type: 'burner', usageKW: 90, fuelCategories: ['chemical'], effectivity: 1, emissionsPerMinute: { pollution: 2 }
    });
    expect(entity('rocket-silo')).toMatchObject({ fixedRecipe: 'rocket-part', rocketPartsRequired: 100, moduleSlots: 4 });
    expect(entity('lab')).toMatchObject({ researchingSpeed: 1, moduleSlots: 2 });
    expect(entity('lab').labInputs).toHaveLength(7);
    expect(entity('transport-belt')).toMatchObject({ beltSpeed: 0.03125, relatedUndergroundBelt: 'underground-belt' });
    expect(entity('underground-belt').maxDistance).toBe(5);
    expect(entity('splitter').relatedTransportBelt).toBe('transport-belt');
    // The dump contains 0.014000000000000002.
    expect(entity('inserter').inserter).toEqual({
      rotationSpeed: 0.014, extensionSpeed: 0.035, pickup: [0, -1], insert: [0, 1.2], energyPerMovementKJ: 5, energyPerRotationKJ: 5
    });
    expect(entity('bulk-inserter').inserter!.bulk).toBe(true);
    expect(entity('substation').pole).toEqual({ supplyAreaDistance: 9, maxWireDistance: 18 });
    expect(entity('beacon').beacon).toMatchObject({ supplyAreaDistance: 3, distributionEffectivity: 1.5 });
    expect(entity('beacon').beacon!.profile.slice(0, 8)).toEqual([1, 0.7071, 0.5773, 0.5, 0.4472, 0.4082, 0.3779, 0.3535]);
    expect(entity('pump')).toMatchObject({ pumpingSpeed: 20, energy: { usageKW: 29, drainKW: 1 } });
  });

  it('keeps only buildings a visible item can place, and reads items, fluids and constants', () => {
    expect(excerpt.entities.map(({ id }) => id)).not.toContain('factorio-logo-11tiles');
    expect(excerpt.items.find(({ id }) => id === 'coal')).toMatchObject({ fuelValueMJ: 4, stackSize: 50 });
    expect(excerpt.items.find(({ id }) => id === 'nuclear-fuel')!.fuelValueMJ).toBe(1210);
    expect(excerpt.items.find(({ id }) => id === 'productivity-module-3')!.module).toEqual({
      category: 'productivity', tier: 3, effect: { speed: -0.15, productivity: 0.1, consumption: 0.8, pollution: 0.1 }
    });
    expect(excerpt.fluids.map(({ id }) => id)).toEqual(['water', 'crude-oil', 'steam']);
    expect(excerpt.fluids.find(({ id }) => id === 'steam')).toEqual({ id: 'steam', defaultTemperature: 15, maxTemperature: 500, heatCapacityKJ: 0.2 });
    expect(excerpt.pumpableFluids).toEqual(['water']);
    expect(excerpt.fluidSegmentLimit).toBe(320);
  });

  it('writes one prototype per line and round-trips through JSON', () => {
    const text = formatDataset(excerpt);
    expect(JSON.parse(text)).toEqual(excerpt);
    expect(text.split('\n').filter((line) => line.startsWith('{"id":"')).length)
      .toBe(excerpt.recipes.length + excerpt.entities.length + excerpt.items.length + excerpt.fluids.length
        + excerpt.technologies.length + excerpt.planets.length + (excerpt.surfaces?.length ?? 0) + (excerpt.qualities?.length ?? 0)
        + excerpt.resources.length + excerpt.robots.length + excerpt.railway.length);
  });

  it('reads emissions, power sources and accumulator buffers', () => {
    expect(entity('assembling-machine-1').energy!.emissionsPerMinute).toEqual({ pollution: 4 });
    expect(entity('electric-furnace').energy!.emissionsPerMinute).toEqual({ pollution: 1 });
    expect(entity('lab').energy!.emissionsPerMinute).toBeUndefined();
    expect(entity('steam-engine').generator).toEqual({ fluidUsagePerTick: 0.5, maximumTemperature: 165, effectivity: 1, fluid: 'steam' });
    expect(entity('steam-turbine').generator).toMatchObject({ fluidUsagePerTick: 1, maximumTemperature: 500 });
    expect(entity('boiler').boiler).toEqual({ consumptionKW: 1800, targetTemperature: 165, inputFluid: 'water', outputFluid: 'steam' });
    expect(entity('boiler').energy!.emissionsPerMinute).toEqual({ pollution: 30 });
    expect(entity('heat-exchanger')).toMatchObject({ energy: { type: 'heat' }, boiler: { consumptionKW: 10000, targetTemperature: 500 } });
    expect(entity('solar-panel').solar).toEqual({ productionKW: 60, property: 'solar-power' });
    expect(entity('accumulator').energy).toEqual({ type: 'electric', bufferMJ: 5, inputFlowLimitKW: 300, outputFlowLimitKW: 300 });
    expect(entity('nuclear-reactor').reactor).toEqual({ consumptionKW: 40000, neighbourBonus: 1 });
  });

  it('reads technologies, start-enabled recipes and surface properties', () => {
    const technology = (id: string) => excerpt.technologies.find((candidate) => candidate.id === id)!;
    expect(technology('advanced-circuit')).toEqual({
      id: 'advanced-circuit', prerequisites: ['plastics'], unlocksRecipes: ['advanced-circuit'],
      unit: { count: 200, time: 15, ingredients: [{ id: 'automation-science-pack', amount: 1 }, { id: 'logistic-science-pack', amount: 1 }] }
    });
    expect(technology('steam-power')).toMatchObject({ trigger: { type: 'craft-item', ids: ['iron-plate'], count: 50 } });
    expect(technology('steam-power').unit).toBeUndefined();
    expect(technology('physical-projectile-damage-7')).toMatchObject({
      unit: { countFormula: '2^(L-7)*1000', time: 60 }, maxLevel: 'infinite', unlocksRecipes: []
    });
    expect(technology('physical-projectile-damage-7').unit!.count).toBeUndefined();
    expect(recipe('iron-gear-wheel').enabled).toBeUndefined();
    expect(recipe('electronic-circuit').enabled).toBe(false);
    expect(excerpt.surfacePropertyDefaults).toEqual({ 'solar-power': 100, 'day-night-cycle': 300 });
    // Resources and fluids are only those `resource` prototypes and tiles with `fluid` that are in the excerpt.
    expect(excerpt.planets).toEqual([{
      id: 'nauvis', surfaceProperties: { 'day-night-cycle': 25200 },
      resources: ['crude-oil', 'iron-ore', 'uranium-ore'], pumpableFluids: ['water']
    }]);
    expect(excerpt.surfaces).toEqual([]);
  });

  it('reads fuel categories as a list and keeps the scalar of older dumps', () => {
    expect(excerpt.items.find(({ id }) => id === 'coal')!.fuelCategories).toEqual(['chemical']);
    expect(excerpt.items.find(({ id }) => id === 'nuclear-fuel')!.fuelCategories).toEqual(['chemical']);
    expect(excerpt.items.every(({ fuelCategory }) => fuelCategory === undefined)).toBe(true);
    const legacy = buildDataset({
      item: { old: { type: 'item', name: 'old', stack_size: 1, fuel_value: '1MJ', fuel_category: 'chemical' } },
      'utility-constants': { default: { default_pipeline_extent: 320 } }
    }, 'legacy');
    expect(legacy.items).toEqual([{ id: 'old', stackSize: 1, fuelValueMJ: 1, fuelCategories: ['chemical'] }]);
  });
});

describe('schema 3: mining, heat, robots, railway and technology effects', () => {
  it('reads mining drills, their drop tile and the pumpjack output given per direction', () => {
    expect(entity('electric-mining-drill').mining).toEqual({
      speed: 0.5, resourceCategories: ['basic-solid'], searchRadius: 2.49, areaSize: 5, dropVector: [0, -1.85], dropTile: { dx: 1, dy: -1 }
    });
    expect(entity('burner-mining-drill').mining).toMatchObject({ speed: 0.25, areaSize: 2, dropTile: { dx: 0, dy: -1 } });
    expect(entity('pumpjack').mining).toEqual({
      speed: 1, resourceCategories: ['basic-fluid'], searchRadius: 0.49, areaSize: 1, dropVector: [0, 0]
    });
    // `positions`: for direction N the first point [1, -1] applies.
    expect(entity('pumpjack').fluidBoxes![0]!.connections).toEqual([{ dx: 2, dy: 0, side: 'N', flow: 'output' }]);
  });

  it('reads resources with fluid requirements and infinite deposits', () => {
    const resource = (id: string) => excerpt.resources.find((candidate) => candidate.id === id)!;
    expect(resource('iron-ore')).toEqual({ id: 'iron-ore', category: 'basic-solid', width: 1, height: 1, miningTime: 1, results: [{ id: 'iron-ore', amount: 1 }] });
    expect(resource('uranium-ore')).toMatchObject({ miningTime: 2, requiredFluid: 'sulfuric-acid', fluidAmount: 10 });
    expect(resource('crude-oil')).toEqual({
      id: 'crude-oil', category: 'basic-fluid', width: 3, height: 3, miningTime: 1, results: [{ id: 'crude-oil', amount: 10, fluid: true }],
      infinite: true, minimum: 60000, normal: 300000, infiniteDepletionAmount: 10
    });
  });

  it('reads heat buffers, heat connections and the offshore pump placement rules', () => {
    expect(entity('heat-pipe').heat).toEqual({
      maxTemperature: 1000, specificHeatMJ: 1, maxTransferMW: 1000,
      connections: (['N', 'E', 'S', 'W'] as const).map((side) => ({ dx: 0, dy: 0, side }))
    });
    expect(entity('nuclear-reactor').heat).toMatchObject({ specificHeatMJ: 10, maxTransferMW: 10000 });
    expect(entity('nuclear-reactor').heat!.connections).toHaveLength(12);
    expect(entity('nuclear-reactor').heat!.connections.slice(0, 4)).toEqual([
      { dx: 0, dy: 0, side: 'N' }, { dx: 2, dy: 0, side: 'N' }, { dx: 4, dy: 0, side: 'N' }, { dx: 4, dy: 0, side: 'E' }
    ]);
    expect(entity('heat-exchanger').heat).toEqual({
      maxTemperature: 1000, specificHeatMJ: 1, maxTransferMW: 2000, minWorkingTemperature: 500, connections: [{ dx: 1, dy: 1, side: 'S' }]
    });
    expect(entity('offshore-pump')).toMatchObject({ pumpingSpeed: 20, offshorePump: { fluidSourceOffset: [0, -1] } });
    expect(entity('offshore-pump').offshorePump!.placement).toEqual([
      { area: [[-0.4, -0.4], [0.4, 0.4]], requiredTiles: ['ground_tile'], collidingTiles: ['water_tile'], removeOnCollision: true },
      { area: [[-1, -2], [1, -1]], requiredTiles: ['water_tile'], collidingTiles: [] }
    ]);
  });

  it('reads roboports, logistic chests and robots', () => {
    expect(entity('roboport').roboport).toEqual({
      logisticsRadius: 25, constructionRadius: 55, chargingKW: 500, chargingStations: 4, chargeApproachDistance: 5,
      robotSlots: 7, materialSlots: 7, rechargeMinimumMJ: 40
    });
    expect(entity('requester-chest').container).toEqual({ inventorySize: 48, logisticMode: 'requester', trashSlots: 20 });
    expect(entity('storage-chest').container).toEqual({ inventorySize: 48, logisticMode: 'storage', maxLogisticSlots: 1 });
    expect(entity('steel-chest').container).toEqual({ inventorySize: 48 });
    expect(excerpt.robots).toEqual([
      { id: 'logistic-robot', type: 'logistic-robot', speed: 0.05, maxPayload: 1, maxEnergyMJ: 1.5, energyPerTickKJ: 0.05, energyPerMoveKJ: 5,
        speedMultiplierWhenOutOfEnergy: 0.2, minToCharge: 0.2, maxToCharge: 0.95 },
      { id: 'construction-robot', type: 'construction-robot', speed: 0.06, maxPayload: 1, maxEnergyMJ: 3, energyPerTickKJ: 0.05, energyPerMoveKJ: 5,
        speedMultiplierWhenOutOfEnergy: 0.2, minToCharge: 0.2, maxToCharge: 0.95 }
    ]);
  });

  it('reads rails from the rail planner, rolling stock and skips legacy rails', () => {
    const railway = (id: string) => excerpt.railway.find((candidate) => candidate.id === id);
    expect(excerpt.railway.map(({ id }) => id)).toEqual([
      'straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b', 'train-stop', 'rail-signal', 'locomotive', 'cargo-wagon', 'fluid-wagon'
    ]);
    expect(railway('legacy-straight-rail')).toBeUndefined();
    expect(railway('curved-rail-a')).toMatchObject({ collisionBox: [[-0.75, -2.516], [0.75, 2.516]], placeableBy: { id: 'rail', count: 3 } });
    expect(railway('train-stop')).toMatchObject({ width: 2, height: 2 });
    expect(railway('locomotive')!.rollingStock).toEqual({
      weight: 2000, maxSpeed: 1.2, maxPowerKW: 600, reversingPowerModifier: 0.6, brakingForce: 10, frictionForce: 0.5, airResistance: 0.0075,
      connectionDistance: 3, jointDistance: 4
    });
    expect(railway('locomotive')!.energy).toMatchObject({ type: 'burner', fuelCategories: ['chemical'] });
    expect(railway('cargo-wagon')!.rollingStock).toMatchObject({ weight: 1000, inventorySize: 40 });
    expect(railway('fluid-wagon')!.rollingStock).toMatchObject({ fluidCapacity: 50000 });
  });

  it('keeps technology effects other than recipe unlocks', () => {
    const technology = (id: string) => excerpt.technologies.find((candidate) => candidate.id === id)!;
    expect(technology('mining-productivity-1').effects).toEqual([{ type: 'mining-drill-productivity-bonus', modifier: 0.1 }]);
    expect(technology('research-speed-1').effects).toEqual([{ type: 'laboratory-speed', modifier: 0.2 }]);
    expect(technology('inserter-capacity-bonus-2').effects).toEqual([
      { type: 'inserter-stack-size-bonus', modifier: 1 }, { type: 'bulk-inserter-capacity-bonus', modifier: 1 }
    ]);
    expect(technology('worker-robots-storage-1').effects).toEqual([{ type: 'worker-robot-storage', modifier: 1 }]);
    expect(technology('physical-projectile-damage-7').effects).toContainEqual({ type: 'ammo-damage', modifier: 0.4, target: 'bullet' });
    expect(technology('advanced-circuit').effects).toBeUndefined();
  });
});

describe('committed vanilla dataset', () => {
  it('is the full base game', () => {
    expect(vanillaDataset.label).toBe('base-2.1.25');
    // The 6 base fuel items have a fuel category.
    expect(vanillaDataset.items.filter(({ fuelCategories }) => fuelCategories?.length).map(({ id }) => id))
      .toEqual(['wood', 'coal', 'solid-fuel', 'rocket-fuel', 'nuclear-fuel', 'uranium-fuel-cell']);
    expect(vanillaDataset.recipes.length).toBeGreaterThan(200);
    expect(vanillaDataset.entities.map(({ id }) => id)).toEqual(expect.arrayContaining(['centrifuge', 'electric-mining-drill', 'steam-engine']));
  });

  it.skipIf(!existsSync(path.join(root, baseDump)))('matches a fresh run of the generator on the local dump', () => {
    expect(buildDataset(read(baseDump), 'base-2.1.25')).toEqual(vanillaDataset);
  });
});

describe.skipIf(!existsSync(path.join(root, spaceAgeDump)))('Space Age dump (schema smoke test)', () => {
  const raw = (existsSync(path.join(root, spaceAgeDump)) ? read(spaceAgeDump) : {}) as Record<string, Record<string, Record<string, unknown>>>;
  const dataset = existsSync(path.join(root, spaceAgeDump)) ? buildDataset(raw, 'space-age-2.1.25') : vanillaDataset;
  const catalog = new DatasetCatalog(dataset, { ...vanillaProfile, version: 'space-age-probe' });
  const intent = (preferredMachines: string[]): ProductionIntent => ({
    targets: [], options: { gameVersion: 'space-age', beltTier: 'turbo', outputMode: 'blueprint-book', preferredMachines }
  });

  it('loads every recipe and resolves machines by crafting category', () => {
    expect(dataset.recipes.length).toBeGreaterThan(600);
    const machines = (id: string) => catalog.getMachinesForRecipe(catalog.getRecipe(id)).map((machine) => machine.id);
    expect(machines('casting-iron')).toEqual(['foundry']);
    // A recipe with several categories is crafted by both assembling machines and the electromagnetic plant.
    expect(catalog.getRecipe('electronic-circuit')).toMatchObject({ category: 'crafting', additionalCategories: ['electromagnetics'] });
    expect(machines('electronic-circuit')).toEqual(expect.arrayContaining(['assembling-machine-1', 'assembling-machine-3', 'electromagnetic-plant']));
    expect(productionMachineId(catalog.getRecipe('electronic-circuit'), intent(['foundry', 'electromagnetic-plant']), catalog)).toBe('electromagnetic-plant');
    expect(productionMachineId(catalog.getRecipe('electronic-circuit'), intent(['assembling-machine-3']), catalog)).toBe('assembling-machine-3');
    expect(productionMachineId(catalog.getRecipe('casting-iron'), intent([]), catalog)).toBe('foundry');
  });

  it('exposes Space Age specifics without engine changes', () => {
    expect(catalog.getBeltEntityId('turbo')).toBe('turbo-transport-belt');
    expect(catalog.getBeltThroughput('turbo')).toBe(60);
    // A machine without a role entry in the profile does not pass for an assembling machine.
    expect(catalog.getEntity('foundry')).toMatchObject({ category: 'crafting-machine', baseWidth: 5, baseHeight: 5 });
    expect(dataset.entities.find(({ id }) => id === 'foundry')!.baseProductivity).toBe(0.5);
    expect(dataset.recipes.find(({ id }) => id === 'casting-iron')!.surfaceConditions).toBeUndefined();
    expect(dataset.recipes.some(({ surfaceConditions }) => surfaceConditions?.length)).toBe(true);
  });

  it('reads emissions, technologies and planets of Space Age', () => {
    expect(catalog.getEntity('biochamber').emissionsPerMinute).toHaveProperty('pollution');
    expect(dataset.entities.some(({ energy }) => energy?.emissionsPerMinute?.spores !== undefined)).toBe(true);
    expect(dataset.planets.map(({ id }) => id)).toEqual(expect.arrayContaining(['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo']));
    expect(catalog.getTechnologiesUnlockingRecipe('casting-iron').map(({ id }) => id)).toEqual(['foundry']);
    expect(catalog.getRequiredTechnologies('foundry').length).toBeGreaterThan(0);
    // The heating tower is a heating reactor, like the nuclear one.
    expect(catalog.getEntity('heating-tower').powerSource).toMatchObject({ kind: 'reactor' });
  });

  it('leaves powerSource off entities whose energy source it does not describe', () => {
    // The fusion generator and the lightning rod have their own energy source shapes: no error and no powerSource.
    for (const id of ['fusion-generator', 'fusion-reactor', 'lightning-collector', 'lightning-rod']) {
      expect(() => catalog.getEntity(id), id).not.toThrow();
      expect(catalog.getEntity(id).powerSource, id).toBeUndefined();
    }
  });
});

/** Check of the Space Age data set against the raw dump: the facts are recomputed here, not through the generator. */
describe.skipIf(!existsSync(path.join(root, spaceAgeDump)))('Space Age dataset against the raw dump', async () => {
  type Proto = Record<string, unknown>;
  const raw = (existsSync(path.join(root, spaceAgeDump)) ? read(spaceAgeDump) : {}) as Record<string, Record<string, Proto>>;
  const committed = await loadSpaceAgeDataset();
  const catalog = await loadSpaceAgeCatalog();
  const all = Object.entries(raw).flatMap(([type, group]) => Object.values(group).map((proto) => ({ type, proto })));
  const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Proto;
  const list = (value: unknown) => (Array.isArray(value) ? value : []) as unknown[];
  const sortedKeys = (value: Record<string, number>) => Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1));

  it('the committed space-age.json is a fresh run of the generator', () => {
    expect(buildDataset(raw, 'space-age-2.1.25')).toEqual(committed);
  });

  it('gate 1: 20 of 20 fuel items carry the categories of the dump, through the catalog too', () => {
    const fuels = all.filter(({ type, proto }) => type !== 'recipe' && typeof proto.stack_size === 'number' && proto.fuel_value !== undefined);
    expect(fuels).toHaveLength(20);
    for (const { proto } of fuels) {
      const id = proto.name as string;
      expect(committed.items.find((item) => item.id === id)!.fuelCategories, id).toEqual(proto.fuel_categories);
      expect(catalog.getFuelCategories(id), id).toEqual(proto.fuel_categories);
    }
    expect(committed.items.filter(({ fuelCategories }) => fuelCategories).length).toBe(20);
  });

  it('gate 1: burner buildings accept the fuel categories of their energy source', () => {
    const burners = committed.entities.filter(({ energy }) => energy?.type === 'burner');
    for (const { id, type } of burners) {
      expect(catalog.getEntity(id).fuelCategories, id).toEqual(record(raw[type]![id]!.energy_source).fuel_categories);
    }
    expect(Object.fromEntries(['boiler', 'nuclear-reactor', 'heating-tower', 'biochamber', 'captive-biter-spawner']
      .map((id) => [id, catalog.getEntity(id).fuelCategories]))).toEqual({
      boiler: ['chemical'], 'nuclear-reactor': ['nuclear'], 'heating-tower': ['chemical'],
      biochamber: ['nutrients'], 'captive-biter-spawner': ['food']
    });
  });

  it('gate 2: 5 planets and the platform have the properties, deposits, pumpable fluid and heating of the dump', () => {
    // What is gathered on a surface is checked by a separate test below; here is a table verified by hand against the dump.
    const gathered: Record<string, string[]> = {
      nauvis: ['raw-fish', 'wood'], gleba: ['jellynut', 'yumako'],
      'space-platform': ['carbonic-asteroid-chunk', 'metallic-asteroid-chunk', 'oxide-asteroid-chunk', 'promethium-asteroid-chunk']
    };
    const defaults = Object.fromEntries(Object.entries(raw['surface-property']!).map(([id, proto]) => [id, proto.default_value as number]));
    const resources = new Set(Object.keys(raw.resource!));
    const tileFluid = new Map(Object.entries(raw.tile!).flatMap(([id, proto]) => typeof proto.fluid === 'string' ? [[id, proto.fluid]] : []));
    const expected = [
      ...Object.values(raw.planet!).map((planet) => {
        const autoplace = record(record(planet.map_gen_settings).autoplace_settings);
        const placed = (kind: string) => Object.keys(record(record(autoplace[kind]).settings));
        return {
          id: planet.name, kind: 'planet',
          properties: sortedKeys({ ...defaults, ...record(planet.surface_properties) as Record<string, number> }),
          resourceIds: placed('entity').filter((id) => resources.has(id)).sort(),
          pumpableFluidIds: [...new Set(placed('tile').flatMap((id) => tileFluid.get(id) ?? []))].sort(),
          ...(planet.entities_require_heating === true && { requiresHeating: true }),
          ...(gathered[planet.name as string] && { gatheredItemIds: gathered[planet.name as string] })
        };
      }),
      ...Object.values(raw.surface!).map((surface) => ({
        id: surface.name, kind: 'platform', properties: sortedKeys({ ...defaults, ...record(surface.surface_properties) as Record<string, number> }),
        resourceIds: [], pumpableFluidIds: [], ...(gathered[surface.name as string] && { gatheredItemIds: gathered[surface.name as string] })
      }))
    ];
    expect(catalog.listSurfaces()).toEqual(expected);
    expect(expected.map(({ id }) => id)).toEqual(['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo', 'space-platform']);
    expect(catalog.getSurface('space-platform')!.properties).toMatchObject({ gravity: 0, pressure: 0 });
  });

  it('gathered items of a surface come from plants of an agricultural tower, map fish and an asteroid collector', () => {
    const defaults = Object.fromEntries(Object.entries(raw['surface-property']!).map(([id, proto]) => [id, proto.default_value as number]));
    const allowed = (properties: Record<string, number>, proto: Proto) => list(proto.surface_conditions).every((entry) => {
      const { property, min, max } = record(entry) as { property: string; min?: number; max?: number };
      const value = { ...defaults, ...properties }[property];
      return value !== undefined && (min === undefined || value >= min) && (max === undefined || value <= max);
    });
    const mined = (proto: Proto) => {
      const minable = record(proto.minable);
      const results = list(minable.results).map((entry) => record(entry).name as string);
      return results.length ? results : [minable.result as string];
    };
    const seeds = new Set(all.flatMap(({ proto }) => typeof proto.plant_result === 'string' ? [proto.plant_result] : []));
    const expected = (properties: Record<string, number>, entities: string[], tiles: string[]) => [...new Set([
      ...Object.values(raw['agricultural-tower']!).some((tower) => allowed(properties, tower))
        ? Object.values(raw.plant!).filter((plant) => seeds.has(plant.name as string) && allowed(properties, plant)
          && list(record(plant.autoplace).tile_restriction).some((tile) => tiles.includes(tile as string))).flatMap(mined) : [],
      ...entities.filter((id) => raw.fish![id]).flatMap((id) => mined(raw.fish![id]!)),
      ...Object.values(raw['asteroid-collector']!).some((collector) => allowed(properties, collector))
        ? Object.values(raw['asteroid-chunk']!).filter((chunk) => chunk.hidden !== true && chunk.minable).flatMap(mined) : []
    ])].sort();
    for (const planet of Object.values(raw.planet!)) {
      const autoplace = record(record(planet.map_gen_settings).autoplace_settings);
      const placed = (kind: string) => Object.keys(record(record(autoplace[kind]).settings));
      const items = expected(record(planet.surface_properties) as Record<string, number>, placed('entity'), placed('tile'));
      expect(catalog.getSurface(planet.name as string)!.gatheredItemIds ?? [], planet.name as string).toEqual(items);
    }
    expect(catalog.getSurface('space-platform')!.gatheredItemIds)
      .toEqual(expected(record(raw.surface!['space-platform']!.surface_properties) as Record<string, number>, [], []));
    // Plants without an agricultural tower (Vulcanus, Fulgora, Aquilo) and wild trees are not included.
    for (const id of ['vulcanus', 'fulgora', 'aquilo']) expect(catalog.getSurface(id)!.gatheredItemIds, id).toBeUndefined();
  });

  it('gate 4: base productivity of machines comes from effect_receiver.base_effect', () => {
    const machines = committed.entities.filter(({ craftingCategories }) => craftingCategories?.length);
    for (const { id, type } of machines) {
      const bonus = record(record(raw[type]![id]!.effect_receiver).base_effect).productivity;
      expect(catalog.getEntity(id).baseProductivity, id).toBe(bonus);
    }
    expect(machines.filter(({ id }) => catalog.getEntity(id).baseProductivity !== undefined).map(({ id }) => id).sort())
      .toEqual(['biochamber', 'electromagnetic-plant', 'foundry']);
  });

  it('reads surface conditions of buildings and railway, heating, spoilage, quality and recipe-productivity effects', () => {
    const conditions = (proto: Proto) => list(proto.surface_conditions).length ? proto.surface_conditions : undefined;
    for (const { id, type, surfaceConditions } of [...committed.entities, ...committed.railway]) {
      expect(surfaceConditions, id).toEqual(conditions(raw[type]![id]!));
    }
    for (const { id, type, heatingKW } of committed.entities) {
      const heating = raw[type]![id]!.heating_energy;
      expect(heatingKW === undefined ? undefined : `${heatingKW}kW`, id).toBe(heating);
    }
    const spoiling = all.filter(({ type, proto }) => type !== 'recipe' && proto.spoil_ticks !== undefined);
    expect(spoiling).toHaveLength(13);
    for (const { proto } of spoiling) {
      expect(committed.items.find(({ id }) => id === proto.name), proto.name as string).toMatchObject({
        spoilTicks: proto.spoil_ticks, ...(proto.spoil_result !== undefined && { spoilResult: proto.spoil_result }),
        ...(proto.spoil_to_trigger_result !== undefined && { spoilTriggers: true })
      });
    }
    expect(committed.qualities!.map(({ id, level }) => [id, level])).toEqual(Object.values(raw.quality!).map(({ name, level }) => [name, level]));
    expect(committed.recipes.filter(({ allowQuality }) => allowQuality === false).length)
      .toBe(Object.values(raw.recipe!).filter(({ allow_quality }) => allow_quality === false).length);
    const effects = committed.technologies.flatMap((technology) => technology.effects ?? []);
    expect(effects.filter(({ type }) => type === 'change-recipe-productivity')).toHaveLength(18);
    expect(effects.filter(({ type }) => type === 'belt-stack-size-bonus')).toHaveLength(3);
    expect(committed.technologies.find(({ id }) => id === 'steel-plate-productivity')!.effects).toEqual([
      { type: 'change-recipe-productivity', modifier: 0.1, target: 'steel-plate' },
      { type: 'change-recipe-productivity', modifier: 0.1, target: 'casting-steel' }
    ]);
    expect(committed.entities.find(({ id }) => id === 'stack-inserter')!.inserter)
      .toMatchObject({ maxBeltStackSize: 4, grabLessToMatchBeltStack: true });
  });

  it('includes elevated rails, the ramp and support, the platform hub and cargo bays', () => {
    expect(committed.railway.map(({ id }) => id)).toEqual(expect.arrayContaining([
      'elevated-straight-rail', 'elevated-half-diagonal-rail', 'elevated-curved-rail-a', 'elevated-curved-rail-b', 'rail-ramp'
    ]));
    expect(committed.railway.find(({ id }) => id === 'rail-ramp')!.placeableBy).toEqual({ id: 'rail-ramp', count: 1 });
    expect(committed.railway.find(({ id }) => id === 'straight-rail')!.placeableBy).toEqual({ id: 'rail', count: 1 });
    expect(committed.entities.map(({ id }) => id)).toEqual(expect.arrayContaining([
      'rail-support', 'space-platform-hub', 'cargo-bay', 'landing-pad-unloading-bay'
    ]));
  });
});
