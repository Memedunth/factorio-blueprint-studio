import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { DagProductionSolver, LinearProductionSolver } from '@fbs/engine';
import type { MaterialRef, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios.js';
import { graphDifference } from '../../tools/engine-bench/src/solverParity.js';

/**
 * `options.suppliedItems`: items that are brought in ready-made. The solver does not plan their production but takes them
 * as a factory input; `LinearProductionSolver` and `HighsProductionSolver` give the same graph.
 */
const catalog = new VanillaCatalog();
const linear = new LinearProductionSolver();
const highs = new HighsProductionSolver();
const sciencePacks = ['automation', 'logistic', 'military', 'chemical', 'production', 'utility'].map((name) => `${name}-science-pack`);

function request(
  targets: Array<[itemId: string, ratePerSecond: number]>, supplied?: readonly (string | MaterialRef)[], set: keyof typeof OPTION_SETS = 'yellow'
): ProductionIntent {
  return {
    targets: targets.map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })),
    options: {
      ...OPTION_SETS[set],
      ...(supplied && { suppliedItems: supplied.map((entry) => (typeof entry === 'string' ? { itemId: entry } : entry)) })
    }
  };
}

const recipes = (graph: ProductionGraphIR) => graph.nodes.map(({ recipeId }) => recipeId);
const raw = (graph: ProductionGraphIR) => Object.fromEntries(graph.rawInputs.map(({ itemId, ratePerSec }) => [itemId, ratePerSec]));
const plates = ['iron-plate', 'copper-plate', 'steel-plate'];

describe('supplied items in the solvers', () => {
  it.each([
    ['processing units from supplied circuits', [['processing-unit', 2]], ['electronic-circuit', 'advanced-circuit']],
    ['science packs from supplied plates', sciencePacks.map((id) => [id, 1]), plates],
    ['a supplied item that several branches use', [['processing-unit', 1], ['utility-science-pack', 0.5]], ['electronic-circuit']],
    ['a supplied item below another one', [['low-density-structure', 1], ['electronic-circuit', 5]], ['copper-plate']],
    ['a supplied product of one recipe with a fluid', [['advanced-circuit', 2], ['low-density-structure', 1]], ['plastic-bar']],
    ['a supplied fuel product of oil processing', [['rocket-fuel', 1]], ['solid-fuel']]
  ] as Array<[string, Array<[string, number]>, string[]]>)('%s: both solvers give one graph, yellow and red', async (_, targets, supplied) => {
    for (const set of ['yellow', 'red'] as const) {
      const intent = request(targets, supplied, set);
      const graph = await linear.solve(intent, catalog);
      expect(graphDifference(graph, await highs.solve(intent, catalog))).toBeUndefined();
      for (const itemId of supplied) {
        const demand = graph.nodes.flatMap(({ inputs }) => inputs).filter((flow) => flow.itemId === itemId)
          .reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
        expect(graph.nodes.some(({ outputs }) => outputs.some((flow) => flow.itemId === itemId)), itemId).toBe(false);
        expect(demand, itemId).toBeGreaterThan(0);
        expect(raw(graph)[itemId], itemId).toBeCloseTo(demand, 9);
      }
    }
  });

  it('takes 20 green and 2 red circuits for a processing unit and drops their chains', async () => {
    const graph = await linear.solve(request([['processing-unit', 2]], ['electronic-circuit', 'advanced-circuit']), catalog);
    expect(raw(graph)).toMatchObject({ 'electronic-circuit': 40, 'advanced-circuit': 4 });
    for (const recipe of ['electronic-circuit', 'advanced-circuit', 'copper-cable', 'plastic-bar', 'copper-plate']) {
      expect(recipes(graph)).not.toContain(recipe);
    }
    // Sulfuric acid is still made on site: it needs its own iron plate.
    expect(recipes(graph)).toEqual(expect.arrayContaining(['sulfuric-acid', 'iron-plate', 'processing-unit']));
  });

  it('gives the DAG solver the same supplied inputs', async () => {
    const intent = request([['electronic-circuit', 15]], ['iron-plate', 'copper-cable']);
    const graph = await new DagProductionSolver().solve(intent, catalog);
    expect(recipes(graph)).toEqual(['electronic-circuit']);
    expect(raw(graph)).toEqual({ 'iron-plate': 15, 'copper-cable': 45 });
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'electronic-circuit').map(({ fromNodeId }) => fromNodeId))
      .toEqual(['RAW_INPUT', 'RAW_INPUT']);
  });

  it('changes nothing without supplied items, with an empty list or with an unused item', async () => {
    const targets: Array<[string, number]> = [['processing-unit', 2]];
    for (const solver of [linear, highs]) {
      const plain = JSON.stringify(await solver.solve(request(targets), catalog));
      expect(JSON.stringify(await solver.solve(request(targets, []), catalog))).toBe(plain);
      expect(JSON.stringify(await solver.solve(request(targets, ['radar']), catalog))).toBe(plain);
      // Ore comes from outside anyway.
      expect(JSON.stringify(await solver.solve(request(targets, ['iron-ore']), catalog))).toBe(plain);
    }
  });

  it.each([
    ['nope', /unknown/], ['electronic-circuit', /production target/], ['petroleum-gas', /fluid/],
    [{ itemId: 'iron-plate', quality: 'rare' }, /normal quality/], [{ itemId: 'iron-plate', temperature: 15 }, /no temperature/]
  ] as Array<[string | MaterialRef, RegExp]>)('refuses %o instead of planning something else', async (entry, message) => {
    const intent = request([['electronic-circuit', 1]], [entry]);
    for (const solver of [linear, highs, new DagProductionSolver()]) await expect(solver.solve(intent, catalog)).rejects.toThrow(message);
  });
});
