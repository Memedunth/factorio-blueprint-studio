import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgeSciencePacks } from '@fbs/data';
import {
  BiolabArrayStamp,
  BlueprintCodec,
  createStampValidation,
  EngineOrchestrator,
  renderGridToAscii
} from '@fbs/engine';
import type { BeltTier, BlockSpec, ProductionIntent, ProductionNode } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

const wasm = loadValidatorsModule();
const validatorFactory = wasm ? createWasmValidatorKernel(wasm) : undefined;

function makeBiolabBlock(
  labCount: number,
  packIds: readonly string[],
  ratePerPack: number,
  beaconCount: 0 | 1,
  beltTier: BeltTier,
  beltRate: number
): { block: BlockSpec; intent: ProductionIntent } {
  const recipeId = packIds.length === 6 ? 'research' : 'research-space-age';
  const node: ProductionNode = {
    id: `biolab-${labCount}-${packIds.length}-b${beaconCount}`,
    recipeId,
    machineId: 'biolab',
    beaconCount,
    exactMachineCount: labCount,
    ceilMachineCount: labCount,
    inputs: packIds.map((itemId) => ({ itemId, isFluid: false, ratePerSec: ratePerPack })),
    outputs: []
  };
  const block: BlockSpec = {
    id: node.id,
    label: node.id,
    nodes: [node],
    inputs: node.inputs.map((inp, idx) => ({
      id: `in-${idx}`,
      ...inp,
      laneCount: Math.max(1, Math.ceil(inp.ratePerSec / beltRate)),
      side: 'left'
    })),
    outputs: [],
    tags: []
  };
  const intent: ProductionIntent = {
    targets: [{ itemId: recipeId, ratePerSecond: ratePerPack * 2 }],
    options: {
      gameVersion: 'space-age',
      surfaceId: 'nauvis',
      beltTier,
      outputMode: 'blueprint-book',
      preferredMachines: ['biolab'],
      beaconDensity: beaconCount
    }
  };
  return { block, intent };
}

describe('BiolabArrayStamp and 50% science pack drain', () => {
  it('scores and validates cleanly for 1..30 biolabs × 6 & 12 packs × unbeaconed & beaconed across belt tiers', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const stamp = new BiolabArrayStamp();
    const tsValidation = createStampValidation();
    const rsValidation = validatorFactory ? createStampValidation(validatorFactory) : undefined;
    const codec = new BlueprintCodec();
    const sixPacks = spaceAgeSciencePacks.slice(0, 6);

    const labCounts = [1, 2, 3, 6, 12, 30] as const;
    const packSets = [
      { label: '6-pack', packs: sixPacks },
      { label: '12-pack', packs: spaceAgeSciencePacks }
    ] as const;
    const tiers: readonly BeltTier[] = ['yellow', 'red', 'turbo'];

    for (const { label, packs } of packSets) {
      for (const beaconCount of [0, 1] as const) {
        for (const labCount of labCounts) {
          const beltTier: BeltTier = tiers[(labCount + beaconCount) % tiers.length]!;
          const beltRate = catalog.getBeltThroughput(beltTier);
          // Modest steady rate per lab (0.05/s/lab pack rate = 0.1/s/lab research at 50% drain).
          const ratePerPack = 0.05 * labCount;
          const { block, intent } = makeBiolabBlock(labCount, packs, ratePerPack, beaconCount, beltTier, beltRate);
          const ctx = { catalog, intent };

          const score = stamp.score(block, ctx);
          expect(score, `${label} labs=${labCount} beacon=${beaconCount} ${beltTier} score`).toBeGreaterThan(0);

          const bp1 = { ...stamp.build(block, ctx), production: block.nodes };
          const bp2 = { ...stamp.build(block, ctx), production: block.nodes };
          // Strict determinism.
          expect(codec.encode(bp2, catalog)).toBe(codec.encode(bp1, catalog));

          // TS validation: zero errors.
          const tsErrors = tsValidation.run(bp1, catalog).filter((i) => i.severity === 'error');
          if (tsErrors.length > 0) {
            // Print ASCII layout on failure to diagnose 2D geometry immediately.
            console.log(`FAILED ${label} labs=${labCount} beacon=${beaconCount} ${beltTier}:\n${renderGridToAscii(bp1, catalog)}`);
          }
          expect(tsErrors, `${label} labs=${labCount} beacon=${beaconCount} ${beltTier} TS errors`).toEqual([]);

          // Rust kernel parity (when WASM package is built).
          if (rsValidation) {
            const rsErrors = rsValidation.run(bp1, catalog).filter((i) => i.severity === 'error');
            expect(rsErrors.map((i) => i.code).sort(), `${label} labs=${labCount} beacon=${beaconCount} RS parity`).toEqual([]);
          }

          // Codec round-trip.
          const decoded = codec.fromDto(codec.decode(codec.encode(bp1, catalog)), catalog);
          expect(decoded.entities).toHaveLength(bp1.entities.length);
          expect(decoded.wires ?? []).toHaveLength(bp1.powerConnections.length);

          // Exact beacon count invariant (0 when unbeaconed, 1 beacon per biolab pair when beaconed).
          const beacons = bp1.entities.filter((e) => e.prototypeId === 'beacon').length;
          if (beaconCount === 0) expect(beacons).toBe(0);
          else expect(beacons).toBe(Math.ceil(labCount / 2));

          // Area compactness sanity check (must include corridors, inserters, belts, poles).
          const machineArea = labCount * 25;
          const area = bp1.width * bp1.height;
          expect(area).toBeGreaterThanOrEqual(machineArea);
        }
      }
    }
  });

  it('builds end-to-end 12-pack research-space-age on Nauvis with 50% pack drain on uneven rates', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const orchestrator = new EngineOrchestrator({ solver: new HighsProductionSolver() });
    const rates = [0.1, 0.37, 1.01] as const;

    for (const rate of rates) {
      const intent: ProductionIntent = {
        targets: [{ itemId: 'research-space-age', ratePerSecond: rate }],
        options: {
          gameVersion: 'space-age',
          surfaceId: 'nauvis',
          beltTier: 'red',
          outputMode: 'blueprint-book',
          preferredMachines: ['biolab'],
          suppliedItems: spaceAgeSciencePacks.map((itemId) => ({ itemId }))
        }
      };
      const result = await orchestrator.run(intent, catalog);
      expect(result.trace.issues.filter((i) => i.severity === 'error'), `rate=${rate}`).toEqual([]);
      const node = result.trace.graph.nodes.find((n) => n.recipeId === 'research-space-age')!;
      expect(node.machineId).toBe('biolab');
      for (const pack of spaceAgeSciencePacks) {
        expect(node.inputs.find((i) => i.itemId === pack)!.ratePerSec).toBeCloseTo(rate * 0.5, 6);
      }
      const ascii = renderGridToAscii(result.artifact.blocks[0]!.spatial, catalog);
      expect(ascii.length).toBeGreaterThan(0);
    }
  });
});
