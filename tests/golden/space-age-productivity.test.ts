import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import {
  fuelDemand, LinearProductionSolver, machineEffects, maximumProductivity, productiveAmount, totalProductivity
} from '@fbs/engine';
import type { EntityPrototype, IProductionSolver, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * Built-in productivity of Space Age machines against the game formula to 1e-6. The expectations are computed here by
 * hand from the 2.1.25 prototype numbers (the test pins them too), not taken from the engine.
 *
 * Formula (`prototype-api.json` 2.1.25): productivity = the machine's `base_effect` + modules + beacons
 * (`EffectReceiver::base_effect`, `uses_module_effects`, `uses_beacon_effects`), limited by `productivity_limits`
 * (`low = -0.8`) and then by zero, and from above by `RecipePrototype::maximum_productivity` (3 by default). Recipe
 * result: `amount + max(0, amount − ignored_by_productivity) · productivity`. Burner machine fuel: power × (1 + sum of
 * module `consumption`) divided by the fuel value.
 */
const catalog = await loadSpaceAgeCatalog();
const linear = new LinearProductionSolver();
const highs = new HighsProductionSolver();
const solvers: Array<[string, IProductionSolver]> = [['HiGHS', highs], ['LP', linear]];

type Options = ProductionIntent['options'];
const base: Options = { gameVersion: 'space-age', beltTier: 'red', assemblerTier: 3, outputMode: 'blueprint-book' };
const close = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(1e-6);
const node = (graph: ProductionGraphIR, recipeId: string) => {
  const found = graph.nodes.find((entry) => entry.recipeId === recipeId);
  if (!found) throw new Error(`No ${recipeId} in ${graph.nodes.map(({ recipeId: id }) => id).join(', ')}`);
  return found;
};
const flow = (flows: ProductionGraphIR['nodes'][number]['inputs'], itemId: string) =>
  flows.filter((entry) => entry.itemId === itemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);

/** Productivity module 1 (the `prod-only` preset takes the lowest tier): +4 % productivity, −5 % speed, +40 % consumption. */
const prodModule = { productivity: 0.04, speed: -0.05, consumption: 0.4 };

describe('Space Age built-in productivity', () => {
  it('pins the prototype numbers the hand calculations use', () => {
    const entity = (id: string) => catalog.getEntity(id);
    expect([entity('foundry').craftingSpeed, entity('foundry').moduleSlots, entity('foundry').baseProductivity]).toEqual([4, 4, 0.5]);
    expect([entity('electromagnetic-plant').craftingSpeed, entity('electromagnetic-plant').moduleSlots,
      entity('electromagnetic-plant').baseProductivity]).toEqual([2, 5, 0.5]);
    expect([entity('biochamber').craftingSpeed, entity('biochamber').moduleSlots, entity('biochamber').baseProductivity,
      entity('biochamber').burnerPowerKW]).toEqual([2, 4, 0.5, 500]);
    expect(catalog.getFuelValueMJ('nutrients')).toBe(2);
    expect(catalog.getModuleEffects('productivity-module')).toEqual(prodModule);
    expect(catalog.getRecipe('casting-iron')).toMatchObject({ craftTimeSec: 3.2, allowProductivity: true });
    expect(catalog.getRecipe('electronic-circuit')).toMatchObject({ craftTimeSec: 0.5, allowProductivity: true });
    expect(catalog.getRecipe('bioflux')).toMatchObject({ craftTimeSec: 6, allowProductivity: true });
    expect(catalog.getRecipe('pentapod-egg')).toMatchObject({
      craftTimeSec: 15, allowProductivity: true,
      results: [{ itemId: 'pentapod-egg', amount: 2, ignoredByProductivity: 1 }]
    });
  });

  it('adds the base effect to modules and caps the sum like the game', () => {
    const foundry = catalog.getEntity('foundry');
    expect(machineEffects(catalog, foundry).productivity).toBe(0.5);
    const items = [{ id: { name: 'productivity-module-3' }, items: { in_inventory: [0, 1, 2, 3].map((stack) => ({ inventory: foundry.moduleInventory!, stack })) } }];
    close(machineEffects(catalog, foundry, items).productivity, 0.5 + 4 * 0.1);
    const greedy: EntityPrototype = { ...foundry, baseProductivity: 2.9 };
    expect(totalProductivity(greedy, 0.4)).toBe(maximumProductivity);
    expect(totalProductivity({ ...foundry, baseProductivity: undefined }, -1)).toBe(0);
    // Vanilla machines have no bonus: the effects are unchanged.
    const vanilla = new VanillaCatalog();
    expect(machineEffects(vanilla, vanilla.getEntity('assembling-machine-3')).productivity).toBe(0);
  });

  for (const [name, solver] of solvers) {
    it(`${name}: casting-iron in the foundry on Vulcanus, without modules and with productivity modules`, async () => {
      // Without modules: 4 / 3.2 = 1.25 crafts/s per machine, 2 · 1.5 = 3 plates per craft → 3.75 plates/s, 25 molten iron/s.
      const plain = await solver.solve({ targets: [{ itemId: 'iron-plate', ratePerSec: 3.75 }], options: { ...base, surfaceId: 'vulcanus' } }, catalog);
      const cast = node(plain, 'casting-iron');
      expect(cast.machineId).toBe('foundry');
      close(cast.exactMachineCount, 1);
      close(flow(cast.outputs, 'iron-plate'), 3.75);
      close(flow(cast.inputs, 'molten-iron'), 25);
      // Molten iron from lava: also a foundry, 250 · 1.5 = 375 per craft.
      const lava = node(plain, 'molten-iron-from-lava');
      close(flow(lava.outputs, 'molten-iron'), 25);
      close(lava.exactMachineCount, (25 / 375) * 16 / 4);
      close(plain.rawInputs.find(({ itemId }) => itemId === 'lava')!.ratePerSec, (25 / 375) * 500);
      // Four productivity modules 1: 0.5 + 4 · 0.04 = 0.66; speed 4 · (1 − 0.2) = 3.2 → 1 craft/s, 3.32 plates/s.
      const boosted = await solver.solve({
        targets: [{ itemId: 'iron-plate', ratePerSec: 3.32 }], options: { ...base, surfaceId: 'vulcanus', modulePreset: 'prod-only' }
      }, catalog);
      const prodCast = node(boosted, 'casting-iron');
      close(prodCast.exactMachineCount, 1);
      close(flow(prodCast.inputs, 'molten-iron'), 20);
    });

    it(`${name}: electronic-circuit in the electromagnetic plant`, async () => {
      const options: Options = { ...base, surfaceId: 'nauvis', preferredMachines: ['electromagnetic-plant'] };
      // 2 / 0.5 = 4 crafts/s, 1 · 1.5 → 6 circuits/s per machine; 4 plates and 12 cables/s.
      const plain = node(await solver.solve({ targets: [{ itemId: 'electronic-circuit', ratePerSec: 6 }], options }, catalog), 'electronic-circuit');
      expect(plain.machineId).toBe('electromagnetic-plant');
      close(plain.exactMachineCount, 1);
      close(flow(plain.inputs, 'iron-plate'), 4);
      close(flow(plain.inputs, 'copper-cable'), 12);
      // Five modules: 0.5 + 5 · 0.04 = 0.7; speed 2 · (1 − 0.25) = 1.5 → 3 crafts/s, 5.1 circuits/s.
      const boosted = node(await solver.solve({
        targets: [{ itemId: 'electronic-circuit', ratePerSec: 5.1 }], options: { ...options, modulePreset: 'prod-only' }
      }, catalog), 'electronic-circuit');
      close(boosted.exactMachineCount, 1);
      close(flow(boosted.inputs, 'iron-plate'), 3);
    });

    it(`${name}: bioflux in the biochamber on Gleba burns nutrients`, async () => {
      const options: Options = { ...base, surfaceId: 'gleba', suppliedItems: [{ itemId: 'yumako' }, { itemId: 'jellynut' }] };
      // 2 / 6 crafts/s, 4 · 1.5 = 6 bioflux per craft → 2/s per machine; fuel 500 kW / 2 MJ = 0.25 nutrients/s.
      // The plan may itself burn part of the bioflux into nutrients (`nutrients-from-bioflux`), so everything is measured per machine.
      const plain = node(await solver.solve({ targets: [{ itemId: 'bioflux', ratePerSec: 2 }], options }, catalog), 'bioflux');
      expect(plain.machineId).toBe('biochamber');
      expect(plain.exactMachineCount).toBeGreaterThanOrEqual(1 - 1e-9);
      close(flow(plain.outputs, 'bioflux'), plain.exactMachineCount * 2);
      // The external fuel line has a 25 % margin (`0.25 · 1.25`), since 0.25/s ≥ the floor of 5 / 300.
      // A batch of 40 · 1.5 = 60 nutrients at least once per 300 / 3 = 100 s, that is 0.6/s. This plan would burn less,
      // so the 0.6/s is split proportionally between bioflux and the nutrient maker itself (`5 / 300 + 0.4 · 0.25 · machines`).
      const maker = 5 / 300 + 0.4 * 0.25 * 0.6 / 60;
      const burned = plain.exactMachineCount * 0.25 * 1.25;
      expect(burned + maker).toBeLessThan(0.6);
      close(flow(plain.inputs, 'nutrients'), 0.6 * burned / (burned + maker));
      close(flow(plain.inputs, 'yumako-mash'), plain.exactMachineCount * 5);
      close(flow(plain.inputs, 'jelly'), plain.exactMachineCount * 4);
      // Modules: 0.5 + 0.16 = 0.66 → 6.64 per craft; speed 1.6 → 1.77066… bioflux/s per machine; fuel 0.25 · (1 + 1.6).
      const perMachine = 4 * 1.66 * 1.6 / 6;
      const boosted = node(await solver.solve({
        targets: [{ itemId: 'bioflux', ratePerSec: 2 }], options: { ...options, modulePreset: 'prod-only' }
      }, catalog), 'bioflux');
      expect(boosted.exactMachineCount).toBeGreaterThanOrEqual(2 / perMachine - 1e-9);
      close(flow(boosted.outputs, 'bioflux'), boosted.exactMachineCount * perMachine);
      // A 25 % margin on the external fuel line (`0.25 · 2.6 · 1.25`).
      close(flow(boosted.inputs, 'nutrients'), boosted.exactMachineCount * 0.25 * 2.6 * 1.25);
      close(flow(boosted.inputs, 'jelly'), boosted.exactMachineCount * 12 * 1.6 / 6);
    });

    it(`${name}: pentapod-egg keeps its catalyst out of the bonus`, async () => {
      const options: Options = { ...base, surfaceId: 'gleba', suppliedItems: [{ itemId: 'yumako' }, { itemId: 'jellynut' }] };
      // 2 eggs per craft, 1 of them a catalyst: 2 + (2 − 1) · 0.5 = 2.5, net 1.5 → 1 craft/s, 15 / 2 = 7.5 machines.
      const plain = node(await solver.solve({ targets: [{ itemId: 'pentapod-egg', ratePerSec: 1.5 }], options }, catalog), 'pentapod-egg');
      close(productiveAmount({ itemId: 'pentapod-egg', amount: 2, isFluid: false, ignoredByProductivity: 1 }, 0.5), 2.5);
      close(plain.exactMachineCount, 7.5);
      close(flow(plain.outputs, 'pentapod-egg'), 2.5);
      close(flow(plain.inputs, 'pentapod-egg'), 1);
      // The fuel share has a 25 % margin (`7.5 · 0.25 · 1.25`), the ingredient stays 30.
      close(flow(plain.inputs, 'nutrients'), 30 + 7.5 * 0.25 * 1.25);
      // Modules: 2 + 1 · 0.66 = 2.66, net 1.66; speed 1.6 → 15 / 1.6 = 9.375 machines per 1 craft/s.
      const boosted = node(await solver.solve({
        targets: [{ itemId: 'pentapod-egg', ratePerSec: 1.66 }], options: { ...options, modulePreset: 'prod-only' }
      }, catalog), 'pentapod-egg');
      close(boosted.exactMachineCount, 9.375);
      close(flow(boosted.outputs, 'pentapod-egg'), 2.66);
      // The fuel share has a 25 % margin (`9.375 · 0.25 · 2.6 · 1.25`), the ingredient stays 30.
      close(flow(boosted.inputs, 'nutrients'), 30 + 9.375 * 0.25 * 2.6 * 1.25);
    });
  }

  it('fuel by kind: each burner burns the default fuel of a kind it accepts', () => {
    const intent: ProductionIntent = { targets: [], options: base };
    expect(fuelDemand(catalog.getEntity('biochamber'), intent, catalog)).toEqual({ itemId: 'nutrients', perSecond: 0.25 });
    expect(fuelDemand(catalog.getEntity('captive-biter-spawner'), intent, catalog)).toEqual({ itemId: 'bioflux', perSecond: 100 / 6000 });
    expect(fuelDemand(catalog.getEntity('stone-furnace'), intent, catalog)).toEqual({ itemId: 'coal', perSecond: 90 / 4000 });
    // The request fuel is for machines that accept it; a biochamber does not accept coal.
    const coal: ProductionIntent = { targets: [], options: { ...base, fuelItemId: 'coal' } };
    expect(fuelDemand(catalog.getEntity('biochamber'), coal, catalog)?.itemId).toBe('nutrients');
    expect(fuelDemand(catalog.getEntity('stone-furnace'), coal, catalog)?.itemId).toBe('coal');
    // Vanilla: `defaults.fuelItemId`, and the request fuel as is.
    const vanilla = new VanillaCatalog();
    expect(fuelDemand(vanilla.getEntity('stone-furnace'), { targets: [], options: { ...base, gameVersion: 'vanilla-2.0' } }, vanilla))
      .toEqual({ itemId: 'coal', perSecond: 90 / 4000 });
    expect(() => fuelDemand(vanilla.getEntity('stone-furnace'), { targets: [], options: { ...base, gameVersion: 'vanilla-2.0', fuelItemId: 'wood' } }, vanilla))
      .toThrow('Unsupported furnace fuel: wood');
  });
});
