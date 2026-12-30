import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { RecyclerSortingStamp, surfaceCatalogFor } from '@fbs/engine';
import type { BlockSpec, MaterialFlow, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { withScrapMargin } from '../../packages/engine/src/solvers/scrapMargin';

/** Scrap margin for random output: `supercapacitor` 0.1/s gave 0.080/s in the game at average output and 0.100/s with a third above it. */
async function plan(item: string, rate: number, surfaceId = 'fulgora') {
  const base = await loadSpaceAgeCatalog();
  const intent: ProductionIntent = {
    targets: [{ itemId: item, ratePerSecond: rate }], layoutMode: 'main-bus',
    options: { gameVersion: 'space-age', beltTier: 'yellow', outputMode: 'blueprint-book', surfaceId, preferredMachines: [...spaceAgePreferredMachines.fulgora] }
  };
  const graph = await new HighsProductionSolver({ selectLoadouts: true }).solve(intent, base);
  const ctx = { intent, catalog: surfaceCatalogFor(intent, base) };
  const sorterRows = (planned: ProductionGraphIR) => {
    const node = scrapOf(planned);
    const port = (flow: MaterialFlow, side: 'left' | 'right') => ({ ...flow, id: flow.itemId, laneCount: 1, side });
    const block: BlockSpec = { id: node.id, label: node.id, tags: [], nodes: [node],
      inputs: node.inputs.map((flow) => port(flow, 'left')), outputs: node.outputs.map((flow) => port(flow, 'right')) };
    return new RecyclerSortingStamp().rows(block, ctx);
  };
  return { graph, wide: withScrapMargin(graph, ctx), sorterRows };
}
const scrapOf = ({ nodes }: ProductionGraphIR) => nodes.find(({ recipeId }) => recipeId === 'scrap-recycling')!;

describe('scrap margin', () => {
  it('takes more scrap for a rare product and sends the excess to the overflow', async () => {
    const { graph, wide } = await plan('supercapacitor', 0.1);
    const [before, after] = [scrapOf(graph), scrapOf(wide)];
    const factor = after.inputs[0]!.ratePerSec / before.inputs[0]!.ratePerSec;
    expect(factor).toBeGreaterThan(1.15);
    expect(factor).toBeLessThanOrEqual(1.5);
    expect(after.ceilMachineCount).toBeGreaterThanOrEqual(after.exactMachineCount);
    expect(wide.rawInputs.find(({ itemId }) => itemId === 'scrap')!.ratePerSec).toBeCloseTo(after.inputs[0]!.ratePerSec, 9);
    // Consumers keep their flows, and every product of the scrap is taken or destroyed.
    expect(wide.nodes.filter((node) => node !== after)).toEqual(graph.nodes.filter((node) => node !== before));
    for (const { itemId, ratePerSec } of after.outputs) {
      const out = wide.edges.filter((edge) => edge.fromNodeId === after.id && edge.itemId === itemId);
      expect(out.reduce((sum, edge) => sum + edge.ratePerSec, 0), itemId).toBeCloseTo(ratePerSec, 8);
    }
    const used = ({ edges }: ProductionGraphIR) => edges.filter(({ toNodeId, fromNodeId }) => toNodeId !== 'SURPLUS_OUTPUT' && fromNodeId !== 'RAW_INPUT');
    expect(used(wide)).toEqual(used(graph));
  });

  it('adds little to a large flow and no sorter row', async () => {
    const { graph, wide } = await plan('iron-gear-wheel', 20);
    expect(scrapOf(wide).inputs[0]!.ratePerSec / scrapOf(graph).inputs[0]!.ratePerSec).toBeLessThan(1.05);
    // 9.31 of the 9.375 scrap/s one row of overflow recyclers destroys.
    const science = await plan('electromagnetic-science-pack', 0.1);
    expect(scrapOf(science.wide).inputs[0]!.ratePerSec).toBeCloseTo(9.375, 6);
  });

  it.each([
    // The wished 24.33 scrap/s puts fewer recyclers on a row and takes a row more: 133×282 and 5698 entities grew to 136×371 and 8340.
    ['iron-gear-wheel', 5, 22.650057, 23.4375],
    ['low-density-structure', 0.5, 43.478261, 45],
    ['supercapacitor', 0.5, 28.148148, 30.46875],
    ['electromagnetic-science-pack', 0.5, 46.54321, 49.954339],
    // Proven in the game with this much scrap.
    ['supercapacitor', 0.1, 5.62963, 6.815972],
    ['superconductor', 0.5, 5.128205, 6.260482]
  ])('gives %s %d/s no more sorter rows than the plan without the margin', async (item, rate, average, withMargin) => {
    const { graph, wide, sorterRows } = await plan(item, rate);
    expect(sorterRows(wide)).toBeLessThanOrEqual(sorterRows(graph));
    expect(scrapOf(graph).inputs[0]!.ratePerSec).toBeCloseTo(average, 5);
    expect(scrapOf(wide).inputs[0]!.ratePerSec).toBeCloseTo(withMargin, 5);
  });

  it('leaves plans without scrap as they are', async () => {
    const { graph, wide } = await plan('iron-plate', 1, 'nauvis');
    expect(wide).toBe(graph);
  });
});
