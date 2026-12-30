import { describe, expect, it } from 'vitest';
import type { FactoryPlanIR } from '@fbs/ir';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import { Planner } from '../../packages/engine/src/assemblers/compactFloorplan.js';
import type { BuiltBlock, Placed } from '../../packages/engine/src/assemblers/compactFloorplan.js';
import { compactLayout, measureLayout, searchLayouts } from '../../packages/engine/src/assemblers/packingSearch.js';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';

/**
 * Longest-path compaction, the critical chain and the placement search on synthetic plans (tier 2 + 0.5, margin 3;
 * without ports the channel is 2 tiles). Placement search in the compact composer
 * (`EngineOptions.compact.packingSearch`, on by default).
 */
const catalog = new VanillaCatalog();
const tier = { base: 2, factor: 0.5, border: 3 };
const block = (id: string, width: number, height: number, ports: unknown[] = []) =>
  ({ spec: { id }, spatial: { width, height, ports, entities: [] } }) as unknown as BuiltBlock;
const planOf = (links: unknown[] = []) => ({ links }) as unknown as FactoryPlanIR;
const at = (planner: Planner, id: string, tx: number, ty: number): Placed => ({ unit: planner.units.get(id)!, turn: 0, tx, ty });

/** Blocks as letters (first letter of the id), empty tiles as dots. */
function ascii(layout: readonly Placed[]): string {
  const w = Math.max(...layout.map((p) => p.tx + p.unit.variants[p.turn]!.width));
  const h = Math.max(...layout.map((p) => p.ty + p.unit.variants[p.turn]!.height));
  const rows = Array.from({ length: h }, () => Array<string>(w).fill('.'));
  for (const p of layout) {
    const { width, height } = p.unit.variants[p.turn]!;
    for (let y = p.ty; y < p.ty + height; y++) for (let x = p.tx; x < p.tx + width; x++) rows[y]![x] = p.unit.id[0]!;
  }
  return rows.map((row) => row.join('')).join('\n');
}

describe('packing search', () => {
  const built = [block('A', 10, 10), block('B', 10, 10), block('C', 6, 6), block('D', 4, 4)];
  const planner = new Planner(built, planOf(), tier, catalog, false, false);
  const loose = [at(planner, 'A', 0, 0), at(planner, 'B', 20, 0), at(planner, 'C', 0, 30), at(planner, 'D', 20, 20)];

  it('compacts along x, then y, down to the channel widths, and keeps every pair separated', () => {
    const tight = compactLayout(planner, loose);
    expect(tight.map(({ unit, tx, ty }) => [unit.id, tx, ty])).toEqual([['A', 0, 0], ['B', 12, 0], ['C', 0, 18], ['D', 0, 12]]);
    for (const [index, a] of tight.entries()) for (const b of tight.slice(index + 1)) expect(planner.separated(a, b)).toBe(true);
    expect(ascii(tight)).toBe([
      ...Array<string>(10).fill('AAAAAAAAAA..BBBBBBBBBB'),
      ...Array<string>(2).fill('......................'),
      ...Array<string>(4).fill('DDDD..................'),
      ...Array<string>(2).fill('......................'),
      ...Array<string>(6).fill('CCCCCC................')
    ].join('\n'));
    const before = measureLayout(planner, loose);
    const after = measureLayout(planner, tight);
    expect(before).toMatchObject({ width: 36, height: 42, area: 1_512 });
    expect(after).toMatchObject({ width: 28, height: 30, area: 840, chain: { width: 22, height: 24 }, chainX: ['A', 'B'], chainY: ['A', 'D', 'C'] });
    expect(compactLayout(planner, loose)).toEqual(tight);
  });

  it('does not move a block in front of a perimeter port', () => {
    // A has an input from the perimeter on its west side at row 7 (channel C–A: 2 + ⌈0,5 × 1⌉ = 3); B, compacted
    // north to row 6, would stand in front of it, so it stops at row 8.
    const port = { id: 'A-in', side: 'W', tx: 0, ty: 7, direction: 'in', resourceId: 'iron-plate', kind: 'item', ratePerSecond: 1, capacity: 15 };
    const withPort = [block('A', 10, 10, [port]), block('B', 10, 10), block('C', 10, 4)];
    const links = [{ fromBlockId: 'RAW_INPUT', toBlockId: 'A', itemId: 'iron-plate', laneCount: 1, isFluid: false, ratePerSec: 1 }];
    const rays = new Planner(withPort, planOf(links), tier, catalog, false, false);
    const layout = [at(rays, 'C', 0, 0), at(rays, 'A', 20, 0), at(rays, 'B', 0, 30)];
    const tight = compactLayout(rays, layout);
    expect(tight.map(({ unit, tx, ty }) => [unit.id, tx, ty])).toEqual([['C', 0, 0], ['A', 13, 0], ['B', 0, 8]]);
    expect(measureLayout(rays, tight).rays).toBe(0);
  });

  it('searches orders and turns deterministically and never reports worse than compaction', () => {
    const first = searchLayouts(planner, [loose], 50_000);
    const again = searchLayouts(planner, [loose], 50_000);
    expect(first.best[0]!.measure.area).toBeLessThanOrEqual(840);
    expect(first.nodes).toBeGreaterThan(0);
    expect(first.best.map(({ placed }) => ascii(placed))).toEqual(again.best.map(({ placed }) => ascii(placed)));
    for (const { placed } of first.best) {
      for (const [index, a] of placed.entries()) for (const b of placed.slice(index + 1)) expect(planner.separated(a, b)).toBe(true);
    }
  });
});

describe('placement search in the compact composer', () => {
  const codec = new BlueprintCodec();
  const validation = createStampValidation();
  const off = { channelsFromRoutes: false, packingSearch: false };
  async function build(id: string, compact: { channelsFromRoutes: boolean; packingSearch: boolean }) {
    const intent = SCENARIOS.find((scenario) => scenario.id === id)!.intent;
    const { artifact, trace } = await new EngineOrchestrator({ compact }).run(intent, catalog);
    expect(artifact.blocks).toHaveLength(1);
    return { artifact, trace, bp: artifact.blocks[0]!.spatial as CompactBlueprint };
  }

  it('packs military-pack-red-compact smaller, without errors, deterministically, and round-trips through the codec', async () => {
    const before = await build('military-pack-red-compact', off);
    const after = await build('military-pack-red-compact', { ...off, packingSearch: true });
    const again = await build('military-pack-red-compact', { ...off, packingSearch: true });
    const { bp, trace, artifact } = after;
    expect(before.bp.width * before.bp.height).toBe(1_680);
    expect(bp.width * bp.height).toBe(1_548);
    expect(bp.width * bp.height * bp.entities.length).toBeLessThan(before.bp.width * before.bp.height * before.bp.entities.length);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(again.artifact.blueprintString).toBe(artifact.blueprintString);
    expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toEqual(bp.entities);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).not.toContain('?');
    expect(ascii.split('\n')).toHaveLength(bp.height);
    // The same set of blocks of the same sizes, only arranged differently.
    const blocks = (b: CompactBlueprint) => b.composition.blocks.map(({ id, width, height }) => `${id}:${width}x${height}`).sort();
    expect(blocks(bp)).toEqual(blocks(before.bp));
  }, 120_000);

  it('keeps the current blueprint when the smaller layout costs more in belts than it saves (utility-pack-red-compact)', async () => {
    const before = await build('utility-pack-red-compact', off);
    const after = await build('utility-pack-red-compact', { ...off, packingSearch: true });
    expect(after.artifact.blueprintString).toBe(before.artifact.blueprintString);
    expect(after.bp.width * after.bp.height).toBe(16_350);
  }, 120_000);
});
