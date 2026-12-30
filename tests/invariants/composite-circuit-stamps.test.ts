import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii, ThroughputValidationRule
} from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { buildBeltNetwork, inserterEndpoints } from '../../packages/engine/src/grid/beltNetwork';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const engine = new EngineOrchestrator();
const validation = createStampValidation();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book'
};

function assertLayout(bp: SpatialBlueprintIR) {
  const ascii = renderGridToAscii(bp, catalog);
  console.log(ascii);
  expect(ascii).not.toContain('?');
  expect(validation.run(bp, catalog)).toEqual([]);
  expect(codec.fromDto(codec.decode(codec.encode(bp, catalog)), catalog).entities).toEqual(bp.entities);
  return ascii;
}

describe('composite circuit layouts', () => {
  it('connects each of the 3 cable assemblers to its 2 circuit consumers and catches a broken shared transfer', async () => {
    const { artifact } = await engine.run({ targetItem: 'electronic-circuit', targetRate: 3, options }, catalog);
    const bp = artifact.blocks.at(-1)!.spatial;
    assertLayout(bp);
    const { tiles } = buildBeltNetwork(bp, catalog);
    const cables = bp.entities.filter(({ recipeId }) => recipeId === 'copper-cable');
    const circuits = bp.entities.filter(({ recipeId }) => recipeId === 'electronic-circuit');
    const transfers = bp.entities.filter(({ prototypeId }) => prototypeId === 'fast-inserter')
      .map((arm) => ({ arm, ends: inserterEndpoints(arm, tiles) }));
    expect(cables).toHaveLength(3);
    expect(circuits).toHaveLength(2);
    for (const [index, cable] of cables.entries()) {
      const output = transfers.filter(({ ends: [source] }) => source === cable);
      expect(new Set(output.map(({ ends: [, target] }) => target)).size).toBe(index === 1 ? 2 : 1);
      expect(output).toHaveLength(2);
    }
    const missingArm = transfers.find(({ ends: [source] }) => source === cables[1])!.arm;
    const broken = { ...bp, entities: bp.entities.filter(({ id }) => id !== missingArm.id) };
    expect(validation.run(broken, catalog)).toContainEqual(expect.objectContaining({ code: 'THROUGHPUT_LOCAL_SUPPLY' }));
  });

  it.each([
    { count: 6, rate: 6 * 0.75 / 6, unloading: ['fast-inserter', 'fast-inserter'], setup: options },
    { count: 8, rate: 8 * 2.375 * 1.4 / 6, unloading: ['bulk-inserter', 'bulk-inserter', 'bulk-inserter'],
      setup: { ...options, assemblerTier: 3, furnaceTier: 'electric', modulePreset: 'beaconed-t3' } as const }
  ])('supplies $count red assemblers from one local cable machine', async ({ count, rate, unloading, setup }) => {
    const { artifact, trace } = await engine.run({ targetItem: 'advanced-circuit', targetRate: rate, options: setup }, catalog);
    const bp = artifact.blocks.at(-1)!.spatial;
    const ascii = assertLayout(bp);
    expect(ascii.split('\n')[1]).toMatch(/^\.\.>{6}/);
    expect(bp.entities.filter(({ recipeId }) => recipeId === 'advanced-circuit')).toHaveLength(count);
    const cables = bp.entities.filter(({ recipeId }) => recipeId === 'copper-cable');
    expect(cables).toHaveLength(1);
    const { tiles } = buildBeltNetwork(bp, catalog);
    const arms = bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'inserter');
    const unloaders = arms.filter((arm) => inserterEndpoints(arm, tiles)[0] === cables[0]);
    expect(unloaders.map(({ prototypeId }) => prototypeId)).toEqual(unloading);
    expect(bp.ports!.filter(({ direction }) => direction === 'in').map(({ resourceId }) => resourceId).sort())
      .toEqual(['copper-plate', 'electronic-circuit', 'plastic-bar']);
    const productivity = count === 8 ? 1.4 : 1;
    expect(bp.inputs.find(({ itemId }) => itemId === 'copper-plate')?.ratePerSec)
      .toBeCloseTo(2 * rate / productivity ** 2);
    expect(trace.plan.links.filter(({ itemId }) => itemId === 'copper-cable').every(({ toBlockId }) =>
      toBlockId === 'electronic-circuit')).toBe(true);

    const broken = { ...bp, entities: bp.entities.filter(({ id }) => id !== unloaders[0]!.id) };
    expect(validation.run(broken, catalog)).toContainEqual(expect.objectContaining({ code: 'THROUGHPUT_INSERTER' }));
    if (count === 8) {
      const shared = arms.find((arm) => {
        const [pickup, drop] = inserterEndpoints(arm, tiles);
        return pickup?.ty === 1 && drop?.recipeId === 'advanced-circuit';
      })!;
      const slow = { ...bp, entities: bp.entities.map((entity) =>
        entity.id === shared.id ? { ...entity, prototypeId: 'inserter' } : entity) };
      const slowerCatalog = new class extends VanillaCatalog {
        override getEntity(id: string) {
          const prototype = super.getEntity(id);
          // Covers either ingredient by itself, even after the switching allowance.
          return id === 'inserter' ? { ...prototype, beltItemsPerSecond: 1.5 } : prototype;
        }
      }();
      expect(validation.run(slow, slowerCatalog)).toContainEqual(expect.objectContaining({
        code: 'THROUGHPUT_INSERTER', entityIds: [inserterEndpoints(shared, tiles)[1]!.id]
      }));
    }
  });

  it('retains the independent producer when a yellow lane cannot carry the beaconed cable output', async () => {
    const setup = { ...options, beltTier: 'yellow', assemblerTier: 3, furnaceTier: 'electric', modulePreset: 'beaconed-t3' } as const;
    const { trace, artifact } = await engine.run({ targetItem: 'advanced-circuit', targetRate: 1, options: setup }, catalog);
    expect(trace.issues).toEqual([]);
    expect(artifact.blocks.some(({ blockId }) => blockId === 'copper-cable')).toBe(true);
    expect(trace.plan.links).toContainEqual(expect.objectContaining({
      fromBlockId: 'copper-cable', toBlockId: 'advanced-circuit', itemId: 'copper-cable', ratePerSec: expect.closeTo(4 / 1.4)
    }));
  });

  it('rejects a rear feed at the horizontal T and reports a specific overloaded lane', async () => {
    const { artifact } = await engine.run({ targetItem: 'advanced-circuit', targetRate: 0.75, options }, catalog);
    const bp = artifact.blocks.at(-1)!.spatial;
    const rear = { id: bp.entities.length + 1, prototypeId: 'fast-transport-belt', tx: 1, ty: 1, dir: 'E' as const };
    expect(validation.run({ ...bp, entities: [...bp.entities, rear] }, catalog))
      .toContainEqual(expect.objectContaining({ code: 'BELT_FLOW_MIX' }));
    const overloaded = { ...bp, inputs: bp.inputs.map((port) =>
      port.itemId === 'plastic-bar' ? { ...port, ratePerSec: 16 } : port) };
    expect(new ThroughputValidationRule().validate(overloaded, catalog)).toContainEqual(expect.objectContaining({
      code: 'THROUGHPUT_BELT', message: expect.stringContaining('lane carries 16.000 items/s (limit 15)')
    }));
  });
});
