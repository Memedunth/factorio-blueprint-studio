import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, maxCopperWiresPerPole } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';

/**
 * Compaction budgets for the Main Bus composer. Earlier baselines (before shared exit columns, band interleaving,
 * track-gap and wing-skyline variants) are noted next to each budget; budgets may only shrink.
 *
 * The one re-baseline upwards: the earlier 10 PU/s budgets (115,444 tiles, 30,240 entities) were met by corridor
 * merges of two through lanes, which starve a consumer under stationary splitter physics. Starvation-free merges
 * (`k - 1` drained lanes + one donor) cost +1.6 % area and +2.4 % entities there.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const redBeaconAuto: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0',
  beltTier: 'red',
  furnaceTier: 'electric',
  assemblerTier: 3,
  outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3',
  optimizationProfile: 'compact',
  beaconDensity: 'auto'
};

function copperDegrees(bp: CompactBlueprint): number[] {
  const neighbours = new Map<number, Set<number>>();
  for (const [a, b] of bp.powerConnections ?? []) {
    neighbours.set(a, (neighbours.get(a) ?? new Set()).add(b));
    neighbours.set(b, (neighbours.get(b) ?? new Set()).add(a));
  }
  return [...neighbours.values()].map((set) => set.size);
}

async function runMainBus(intent: ProductionIntent) {
  const result = await new EngineOrchestrator().run(intent, catalog);
  const bp = result.artifact.blocks[0]!.spatial as CompactBlueprint;
  return { result, bp };
}

describe('Main Bus compaction', () => {
  // Fusing copper-cable -> electronic-circuit across red/green-circuit rows cuts 10 PU/s bus:
  // height 441 → 261, area 117,306 → 68,121 (-41.93 %), entities 30,973 → 15,412 (-50.11 %),
  // routing share 0.929407 (92.94 %).
  it('10 PU/s red main-bus: shared exit columns and DI fusion shrink corridors (before: 312×638 = 199,056 tiles, 61,005 entities)', { timeout: 120_000 }, async () => {
    const { result, bp } = await runMainBus({
      layoutMode: 'main-bus',
      targets: [{ itemId: 'processing-unit', ratePerSecond: 10 }],
      options: redBeaconAuto
    });
    expect(result.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const { factory } = result.quality;
    expect(bp.height).toBeLessThanOrEqual(261);
    expect(factory.area).toBeLessThanOrEqual(68_121);
    expect(factory.entityCount).toBeLessThanOrEqual(15_412);
    expect(factory.routingOverheadRatio).toBeLessThanOrEqual(0.929407);
    expect(Math.max(...copperDegrees(bp))).toBeLessThanOrEqual(maxCopperWiresPerPole);
    // Codec round-trip: decoding the string gives back exactly the composed entities.
    expect(codec.fromDto(codec.decode(result.artifact.blueprintString), catalog).entities).toEqual(bp.entities);
  });

  // DI/local-producer pairs cut Web preset height 179 → 178, area 96,400 → 77,252,
  // entities 16,337 → 13,734, routing share 0.920854 (92.09 %),
  // upsCost < 5,127.3 → 4,154.2.
  it('Web preset 60 SPM + Labs + 0.1 rocket-part/s red snap: smaller footprint and routing share, byte-deterministic (before: 482×206, 94.06%)', { timeout: 120_000 }, async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 0.1 }],
      options: { ...redBeaconAuto, snapToGrid: true }
    };
    const { result, bp } = await runMainBus(intent);
    expect(result.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const { factory } = result.quality;
    expect(bp.height).toBeLessThanOrEqual(178);
    expect(factory.area).toBeLessThanOrEqual(77_252);
    expect(factory.entityCount).toBeLessThanOrEqual(13_734);
    expect(factory.routingOverheadRatio).toBeLessThanOrEqual(0.920854);
    expect(factory.upsCost).toBeLessThanOrEqual(4154.2 + 1e-6);
    expect(bp.snapToGrid).toMatchObject({ width: 32 * Math.ceil(bp.width / 32), height: 32 * Math.ceil(bp.height / 32) });
    expect(Math.max(...copperDegrees(bp))).toBeLessThanOrEqual(maxCopperWiresPerPole);
    const again = await runMainBus(intent);
    expect(again.result.artifact.blueprintString).toBe(result.artifact.blueprintString);
  });
});
