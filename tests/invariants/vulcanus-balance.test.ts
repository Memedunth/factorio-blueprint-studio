import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import type { ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { spaceAgeSurfaceOptions } from '../../tools/engine-bench/src/spaceAgeStamps.js';

const catalog = await loadSpaceAgeCatalog();
const solver = new HighsProductionSolver({ selectLoadouts: true });
const plan = (surfaceId: string, itemId: string, ratePerSecond: number): Promise<ProductionGraphIR> => {
  const intent: ProductionIntent = { targets: [{ itemId, ratePerSecond }], options: { ...spaceAgeSurfaceOptions(surfaceId, 'yellow'), surfaceId } };
  return solver.solve(intent, catalog);
};
const machines = ({ nodes }: ProductionGraphIR) => nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0);
const surplus = ({ edges }: ProductionGraphIR) => edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT');

/**
 * Stone on Vulcanus comes only with molten metal. A plan without any surplus burned the extra metal in a ring of
 * sulfuric acid: 1127 machines for 1/s of `military-science-pack`, 89 for 1/s of `concrete`.
 */
describe('a plan without surplus must not cost many times more machines', () => {
  it.each([['military-science-pack', 1, 40], ['concrete', 1, 10], ['rail-support', 0.1, 20]] as const)(
    'vulcanus %s %f/s takes at most %i machines and leaves only solid surplus', async (item, rate, limit) => {
      const graph = await plan('vulcanus', item, rate);
      expect(machines(graph)).toBeLessThanOrEqual(limit);
      expect(surplus(graph).length).toBeGreaterThan(0);
      expect(surplus(graph).every(({ isFluid }) => !isFluid)).toBe(true);
      expect(graph.nodes.some(({ recipeId }) => recipeId === 'sulfuric-acid')).toBe(false);
    });

  it('keeps the plan without surplus where it is cheap', async () => {
    expect(surplus(await plan('nauvis', 'plastic-bar', 1))).toEqual([]);
  });

  // Without surplus this plan used up the stone that comes with the molten iron it needs, and the factory stopped for good (`coproduct-outlet.test.ts`).
  it('leaves a little stone and the spare copper of production science, and no fluid', async () => {
    const left = surplus(await plan('vulcanus', 'production-science-pack', 1));
    expect([...new Set(left.map(({ itemId }) => itemId))].sort()).toEqual(['copper-plate', 'stone']);
    expect(left.filter(({ itemId }) => itemId === 'stone').reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeLessThan(0.25);
  });
});
