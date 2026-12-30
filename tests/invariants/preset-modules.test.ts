import { describe, expect, it } from 'vitest';
import { VanillaCatalog, VanillaSubsetCatalog } from '@fbs/data';
import {
  beaconItems, beaconTransmission, modulePresetRequirements, plannedMachineEffects, presetBeacon, presetModules, productionLoadout
} from '@fbs/engine';
import type { BeaconProfile, EntityPrototype, IGameDataCatalog, ModulePrototype } from '@fbs/ir';

/** A catalog in which the listed modules and entities are replaced and the rest is delegated to the base. */
function withListings(
  base: IGameDataCatalog,
  listings: { modules?: readonly ModulePrototype[] | null; entities?: readonly EntityPrototype[] | null }
): IGameDataCatalog {
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'listModules' && listings.modules !== undefined) return listings.modules ? () => listings.modules : undefined;
      if (property === 'listEntities' && listings.entities !== undefined) return listings.entities ? () => listings.entities : undefined;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

const vanilla = new VanillaCatalog();
const effects = (speed: number, productivity: number) => ({ speed, productivity, consumption: 0.5 });

describe('preset modules and beacon from the catalog', () => {
  it.each([['VanillaCatalog', vanilla], ['VanillaSubsetCatalog', new VanillaSubsetCatalog()]] as const)(
    '%s keeps the modules the presets always used', (_name, catalog) => {
      expect(presetBeacon(catalog)).toEqual(catalog.getEntity('beacon'));
      expect(presetModules(catalog)).toEqual({
        machineModules: { 'prod-only': 'productivity-module', 'beaconed-t3': 'productivity-module-3' },
        beaconEntityId: 'beacon', beaconModule: 'speed-module-3'
      });
      expect(modulePresetRequirements(catalog, 'none')).toEqual({ moduleItems: [] });
      expect(modulePresetRequirements(catalog, 'prod-only')).toEqual({ moduleItems: ['productivity-module'] });
      expect(modulePresetRequirements(catalog, 'beaconed-t3'))
        .toEqual({ moduleItems: ['productivity-module-3', 'speed-module-3'], beaconEntityId: 'beacon' });
      expect(beaconItems(catalog, catalog.getEntity('beacon'))).toEqual([{ id: { name: 'speed-module-3' }, items: {
        in_inventory: [{ inventory: 1, stack: 0 }, { inventory: 1, stack: 1 }]
      } }]);
    });

  // A module with productivity is a productivity module by its effect, whatever its category, and a beacon does not take it.
  it('picks by effect and tier, ties in catalog order', () => {
    const modules: ModulePrototype[] = [
      { itemId: 'mod-prod-b', category: 'productivity', tier: 2, effects: effects(-0.1, 0.06) },
      { itemId: 'mod-prod-a', category: 'productivity', tier: 2, effects: effects(-0.1, 0.06) },
      { itemId: 'mod-prod-top', category: 'productivity', tier: 5, effects: effects(-0.2, 0.2) },
      { itemId: 'mod-speed-prod', category: 'speed', tier: 3, effects: effects(0.9, 0.1) },
      { itemId: 'mod-speed-4', category: 'speed', tier: 4, effects: effects(0.6, 0) },
      { itemId: 'mod-speed-4b', category: 'speed', tier: 4, effects: effects(0.7, 0) },
      { itemId: 'mod-efficiency', category: 'efficiency', tier: 7, effects: { speed: 0, productivity: 0, consumption: -0.5 } }
    ];
    const beacon = vanilla.getEntity('beacon');
    const entities = [vanilla.getEntity('assembling-machine-3'), { ...beacon, id: 'beacon-without-slots', moduleSlots: 0 }, beacon,
      { ...beacon, id: 'later-beacon' }];
    expect(presetModules(withListings(vanilla, { modules, entities }))).toEqual({
      machineModules: { 'prod-only': 'mod-prod-b', 'beaconed-t3': 'mod-prod-top' },
      beaconEntityId: 'beacon', beaconModule: 'mod-speed-4'
    });
  });

  it('a catalog that lists neither modules nor entities builds plain machines', () => {
    const bare = withListings(vanilla, { modules: null, entities: null });
    const machine = vanilla.getEntity('assembling-machine-3');
    const recipe = vanilla.getRecipe('processing-unit');
    expect(presetModules(bare)).toEqual({ machineModules: { 'prod-only': undefined, 'beaconed-t3': undefined } });
    expect(productionLoadout(bare, machine, recipe, 'beaconed-t3')).toEqual({ items: undefined, beaconCount: 0 });
    expect(modulePresetRequirements(bare, 'beaconed-t3')).toEqual({ moduleItems: [] });
    expect(beaconItems(bare, vanilla.getEntity('beacon'))).toBeUndefined();
    expect(() => plannedMachineEffects(bare, machine, undefined, 1)).toThrow(/Missing beacon/);
  });

  it('the beacon module follows the beacon: no beacon, no beacon module', () => {
    const noBeacon = withListings(vanilla, { entities: vanilla.listEntities().filter(({ beaconProfile }) => !beaconProfile) });
    expect(presetBeacon(noBeacon)).toBeUndefined();
    expect(presetModules(noBeacon)).toEqual({
      machineModules: { 'prod-only': 'productivity-module', 'beaconed-t3': 'productivity-module-3' }
    });
    expect(productionLoadout(noBeacon, vanilla.getEntity('assembling-machine-3'), vanilla.getRecipe('processing-unit'), 'beaconed-t3'))
      .toMatchObject({ beaconCount: 0 });
  });
});

describe('beacon profile table', () => {
  it('the vanilla table is the 4-digit rounding of 1/sqrt(n): the exact formula stays', () => {
    const profile = vanilla.getEntity('beacon').beaconProfile!;
    expect(profile.profile).toHaveLength(100);
    for (const n of [1, 2, 3, 4, 8, 12, 100, 150]) {
      expect(beaconTransmission(profile, n)).toBe(profile.distributionEffectivity / n ** profile.diminishingExponent);
    }
    expect(beaconTransmission(profile, 0)).toBe(0);
  });

  it('a table of another shape is used as is, its last entry past its end', () => {
    const profile: BeaconProfile = { supplyRadius: 3, distributionEffectivity: 2, diminishingExponent: 0.5, profile: [1, 0.5, 0.25] };
    expect([1, 2, 3, 4, 10].map((n) => beaconTransmission(profile, n))).toEqual([2, 1, 0.5, 0.5, 0.5]);
    expect(beaconTransmission({ ...profile, profile: [] }, 4)).toBe(1);
  });
});
