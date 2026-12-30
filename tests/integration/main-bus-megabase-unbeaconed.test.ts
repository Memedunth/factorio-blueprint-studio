import { describe, expect, it } from 'vitest';
import { applySnapToGrid, resolveSnapToGrid } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import {
  catalog, checkBeltSpans, checkFluidSegmentBounds, engine, expectCleanSteelBus, expectRoundTrip, scienceTargets, steelNoneBase, validation
} from './main-bus-megabase.helpers.js';

// Part of "Main Bus Megabase & Superblocks" (see main-bus-megabase.test.ts).
describe('Main Bus Megabase & Superblocks', () => {
  it('builds unbeaconed 60 SPM (red, steel) on Main Bus with vertical pump bays and 0 errors', async () => {
    await expectCleanSteelBus('60 SPM red steel none',
      { layoutMode: 'main-bus', targets: scienceTargets, options: { ...steelNoneBase, beltTier: 'red' } });
  }, 120_000);

  // Valid through a validator-guided lane-safe twin: steel furnaces draw both lanes of their belts, and the
  // plain staircases overdrew donor lanes.
  it('builds unbeaconed 60 SPM (yellow, steel) on Main Bus with vertical pump bays and 0 errors', async () => {
    await expectCleanSteelBus('60 SPM yellow steel none',
      { layoutMode: 'main-bus', targets: scienceTargets, options: { ...steelNoneBase, beltTier: 'yellow' } });
  }, 120_000);

  it('splits wide multi-fluid yellow bus segments (<=320x320) and handles multi-inserter splitter demand cleanly', async () => {
    const yellowBeacon1: ProductionIntent['options'] = {
      gameVersion: 'vanilla-2.0',
      beltTier: 'yellow',
      furnaceTier: 'electric',
      assemblerTier: 3,
      outputMode: 'blueprint-book',
      modulePreset: 'beaconed-t3',
      beaconDensity: 1
    };

    const multiFluidIntent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [
        { itemId: 'lubricant', ratePerSec: 20 },
        { itemId: 'sulfuric-acid', ratePerSec: 50 },
        { itemId: 'battery', ratePerSec: 5 },
        { itemId: 'rocket-fuel', ratePerSec: 2 },
        { itemId: 'plastic-bar', ratePerSec: 10 },
        { itemId: 'processing-unit', ratePerSec: 2 }
      ],
      options: yellowBeacon1
    };
    const multiTargetIntent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [
        { itemId: 'iron-plate', ratePerSec: 12 },
        { itemId: 'electronic-circuit', ratePerSec: 10 },
        { itemId: 'iron-gear-wheel', ratePerSec: 8 }
      ],
      options: yellowBeacon1
    };

    for (const [label, intent] of [['multi-fluid yellow beacon1', multiFluidIntent], ['iron+ec+gear yellow beacon1', multiTargetIntent]] as const) {
      const { artifact, trace } = await engine.run(intent, catalog);
      expect(artifact.mode, label).toBe('main-bus');
      expect(trace.issues.filter(({ severity }) => severity === 'error'), label).toEqual([]);
      const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
      expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error'), label).toEqual([]);
      const firstAdded = 1 + bp.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);
      checkBeltSpans(bp, firstAdded);
      checkFluidSegmentBounds(bp);
      expectRoundTrip(bp, artifact.blueprintString);
      expect((await engine.run(intent, catalog)).artifact.blueprintString, label).toBe(artifact.blueprintString);

      // Verify explicit snapToGrid: false clears an existing snap configuration.
      const snapped = applySnapToGrid(bp, true);
      expect(snapped.snapToGrid).toBeDefined();
      expect(resolveSnapToGrid(snapped, false)).toBeUndefined();
      expect(applySnapToGrid(snapped, false).snapToGrid).toBeUndefined();
    }
  }, 90_000);
});
