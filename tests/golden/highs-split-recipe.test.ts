import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, buildProductionModel, EngineOrchestrator, productionGraphFromRates } from '@fbs/engine';
import type { IProductionSolver, LayoutMode, ProductionGraphIR, ProductionIntent } from '@fbs/ir';

/**
 * With `selectLoadouts` the optimum may split a recipe between two loadouts, and the graph gets the nodes `iron-plate`
 * and `iron-plate#2` with the same `recipeId`. The graph is built the same way as in `HighsProductionSolver`
 * (`buildProductionModel` with variants and `productionGraphFromRates`), with the split given explicitly, and goes
 * through the whole pipeline in every output mode: 0 validation errors and a codec round-trip.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

const intent = (layoutMode: LayoutMode): ProductionIntent => ({
  layoutMode,
  targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }],
  options: {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    modulePreset: 'beaconed-t3', beaconDensity: 8, optimizationProfile: 'ups'
  }
});

/** Half of the plates use the request loadout (productivity modules and beacons), half none (no modules, no beacons). */
function splitGraph(request: ProductionIntent): ProductionGraphIR {
  const model = buildProductionModel(request, catalog, { loadoutVariants: true })!;
  const rates = Array<number>(model.matrix[0]!.length).fill(0);
  const variants = model.columns.flatMap((column, index) => (column.recipe.id === 'iron-plate' ? [index] : []));
  const [own, bare] = [variants[0]!, variants.find((index) => !model.columns[index]!.loadout.beaconCount && !model.columns[index]!.loadout.items)!];
  let ore = 0;
  for (const index of [own, bare]) {
    const column = model.columns[index]!;
    const perCraft = column.results.find(({ itemId }) => itemId === 'iron-plate')!.amount;
    rates[index] = 15 / perCraft;
    ore += rates[index]! * column.ingredients.find(({ itemId }) => itemId === 'iron-ore')!.amount;
  }
  rates[model.columns.length + model.rawItems.indexOf('iron-ore')] = ore;
  return productionGraphFromRates(model, rates);
}

/** A solver that returns a ready graph: this way the split is sure to get into the pipeline. */
const fixedSolver = (graph: ProductionGraphIR): IProductionSolver => ({ id: 'fixed-split', solve: async () => graph });

describe('a recipe split between two loadouts', () => {
  it('yields two nodes of one recipe with different loadouts', () => {
    const graph = splitGraph(intent('modular'));
    expect(graph.nodes.map(({ id, recipeId, beaconCount }) => [id, recipeId, beaconCount ?? 0])).toEqual([
      ['iron-plate', 'iron-plate', 8], ['iron-plate#2', 'iron-plate', 0]
    ]);
    const output = graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    expect(output).toBeCloseTo(30, 9);
  });

  it.each(['modular', 'compact-factory', 'main-bus'] as const)('%s: builds without validation errors and round-trips the codec', { timeout: 120_000 }, async (layoutMode) => {
    const request = intent(layoutMode);
    const engine = new EngineOrchestrator({ solver: fixedSolver(splitGraph(request)) });
    const { artifact, trace } = await engine.run(request, catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(trace.graph.nodes.map(({ id }) => id)).toEqual(['iron-plate', 'iron-plate#2']);
    expect(artifact.blocks.length).toBeGreaterThan(0);
    for (const { spatial } of artifact.blocks) {
      expect(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog).entities).toEqual(spatial.entities);
    }
    // Both loadouts are in the blueprint: machines with beacons and without.
    const furnaces = artifact.blocks.flatMap(({ spatial }) => spatial.entities.filter(({ prototypeId }) => prototypeId === 'electric-furnace'));
    expect(furnaces.some(({ items }) => items?.length)).toBe(true);
    expect(furnaces.some(({ items }) => !items?.length)).toBe(true);
  });
});
