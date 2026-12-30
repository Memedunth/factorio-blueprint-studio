import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { computeBlueprintMetrics, StampRegistry } from '@fbs/engine';
import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const block: BlockSpec = { id: 'selection', label: 'Selection', tags: [], nodes: [], inputs: [], outputs: [] };
const ctx: BuildContext = {
  catalog, intent: {
    targets: [],
    options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
  }
};

function layout(width: number, height: number, entities: SpatialBlueprintIR['entities']): SpatialBlueprintIR {
  return { id: block.id, label: block.label, width, height, entities, inputs: [], outputs: [] };
}

describe('stamp selection', () => {
  it('builds every compatible candidate and ranks valid layouts by the active profile', () => {
    const built: string[] = [];
    const strategy = (id: string, score: number, build: () => SpatialBlueprintIR): IStampStrategy => ({
      id, score: () => score, build: () => {
        built.push(id);
        return build();
      }
    });
    const belt = (tx: number): PlacedEntity => ({ id: tx + 1, prototypeId: 'transport-belt', tx, ty: 0, dir: 'E' });
    const narrow = layout(4, 1, [belt(0), belt(1), belt(2), belt(3)]);
    const smallInvalid = layout(1, 1, [belt(0), belt(1)]);
    const cheap = layout(6, 1, [belt(0), belt(1), belt(2)]);
    const tunnel = layout(5, 1, [
      { ...belt(0), prototypeId: 'underground-belt', undergroundType: 'input' },
      { ...belt(4), prototypeId: 'underground-belt', undergroundType: 'output' }
    ]);
    const registry = new StampRegistry([
      strategy('unsupported', 0, () => narrow),
      strategy('broken', 100, () => { throw new Error('fixture build failure'); }),
      strategy('out-of-bounds', 100, () => smallInvalid),
      strategy('narrow', 1, () => narrow),
      strategy('tunnel', 10, () => tunnel),
      strategy('cheap', 1, () => cheap),
      strategy('cheap-tie', 1, () => cheap)
    ]);
    for (const [profile, expected] of [['compact', 'narrow'], ['cheap', 'cheap'], ['ups', 'tunnel']] as const) {
      built.length = 0;
      const selected = registry.select(block, { ...ctx, intent: { ...ctx.intent, options: { ...ctx.intent.options, optimizationProfile: profile } } });
      expect(selected.strategy.id).toBe(expected);
      expect(selected.issues).toEqual([]);
      expect(built).toEqual(['broken', 'out-of-bounds', 'narrow', 'tunnel', 'cheap', 'cheap-tie']);
    }
    expect(registry.select(block, ctx).strategy.id).toBe('narrow');
  });
});

it('counts occupied machine tiles and the hidden span of a matched belt tunnel', () => {
  const bp = layout(12, 4, [
    { id: 1, prototypeId: 'assembling-machine-2', tx: 0, ty: 0, dir: 'N' },
    { id: 2, prototypeId: 'stone-furnace', tx: 3, ty: 0, dir: 'N' },
    { id: 3, prototypeId: 'medium-electric-pole', tx: 5, ty: 0, dir: 'N' },
    { id: 4, prototypeId: 'pipe-to-ground', tx: 6, ty: 0, dir: 'W' },
    { id: 5, prototypeId: 'transport-belt', tx: 5, ty: 3, dir: 'E' },
    { id: 6, prototypeId: 'underground-belt', tx: 6, ty: 3, dir: 'E', undergroundType: 'input' },
    { id: 7, prototypeId: 'underground-belt', tx: 9, ty: 3, dir: 'E', undergroundType: 'output' },
    { id: 8, prototypeId: 'splitter', tx: 10, ty: 2, dir: 'E' }
  ]);
  expect(computeBlueprintMetrics(bp, catalog)).toEqual({
    area: 48, machineCount: 2, machineDensity: 13 / 48, entityCount: 8, powerPoleCount: 1,
    undergroundBeltCount: 2, undergroundPipeCount: 1, beltLength: 7, peakPowerMW: 0.155
  });
  expect(computeBlueprintMetrics(layout(0, 0, []), catalog)).toMatchObject({ area: 0, machineDensity: 0, beltLength: 0 });
});
