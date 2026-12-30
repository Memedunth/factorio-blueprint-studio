import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaRocketComponents, vanillaSciencePacks } from '@fbs/data';
import { DagProductionSolver, LinearProductionSolver } from '@fbs/engine';
import type { ProductionIntent, RecipePrototype } from '@fbs/ir';

const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book'
};

function request(...targets: Array<[string, number]>): ProductionIntent {
  return { targets: targets.map(([itemId, ratePerSec]) => ({ itemId, ratePerSec })), options };
}

describe('LinearProductionSolver', () => {
  it('accepts both target rate fields and a legacy single target', async () => {
    const array = { targets: [{ itemId: 'iron-plate', ratePerSecond: 4 }], options };
    const legacy = { targetItem: 'iron-plate', targetRate: 4, options };
    for (const productionSolver of [solver, new DagProductionSolver()]) {
      expect(await productionSolver.solve(array, catalog)).toEqual(await productionSolver.solve(legacy, catalog));
    }

    const graph = await solver.solve({
      targets: [...array.targets, { itemId: 'iron-plate', ratePerSec: 2 }], options
    }, catalog);
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT')).toMatchObject([
      { itemId: 'iron-plate', ratePerSec: 6 }
    ]);
  });

  it.each([false, true])('balances all six science packs at 60 SPM (rocket components %s)', async (rocket) => {
    const products = rocket ? [...vanillaSciencePacks, ...vanillaRocketComponents] : [...vanillaSciencePacks];
    const graph = await solver.solve({ targets: products.map((itemId) => ({ itemId, ratePerSecond: 1 })), options }, catalog);
    const final = graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT');
    expect(final.map(({ itemId, ratePerSec }) => [itemId, ratePerSec])).toEqual(products.map((id) => [id, 1]));
    for (const [oil, consumers] of [
      ['heavy-oil', rocket ? ['lubricant'] : ['lubricant', 'heavy-oil-cracking']],
      ['light-oil', rocket ? ['rocket-fuel', 'solid-fuel-from-light-oil'] : ['light-oil-cracking']],
      ['petroleum-gas', ['plastic-bar', 'sulfur']]
    ] as const) {
      const inputs = graph.nodes.flatMap((node) => node.outputs).filter(({ itemId }) => itemId === oil);
      const flows = graph.edges.filter(({ itemId }) => itemId === oil);
      expect(flows.map(({ toNodeId }) => toNodeId)).toEqual(expect.arrayContaining(consumers));
      expect(flows.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0))
        .toBeCloseTo(inputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0), 9);
    }
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT')).toEqual([]);
  });

  it('uses cracking and alternate solid-fuel recipes when they can eliminate refinery surplus', async () => {
    const graph = await solver.solve(request(
      ['lubricant', 10], ['rocket-fuel', 0.1], ['solid-fuel', 1], ['plastic-bar', 0.1], ['sulfur', 0.1]
    ), catalog);
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT')).toEqual([]);
    expect(graph.nodes.map(({ recipeId }) => recipeId)).toEqual(expect.arrayContaining([
      'light-oil-cracking', 'solid-fuel-from-light-oil', 'solid-fuel-from-petroleum-gas'
    ]));
    expect(graph.rawInputs.find(({ itemId }) => itemId === 'crude-oil')?.ratePerSec).toBeCloseTo(40);
  });

  it('uses the entire output of all three stages to minimize crude for 95 petroleum gas/s', async () => {
    const intent = request(['petroleum-gas', 95]);
    const graph = await solver.solve(intent, catalog);
    expect(graph.nodes.map(({ id, ceilMachineCount }) => [id, ceilMachineCount])).toEqual([
      ['advanced-oil-processing', 5], ['heavy-oil-cracking', 2], ['light-oil-cracking', 5]
    ]);
    const machines = new Map(graph.nodes.map(({ id, exactMachineCount }) => [id, exactMachineCount]));
    expect(machines.get('advanced-oil-processing')).toBeCloseTo(190 / 39, 10);
    expect(machines.get('heavy-oil-cracking')).toBeCloseTo(95 / 78, 10);
    expect(machines.get('light-oil-cracking')).toBeCloseTo(323 / 78, 10);
    const raw = new Map(graph.rawInputs.map(({ itemId, ratePerSec }) => [itemId, ratePerSec]));
    expect(raw.get('crude-oil')).toBeCloseTo(3800 / 39, 10);
    expect(raw.get('water')).toBeCloseTo(5035 / 39, 10);
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT')).toEqual([]);
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ ratePerSec }) => ratePerSec))
      .toEqual([expect.closeTo(2090 / 39, 9), expect.closeTo(1615 / 39, 9)]);
    expect(await solver.solve(intent, catalog)).toEqual(graph);
  });

  it('reserves heavy oil for lubricant before sending the rest to cracking', async () => {
    const graph = await solver.solve(request(['petroleum-gas', 95], ['lubricant', 10]), catalog);
    const refineries = 40 / 39;
    const crackedHeavy = 25 * refineries - 10;
    expect(graph.rawInputs.find(({ itemId }) => itemId === 'crude-oil')?.ratePerSec).toBeCloseTo(100 * refineries, 10);
    expect(graph.edges.filter(({ itemId }) => itemId === 'heavy-oil')).toMatchObject([
      { toNodeId: 'heavy-oil-cracking', ratePerSec: expect.closeTo(crackedHeavy, 9) }, { toNodeId: 'lubricant', ratePerSec: 10 }
    ]);
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT')).toEqual([]);
    expect(graph.edges.filter(({ toNodeId, itemId }) => toNodeId === 'FINAL_OUTPUT' && itemId === 'lubricant'))
      .toMatchObject([{ ratePerSec: 10, isFluid: true }]);
  });

  it('reports surplus for lubricant alone and omits unused recipes and sub-tolerance targets', async () => {
    const graph = await solver.solve(request(['lubricant', 10], ['iron-plate', 1e-10]), catalog);
    expect(graph.nodes.map(({ id }) => id)).toEqual(['advanced-oil-processing', 'lubricant']);
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT')).toMatchObject([
      { itemId: 'light-oil', ratePerSec: 18 }, { itemId: 'petroleum-gas', ratePerSec: 22 }
    ]);
    expect(graph.edges.every(({ ratePerSec }) => ratePerSec >= 1e-9)).toBe(true);
  });

  const ingredient = (itemId: string, amount: number) => ({ itemId, amount, isFluid: false });
  const recipe = (id: string, ingredients: RecipePrototype['ingredients'], results: RecipePrototype['results']): RecipePrototype =>
    ({ id, category: 'crafting', craftTimeSec: 1, ingredients, results });
  const cycleCatalog = new class extends VanillaCatalog {
    override getRecipesProducing(id: string) {
      const recipes = [
        recipe('charge', [ingredient('ore', 1), ingredient('catalyst', 2)], [ingredient('charged', 1)]),
        recipe('recover', [ingredient('charged', 1)], [ingredient('catalyst', 2), ingredient('product', 1)]),
        recipe('direct', [ingredient('ore', 5)], [ingredient('product', 1)])
      ];
      return recipes.filter(({ results }) => results.some(({ itemId }) => id === itemId));
    }
  }();

  it('chooses a cheaper catalytic cycle and routes feedback at gross rates', async () => {
    const graph = await solver.solve(request(['product', 4]), cycleCatalog);
    expect(graph.rawInputs).toEqual([{ itemId: 'ore', ratePerSec: 4, isFluid: false }]);
    expect(graph.nodes.map(({ id }) => id).sort()).toEqual(['charge', 'recover']);
    expect(graph.edges).toEqual(expect.arrayContaining([
      { fromNodeId: 'recover', toNodeId: 'charge', itemId: 'catalyst', ratePerSec: 8, isFluid: false },
      { fromNodeId: 'charge', toNodeId: 'recover', itemId: 'charged', ratePerSec: 4, isFluid: false }
    ]));
    await expect(solver.solve(request(['catalyst', 1]), cycleCatalog)).rejects.toThrow('cannot be balanced');
  });
});
