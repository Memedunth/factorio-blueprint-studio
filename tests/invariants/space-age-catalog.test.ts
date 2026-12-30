import { describe, expect, it } from 'vitest';
import {
  loadSpaceAgeCatalog, loadSpaceAgeDataset, meetsSurfaceConditions, spaceAgeSurfaceIds, spaceAgeSurfaceView,
  VanillaCatalog, vanillaDataset
} from '@fbs/data';
import type { SpaceAgeSurfaceId } from '@fbs/data';

/**
 * The committed Space Age 2.1.25 catalog (`packages/data/src/generated/space-age.json`). The numbers below are taken
 * from `data-raw-dump.json` 2.1.25; `catalog-generator.test.ts` compares against the dump itself when it is available
 * locally.
 */
const dataset = await loadSpaceAgeDataset();
const catalog = await loadSpaceAgeCatalog();
const view = (id: SpaceAgeSurfaceId) => spaceAgeSurfaceView(catalog, id);
const recipeOk = (surface: SpaceAgeSurfaceId, id: string) => view(surface).allowsRecipe(id);
const entityOk = (surface: SpaceAgeSurfaceId, id: string) => view(surface).allowsEntity(id);

describe('Space Age catalog', () => {
  it('is the full Space Age dump and loads lazily', () => {
    expect(dataset.label).toBe('space-age-2.1.25');
    expect([dataset.recipes.length, dataset.items.length, dataset.fluids.length]).toEqual([662, 332, 23]);
    expect(catalog.version).toBe('space-age-2.1.25-r1');
  });

  it('gate 1: 20 of 20 fuel items have fuel categories through the catalog', () => {
    const fuels = dataset.items.filter(({ fuelValueMJ }) => fuelValueMJ !== undefined).map(({ id }) => id);
    expect(fuels).toHaveLength(20);
    expect(fuels.filter((id) => catalog.getFuelCategories(id)?.length)).toHaveLength(20);
    expect(Object.fromEntries(['coal', 'uranium-fuel-cell', 'nutrients', 'bioflux', 'fusion-power-cell', 'spoilage']
      .map((id) => [id, catalog.getFuelCategories(id)]))).toEqual({
      coal: ['chemical'], 'uranium-fuel-cell': ['nuclear'], nutrients: ['nutrients'], bioflux: ['food'],
      'fusion-power-cell': ['fusion'], spoilage: ['chemical']
    });
    expect(catalog.getFuelCategories('iron-plate')).toBeUndefined();
  });

  it('gate 1: burner machines accept their own fuel categories', () => {
    const accepted = (id: string) => catalog.getEntity(id).fuelCategories;
    expect(accepted('boiler')).toEqual(['chemical']);
    expect(accepted('stone-furnace')).toEqual(['chemical']);
    expect(accepted('nuclear-reactor')).toEqual(['nuclear']);
    expect(accepted('biochamber')).toEqual(['nutrients']);
    expect(accepted('captive-biter-spawner')).toEqual(['food']);
    expect(accepted('assembling-machine-3')).toBeUndefined();
    // The typical fuel of a profile is chosen by category: the biochamber burns nutrients, not coal.
    expect(catalog.getEntity('biochamber').coalPerSecond).toBeCloseTo(500 / 2000, 12);
    expect(catalog.getEntity('stone-furnace').coalPerSecond).toBeCloseTo(90 / 4000, 12);
  });

  it('gate 2: five planets and the platform with properties, deposits, pumpable fluid and heating', () => {
    expect(catalog.listSurfaces().map(({ id, kind }) => [id, kind])).toEqual([
      ['nauvis', 'planet'], ['vulcanus', 'planet'], ['gleba', 'planet'], ['fulgora', 'planet'], ['aquilo', 'planet'],
      ['space-platform', 'platform']
    ]);
    const facts = Object.fromEntries(catalog.listSurfaces().map(({ id, resourceIds, pumpableFluidIds, requiresHeating }) =>
      [id, { resourceIds, pumpableFluidIds, heating: requiresHeating === true }]));
    expect(facts).toEqual({
      nauvis: { resourceIds: ['coal', 'copper-ore', 'crude-oil', 'iron-ore', 'stone', 'uranium-ore'], pumpableFluidIds: ['water'], heating: false },
      vulcanus: { resourceIds: ['calcite', 'coal', 'sulfuric-acid-geyser', 'tungsten-ore'], pumpableFluidIds: ['lava'], heating: false },
      gleba: { resourceIds: ['stone'], pumpableFluidIds: ['water'], heating: false },
      fulgora: { resourceIds: ['scrap'], pumpableFluidIds: ['heavy-oil'], heating: false },
      aquilo: { resourceIds: ['crude-oil', 'fluorine-vent', 'lithium-brine'], pumpableFluidIds: ['ammoniacal-solution'], heating: true },
      'space-platform': { resourceIds: [], pumpableFluidIds: [], heating: false }
    });
    // Full properties: the default values plus those set by the surface.
    expect(catalog.getSurface('nauvis')!.properties).toEqual({
      'day-night-cycle': 25200, gravity: 10, 'magnetic-field': 90, pressure: 1000, 'robot-energy-usage': 1, 'solar-power': 100
    });
    expect(catalog.getSurface('vulcanus')!.properties).toMatchObject({ pressure: 4000, gravity: 40, 'solar-power': 400 });
    expect(catalog.getSurface('aquilo')!.properties).toMatchObject({ pressure: 300, 'robot-energy-usage': 5, 'solar-power': 1 });
    expect(catalog.getSurface('space-platform')!.properties).toMatchObject({ gravity: 0, pressure: 0, 'magnetic-field': 0 });
    expect(catalog.getSurface('mars')).toBeUndefined();
  });

  it('gate 4: foundry, electromagnetic plant and biochamber have base productivity 0.5, other machines none', () => {
    const machines = catalog.listEntities().filter(({ craftingCategories }) => craftingCategories?.length);
    expect(machines).toHaveLength(19);
    expect(Object.fromEntries(machines.flatMap(({ id, baseProductivity }) => baseProductivity === undefined ? [] : [[id, baseProductivity]])))
      .toEqual({ biochamber: 0.5, foundry: 0.5, 'electromagnetic-plant': 0.5 });
  });

  it('meets surface conditions by the bounds the data gives', () => {
    const pressure = (value: number) => ({ pressure: value });
    expect(meetsSurfaceConditions(pressure(4000), [{ property: 'pressure', min: 4000, max: 4000 }])).toBe(true);
    expect(meetsSurfaceConditions(pressure(3999), [{ property: 'pressure', min: 4000, max: 4000 }])).toBe(false);
    expect(meetsSurfaceConditions(pressure(10), [{ property: 'pressure', min: 10 }])).toBe(true);
    expect(meetsSurfaceConditions(pressure(601), [{ property: 'pressure', max: 600 }])).toBe(false);
    expect(meetsSurfaceConditions(pressure(0), undefined)).toBe(true);
    expect(meetsSurfaceConditions({}, [{ property: 'pressure', min: 0 }])).toBe(false);
  });
});

describe('Space Age surface views (gate 3)', () => {
  it('lets metallurgic-science-pack only where pressure is 4000, biolab and captive spawner only at 1000', () => {
    for (const id of spaceAgeSurfaceIds) {
      const { pressure } = catalog.getSurface(id)!.properties;
      expect(recipeOk(id, 'metallurgic-science-pack'), id).toBe(pressure === 4000);
      expect(entityOk(id, 'biolab'), id).toBe(pressure === 1000);
      expect(entityOk(id, 'captive-biter-spawner'), id).toBe(pressure === 1000);
    }
    expect(spaceAgeSurfaceIds.filter((id) => recipeOk(id, 'metallurgic-science-pack'))).toEqual(['vulcanus']);
    expect(spaceAgeSurfaceIds.filter((id) => entityOk(id, 'biolab'))).toEqual(['nauvis']);
  });

  it('nauvis: water, no lava, the six deposits, rails and burners, no platform-only buildings', () => {
    const nauvis = view('nauvis');
    expect(nauvis.pumpableFluidIds).toEqual(['water']);
    expect(nauvis.pumpableFluidIds).not.toContain('lava');
    expect(nauvis.requiresHeating).toBe(false);
    // The agricultural tower needs pressure 1000–2000: Nauvis (default 1000) fits.
    for (const id of ['straight-rail', 'locomotive', 'train-stop', 'steel-chest', 'stone-furnace', 'boiler', 'foundry', 'recycler', 'agricultural-tower']) {
      expect(nauvis.allowsEntity(id), id).toBe(true);
    }
    for (const id of ['crusher', 'asteroid-collector', 'thruster', 'space-platform-hub']) {
      expect(nauvis.allowsEntity(id), id).toBe(false);
    }
    expect(nauvis.allowsRecipe('electronic-circuit')).toBe(true);
    for (const id of ['metallurgic-science-pack', 'agricultural-science-pack', 'electromagnetic-science-pack', 'cryogenic-science-pack', 'space-science-pack']) {
      expect(nauvis.allowsRecipe(id), id).toBe(false);
    }
  });

  it('vulcanus: lava, tungsten and calcite, metallurgy; no biolab', () => {
    const vulcanus = view('vulcanus');
    expect([vulcanus.pumpableFluidIds, vulcanus.resourceIds]).toEqual([['lava'], ['calcite', 'coal', 'sulfuric-acid-geyser', 'tungsten-ore']]);
    expect(vulcanus.allowsRecipe('metallurgic-science-pack')).toBe(true);
    expect(vulcanus.allowsRecipe('acid-neutralisation')).toBe(true);
    expect(vulcanus.allowsRecipe('foundry')).toBe(true);
    expect(vulcanus.allowsEntity('big-mining-drill')).toBe(true);
    expect(vulcanus.allowsEntity('biolab')).toBe(false);
  });

  it('gleba: water and stone, bacteria and agricultural science, agricultural tower; no recycler recipe', () => {
    const gleba = view('gleba');
    expect([gleba.pumpableFluidIds, gleba.resourceIds]).toEqual([['water'], ['stone']]);
    for (const id of ['agricultural-science-pack', 'iron-bacteria', 'pentapod-egg']) expect(gleba.allowsRecipe(id), id).toBe(true);
    expect(gleba.allowsEntity('agricultural-tower')).toBe(true);
    expect(gleba.allowsRecipe('electromagnetic-science-pack')).toBe(false);
  });

  it('fulgora: heavy oil and scrap, electromagnetic science and lightning', () => {
    const fulgora = view('fulgora');
    expect([fulgora.pumpableFluidIds, fulgora.resourceIds]).toEqual([['heavy-oil'], ['scrap']]);
    expect(fulgora.allowsRecipe('electromagnetic-science-pack')).toBe(true);
    expect(fulgora.allowsRecipe('recycler')).toBe(true);
    expect(fulgora.allowsRecipe('scrap-recycling')).toBe(true);
    // The magnetic field condition belongs to the lightning rod's recipe, not to the building: built elsewhere, it can be
// placed anywhere.
    expect(fulgora.allowsRecipe('lightning-collector')).toBe(true);
    expect(view('nauvis').allowsRecipe('lightning-collector')).toBe(false);
    expect(view('nauvis').allowsEntity('lightning-collector')).toBe(true);
  });

  it('aquilo: ammoniacal solution, heating, cryogenic science and fusion', () => {
    const aquilo = view('aquilo');
    expect([aquilo.pumpableFluidIds, aquilo.resourceIds]).toEqual([['ammoniacal-solution'], ['crude-oil', 'fluorine-vent', 'lithium-brine']]);
    expect(aquilo.requiresHeating).toBe(true);
    expect(aquilo.allowsRecipe('cryogenic-science-pack')).toBe(true);
    expect(aquilo.allowsRecipe('quantum-processor')).toBe(true);
    for (const id of ['cryogenic-plant', 'fusion-reactor', 'fusion-generator']) expect(aquilo.allowsEntity(id), id).toBe(true);
    expect(catalog.getEntity('cryogenic-plant').heatingEnergyKW).toBe(100);
    expect(catalog.getEntity('transport-belt').heatingEnergyKW).toBe(10);
    expect(catalog.getEntity('medium-electric-pole').heatingEnergyKW).toBeUndefined();
    expect(catalog.getEntity('heating-tower').burnerPowerKW).toBe(16000);
    expect(catalog.getEntity('heating-tower').heatingRadius).toBe(1);
    expect(catalog.getEntity('heat-pipe').heatingRadius).toBe(1);
  });

  it('space platform: no rails, chests, stone or steel furnace, boiler; crusher, collector, thruster and hub', () => {
    const platform = view('space-platform');
    expect([platform.resourceIds, platform.pumpableFluidIds]).toEqual([[], []]);
    const forbidden = [
      'straight-rail', 'curved-rail-a', 'elevated-straight-rail', 'rail-ramp', 'rail-support', 'train-stop', 'rail-signal', 'locomotive',
      'cargo-wagon', 'wooden-chest', 'iron-chest', 'steel-chest', 'requester-chest', 'stone-furnace', 'steel-furnace', 'boiler',
      'burner-mining-drill', 'roboport', 'rocket-silo', 'biolab'
    ];
    for (const id of forbidden) expect(platform.allowsEntity(id), id).toBe(false);
    expect(platform.listRailways()).toEqual([]);
    for (const id of ['crusher', 'asteroid-collector', 'thruster', 'space-platform-hub', 'assembling-machine-3', 'electric-furnace']) {
      expect(platform.allowsEntity(id), id).toBe(true);
    }
    for (const id of ['space-science-pack', 'thruster-fuel', 'carbonic-asteroid-crushing']) expect(platform.allowsRecipe(id), id).toBe(true);
    expect(platform.allowsRecipe('metallurgic-science-pack')).toBe(false);
    // Smelting on the platform is electric furnace only: stone and steel furnaces need pressure from 10.
    expect(platform.machinesFor(catalog.getRecipe('iron-plate')).map(({ id }) => id)).toEqual(['electric-furnace']);
  });

  it('every surface lists only recipes and buildings whose conditions hold there', () => {
    const counts = Object.fromEntries(spaceAgeSurfaceIds.map((id) => {
      const surface = view(id);
      for (const recipe of surface.listRecipes()) {
        expect(meetsSurfaceConditions(surface.surface.properties, recipe.surfaceConditions), recipe.id).toBe(true);
      }
      return [id, { recipes: surface.listRecipes().length, entities: surface.listEntities().length }];
    }));
    expect(counts['space-platform']!.entities).toBeLessThan(counts.nauvis!.entities);
    expect(counts.vulcanus!.recipes).toBeGreaterThan(0);
  });
});

describe('vanilla catalog beside Space Age data', () => {
  it('exposes its one surface and fuel categories without changing what the engine reads', () => {
    const vanilla = new VanillaCatalog();
    expect(vanilla.listSurfaces().map(({ id }) => id)).toEqual(['nauvis']);
    expect(vanilla.getSurface('nauvis')!.resourceIds).toEqual(['coal', 'copper-ore', 'crude-oil', 'iron-ore', 'stone', 'uranium-ore']);
    expect(vanilla.getFuelCategories('coal')).toEqual(['chemical']);
    expect(vanilla.getEntity('stone-furnace')).toMatchObject({ fuelCategories: ['chemical'], coalPerSecond: 90 / 4000 });
    expect(vanilla.listEntities().some(({ surfaceConditions, baseProductivity }) => surfaceConditions || baseProductivity !== undefined)).toBe(false);
    expect(vanillaDataset.surfaces).toEqual([]);
  });
});
