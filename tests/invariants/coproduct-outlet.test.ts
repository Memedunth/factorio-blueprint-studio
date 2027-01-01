import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, LinearProductionSolver, simulateFactory } from '@fbs/engine';
import type { LayoutMode, ProductionGraphIR, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { coproductOutletWarnings, lockedCoproducts, solidsWithoutOutlet } from '../../packages/engine/src/solvers/coproductOutlet';
import { CoproductOutletRule } from '../../packages/engine/src/validators/coproductOutletRule';
import { spaceAgeSurfaceOptions } from '../../tools/engine-bench/src/spaceAgeStamps.js';

/**
 * Stone on Vulcanus comes with molten iron and molten copper. Plans that used it exactly gave it no way out: once its belts were
 * full, the lava foundries stopped, the iron was missing, and what would have used the stone waited for that iron. In the
 * simulation `steel-furnace` 1/s stood still for good after 12 minutes, `rail-support` 0.3/s after 50, `rail` 0.3/s after 3.5
 * hours.
 */
const catalog = await loadSpaceAgeCatalog();
const solver = new HighsProductionSolver({ selectLoadouts: true });
const validation = createStampValidation();
const codec = new BlueprintCodec();
const intentOf = (itemId: string, ratePerSecond: number, layoutMode: LayoutMode = 'compact-factory', surfaceId = 'vulcanus'): ProductionIntent =>
  ({ layoutMode, targets: [{ itemId, ratePerSecond }], options: { ...spaceAgeSurfaceOptions(surfaceId, 'yellow'), surfaceId } });
const surplusOf = ({ edges }: ProductionGraphIR, item: string) => edges.filter(({ toNodeId, itemId }) => toNodeId === 'SURPLUS_OUTPUT' && itemId === item);
const errorsOf = (spatial: SpatialBlueprintIR) => validation.run(spatial, catalog).filter(({ severity }) => severity === 'error');
const shape = (spatial: SpatialBlueprintIR) => spatial.entities.map(({ prototypeId, tx, ty, dir, recipeId, splitterInputPriority, splitterOutputPriority }) =>
  [prototypeId, tx, ty, dir, recipeId, splitterInputPriority, splitterOutputPriority].join()).sort();

const node = (id: string, inputs: string[], outputs: string[]): ProductionNode => {
  const flows = (items: string[]) => items.map((itemId) => ({ itemId, ratePerSec: 1, isFluid: itemId.startsWith('molten') || itemId === 'ammonia' }));
  return { id, recipeId: id, machineId: 'foundry', exactMachineCount: 1, ceilMachineCount: 1, inputs: flows(inputs), outputs: flows(outputs) };
};
const iron = node('iron-lava', [], ['molten-iron', 'stone']);
const copper = node('copper-lava', [], ['molten-copper', 'stone']);
const brick = node('brick', ['stone'], ['brick']);

describe('a solid that comes with a fluid', () => {
  it('needs a way out when whatever takes it also waits for what stops with its maker', () => {
    const furnace = [iron, copper, brick, node('steel', ['molten-iron'], ['steel']), node('furnace', ['brick', 'steel'], ['furnace'])];
    // Copper is only there for the stone: its foundry may stop.
    expect(lockedCoproducts(furnace, new Set(['furnace', 'molten-copper']))).toEqual([{ nodeId: 'iron-lava', itemId: 'stone' }]);
    expect(lockedCoproducts([iron, brick, node('sticks', ['molten-iron'], ['stick']), node('rail', ['brick', 'stick'], ['rail'])], new Set(['rail', 'stick'])))
      .toEqual([{ nodeId: 'iron-lava', itemId: 'stone' }]);
  });

  it('needs none when its consumers go on without the fluid, when nothing takes it, or when the fluid leaves through its own port', () => {
    expect(lockedCoproducts([copper, brick], new Set(['brick', 'molten-copper']))).toEqual([]);
    expect(lockedCoproducts([iron, node('plate', ['molten-iron'], ['plate'])], new Set(['plate', 'stone']))).toEqual([]);
    expect(lockedCoproducts([node('separation', [], ['ice', 'ammonia']), node('platform', ['ice', 'ammonia'], ['platform'])], new Set(['platform', 'ammonia']))).toEqual([]);
  });
});

describe('plans on Vulcanus', () => {
  it.each(['steel-furnace', 'military-science-pack', 'production-science-pack', 'electric-furnace', 'rail', 'rail-support', 'rail-ramp', 'concrete', 'boiler',
    'oil-refinery'])('%s: every foundry that the product cannot do without has an outlet for its stone', async (item) => {
    const graph = await solver.solve(intentOf(item, 0.3), catalog);
    expect([...solidsWithoutOutlet(graph)]).toEqual([]);
    const locked = lockedCoproducts(graph.nodes, new Set(graph.edges.filter(({ toNodeId }) => /_OUTPUT$/.test(toNodeId)).map(({ itemId }) => itemId)));
    expect(locked.length).toBeGreaterThan(0);
    for (const { nodeId, itemId } of locked) expect(surplusOf(graph, itemId).map(({ fromNodeId }) => fromNodeId)).toContain(nodeId);
    // What is made is what leaves, by machine and item.
    for (const { id, outputs } of graph.nodes) for (const { itemId, ratePerSec } of outputs) {
      expect(graph.edges.filter((edge) => edge.fromNodeId === id && edge.itemId === itemId).reduce((sum, edge) => sum + edge.ratePerSec, 0), `${id} ${itemId}`).toBeCloseTo(ratePerSec, 6);
    }
    for (const { id, inputs } of graph.nodes) for (const { itemId, ratePerSec } of inputs) {
      expect(graph.edges.filter((edge) => edge.toNodeId === id && edge.itemId === itemId).reduce((sum, edge) => sum + edge.ratePerSec, 0), `${id} ${itemId}`).toBeCloseTo(ratePerSec, 6);
    }
  });

  it('does not make steel in two ways only to use the stone up', async () => {
    const { nodes } = await solver.solve(intentOf('rail', 0.3), catalog);
    expect(nodes.filter(({ outputs }) => outputs.some(({ itemId }) => itemId === 'steel-plate')).map(({ recipeId }) => recipeId)).toEqual(['casting-steel']);
  });

  it('leaves plans alone where the stone may back up', async () => {
    for (const item of ['stone-brick', 'landfill', 'stone-wall']) expect(surplusOf(await solver.solve(intentOf(item, 0.3), catalog), 'stone'), item).toEqual([]);
    expect(surplusOf(await solver.solve(intentOf('ice-platform', 0.3, 'compact-factory', 'aquilo'), catalog), 'ice')).toEqual([]);
  });
});

describe('the solver of the engine', () => {
  it('plans the same way out, so the default engine builds a factory that its own check accepts', { timeout: 120_000 }, async () => {
    const linear = new LinearProductionSolver();
    for (const item of ['steel-furnace', 'military-science-pack', 'rail-support', 'concrete']) expect([...solidsWithoutOutlet(await linear.solve(intentOf(item, 0.3), catalog))], item).toEqual([]);
    const { trace } = await new EngineOrchestrator({ compact: { fastFirst: true } }).run(intentOf('steel-furnace', 0.3), catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const exact = await new LinearProductionSolver({ outlets: false }).solve(intentOf('steel-furnace', 0.3), catalog);
    expect([...solidsWithoutOutlet(exact)]).toEqual(['stone']);
  });
});

describe('what the player is told to take away', () => {
  const surplusNamed = async (item: string, surfaceId = 'vulcanus') =>
    coproductOutletWarnings(await solver.solve(intentOf(item, 0.3, 'compact-factory', surfaceId), catalog)).map(({ message }) => /^Surplus (\S+) has to be taken away/.exec(message)![1]);

  it('the stone, and what uses up the metal that comes with it', async () => {
    expect(await surplusNamed('rail')).toEqual(['stone', 'iron-stick']);
    expect(await surplusNamed('military-science-pack')).toEqual(['stone', 'copper-plate']);
    expect(await surplusNamed('steel-furnace')).toEqual(['stone', 'molten-copper']);
  });

  it('nothing where the stone is a surplus only, or where there is none', async () => {
    expect(await surplusNamed('iron-plate')).toEqual([]);
    expect(await surplusNamed('rail', 'nauvis')).toEqual([]);
  });

  it('because rails stop for good when the iron sticks stay', { timeout: 120_000 }, async () => {
    const { artifact } = await new EngineOrchestrator({ solver, compact: { fastFirst: true } }).run(intentOf('rail', 0.3), catalog);
    const { outputs } = simulateFactory(artifact.blocks[0]!.spatial, catalog, {
      supply: 'unlimited', minSeconds: 7_200, maxSeconds: 7_200, maxEvents: 40_000_000, taken: new Map([['iron-stick', 0.0001]])
    });
    expect(outputs.find(({ itemId }) => itemId === 'rail')!.series.slice(-30).every((rate) => rate === 0)).toBe(true);
  });
});

describe('factories on Vulcanus keep going', () => {
  it('gives each belt of stone of one workshop its own way out', { timeout: 120_000 }, async () => {
    const { artifact } = await new EngineOrchestrator({ solver, compact: { fastFirst: true } }).run(intentOf('rail-ramp', 0.1), catalog);
    const { spatial } = artifact.blocks[0]!;
    expect(spatial.outputs.filter(({ itemId }) => itemId === 'stone').length).toBeGreaterThan(1);
    expect(errorsOf(spatial)).toEqual([]);
    const [first] = spatial.outputs.filter(({ itemId }) => itemId === 'stone');
    const [issue] = new CoproductOutletRule().validate({ ...spatial, outputs: spatial.outputs.filter((port) => port !== first) }, catalog);
    expect(issue).toMatchObject({ code: 'COPRODUCT_NO_OUTLET', severity: 'error' });
    // Only the foundries on that belt.
    expect(issue!.entityIds!.length).toBeLessThan(spatial.entities.filter(({ recipeId }) => recipeId === 'molten-iron-from-lava').length);
  });

  it.each([
    // Before, 0 % after these hours, except for the last one: it shows that on a main bus each of two makers needs its own way out.
    ['steel-furnace', 1, 'compact-factory', 'unlimited', 2], ['military-science-pack', 0.3, 'compact-factory', 'planned', 2],
    ['rail-support', 0.1, 'compact-factory', 'unlimited', 2], ['rail', 0.3, 'main-bus', 'unlimited', 6], ['electric-furnace', 0.1, 'main-bus', 'unlimited', 2]
  ] as const)('%s %d/s, %s: no errors, an exact round trip, the full rate with %s input after %d h', { timeout: 240_000 }, async (item, rate, layoutMode, supply, hours) => {
    const { artifact, trace } = await new EngineOrchestrator({ solver, compact: { fastFirst: true } }).run(intentOf(item, rate, layoutMode), catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(trace.issues.filter(({ code }) => code === 'COPRODUCT_OUTLET')).toHaveLength(2);
    expect(artifact.blocks).toHaveLength(1);
    const { spatial } = artifact.blocks[0]!;
    expect(errorsOf(spatial)).toEqual([]);
    expect(shape(codec.fromDto(codec.decode(artifact.blueprintString), catalog))).toEqual(shape(spatial));
    // The belts that lead out are what the rule looks for.
    const shut = { ...spatial, outputs: spatial.outputs.filter(({ itemId }) => itemId !== 'stone') };
    expect(new CoproductOutletRule().validate(shut, catalog)).toMatchObject([{ code: 'COPRODUCT_NO_OUTLET', severity: 'error' }]);

    const report = simulateFactory(spatial, catalog, { supply, minSeconds: hours * 3_600, maxSeconds: hours * 3_600, maxEvents: 40_000_000 });
    const product = report.outputs.find(({ itemId }) => itemId === item)!;
    expect(product.series.slice(-30).reduce((sum, value) => sum + value, 0) / 30 / product.planned).toBeGreaterThan(0.95);
  });
});
