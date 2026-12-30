import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import { noWidening, routeChannelFloorplan, widenAt } from '../../packages/engine/src/assemblers/compactRouteChannels.js';
import type { Floorplan } from '../../packages/engine/src/assemblers/compactFloorplan.js';
import { areaBreakdown } from '../../tools/engine-bench/src/breakdown.js';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';

/**
 * Channel and margin widths of the compact factory from the routes of the first routing
 * (`EngineOptions.compact.channelsFromRoutes`, on by default), and the scoreboard area split used to measure it.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const intentOf = (id: string) => SCENARIOS.find((scenario) => scenario.id === id)!.intent;

/** The mechanisms are measured separately here: without options the blueprint has `channelsFromRoutes` and `packingSearch` off. */
async function build(id: string, compact: { channelsFromRoutes?: boolean; channelsInWorkshops?: boolean; channelsWiden?: boolean } = {}) {
  const options = { channelsFromRoutes: false, packingSearch: false, ...compact };
  const { artifact, trace } = await new EngineOrchestrator({ compact: options }).run(intentOf(id), catalog);
  expect(artifact.blocks).toHaveLength(1);
  return { artifact, trace, bp: artifact.blocks[0]!.spatial as CompactBlueprint };
}

describe('area breakdown (A.1)', () => {
  it('puts every tile of the factory into exactly one row', async () => {
    const { bp } = await build('ec15-yellow-compact');
    const b = areaBreakdown(bp, catalog)!;
    const corridor = b.corridor.belt + b.corridor.pipe + b.corridor.pole + b.corridor.other;
    expect(b.area).toBe(bp.width * bp.height);
    expect(b.stampTiles + corridor + b.empty - b.stampEmpty).toBe(b.area);
    expect(b.channelExcess + b.channelUsed + b.marginExcess + b.marginUsed + b.holes).toBe(b.empty - b.stampEmpty);
    // The reference numbers are based on this split.
    expect(b).toMatchObject({ area: 2_990, stampTiles: 1_454, empty: 1_599, channelExcess: 100, marginExcess: 379, holes: 386 });
  }, 60_000);
});

describe('channels from routed tracks (A.4, mechanism b)', () => {
  it('narrows chemical-pack-red-compact without errors, deterministically, and round-trips through the codec', async () => {
    const before = await build('chemical-pack-red-compact');
    const after = await build('chemical-pack-red-compact', { channelsFromRoutes: true });
    const again = await build('chemical-pack-red-compact', { channelsFromRoutes: true });
    const { bp, trace, artifact } = after;
    expect(bp.width * bp.height).toBeLessThan(before.bp.width * before.bp.height);
    expect(bp.width * bp.height).toBe(5_767);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(again.artifact.blueprintString).toBe(artifact.blueprintString);
    expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toEqual(bp.entities);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).not.toContain('?');
    expect(ascii.split('\n')).toHaveLength(bp.height);
    // Only channels and margins narrow: the blocks are the same, each with its own size.
    expect(bp.composition.blocks.map(({ id, width, height }) => [id, width, height]))
      .toEqual(before.bp.composition.blocks.map(({ id, width, height }) => [id, width, height]));
  }, 120_000);

  it('keeps the current blueprint when narrowing cannot route (ec15-yellow-compact)', async () => {
    const before = await build('ec15-yellow-compact');
    const after = await build('ec15-yellow-compact', { channelsFromRoutes: true });
    expect(after.artifact.blueprintString).toBe(before.artifact.blueprintString);
  }, 60_000);
});

describe('channel compaction keeps facing ports apart', () => {
  // A (12×12) top left; C (10×10) under A; B (10×10) right of C with a port on the west. A pass along x puts B
  // after C, that is, tight against the right edge of A (gap 0), because A and B then shared no rows. A pass along y
  // used to lift B into A's rows, and B's port ended up tight against A (the source of `Blocked port` on
  // `pu2-red-compact-dauto`).
  const port = { id: 'in', side: 'W', tx: 0, ty: 4, direction: 'in', resourceId: 'iron-plate', kind: 'item', ratePerSecond: 1, capacity: 15 };
  const block = (tx: number, ty: number, width: number, height: number, ports: unknown[] = []) =>
    ({ tx, ty, spatial: { width, height, ports, entities: [] } }) as unknown as Floorplan['blocks'][number];
  const floorplan: Floorplan = {
    blocks: [block(3, 3, 12, 12), block(3, 20, 10, 10), block(16, 20, 10, 10, [port])], width: 30, height: 34, cost: 0
  };
  const routed = { entities: [] } as unknown as CompactBlueprint;
  const tier = { base: 2, factor: 0.5, border: 3 };

  it('keeps a block with a port facing its neighbour out of the neighbour rows', () => {
    const narrow = routeChannelFloorplan(floorplan, routed, { left: 0, top: 0 }, tier, catalog, 1)!;
    expect(narrow).toBeDefined();
    const [a, , b] = narrow.blocks.map(({ tx, ty, spatial }) => ({ tx, ty, right: tx + spatial.width, bottom: ty + spatial.height }));
    const shareRows = a!.ty < b!.bottom && b!.ty < a!.bottom;
    // Either B stays in other rows, or between A and B's port there is a port exit and a turn (at least 2).
    expect(!shareRows || b!.tx - a!.right >= 2).toBe(true);
    expect(narrow.width * narrow.height).toBeLessThan(floorplan.width * floorplan.height);
  });
});

describe("channel widening near a routing failure", () => {
  // Three blocks: A and B in one row with an x channel between them, C under A with a y channel; a margin of 3 tiles around.
  const block = (tx: number, ty: number, width: number, height: number) =>
    ({ tx, ty, spatial: { width, height } }) as unknown as Floorplan['blocks'][number];
  const narrow: Floorplan = { blocks: [block(3, 3, 10, 10), block(16, 3, 10, 10), block(3, 16, 10, 10)], width: 29, height: 29, cost: 0 };

  it('widens only the channel the failure points lie in', () => {
    const widening = noWidening();
    expect(widenAt(narrow, [{ tx: 14, ty: 6 }], widening, 2, 0)).toBe(true);
    expect([...widening.gaps]).toEqual([['x:0,1', 2]]);
    expect(widening.lead).toEqual({ x: 0, y: 0 });
    expect(widening.trail).toEqual({ x: 0, y: 0 });
    expect(widenAt(narrow, [{ tx: 14, ty: 6 }], widening, 2, 0)).toBe(true);
    expect(widening.gaps.get('x:0,1')).toBe(4);
  });

  it('widens every channel and margin inside the box between two failing mouths', () => {
    const widening = noWidening();
    expect(widenAt(narrow, [{ tx: 1, ty: 14 }, { tx: 14, ty: 6 }], widening, 2, 0)).toBe(true);
    expect([...widening.gaps].sort()).toEqual([['x:0,1', 2], ['y:0,2', 2]]);
    expect(widening.lead).toEqual({ x: 2, y: 0 });
  });

  it('adds nothing without failure points', () => {
    const widening = noWidening();
    expect(widenAt(narrow, [], widening, 2, 2)).toBe(false);
    expect(widening.gaps.size).toBe(0);
  });

  it('narrows research1-red-compact without errors, deterministically, and round-trips through the codec', async () => {
    const before = await build('research1-red-compact');
    const after = await build('research1-red-compact', { channelsFromRoutes: true, channelsWiden: true });
    const again = await build('research1-red-compact', { channelsFromRoutes: true, channelsWiden: true });
    const { bp, trace, artifact } = after;
    expect(bp.width * bp.height).toBeLessThan(before.bp.width * before.bp.height);
    expect(bp.width * bp.height).toBe(23_520);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(again.artifact.blueprintString).toBe(artifact.blueprintString);
    expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toEqual(bp.entities);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).not.toContain('?');
    expect(ascii.split('\n')).toHaveLength(bp.height);
  }, 240_000);
});
