import { describe, expect, it } from 'vitest';
import { vanillaSciencePacks } from '@fbs/data';
import { computeBlueprintMetrics, EngineOrchestrator, orientPortsToFace, renderGridToAscii } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import {
  beaconRedOptions, catalog, checkBeltSpans, checkFluidSegmentBounds, codec, engine, expectRoundTrip, scienceTargets, validation
} from './main-bus-megabase.helpers.js';

// The other tests of this group: main-bus-megabase-unbeaconed.test.ts and main-bus-megabase-lane-safe.test.ts.
describe('Main Bus Megabase & Superblocks', () => {
  it('orients multi-side solid & fluid stamp ports onto S and N faces without rotating any entities', async () => {
    const { artifact } = await engine.run({
      targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }],
      options: beaconRedOptions
    }, catalog);
    const refinery = artifact.blocks.find(({ blockId }) => blockId === 'advanced-oil-processing')!.spatial;
    const pu = artifact.blocks.find(({ blockId }) => blockId === 'processing-unit')!.spatial;

    for (const stamp of [refinery, pu]) {
      for (const face of ['S', 'N'] as const) {
        const oriented = orientPortsToFace(stamp, face, catalog, 'red');
        expect(validation.run(oriented, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
        expect(oriented.ports!.every(({ side }) => side === face)).toBe(true);
        // Original entities preserve their exact directions (zero 90° rotations).
        expect(oriented.entities.slice(0, stamp.entities.length).map(({ dir }) => dir))
          .toEqual(stamp.entities.map(({ dir }) => dir));
        const encoded = codec.encode(oriented, catalog);
        expect(codec.fromDto(codec.decode(encoded), catalog).entities).toEqual(oriented.entities);
        const ascii = renderGridToAscii(oriented, catalog);
        expect(ascii).not.toContain('?');
        if (stamp === pu && face === 'S') {
          console.log(`=== orientPortsToFace(processing-unit, S) ${oriented.width}x${oriented.height} ===\n${ascii}`);
        }
      }
    }
  });

  it('builds 60 SPM (6 packs, beaconed-t3, red) on Main Bus with 0 errors, no stamp rotations, <=320 fluid spans and determinism', async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: scienceTargets,
      options: { ...beaconRedOptions, beaconDensity: 'auto' }
    };
    const started = performance.now();
    const { artifact, trace, quality } = await engine.run(intent, catalog);
    const ms = performance.now() - started;

    expect(artifact.mode).toBe('main-bus');
    expect(artifact.blocks).toHaveLength(1);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);

    const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(bp.id).toBe('main-bus');
    expect(bp.composition.blocks.length).toBeGreaterThan(12);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(quality.factory).toMatchObject({ area: bp.width * bp.height, entityCount: bp.entities.length });

    // All raw inputs on West perimeter, all final outputs on East perimeter.
    for (const port of bp.ports) {
      if (port.direction === 'in') {
        expect(port.side).toBe('W');
        expect(port.tx).toBe(0);
      } else {
        expect(port.side).toBe('E');
        expect(port.tx).toBe(bp.width - 1);
      }
    }
    for (const pack of vanillaSciencePacks) {
      const rate = bp.ports
        .filter((p) => p.direction === 'out' && p.resourceId === pack)
        .reduce((s, p) => s + p.ratePerSecond, 0);
      expect(rate).toBeCloseTo(1);
    }

    // Verify zero 90° stamp rotations compared to modular stamps of the same segmentation plan.
    const modular = await new EngineOrchestrator({
      segmenter: { id: 'fixed-plan', segment: () => trace.plan }
    }).run({ ...intent, layoutMode: 'modular' }, catalog);
    const modularById = new Map(modular.artifact.blocks.map(({ blockId, spatial }) => [blockId, spatial]));
    for (const packed of bp.composition.blocks) {
      const orig = modularById.get(packed.id)!;
      const placed = bp.entities.filter((e) => e.id >= packed.firstEntityId && e.id < packed.firstEntityId + packed.entityCount);
      // Note: balanceStackedLanes may append belt entities at the end of a stamp; original stamp entities preserve exact dir.
      expect(placed.slice(0, orig.entities.length).map(({ prototypeId, dir }) => [prototypeId, dir]))
        .toEqual(orig.entities.map(({ prototypeId, dir }) => [prototypeId, dir]));
    }

    const firstAdded = 1 + bp.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);
    checkBeltSpans(bp, firstAdded);
    checkFluidSegmentBounds(bp);
    expectRoundTrip(bp, artifact.blueprintString);

    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).not.toContain('?');

    const metrics = computeBlueprintMetrics(bp, catalog);
    console.log('60 SPM main-bus (auto):', {
      size: `${bp.width}x${bp.height}`,
      area: metrics.area,
      blocks: bp.composition.blocks.length,
      entities: metrics.entityCount,
      poles: metrics.powerPoleCount,
      machineDensity: +quality.factory.machineDensity.toFixed(4),
      routingOverheadRatio: +quality.factory.routingOverheadRatio.toFixed(4),
      ms: Math.round(ms)
    });

    // Byte-identical determinism.
    const again = await engine.run(intent, catalog);
    expect(again.artifact.blueprintString).toBe(artifact.blueprintString);
  }, 60_000);

  it('composes compact-factory with > 12 blocks (60 SPM) past the flat composer (workshops, then main bus) preserving mode compact-factory', async () => {
    const intent: ProductionIntent = {
      layoutMode: 'compact-factory',
      targets: scienceTargets,
      options: { ...beaconRedOptions, beaconDensity: 1 }
    };
    // Without the replication rung, so the main bus stays covered here.
    const engine = new EngineOrchestrator({ compact: { replication: false } });
    const { artifact, trace } = await engine.run(intent, catalog);
    expect(artifact.mode).toBe('compact-factory');
    expect(artifact.blocks).toHaveLength(1);
    expect(trace.plan.blocks.length).toBeGreaterThan(12);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);

    const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(bp.id).toBe('compact-factory');
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expectRoundTrip(bp, artifact.blueprintString);

    const again = await engine.run(intent, catalog);
    expect(again.artifact.blueprintString).toBe(artifact.blueprintString);
  }, 60_000);

  // Valid through a validator-guided lane-safe twin (the plain layout stacks lanes and overdraws donors).
  it('builds full endgame 60 SPM + Labs + Rocket Silo on Main Bus with snapToGrid: true', async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [
        { itemId: 'research', ratePerSecond: 1 },
        { itemId: 'rocket-part', ratePerSecond: 1 }
      ],
      options: { ...beaconRedOptions, beaconDensity: 'auto', snapToGrid: true }
    };
    const started = performance.now();
    const { artifact, trace, quality } = await engine.run(intent, catalog);
    const ms = performance.now() - started;

    expect(artifact.mode).toBe('main-bus');
    expect(artifact.blocks).toHaveLength(1);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);

    const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(bp.outputs).toHaveLength(0);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    const firstAdded = 1 + bp.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);
    checkBeltSpans(bp, firstAdded);
    checkFluidSegmentBounds(bp);

    const dto = expectRoundTrip(bp, artifact.blueprintString);
    expect(dto.blueprint['snap-to-grid']).toBeDefined();
    expect(dto.blueprint['snap-to-grid']!.x % 32).toBe(0);
    expect(dto.blueprint['snap-to-grid']!.y % 32).toBe(0);
    expect(dto.blueprint['snap-to-grid']!.x).toBeGreaterThanOrEqual(bp.width);
    expect(dto.blueprint['snap-to-grid']!.y).toBeGreaterThanOrEqual(bp.height);
    expect(dto.blueprint['absolute-snapping']).toBe(true);

    const labs = dto.blueprint.entities.filter(({ name }) => name === 'lab');
    const silos = dto.blueprint.entities.filter(({ name }) => name === 'rocket-silo');
    expect(labs.length).toBeGreaterThan(0);
    expect(silos.length).toBeGreaterThan(0);
    for (const lab of labs) expect(lab.recipe).toBeUndefined();
    for (const silo of silos) expect(silo.recipe).toBe('rocket-part');

    console.log('60 SPM + Labs + Rocket Silo main-bus snap:', {
      size: `${bp.width}x${bp.height}`,
      snap: `${dto.blueprint['snap-to-grid']!.x}x${dto.blueprint['snap-to-grid']!.y}`,
      area: bp.width * bp.height,
      blocks: bp.composition.blocks.length,
      labs: labs.length,
      silos: silos.length,
      entities: bp.entities.length,
      machineDensity: +quality.factory.machineDensity.toFixed(4),
      ms: Math.round(ms)
    });

    const again = await engine.run(intent, catalog);
    expect(again.artifact.blueprintString).toBe(artifact.blueprintString);
  }, 90_000);

  it('distributes multi-lane resources cleanly on Main Bus (10 PU/s red + 45 electronic-circuit/s yellow)', async () => {
    const cases: Array<{ label: string; intent: ProductionIntent }> = [
      {
        label: '10 PU/s red (auto)',
        intent: {
          layoutMode: 'main-bus',
          targets: [{ itemId: 'processing-unit', ratePerSecond: 10 }],
          options: { ...beaconRedOptions, beaconDensity: 'auto' }
        }
      },
      {
        label: '45 electronic-circuit/s yellow (unbeaconed)',
        intent: {
          layoutMode: 'main-bus',
          targets: [{ itemId: 'electronic-circuit', ratePerSecond: 45 }],
          options: {
            gameVersion: 'vanilla-2.0',
            beltTier: 'yellow',
            furnaceTier: 'steel',
            assemblerTier: 2,
            outputMode: 'blueprint-book',
            modulePreset: 'none'
          }
        }
      }
    ];

    for (const { label, intent } of cases) {
      const { artifact, trace } = await engine.run(intent, catalog);
      expect(artifact.mode, label).toBe('main-bus');
      expect(trace.issues.filter(({ severity }) => severity === 'error'), label).toEqual([]);
      const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
      expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error'), label).toEqual([]);
      const firstAdded = 1 + bp.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);
      checkBeltSpans(bp, firstAdded);
      checkFluidSegmentBounds(bp);
      expectRoundTrip(bp, artifact.blueprintString);
      expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
      console.log(`Multi-lane ${label}:`, `${bp.width}x${bp.height}`, bp.entities.length, 'entities');
    }
  }, 90_000);

  it('handles 1-block main-bus and unbeaconed yellow-belt 15 SPM main-bus cleanly', async () => {
    const yellowOptions: ProductionIntent['options'] = {
      gameVersion: 'vanilla-2.0',
      beltTier: 'yellow',
      furnaceTier: 'steel',
      assemblerTier: 2,
      outputMode: 'blueprint-book',
      modulePreset: 'none'
    };
    for (const intent of [
      { layoutMode: 'main-bus' as const, targets: [{ itemId: 'iron-plate', ratePerSecond: 15 }], options: yellowOptions },
      { layoutMode: 'main-bus' as const, targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 0.25 })), options: yellowOptions }
    ]) {
      const { artifact, trace } = await engine.run(intent, catalog);
      expect(artifact.mode).toBe('main-bus');
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
      expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const firstAdded = 1 + bp.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);
      checkBeltSpans(bp, firstAdded);
      checkFluidSegmentBounds(bp);
      expectRoundTrip(bp, artifact.blueprintString);
    }

    // Long fluid bus (> 320 tiles horizontal span) automatically inserts powered intermediate pump(s).
    const longFluidIntent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [...scienceTargets, { itemId: 'lubricant', ratePerSecond: 10 }],
      options: { ...beaconRedOptions, beaconDensity: 'auto' }
    };
    const { artifact: lfArtifact, trace: lfTrace } = await engine.run(longFluidIntent, catalog);
    expect(lfTrace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const lfBp = lfArtifact.blocks[0]!.spatial as CompactBlueprint;
    expect(validation.run(lfBp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const lfFirstAdded = 1 + lfBp.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);
    const busPumps = lfBp.entities.filter((e) => e.id >= lfFirstAdded && e.prototypeId === 'pump');
    expect(busPumps.length).toBeGreaterThanOrEqual(1);
    checkFluidSegmentBounds(lfBp);
    expectRoundTrip(lfBp, lfArtifact.blueprintString);
  }, 60_000);

  it('buffers outward dead-end belts in orientPortsToFace for SmelterStamp and BasicAssemblerStamp', async () => {
    const steelYellowOptions: ProductionIntent['options'] = {
      gameVersion: 'vanilla-2.0',
      beltTier: 'yellow',
      furnaceTier: 'steel',
      assemblerTier: 2,
      outputMode: 'blueprint-book',
      modulePreset: 'none'
    };
    const { artifact } = await engine.run({
      targets: [
        { itemId: 'iron-gear-wheel', ratePerSec: 10 },
        { itemId: 'pipe', ratePerSec: 10 },
        { itemId: 'steel-plate', ratePerSec: 3 }
      ],
      options: steelYellowOptions
    }, catalog);

    for (const block of artifact.blocks) {
      for (const face of ['N', 'S'] as const) {
        const oriented = orientPortsToFace(block.spatial, face, catalog, 'yellow');
        expect(validation.run(oriented, catalog).filter(({ severity }) => severity === 'error'), `${block.blockId}:${face}`).toEqual([]);
        expect(oriented.ports!.every(({ side }) => side === face)).toBe(true);
        expect(oriented.entities.slice(0, block.spatial.entities.length).map(({ dir }) => dir))
          .toEqual(block.spatial.entities.map(({ dir }) => dir));
        const encoded = codec.encode(oriented, catalog);
        expect(codec.fromDto(codec.decode(encoded), catalog).entities).toEqual(oriented.entities);
        expect(renderGridToAscii(oriented, catalog)).not.toContain('?');
      }
    }
  });
});
