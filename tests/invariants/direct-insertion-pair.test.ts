import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import {
  BlueprintCodec, buildBlockSpec, createStampValidation, DirectInsertionPairStamp, EngineOrchestrator,
  LayoutAwareSegmenter, LinearProductionSolver, LocalProducerPairStamp, renderGridToAscii, SimpleSegmenter
} from '@fbs/engine';
import type { OptimizationProfile, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { buildBeltNetwork, inserterEndpoints } from '../../packages/engine/src/grid/beltNetwork';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validation = createStampValidation();

const beaconRed: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
};
const yellowUnmod: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2,
  outputMode: 'blueprint-book', modulePreset: 'none', optimizationProfile: 'compact', beaconDensity: 1
};

function assertValidRoundTrip(bp: SpatialBlueprintIR) {
  const ascii = renderGridToAscii(bp, catalog);
  expect(ascii).not.toContain('?');
  expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  const encoded = codec.encode(bp, catalog);
  const { blueprint } = codec.decode(encoded);
  expect(codec.fromDto({ blueprint }, catalog).entities).toEqual(bp.entities);
  return ascii;
}

describe('generalized DI and local producer pair stamps', () => {
  it.each([
    { label: '1 pair (electronic-circuit 6/s)', itemId: 'electronic-circuit', ratePerSecond: 6 },
    { label: '2 pairs (electronic-circuit 12/s)', itemId: 'electronic-circuit', ratePerSecond: 12 },
    { label: '6 pairs 1 horizontal row (electronic-circuit 35/s)', itemId: 'electronic-circuit', ratePerSecond: 35 }
  ])('builds valid horizontal DirectInsertionPairStamp for $label with net external port reduction', async ({ itemId, ratePerSecond }) => {
    const engine = new EngineOrchestrator();
    const first = await engine.run({ targets: [{ itemId, ratePerSecond }], options: beaconRed }, catalog);
    const second = await engine.run({ targets: [{ itemId, ratePerSecond }], options: beaconRed }, catalog);
    expect(first.artifact.blueprintString).toBe(second.artifact.blueprintString);
    expect(first.trace.selectedStamps[itemId]?.stampId).toBe('direct-insertion-pair');

    const bp = first.artifact.blocks.find(({ blockId }) => blockId === itemId)!.spatial;
    assertValidRoundTrip(bp);
    expect(bp.height).toBeLessThanOrEqual(14);

    // Deleting a direct transfer inserter triggers THROUGHPUT_LOCAL_SUPPLY.
    const { tiles } = buildBeltNetwork(bp, catalog);
    const directArm = bp.entities.find((e) => {
      if (catalog.getEntity(e.prototypeId).category !== 'inserter') return false;
      const [pickup, drop] = inserterEndpoints(e, tiles);
      return pickup?.recipeId === 'copper-cable' && drop?.recipeId === 'electronic-circuit';
    })!;
    expect(directArm).toBeDefined();
    const broken = { ...bp, entities: bp.entities.filter(({ id }) => id !== directArm.id) };
    expect(validation.run(broken, catalog)).toContainEqual(expect.objectContaining({ code: 'THROUGHPUT_LOCAL_SUPPLY' }));
  });

  it('builds demand-bounded LocalProducerPairStamp (incl. prodMerged 2-ingredient producers) cleanly', async () => {
    const engine = new EngineOrchestrator();
    const { trace } = await engine.run({
      layoutMode: 'main-bus',
      targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })),
      options: { ...beaconRed, beaconDensity: 'auto' }
    }, catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);

    // Step B newly fused demand-bounded local producer pairs & Step A DI pairs.
    expect(trace.selectedStamps['military-science-pack']?.stampId).toBe('local-producer-pair');
    expect(trace.selectedStamps['logistic-science-pack']?.stampId).toBe('local-producer-pair');
    expect(trace.selectedStamps['production-science-pack']?.stampId).toBe('direct-insertion-pair');
    expect(trace.selectedStamps['engine-unit']?.stampId).toBe('local-producer-pair');
    expect(trace.selectedStamps['piercing-rounds-magazine']?.stampId).toBe('local-producer-pair');
    expect(trace.selectedStamps.rail?.stampId).toBe('direct-insertion-pair');

    // Standalone modular LocalProducerPairStamp for transport-belt -> logistic-science-pack (prodMerged = true) validates & round-trips.
    const logi = await engine.run({
      layoutMode: 'main-bus',
      targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 2 }],
      options: { ...beaconRed, beaconDensity: 1 }
    }, catalog);
    expect(logi.trace.selectedStamps['logistic-science-pack']?.stampId).toBe('local-producer-pair');
    const bp = logi.artifact.blocks[0]!.spatial;
    assertValidRoundTrip(bp);
  });

  it('covers farArms spans, unbeaconed bypass splits, and 3-consumer beaconed substation reach', async () => {
    const solver = new LinearProductionSolver();
    const diStamp = new DirectInsertionPairStamp();
    const lpStamp = new LocalProducerPairStamp();
    const buildFusedBlock = async (
      intent: ProductionIntent,
      prodRecipeId: string,
      consRecipeId: string
    ) => {
      const graph = await solver.solve(intent, catalog);
      const prod = graph.nodes.find((n) => n.recipeId === prodRecipeId)!;
      const cons = graph.nodes.find((n) => n.recipeId === consRecipeId)!;
      const block = buildBlockSpec(cons, prod, intent, catalog);
      return { block, ctx: { intent, catalog } };
    };

    // 1. DirectInsertionPairStamp with !merged 2-ingredient feed (farArms >= 1) on yellow belts:
    const farIntent: ProductionIntent = {
      targets: [{ itemId: 'inserter', ratePerSecond: 7.5 }],
      options: yellowUnmod
    };
    const { block: farBlock, ctx: farCtx } = await buildFusedBlock(farIntent, 'iron-gear-wheel', 'inserter');
    expect(diStamp.score(farBlock, farCtx)).toBeGreaterThan(0);
    const farBp = { ...diStamp.build(farBlock, farCtx), production: farBlock.nodes };
    assertValidRoundTrip(farBp);

    // 2. DirectInsertionPairStamp with beacons = false and bypassSplit (stdRowCap < pairCount):
    const byIntent: ProductionIntent = {
      targets: [{ itemId: 'inserter', ratePerSecond: 9 }],
      options: yellowUnmod
    };
    const { block: byBlock, ctx: byCtx } = await buildFusedBlock(byIntent, 'iron-gear-wheel', 'inserter');
    expect(diStamp.score(byBlock, byCtx)).toBeGreaterThan(0);
    const byBp = { ...diStamp.build(byBlock, byCtx), production: byBlock.nodes };
    assertValidRoundTrip(byBp);

    // 3. LocalProducerPairStamp with beacons = true, count = 3 in row (and substation reach):
    const lpIntent: ProductionIntent = {
      targets: [{ itemId: 'military-science-pack', ratePerSecond: 1.4 }],
      options: { ...beaconRed, beltTier: 'yellow', beaconDensity: 1 }
    };
    const { block: lpBlock, ctx: lpCtx } = await buildFusedBlock(lpIntent, 'stone-wall', 'military-science-pack');
    expect(lpStamp.score(lpBlock, lpCtx)).toBeGreaterThan(0);
    const lpBp = { ...lpStamp.build(lpBlock, lpCtx), production: lpBlock.nodes };
    assertValidRoundTrip(lpBp);
  });

  it('evaluates 1/4/8-beacon separate densities across compact, cheap and ups profiles (Condition 2)', async () => {
    const targets: Array<{ name: string; intent: Omit<ProductionIntent, 'options'> }> = [
      { name: '2 PU/s red book', intent: { targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }] } },
      { name: '60 SPM red main-bus', intent: { layoutMode: 'main-bus', targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })) } }
    ];
    for (const { name, intent } of targets) {
      for (const profile of ['compact', 'cheap', 'ups'] as OptimizationProfile[]) {
        const eng = new EngineOrchestrator();
        const res = await eng.run({
          ...intent,
          options: { ...beaconRed, beaconDensity: 'auto', optimizationProfile: profile }
        }, catalog);
        expect(res.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
        expect(eng.lastSegmentationDecisions.length).toBeGreaterThan(0);
        if (name === '2 PU/s red book' && profile === 'cheap') {
          expect(eng.lastSegmentationDecisions).toContainEqual(expect.objectContaining({
            producerId: 'copper-cable',
            consumerId: 'electronic-circuit',
            accepted: false
          }));
        }
        if (name === '60 SPM red main-bus') {
          expect(eng.lastSegmentationDecisions).toContainEqual(expect.objectContaining({
            producerId: 'grenade',
            consumerId: 'military-science-pack',
            accepted: false
          }));
        }
      }
    }
  }, 60_000);

  it('never produces larger area or entityCount than SimpleSegmenter across all 6 reference scenarios', async () => {
    const simple = () => new EngineOrchestrator({ segmenter: new SimpleSegmenter() });
    const createEngine = () => new EngineOrchestrator();
    expect(createEngine()).toBeDefined();

    const scenarios: Array<{ id: string; intent: ProductionIntent; strictBetter?: boolean }> = [
      {
        id: '2 PU/s yellow compact',
        intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: yellowUnmod }
      },
      {
        id: '2 PU/s red compact',
        intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: { ...beaconRed, beaconDensity: 'auto', optimizationProfile: 'compact' } },
        strictBetter: true
      },
      {
        id: '60 SPM red main-bus',
        intent: { layoutMode: 'main-bus', targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })), options: { ...beaconRed, beaconDensity: 'auto', optimizationProfile: 'compact' } },
        strictBetter: true
      },
      {
        id: 'Web preset (60 SPM + Labs + 0.1 RP/s)',
        intent: { layoutMode: 'main-bus', targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 0.1 }], options: { ...beaconRed, beaconDensity: 'auto', optimizationProfile: 'compact', snapToGrid: true } },
        strictBetter: true
      },
      {
        id: 'labs-silo (60 SPM + Labs + 1 RP/s)',
        intent: { layoutMode: 'main-bus', targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }], options: { ...beaconRed, beaconDensity: 'auto', optimizationProfile: 'compact', snapToGrid: true } },
        strictBetter: true
      },
      {
        id: '10 PU/s red main-bus',
        intent: { layoutMode: 'main-bus', targets: [{ itemId: 'processing-unit', ratePerSecond: 10 }], options: { ...beaconRed, beaconDensity: 'auto', optimizationProfile: 'compact' } },
        strictBetter: true
      }
    ];

    for (const s of scenarios) {
      const baseRes = await simple().run(s.intent, catalog);
      const fusedRes = await createEngine().run(s.intent, catalog);
      expect(fusedRes.quality.factory.area, `${s.id} area`).toBeLessThanOrEqual(baseRes.quality.factory.area);
      expect(fusedRes.quality.factory.entityCount, `${s.id} entities`).toBeLessThanOrEqual(baseRes.quality.factory.entityCount);
      if (s.strictBetter) {
        expect(fusedRes.quality.factory.area, `${s.id} strict area`).toBeLessThan(baseRes.quality.factory.area);
        expect(fusedRes.quality.factory.entityCount, `${s.id} strict entities`).toBeLessThan(baseRes.quality.factory.entityCount);
      }
      if (s.id === '2 PU/s yellow compact') {
        expect(createHash('sha256').update(fusedRes.artifact.blueprintString).digest('hex'))
          .toBe(createHash('sha256').update(baseRes.artifact.blueprintString).digest('hex'));
      }
    }
    void LayoutAwareSegmenter;
  }, 240_000);
});
