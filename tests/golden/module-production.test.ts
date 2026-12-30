import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { beaconTransmission, LinearProductionSolver, plannedMachineEffects, productionLoadout } from '@fbs/engine';
import type { ModuleEffects, ProductionIntent, RecipePrototype } from '@fbs/ir';

const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const baseline: ProductionIntent = {
  targets: [{ itemId: 'processing-unit', ratePerSec: 2 }],
  options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
};

describe('Factorio 2.0 module math', () => {
  it('balances all intermediate flows using productive output', async () => {
    const plain = await solver.solve(baseline, catalog);
    const boosted = await solver.solve({
      ...baseline, options: { ...baseline.options, furnaceTier: 'electric', assemblerTier: 3, modulePreset: 'beaconed-t3' }
    }, catalog);
    const raw = (graph: typeof plain, id: string) => graph.rawInputs.find(({ itemId }) => itemId === id)!.ratePerSec;
    expect(raw(plain, 'iron-ore')).toBeCloseTo(48.2);
    expect(raw(plain, 'copper-ore')).toBeCloseTo(80);
    expect(raw(plain, 'crude-oil')).toBeCloseTo(97.435897);
    expect(raw(boosted, 'iron-ore')).toBeCloseTo(19.527921);
    expect(raw(boosted, 'copper-ore')).toBeCloseTo(23.254200);
    expect(raw(boosted, 'crude-oil')).toBeCloseTo(25.214725);
    expect(plain.nodes.at(-1)?.ceilMachineCount).toBe(27);
    expect(boosted.nodes.at(-1)).toMatchObject({
      machineId: 'assembling-machine-3', ceilMachineCount: 7, beaconCount: 1,
      outputs: [{ itemId: 'processing-unit', ratePerSec: 2 }]
    });
    const placed = (graph: typeof plain) => graph.nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0);
    expect(placed(boosted)).toBeLessThan(placed(plain));
  });

  it('scales the combined speed bonus by sqrt(n)', () => {
    const machine = catalog.getEntity('assembling-machine-3');
    const profile = catalog.getEntity('beacon').beaconProfile!;
    const recipe = catalog.getRecipe('processing-unit');
    const { items } = productionLoadout(catalog, machine, recipe, 'beaconed-t3');
    for (const count of [0, 1, 2, 4, 9]) {
      expect(count * beaconTransmission(profile, count)).toBeCloseTo(1.5 * Math.sqrt(count));
      const effects = plannedMachineEffects(catalog, machine, items, count);
      expect(effects.craftingSpeed).toBeCloseTo(1.25 * (0.4 + 1.5 * Math.sqrt(count)));
      expect(effects.productivity).toBeCloseTo(0.4);
    }
  });

  it('caps productivity at +300%, excludes catalyst units and clamps speed and consumption to 20%', async () => {
    const recipe: RecipePrototype = {
      id: 'catalytic-test', category: 'crafting', craftTimeSec: 1, allowProductivity: true,
      ingredients: [{ itemId: 'seed', amount: 2, isFluid: false }],
      results: [{ itemId: 'seed', amount: 2, isFluid: false, ignoredByProductivity: 2 },
        { itemId: 'result', amount: 3, isFluid: false }]
    };
    class CatalystCatalog extends VanillaCatalog {
      override getRecipesProducing(id: string) { return id === 'result' ? [recipe] : []; }
      override getModuleEffects(): ModuleEffects { return { speed: -1, productivity: 1, consumption: -1 }; }
    }
    const special = new CatalystCatalog();
    const machine = special.getEntity('assembling-machine-3');
    const { items } = productionLoadout(special, machine, recipe, 'prod-only');
    expect(plannedMachineEffects(special, machine, items, 0)).toEqual({ craftingSpeed: 0.25, productivity: 3, consumption: 0.2 });
    const graph = await solver.solve({
      targets: [{ itemId: 'result', ratePerSec: 12 }],
      options: { ...baseline.options, assemblerTier: 3, modulePreset: 'prod-only' }
    }, special);
    expect(graph.nodes[0]).toMatchObject({
      exactMachineCount: 4, outputs: [{ itemId: 'seed', ratePerSec: 2 }, { itemId: 'result', ratePerSec: 12 }]
    });
    expect(graph.rawInputs).toEqual([]);
    expect(productionLoadout(special, machine, { ...recipe, allowProductivity: false }, 'prod-only').items).toBeUndefined();
  });
});
