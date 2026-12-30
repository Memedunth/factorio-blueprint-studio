import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { buildFactoryGraphView, EngineOrchestrator, ValidationPipeline } from '@fbs/engine';
import type { FactoryGraphView } from '@fbs/engine';
import type { FactoryPlanIR, OptimizationProfile, ProductionIntent } from '@fbs/ir';
import { layoutFactoryGraph } from '../../apps/web/src/components/factoryGraphLayout';

const edgeLabel = ({ itemId, ratePerSec }: FactoryGraphView['edges'][number]) => `${itemId} · ${ratePerSec}/s`;

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const profiles = ['compact', 'cheap'] as const;

function intent(itemId: string, ratePerSec: number, optimizationProfile: OptimizationProfile): ProductionIntent {
  return {
    targets: [{ itemId, ratePerSec }],
    options: {
      gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2,
      outputMode: 'blueprint-book', optimizationProfile
    }
  };
}

function expectConnected(graph: FactoryGraphView) {
  const nodeIds = new Set(graph.nodes.map(({ id }) => id));
  expect(nodeIds.size).toBe(graph.nodes.length);
  expect(new Set(graph.edges.map(({ id }) => id)).size).toBe(graph.edges.length);
  for (const { id, source, target, itemId } of graph.edges) {
    expect(id).toBe(`${source}->${target}:${itemId}`);
    expect(nodeIds.has(source)).toBe(true);
    expect(nodeIds.has(target)).toBe(true);
  }
  for (const node of graph.nodes) {
    if (node.kind !== 'output') expect(graph.edges.some(({ source }) => source === node.id)).toBe(true);
    if (node.kind !== 'input') expect(graph.edges.some(({ target }) => target === node.id)).toBe(true);
  }
}

describe('factory graph from final block links', () => {
  it.each(profiles)('represents 15 green circuits/s in the %s profile', async (profile) => {
    const { factoryGraph, artifact, trace } = await engine.run(intent('electronic-circuit', 15, profile), catalog);
    const blocks = factoryGraph.nodes.filter(({ kind }) => kind === 'block');
    expect(blocks.map(({ blockId }) => blockId)).toEqual(profile === 'compact'
      ? ['iron-plate', 'copper-plate', 'electronic-circuit']
      : ['iron-plate', 'copper-plate', 'copper-cable', 'electronic-circuit']);
    expect(blocks.map(({ layoutId }) => layoutId)).toEqual(artifact.blocks.map(({ spatial }) => spatial.id));
    expect(blocks.at(-1)).toMatchObject({ valid: true, metrics: { machineCount: profile === 'compact' ? 25 : 10 } });
    expect(factoryGraph.edges.find(({ source }) => source === 'block:copper-plate')).toMatchObject({
      target: profile === 'compact' ? 'block:electronic-circuit' : 'block:copper-cable',
      itemId: 'copper-plate', ratePerSec: 22.5, resourceType: 'item'
    });
    const wireEdges = factoryGraph.edges.filter(({ itemId }) => itemId === 'copper-cable');
    if (profile === 'compact') expect(wireEdges).toEqual([]);
    else expect(wireEdges).toMatchObject([{ source: 'block:copper-cable', target: 'block:electronic-circuit', ratePerSec: 45 }]);
    expect(factoryGraph.nodes.filter(({ kind }) => kind === 'output')).toMatchObject([
      { itemId: 'electronic-circuit', ratePerSec: 15, resourceType: 'item' }
    ]);
    expectConnected(factoryGraph);
    expect(buildFactoryGraphView(trace.plan, blocks)).toEqual(factoryGraph);
  });

  it.each(profiles)('connects the blocks for 2 processing units/s in the %s profile', async (profile) => {
    const request = intent('processing-unit', 2, profile);
    const { factoryGraph, trace } = await engine.run(request, catalog);
    const inputs = factoryGraph.nodes.filter(({ kind }) => kind === 'input');
    expect(inputs.map(({ itemId }) => itemId).sort()).toEqual(['coal', 'copper-ore', 'crude-oil', 'iron-ore', 'water']);
    for (const { itemId, isFluid, ratePerSec } of trace.graph.rawInputs) {
      const input = inputs.find((node) => node.itemId === itemId);
      expect(input?.resourceType).toBe(isFluid ? 'fluid' : 'item');
      expect(input?.ratePerSec).toBeCloseTo(ratePerSec);
    }
    expect(factoryGraph.nodes.filter(({ kind }) => kind === 'block')).toHaveLength(profile === 'compact' ? 11 : 12);
    expect(factoryGraph.nodes.filter(({ kind }) => kind === 'output')).toMatchObject([
      { itemId: 'processing-unit', ratePerSec: 2, resourceType: 'item' }
    ]);
    expect(factoryGraph.edges).toHaveLength(profile === 'compact' ? 28 : 29);
    const refinery = 'block:advanced-oil-processing';
    const heavy = 'block:heavy-oil-cracking';
    const light = 'block:light-oil-cracking';
    const crafts = 95 / 97.5;
    for (const [source, target, itemId, rate] of [
      ['input:fluid:crude-oil', refinery, 'crude-oil', 100 * crafts],
      ['input:fluid:water', refinery, 'water', 50 * crafts],
      [refinery, heavy, 'heavy-oil', 25 * crafts],
      ['input:fluid:water', heavy, 'water', 18.75 * crafts],
      [refinery, light, 'light-oil', 45 * crafts],
      [heavy, light, 'light-oil', 18.75 * crafts],
      ['input:fluid:water', light, 'water', 63.75 * crafts],
      [refinery, 'block:plastic-bar', 'petroleum-gas', 55 * crafts],
      [light, 'block:plastic-bar', 'petroleum-gas', 80 - 55 * crafts],
      ['input:fluid:water', 'block:sulfur', 'water', 15],
      [light, 'block:sulfur', 'petroleum-gas', 15],
      ['input:fluid:water', 'block:sulfuric-acid', 'water', 20],
      ['block:sulfuric-acid', 'block:processing-unit', 'sulfuric-acid', 10]
    ] as const) {
      const edge = factoryGraph.edges.find((edge) => edge.source === source && edge.target === target && edge.itemId === itemId);
      expect(edge?.resourceType).toBe('fluid');
      expect(edge?.ratePerSec).toBeCloseTo(rate);
    }
    expect(factoryGraph.edges.filter(({ itemId }) => itemId === 'copper-cable')
      .map(({ target, ratePerSec }) => [target, ratePerSec])).toEqual(profile === 'compact'
      ? []
      : [['block:electronic-circuit', 144]]);
    expectConnected(factoryGraph);
    expect((await engine.run(request, catalog)).factoryGraph).toEqual(factoryGraph);

    const placed = layoutFactoryGraph(factoryGraph, edgeLabel);
    const left = new Map(placed.nodes.map(({ node, position }) => [node.id, position.x]));
    for (const { edge, labelPosition, path } of placed.edges) {
      expect(left.get(edge.source)).toBeLessThan(left.get(edge.target)!);
      expect(Number.isFinite(labelPosition.x) && Number.isFinite(labelPosition.y)).toBe(true);
      expect(path).not.toContain('NaN');
    }
    expect(layoutFactoryGraph(factoryGraph, edgeLabel)).toEqual(placed);
  });

  it('coalesces repeated flows and preserves parallel resources', () => {
    const plan: FactoryPlanIR = {
      blocks: [{ id: 'mixer', label: 'mixer', tags: [], nodes: [], inputs: [], outputs: [] }],
      links: [
        { fromBlockId: 'RAW_INPUT', toBlockId: 'mixer', itemId: 'water', isFluid: true, ratePerSec: 3, laneCount: 1 },
        { fromBlockId: 'RAW_INPUT', toBlockId: 'mixer', itemId: 'water', isFluid: true, ratePerSec: 7, laneCount: 1 },
        { fromBlockId: 'mixer', toBlockId: 'unit', itemId: 'water', isFluid: true, ratePerSec: 4, laneCount: 1 },
        { fromBlockId: 'mixer', toBlockId: 'unit', itemId: 'iron-plate', isFluid: false, ratePerSec: 2, laneCount: 1 }
      ]
    };
    plan.blocks.push({ ...plan.blocks[0]!, id: 'unit', label: 'unit' });
    const metrics = {
      area: 9, machineCount: 1, machineDensity: 1, entityCount: 1, powerPoleCount: 0,
      undergroundBeltCount: 0, undergroundPipeCount: 0, beltLength: 0
    };
    const graph = buildFactoryGraphView(plan, plan.blocks.map(({ id }) => ({
      blockId: id, layoutId: id, width: 3, height: 3, metrics, valid: true
    })));
    expect(graph.edges.map(({ id, ratePerSec }) => [id, ratePerSec])).toEqual([
      ['input:fluid:water->block:mixer:water', 10],
      ['block:mixer->block:unit:water', 4],
      ['block:mixer->block:unit:iron-plate', 2]
    ]);
    expect(graph.nodes[0]).toMatchObject({ kind: 'input', itemId: 'water', ratePerSec: 10 });
  });

  it('includes block-specific validation status and layout IDs in a failed export', async () => {
    const validation = new ValidationPipeline([{
      code: 'TEST',
      validate: ({ id }) => id === 'electronic-circuit'
        ? [{ code: 'TEST', severity: 'error', message: 'Test failure', blockId: id }]
        : []
    }]);
    await expect(new EngineOrchestrator({ validation }).run(intent('electronic-circuit', 15, 'compact'), catalog))
      .rejects.toMatchObject({
        factoryGraph: { nodes: expect.arrayContaining([
          expect.objectContaining({ blockId: 'electronic-circuit', layoutId: 'electronic-circuit', valid: false }),
          expect.objectContaining({ blockId: 'iron-plate', layoutId: 'iron-plate', valid: true })
        ]) },
        layouts: expect.arrayContaining([expect.objectContaining({ id: 'electronic-circuit' })])
      });
  });
});
