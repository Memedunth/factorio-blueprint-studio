import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, RecyclerSortingStamp, renderGridToAscii } from '@fbs/engine';
import { HighsProductionSolver } from '@fbs/solver-highs';
import type { BlockSpec, FactoryPlanIR, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { sorterRows, withoutDisposedSurplus } from '../../packages/engine/src/assemblers/disposedSurplus.js';
import { scarceSupplyLimits } from '../../packages/engine/src/assemblers/workshopLimiters.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/**
 * `electromagnetic-science-pack` on Fulgora as a single factory (stand 2.1.28, 0.1/s: 0.028 packs/s before the changes
 * in both layouts).
 * - surplus destroyed by an overflow recycler does not leave the sorter: no line on the bus, no port on the edge;
 * - closed sorter outputs are valid in both validator cores;
 * - workshops with rounded machine counts on the holmium chain (1 % of scrap, no margin) do not take more than planned;
 * - a module of a copied factory holds one sorter row.
 */
let catalog: DatasetCatalog;
beforeAll(async () => {
  catalog = await loadSpaceAgeCatalog();
});

const options: ProductionIntent['options'] = {
  gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'fulgora',
  preferredMachines: [...spaceAgePreferredMachines.fulgora]
};
const science = (layoutMode: 'main-bus' | 'compact-factory', ratePerSecond: number): ProductionIntent =>
  ({ layoutMode, targets: [{ itemId: 'electromagnetic-science-pack', ratePerSecond }], options });
const engine = () => new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } });

/** A scrap sorter for `crafts` crafts/s and a plan in which the consumer takes `demand` and the rest is surplus. */
function sorter(crafts: number, demand: Record<string, number>) {
  const recipe = catalog.getRecipe('scrap-recycling');
  const machine = catalog.getMachinesForRecipe(recipe)[0]!;
  const exact = crafts * recipe.craftTimeSec / machine.craftingSpeed!;
  const flow = ({ itemId, isFluid, amount }: { itemId: string; isFluid: boolean; amount: number }) => ({ itemId, isFluid, ratePerSec: amount * crafts });
  const node: ProductionNode = {
    id: recipe.id, recipeId: recipe.id, machineId: machine.id, exactMachineCount: exact, ceilMachineCount: Math.ceil(exact),
    inputs: recipe.ingredients.map(flow), outputs: recipe.results.map(flow)
  };
  const port = (side: 'left' | 'right') => (rate: ReturnType<typeof flow>, index: number) => ({ id: `${side}-${index}`, ...rate, laneCount: 1, side });
  const spec: BlockSpec = {
    id: recipe.id, label: recipe.id, nodes: [node], inputs: node.inputs.map(port('left')), outputs: node.outputs.map(port('right')), tags: []
  };
  const spatial: SpatialBlueprintIR = { ...new RecyclerSortingStamp().build(spec, { catalog, intent: { targets: [], options } }), production: spec.nodes };
  const links = node.outputs.flatMap(({ itemId, isFluid, ratePerSec }) => {
    const taken = demand[itemId] ?? 0;
    return [
      { fromBlockId: spec.id, toBlockId: 'consumer', itemId, isFluid, ratePerSec: taken },
      { fromBlockId: spec.id, toBlockId: 'SURPLUS_OUTPUT', itemId, isFluid, ratePerSec: ratePerSec - taken }
    ].filter((link) => link.ratePerSec > 1e-9);
  });
  const plan = { blocks: [spec], links } as unknown as FactoryPlanIR;
  return { plan, block: { spec, spatial } };
}

describe('surplus an overflow recycler destroys', () => {
  it('stays inside the sorter: only the demand keeps links, ports and rates', () => {
    // Three rows: all of the 1 % holmium is taken, one twentieth of the gears (20 %).
    const { plan, block } = sorter(20, { 'holmium-ore': 0.2, 'iron-gear-wheel': 0.2 });
    expect(block.spatial.inputs).toHaveLength(3);
    const voided = withoutDisposedSurplus(plan, [block]);
    expect(voided.plan.links.map(({ toBlockId, itemId }) => `${itemId}>${toBlockId}`).sort())
      .toEqual(['holmium-ore>consumer', 'iron-gear-wheel>consumer']);
    const { spec, spatial } = voided.blocks[0]!;
    expect(voided.plan.blocks[0]).toBe(spec);
    const rates = new Map<string, number>();
    for (const { direction, resourceId, ratePerSecond } of spatial.ports!) if (direction === 'out') rates.set(resourceId, (rates.get(resourceId) ?? 0) + ratePerSecond);
    expect([...rates.keys()].sort()).toEqual(['holmium-ore', 'iron-gear-wheel']);
    expect(rates.get('holmium-ore')).toBeCloseTo(0.2, 8);
    expect(rates.get('iron-gear-wheel')).toBeCloseTo(0.2, 8);
    // A one-row port is enough for the gears; the block entities are the same.
    expect(spatial.ports!.filter(({ resourceId }) => resourceId === 'iron-gear-wheel')).toHaveLength(1);
    expect(spatial.ports!.filter(({ resourceId }) => resourceId === 'holmium-ore')).toHaveLength(3);
    expect(spatial.entities).toBe(block.spatial.entities);
  });

  it('returns the same plan and blocks when nothing voids the surplus', () => {
    const { plan, block } = sorter(1, { 'holmium-ore': 0.01 });
    const plain = { ...block, spatial: { ...block.spatial, entities: block.spatial.entities.filter(({ overflowRecycler }) => !overflowRecycler) } };
    const blocks = [plain];
    const result = withoutDisposedSurplus(plan, blocks);
    expect(result.plan).toBe(plan);
    expect(result.blocks).toBe(blocks);
    expect(sorterRows(blocks)).toBe(1);
    expect(scarceSupplyLimits(plan)).toEqual([]);
  });

  it('counts the rows of a sorter', () => {
    expect(sorterRows([sorter(20, {}).block])).toBe(3);
  });

  const wasm = loadValidatorsModule();
  for (const kernel of [false, true]) it.skipIf(kernel && !wasm)(`closed outputs are valid in the ${kernel ? 'WASM' : 'TypeScript'} validator, a missing overflow recycler is not`, () => {
    const pipeline = kernel ? createStampValidation(createWasmValidatorKernel(wasm!)) : createStampValidation();
    for (const demand of [{ 'holmium-ore': 0.07 }, {}] as Record<string, number>[]) {
      const { plan, block } = sorter(7, demand);
      const { spatial } = withoutDisposedSurplus(plan, [block]).blocks[0]!;
      expect(pipeline.run(spatial, catalog)).toEqual([]);
      // Without overflow recyclers the closed outputs have nowhere to put the product (the rule ignores a block with no output ports at all).
      if (!spatial.outputs.length) continue;
      const stuck = { ...spatial, entities: spatial.entities.filter(({ overflowRecycler }) => !overflowRecycler) };
      expect(pipeline.run(stuck, catalog).map(({ code }) => code)).toContain('THROUGHPUT_INSERTER');
    }
  });
});

describe('electromagnetic science as one factory', () => {
  // Exact measured sizes; before the change both layouts were 148×186 with 4986 entities.
  it.each([['compact-factory', 65 * 112, 1528], ['main-bus', 164 * 174, 3573]] as const)(
    '%s 0.1/s: only the pack leaves and no block hoards holmium', async (layoutMode, area, entities) => {
      const { artifact, trace } = await engine().run(science(layoutMode, 0.1), catalog);
      const { spatial } = artifact.blocks[0]!;
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(spatial.ports!.filter(({ direction }) => direction === 'out').map(({ resourceId }) => resourceId)).toEqual(['electromagnetic-science-pack']);
      expect(spatial.width * spatial.height).toBeLessThanOrEqual(area);
      expect(spatial.entities.length).toBeLessThanOrEqual(entities);
      // One rate limiter each for holmium plate, superconductor and supercapacitor.
      expect(spatial.entities.filter(({ prototypeId }) => prototypeId === 'decider-combinator').length).toBeGreaterThanOrEqual(3);
      expect(renderGridToAscii(spatial, catalog)).toMatch(/[<>^v]/);
      const codec = new BlueprintCodec();
      expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toHaveLength(spatial.entities.length);
    }, 240_000);

  // Without it two copies do not stack, and the main bus is 192×644 with 17 744 entities.
  it('0.5/s copies one-row modules when the count the area asks for has no module', async () => {
    const orchestrator = engine();
    const { artifact } = await orchestrator.run(science('compact-factory', 0.5), catalog);
    const { spatial } = artifact.blocks[0]!;
    expect(orchestrator.lastReplication?.attempts[0]!.outcome).not.toBe('ok');
    expect(orchestrator.lastReplication?.chosen).toBe(5);
    expect(spatial.width * spatial.height).toBeLessThanOrEqual(69 * 545);
    expect(spatial.entities.length).toBeLessThanOrEqual(7420);
  }, 480_000);
});
