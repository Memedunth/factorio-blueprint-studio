import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, defaultWorkshopLimits, EngineOrchestrator, groupWorkshops } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const blue: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'blue', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
};
const red: ProductionIntent['options'] = { ...blue, beltTier: 'red' };

async function bookGroups(intent: ProductionIntent, limits = defaultWorkshopLimits) {
  const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
  const built = artifact.blocks.map(({ blockId, spatial }) => ({ spec: trace.plan.blocks.find(({ id }) => id === blockId)!, spatial }));
  const area = new Map(built.map(({ spec, spatial }) => [spec.id, spatial.width * spatial.height]));
  return { built, plan: trace.plan, area, groups: groupWorkshops(built, trace.plan, catalog.getBeltThroughput(intent.options.beltTier), limits) };
}

describe('workshops', () => {
  it('opens units by stamp area as well as block count on a high-rate plan (research 1000/60 /s, blue)', async () => {
    const intent: ProductionIntent = { targets: [{ itemId: 'research', ratePerSec: 1000 / 60 }], options: blue };
    // Without the top-level cap the grouping shows every workshop it would make.
    const { built, area, groups } = await bookGroups(intent, { ...defaultWorkshopLimits, maxUnits: Infinity });
    expect(groups).toBeDefined();
    const covered = groups!.flatMap(({ blockIds }) => blockIds).sort();
    expect(covered).toEqual(built.map(({ spec }) => spec.id).sort());
    for (const { blockIds } of groups!) {
      const tiles = blockIds.reduce((sum, id) => sum + area.get(id)!, 0);
      if (blockIds.length > 1) {
        expect(blockIds.length).toBeLessThanOrEqual(defaultWorkshopLimits.maxBlocks);
        expect(tiles).toBeLessThanOrEqual(defaultWorkshopLimits.maxBookTiles);
      }
    }
    // A block larger than the limit stays a one-block workshop.
    const large = built.filter(({ spatial }) => spatial.width * spatial.height > defaultWorkshopLimits.maxBookTiles);
    expect(large.length).toBeGreaterThan(0);
    for (const { spec } of large) expect(groups!.find(({ blockIds }) => blockIds.includes(spec.id))!.blockIds).toEqual([spec.id]);
    // With the cap of 12 top-level workshops this plan is too coarse to group: the ladder goes to the main bus.
    expect((await bookGroups(intent)).groups).toBeUndefined();
  }, 60_000);

  it('groups research 1/s red deterministically: hubs apart from product subtrees', async () => {
    const intent: ProductionIntent = { targets: [{ itemId: 'research', ratePerSec: 1 }], options: red };
    const first = await bookGroups(intent);
    const second = await bookGroups(intent);
    expect(second.groups).toEqual(first.groups);
    const byBlock = new Map(first.groups!.flatMap((group) => group.blockIds.map((id) => [id, group] as const)));
    expect(first.groups!.length).toBeLessThanOrEqual(defaultWorkshopLimits.maxUnits);
    // Shared intermediates (plates, circuits, oil) never sit in a product workshop.
    for (const id of ['iron-plate', 'copper-plate', 'electronic-circuit', 'advanced-oil-processing']) expect(byBlock.get(id)!.kind).toBe('hub');
    expect(byBlock.get('utility-science-pack')!.blockIds).toEqual(expect.arrayContaining(['flying-robot-frame', 'processing-unit', 'battery']));
    expect(byBlock.get('research')!.blockIds).toEqual(['research']);
  }, 60_000);

  it('builds research 1/s red in compact-factory from workshops with zero errors (budget: exact measured values)', async () => {
    const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId: 'research', ratePerSec: 1 }], options: red };
    const engine = new EngineOrchestrator();
    const { artifact, trace } = await engine.run(intent, catalog);
    const bp = artifact.blocks[0]!.spatial;
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    // The main bus takes 406×143 = 58 058 tiles and 10 146 entities; workshops without port sides
    // 156×216 = 33 696 and 5 129; with port sides facing their partners 211×117 = 24 687 and 5 078.
    expect([bp.width, bp.height]).toEqual([211, 117]);
    expect(bp.entities.length).toBe(5078);
    // Inner blocks stay in the composition with absolute coordinates: every block of the plan, once.
    const blocks = (bp as unknown as { composition: { blocks: Array<{ id: string }> } }).composition.blocks.map(({ id }) => id).sort();
    expect(blocks).toEqual(trace.plan.blocks.map(({ id }) => id).sort());
    expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toEqual(bp.entities);
    const again = await new EngineOrchestrator().run(intent, catalog);
    expect(again.artifact.blueprintString).toBe(artifact.blueprintString);
  }, 120_000);
});
