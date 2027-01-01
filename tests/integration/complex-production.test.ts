import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { ProductionIntent, RecipePrototype } from '@fbs/ir';
import { buildBeltNetwork, traceConveyors } from '../../packages/engine/src/grid/beltNetwork';

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const codec = new BlueprintCodec();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book'
};
const oilOrder = ['advanced-oil-processing', 'heavy-oil-cracking', 'light-oil-cracking'];
const redOrder = ['iron-plate', 'copper-plate', 'electronic-circuit', ...oilOrder, 'plastic-bar', 'advanced-circuit'];
const blueOrder = [...redOrder, 'sulfur', 'sulfuric-acid', 'processing-unit'];
const chemical = new Set(['plastic-bar', 'sulfur', 'sulfuric-acid']);
const complex = new Set(['advanced-circuit', 'processing-unit']);
const machineCategories = new Set(['furnace', 'assembler', 'chemical-plant', 'oil-refinery']);

describe('complex production books', () => {
  it.each([
    ['advanced-circuit', 5, redOrder, [16, 40, 17, 7, 6, 2, 5, 5, 40], [16, 40, 18, 6, 2, 5, 6, 47]],
    ['processing-unit', 2, blueOrder, [78, 128, 54, 32, 5, 2, 5, 4, 32, 1, 1, 27], [78, 128, 80, 5, 2, 5, 4, 38, 1, 1, 27]]
  ] as const)('builds and round-trips the full %s book at %s/s', async (itemId, ratePerSec, order, counts, placedCounts) => {
    const intent = { targets: [{ itemId, ratePerSec }], options };
    const { artifact, trace } = await engine.run(intent, catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(trace.plan.blocks.map(({ id }) => id)).toEqual(order);
    expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(order);
    expect(trace.graph.nodes.map(({ ceilMachineCount }) => ceilMachineCount)).toEqual(counts);
    expect(trace.graph.rawInputs.map(({ itemId }) => itemId)).not.toContain('petroleum-gas');
    expect(trace.graph.rawInputs.find(({ itemId }) => itemId === 'crude-oil')?.ratePerSec)
      .toBeCloseTo((itemId === 'processing-unit' ? 95 : 100) * 100 / 97.5);

    const book = codec.decodeBook(artifact.blueprintString).blueprint_book.blueprints;
    expect(book).toHaveLength(order.length);
    for (const [index, { spatial, blueprintString, blockId, label }] of artifact.blocks.entries()) {
      const { blueprint } = codec.decode(blueprintString);
      expect(book[index]).toEqual({ index, blueprint });
      expect(blueprint.label).toBe(label);
      expect(codec.fromDto({ blueprint }, catalog).entities).toEqual(spatial.entities);
      expect(blueprint.wires?.filter(([, connector]) => connector === 5).map(([from, , to]) => [from, to]))
        .toEqual((spatial as WiredBlueprint).powerConnections);
      expect(blueprint.wires?.filter(([, connector]) => connector === 1) ?? []).toEqual(spatial.wires ?? []);
      expect(spatial.entities.filter(({ prototypeId }) => machineCategories.has(catalog.getEntity(prototypeId).category)))
        .toHaveLength(placedCounts[index]!);

      const ascii = renderGridToAscii(spatial, catalog);
      if (chemical.has(blockId)) {
        expect(trace.selectedStamps[blockId]?.stampId).toBe(blockId === 'plastic-bar' ? 'double-sided-chemical-plant' : 'chemical-plant');
        expect(ascii).toMatch(/C{3}/);
        expect(ascii).toContain('o');
      }
      if (complex.has(blockId)) {
        expect(trace.selectedStamps[blockId]?.stampId).toBe(blockId === 'processing-unit' ? 'compact-fluid-assembler' : 'local-cable-circuit');
        expect(ascii).toMatch(/A{3}/);
        expect(ascii).toContain('L');
      }
      for (const port of [...spatial.inputs, ...spatial.outputs]) {
        if (!port.isFluid) expect(port.ratePerSec).toBeLessThanOrEqual(catalog.getBeltThroughput(options.beltTier));
      }
    }

    if (itemId === 'processing-unit') {
      expect(trace.graph.rawInputs.find(({ itemId }) => itemId === 'water')?.ratePerSec).toBeCloseTo(35 + 132.5 * 95 / 97.5);
      const acid = artifact.blocks.find(({ blockId }) => blockId === 'sulfuric-acid')!.spatial;
      expect(acid.inputs.map(({ itemId }) => itemId).sort()).toEqual(['iron-plate', 'sulfur', 'water']);
      expect(acid.outputs).toMatchObject([{ itemId: 'sulfuric-acid', isFluid: true, ratePerSec: 10 }]);
      expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
    }
  });

  it('crosses surface petroleum branches with a separate underground water manifold', async () => {
    const { artifact } = await engine.run({ targets: [{ itemId: 'sulfur', ratePerSec: 5 }], options }, catalog);
    const layout = artifact.blocks.at(-1)!.spatial;
    const ascii = renderGridToAscii(layout, catalog);
    expect(ascii).toContain('→o←');
    expect(layout.inputs).toMatchObject([{ itemId: 'water', isFluid: true }, { itemId: 'petroleum-gas', isFluid: true }]);
    expect(layout.entities.filter(({ prototypeId }) => prototypeId === 'pipe-to-ground')).toHaveLength(4);
  });

  it('feeds a four-solid-input recipe from two separate half-belt pairs', async () => {
    const recipe: RecipePrototype = {
      id: 'four-input-recipe', category: 'crafting', craftTimeSec: 2,
      ingredients: ['a', 'b', 'c', 'd'].map((itemId) => ({ itemId, amount: 1, isFluid: false })),
      results: [{ itemId: 'four-input-recipe', amount: 1, isFluid: false }]
    };
    const testCatalog = new class extends VanillaCatalog {
      getRecipe(id: string) { return id === recipe.id ? recipe : super.getRecipe(id); }
      getRecipesProducing(id: string) { return id === recipe.id ? [recipe] : super.getRecipesProducing(id); }
    }();
    const { artifact, trace } = await engine.run({ targets: [{ itemId: recipe.id, ratePerSec: 1 }], options }, testCatalog);
    const spatial = artifact.blocks[0]!.spatial;
    const ascii = renderGridToAscii(spatial, testCatalog);
    expect(trace.issues).toEqual([]);
    expect(trace.selectedStamps[recipe.id]?.stampId).toBe('half-belt-assembler');
    expect(spatial.inputs.map(({ itemId }) => itemId).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(new Set(spatial.inputs.map(({ offsetTile }) => offsetTile)).size).toBe(4);
    const { atPort, next, previous } = buildBeltNetwork(spatial, testCatalog);
    const merges = spatial.inputs.map((port) => traceConveyors(atPort(port), next)
      .find(({ id }) => previous.get(id)?.length === 2)!);
    expect(merges.map(({ tx, dir }) => [tx, dir])).toEqual(Array.from({ length: 4 }, () => [2, 'E']));
    expect(new Set(merges.map(({ id }) => id)).size).toBe(2);
    expect(spatial.entities.some(({ undergroundType }) => undergroundType)).toBe(false);
    expect(codec.fromDto(codec.decode(artifact.blocks[0]!.blueprintString), testCatalog).entities).toEqual(spatial.entities);
    console.log(ascii);
  });

  it('shares upstream blocks when both circuit targets are requested in one book', async () => {
    const { artifact, trace } = await engine.run({
      targets: [{ itemId: 'processing-unit', ratePerSec: 2 }, { itemId: 'advanced-circuit', ratePerSec: 5 }],
      options: { ...options, assemblerTier: 3 }
    }, catalog);
    expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(blueOrder);
    expect(trace.issues).toEqual([]);
    expect(trace.graph.nodes.find(({ id }) => id === 'advanced-circuit')?.outputs).toMatchObject([{ ratePerSec: 9 }]);
    expect(trace.graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT')).toMatchObject([
      { itemId: 'processing-unit', ratePerSec: 2 }, { itemId: 'advanced-circuit', ratePerSec: 5 }
    ]);
  });
});
