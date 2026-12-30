import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { LinearProductionSolver } from '@fbs/engine';
import type { ProductionGraphIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';
import { catalogItems } from '../../tools/engine-bench/src/sweep.js';
import {
  catalogPassIntents, compareSolvers, goldenParityRequests
} from '../../tools/engine-bench/src/solverParity.js';

/**
 * `HighsProductionSolver` without integer machines gives the same graphs as `LinearProductionSolver` on the requests of
 * the solver golden tests, the scoreboard scenarios and the catalog sweep. Numbers agree with a relative tolerance of
 * 1e-9 (in fact up to 4e-12: the last digit after `toPrecision(14)`), the structure exactly. The table and the
 * measurements come from `npm run bench:solver`.
 */
const catalog = new VanillaCatalog();
const linear = new LinearProductionSolver();
const highs = new HighsProductionSolver();
const now = () => 0;

describe('HighsProductionSolver parity with LinearProductionSolver', () => {
  it.each(goldenParityRequests(catalog))('golden: $label', async ({ label, intent, catalog: requestCatalog }) => {
    const cell = await compareSolvers(label, intent, requestCatalog, linear, highs, now);
    expect(['identical', 'equal-within-tolerance', 'both-throw'], cell.detail).toContain(cell.verdict);
  });

  it('bench scenarios', { timeout: 60_000 }, async () => {
    const mismatches = [];
    for (const { id, intent } of SCENARIOS) {
      const cell = await compareSolvers(id, intent, catalog, linear, highs, now);
      if (cell.verdict !== 'identical' && cell.verdict !== 'equal-within-tolerance') mismatches.push(cell);
    }
    expect(mismatches).toEqual([]);
  });

  it('catalog pass: every recipe product at 0.1 and 1/s, yellow and red', { timeout: 120_000 }, async () => {
    const requests = catalogPassIntents(catalogItems(catalog.listRecipes()));
    expect(requests.length).toBeGreaterThan(700);
    const mismatches = [];
    for (const { label, intent } of requests) {
      const cell = await compareSolvers(label, intent, catalog, linear, highs, now);
      if (cell.verdict !== 'identical' && cell.verdict !== 'equal-within-tolerance') mismatches.push(cell);
    }
    expect(mismatches).toEqual([]);
  });

  it('breaks ties toward the earlier recipe whatever the HiGHS strategy', async () => {
    const tie = goldenParityRequests(catalog).find(({ label }) => label.startsWith('tie'))!;
    const recipes = (graph: ProductionGraphIR) => graph.nodes.map(({ id }) => id);
    expect(recipes(await linear.solve(tie.intent, tie.catalog))).toEqual(['make-a', 'via-a']);
    for (const highsOptions of [{}, { presolve: 'off', simplex_strategy: 4 }, { solver: 'ipm' }]) {
      expect(recipes(await new HighsProductionSolver({ highsOptions }).solve(tie.intent, tie.catalog))).toEqual(['make-a', 'via-a']);
    }
  });

  it('gives byte-identical graphs on repeated runs', async () => {
    for (const { intent, catalog: requestCatalog } of goldenParityRequests(catalog).slice(3, 9)) {
      const first = JSON.stringify(await highs.solve(intent, requestCatalog));
      expect(JSON.stringify(await new HighsProductionSolver().solve(intent, requestCatalog))).toBe(first);
    }
  });
});

describe('HighsProductionSolver with integer machine counts', () => {
  const yellow = goldenParityRequests(catalog)[0]!.intent.options;
  const area = (graph: ProductionGraphIR) => graph.nodes.reduce((sum, { machineId, ceilMachineCount }) => {
    const { baseWidth, baseHeight } = catalog.getEntity(machineId);
    return sum + baseWidth * baseHeight * ceilMachineCount;
  }, 0);

  it('keeps the LP plan when machine area ranks after raw imports', async () => {
    const integer = new HighsProductionSolver({ integerMachines: true });
    expect(integer.id).toBe('highs-production-solver:integer-after-raw');
    for (const { intent, catalog: requestCatalog } of goldenParityRequests(catalog).filter(({ label }) => !label.includes('unbalanced'))) {
      const reference = await linear.solve(intent, requestCatalog);
      const graph = await integer.solve(intent, requestCatalog);
      expect(graph.nodes.map(({ id, ceilMachineCount }) => [id, ceilMachineCount]))
        .toEqual(reference.nodes.map(({ id, ceilMachineCount }) => [id, ceilMachineCount]));
    }
  });

  it('trades crude oil for fewer machines when machine area ranks first', async () => {
    const intent = { targets: [{ itemId: 'rocket-fuel', ratePerSecond: 1 }], options: yellow };
    const reference = await linear.solve(intent, catalog);
    const graph = await new HighsProductionSolver({ integerMachines: true, machineAreaPriority: 'before-raw' }).solve(intent, catalog);
    // 38 machines, 454 tiles; 129.41/s of oil.
    expect([area(reference), area(graph)]).toEqual([472, 454]);
    expect(graph.nodes.map(({ id }) => id)).toContain('solid-fuel-from-heavy-oil');
    expect(graph.nodes.map(({ id }) => id)).not.toContain('heavy-oil-cracking');
    const crude = (g: ProductionGraphIR) => g.rawInputs.find(({ itemId }) => itemId === 'crude-oil')!.ratePerSec;
    expect(crude(reference)).toBeCloseTo(120.547945, 5);
    expect(crude(graph)).toBeCloseTo(129.411765, 5);
    for (const { exactMachineCount, ceilMachineCount } of graph.nodes) {
      expect(ceilMachineCount).toBe(Math.ceil(exactMachineCount - 1e-9));
    }
    expect(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT')).toMatchObject([{ itemId: 'rocket-fuel', ratePerSec: 1 }]);
  });

  it('never needs more machine area than the LP plan when machine area ranks first', async () => {
    const integer = new HighsProductionSolver({ integerMachines: true, machineAreaPriority: 'before-raw' });
    for (const { label, intent, catalog: requestCatalog } of goldenParityRequests(catalog)) {
      if (requestCatalog !== catalog) continue;
      const reference = await linear.solve(intent, requestCatalog);
      expect(area(await integer.solve(intent, requestCatalog)), label).toBeLessThanOrEqual(area(reference));
    }
  });

  it('prefers the direct recipe over the catalytic cycle when machine area ranks first', async () => {
    const cycle = goldenParityRequests(catalog).find(({ label }) => label === 'catalytic cycle: product 4/s')!;
    const graph = await new HighsProductionSolver({ integerMachines: true, machineAreaPriority: 'before-raw' })
      .solve(cycle.intent, cycle.catalog);
    expect(graph.nodes.map(({ id, ceilMachineCount }) => [id, ceilMachineCount])).toEqual([['direct', 6]]);
    expect(graph.rawInputs).toEqual([{ itemId: 'ore', ratePerSec: 20, isFluid: false }]);
  });
});
