import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, maxCopperWiresPerPole } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { BlockPort, ProductionIntent } from '@fbs/ir';
import { allocateBusLanes } from '../../packages/engine/src/assemblers/mainBus/laneAllocation.js';
import type { LaneMatching, SuperblockPortIndex } from '../../packages/engine/src/assemblers/mainBus/laneAllocation.js';
import { busLayoutConfigs } from '../../packages/engine/src/assemblers/mainBus/busLayout.js';
import { mergeSlots } from '../../packages/engine/src/assemblers/mainBus/types.js';
import type { BoundaryRates, ConsumerPortRef } from '../../packages/engine/src/assemblers/mainBus/types.js';
import type { PlacedSuperblock, Superblock } from '../../packages/engine/src/assemblers/superblocks.js';

/**
 * Clustering budgets (Main Bus). Earlier baselines are noted next to each budget; budgets may only shrink.
 *
 * The one re-baseline upwards: the Silo scenario's entity budget grew from 51,766 to 52,324 (+1.1 %) because
 * starvation-free corridor merges under stationary splitter physics need extra belts. The same layout is 3 tiles
 * lower, so its height and area budgets shrank (618×388 = 239,784 -> 618×385 = 237,930).
 * The other budgets shrank with the merge repair: Web preset 482×194 = 93,508 / 16,504 -> 482×179 = 86,278 / 16,190;
 * 60 SPM auto 64,260 / 12,613 -> 420×148 = 62,160 / 12,258; 60 SPM 1 beacon 12,961 -> 12,958.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const redBeaconAuto: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
};

function copperDegrees(bp: CompactBlueprint): number[] {
  const neighbours = new Map<number, Set<number>>();
  for (const [a, b] of bp.powerConnections ?? []) {
    neighbours.set(a, (neighbours.get(a) ?? new Set()).add(b));
    neighbours.set(b, (neighbours.get(b) ?? new Set()).add(a));
  }
  return [...neighbours.values()].map((set) => set.size);
}

async function runChecked(intent: ProductionIntent) {
  const result = await new EngineOrchestrator().run(intent, catalog);
  const bp = result.artifact.blocks[0]!.spatial as CompactBlueprint;
  expect(result.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  expect(Math.max(...copperDegrees(bp))).toBeLessThanOrEqual(maxCopperWiresPerPole);
  expect(codec.fromDto(codec.decode(result.artifact.blueprintString), catalog).entities).toEqual(bp.entities);
  return { result, bp };
}

describe('Main Bus clustering — budgets', () => {
  // The plain staircase layout fails lane validation, its lane-safe twin was 10 rows taller (482×179 → 482×189).
  // The validator-guided twin upgrades only the misbehaving merges: back to 482×179 (+3 entities).
  // Pulse token-bucket rate limiters on shared bus branches and terminal outputs prevent steady-state overdraw
  // starvation (verified in Factorio 2.1.25 `web-preset-main-bus`: research 1.002/1.000, rocket-part 0.098/0.100);
  // entity count 16,193 → 16,337 (+0.89 %, exact measured value), area unchanged (86,278).
  // LayoutAwareSegmenter + DI/local-producer pairs cut routing and block footprints across the bus:
  // height 179 → 178, area 86,278 → 77,252 (-10.46 %), entities 16,337 → 13,734 (-15.93 %),
  // routing share 0.920854 (92.09 %).
  it('60 SPM + Labs + 0.1 rocket-part/s red snap (Web preset): smaller area, fewer entities (before: 482×200, 17,433, 93.87%)', { timeout: 180_000 }, async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 0.1 }],
      options: { ...redBeaconAuto, snapToGrid: true }
    };
    const { result, bp } = await runChecked(intent);
    const { factory } = result.quality;
    expect(bp.height).toBeLessThanOrEqual(178);
    expect(factory.area).toBeLessThanOrEqual(77_252);
    expect(factory.entityCount).toBeLessThanOrEqual(13_734);
    expect(factory.routingOverheadRatio).toBeLessThanOrEqual(0.920854);
    const again = await new EngineOrchestrator().run(intent, catalog);
    expect(again.artifact.blueprintString).toBe(result.artifact.blueprintString);
  });

  // The plain layout fails lane validation (the bus stacked single-lane solid-fuel and copper-cable outputs and
  // overdrew donors); the validator-guided lane-safe twin validates. The budget is for the lane-safe layout:
  // height 385 → 395, area 237,930 → 244,110, entities 52,324 → 53,964, routing share < 0.9540 → < 0.9541 (corridor jog
  // zones re-pack around 15 of 29 merges).
  // Pulse token-bucket rate limiters + dense bus power risers (>10 gap rows) + heaviest-first drained merge slots
  // fix steady-state overdraw starvation and LDS Row 0 lane overflow (verified in Factorio 2.1.25 `labs-silo-main-bus`:
  // research 0.570 → 0.999/s, rocket-part 1.000/s, 42/42 recipes ≥ 97.5 %, 0 draining buffers);
  // entity count 53,964 → 54,490 (+0.98 %, exact measured value), height/area unchanged (618×395 = 244,110).
  // LayoutAwareSegmenter + DI/local-producer pairs shrink height 395 → 356, area 244,110 → 197,936 (-18.92 %),
  // entities 54,490 → 39,438 (-27.62 %), routing share 0.931818 (93.18 %).
  it('60 SPM + Labs + Silo (1 rocket-part/s) red snap: lower height and routing share (before: 618×437, 53,563, 95.40%)', { timeout: 240_000 }, async () => {
    const { result, bp } = await runChecked({
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }],
      options: { ...redBeaconAuto, snapToGrid: true }
    });
    const { factory } = result.quality;
    expect(bp.height).toBeLessThanOrEqual(356);
    expect(factory.area).toBeLessThanOrEqual(197_936);
    expect(factory.entityCount).toBeLessThanOrEqual(39_438);
    expect(factory.routingOverheadRatio).toBeLessThanOrEqual(0.931818);
  });

  // Pulse token-bucket rate limiters fix steady-state overdraw starvation (verified in Factorio 2.1.25
  // `science-60-spm-main-bus`: automation/military 0.000 → 1.000/0.998/s, all 6 packs 0.993..1.002/s, 38/38 recipes ≥ 97.5 %,
  // 0 draining buffers); entity count 12,258 → 12,384 (+1.03 %, exact measured value), area unchanged (62,160).
  // Height 148 → 140, area 62,160 → 50,960 (-18.02 %), entities 12,384 → 9,555 (-22.84 %),
  // routing share 92.26 % → 0.911356 (91.14 %).
  it('60 SPM red main-bus (auto): smaller area without extra entities (before: 425×165 = 70,125, 12,886)', { timeout: 180_000 }, async () => {
    const { result, bp } = await runChecked({ layoutMode: 'main-bus', targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })), options: redBeaconAuto });
    expect(bp.height).toBeLessThanOrEqual(140);
    expect(result.quality.factory.area).toBeLessThanOrEqual(50_960);
    expect(result.quality.factory.entityCount).toBeLessThanOrEqual(9_555);
    expect(result.quality.factory.routingOverheadRatio).toBeLessThanOrEqual(0.911356);
  });
});

describe('Main Bus clustering — entity guard', () => {
  // DI/local-producer pairs cut 1-beacon layout height 154 → 137, area 75,768 → 59,184 (-21.89 %),
  // entities 12,958 → 10,541 (-18.65 %), upsCost 3,989.8 → 3,392.0, routing share → 0.912343 (91.23 %).
  // LaneFlowValidationRule reads belt rate limiters, so the bus accepts a variant whose branch limiters
  // hold the flow: entities 10,541 → 10,539, upsCost 3,392.0 → 3,393.4 (+0.04 %, in-game test stand
  // science-60-spm-main-bus-d1 OK, worst pack −0.7 %).
  it('60 SPM red main-bus (1 beacon) keeps compact footprint without extra entities (before: 492×154, 12,961)', { timeout: 180_000 }, async () => {
    const { result, bp } = await runChecked({
      layoutMode: 'main-bus',
      targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })),
      options: { ...redBeaconAuto, beaconDensity: 1 }
    });
    expect(bp.height).toBeLessThanOrEqual(137);
    expect(result.quality.factory.area).toBeLessThanOrEqual(59_184);
    expect(result.quality.factory.entityCount).toBeLessThanOrEqual(10_539);
    expect(result.quality.factory.routingOverheadRatio).toBeLessThanOrEqual(0.912343);
    expect(result.quality.factory.upsCost).toBeLessThanOrEqual(3393.4 + 1e-6);
  });
});

describe('Main Bus clustering — lane locality and wing configurations', () => {
  const port = (id: string, direction: 'in' | 'out', ratePerSecond: number): BlockPort =>
    ({ id, side: 'S', tx: 0, ty: 0, direction, resourceId: 'iron-plate', kind: 'item', ratePerSecond, capacity: 30 });
  const ref = (p: BlockPort, worldPortX: number): ConsumerPortRef =>
    ({ placement: {} as PlacedSuperblock, port: p, worldPortX, side: 'N' });
  const index = (): SuperblockPortIndex => ({
    producersByItem: new Map([['iron-plate', [ref(port('p0', 'out', 30), 10), ref(port('p1', 'out', 30), 11)]]]),
    consumersByItem: new Map([['iron-plate', [
      ref(port('nearA', 'in', 20), 20), ref(port('nearB', 'in', 20), 22),
      ref(port('farA', 'in', 10), 200), ref(port('farB', 'in', 10), 202)
    ]]]),
    fluidPortsByResource: new Map(), portXsN: new Set(), portXsS: new Set()
  });
  const rates = (): BoundaryRates => ({
    rawItem: new Map(), finalItem: new Map(), surplusItem: new Map(),
    rawFluid: new Map(), finalFluid: new Map(), surplusFluid: new Map()
  });
  const laneEnds = (matching: LaneMatching) => allocateBusLanes(index(), rates(), 30, matching).busLanes
    .map((lane) => Math.max(...lane.taps.map(({ consumer }) => consumer.worldPortX)))
    .sort((a, b) => a - b);

  it('best-fit matching spreads the far consumers over both lanes; locality matching tapers one lane after the near consumers', () => {
    expect(laneEnds('best-fit')).toEqual([200, 202]);
    expect(laneEnds('locality')).toEqual([22, 202]);
    const { busLanes, mergeInputsByConsumer } = allocateBusLanes(index(), rates(), 30, 'locality');
    // The trade-off: the near consumer left without a whole lane is fed by a corridor merge of 10 + 10 / s
    // (best-fit needs none); every lane stays within one belt and every consumer gets exactly its rate.
    // Merge invariant: the merged consumer is `nearB`, where the tapering lane ends. That lane is drained
    // into the merge and only the far lane is a donor. Merging at `nearA` would tap two lanes that both continue
    // east, which starves a later consumer under 50/50 splitter physics.
    expect([...mergeInputsByConsumer.keys()].map(({ port: p }) => p.id)).toEqual(['nearB']);
    const [mergeInputs] = [...mergeInputsByConsumer.values()];
    expect(mergeInputs!.map(({ rate }) => rate)).toEqual([10, 10]);
    const continuesEast = mergeInputs!.filter(({ lane }) => lane.taps.some(({ consumer }) => consumer.worldPortX > 22));
    expect(continuesEast).toHaveLength(1);
    for (const lane of busLanes) expect(lane.taps.reduce((sum, { rate }) => sum + rate, 0)).toBeLessThanOrEqual(30);
    const fed = new Map<string, number>();
    for (const lane of busLanes) for (const { consumer, rate } of lane.taps) fed.set(consumer.port.id, (fed.get(consumer.port.id) ?? 0) + rate);
    expect(Object.fromEntries(fed)).toEqual({ nearA: 20, nearB: 20, farA: 10, farB: 10 });
  });

  it('locality matching routes the factory boundary demand on the lanes that already reach the east edge', () => {
    const withFinal = rates();
    withFinal.finalItem.set('iron-plate', 10);
    const idx = index();
    idx.consumersByItem.set('iron-plate', idx.consumersByItem.get('iron-plate')!.filter(({ port: p }) => p.id !== 'farA'));
    const { busLanes } = allocateBusLanes(idx, withFinal, 30, 'locality');
    const finalLane = busLanes.find(({ finalOutRate }) => finalOutRate > 0)!;
    expect(finalLane.finalOutRate).toBe(10);
    // The far consumer shares the lane that runs to the east edge anyway.
    expect(finalLane.taps.filter(({ isMergedConsumer }) => !isMergedConsumer).map(({ consumer }) => consumer.port.id)).toEqual(['farB']);
  });

  it('gives every maker of a by-product its own way out, and the first of them precedence at a merge', () => {
    const maker = (blockId: string, rate: number, x: number): ConsumerPortRef =>
      ({ placement: { superblock: { blockIds: [blockId] } } as unknown as PlacedSuperblock, port: port(blockId, 'out', rate), worldPortX: x, side: 'N' });
    const consumer = ref(port('bricks', 'in', 20), 40);
    const idx: SuperblockPortIndex = {
      producersByItem: new Map([['iron-plate', [maker('copper', 18, 10), maker('iron', 4, 20)]]]), consumersByItem: new Map([['iron-plate', [consumer]]]),
      fluidPortsByResource: new Map(), portXsN: new Set(), portXsS: new Set()
    };
    const withSurplus = (outlets?: BoundaryRates['outlets']) => {
      const { busLanes, mergeInputsByConsumer } = allocateBusLanes(idx, { ...rates(), surplusItem: new Map([['iron-plate', 2]]), ...(outlets && { outlets }) }, 30);
      return {
        surplus: Object.fromEntries(busLanes.map(({ producer, surplusOutRate }) => [producer!.port.id, surplusOutRate])),
        slots: mergeSlots(mergeInputsByConsumer.get(consumer)!, consumer, undefined).slots.map(({ lane }) => lane.producer!.port.id)
      };
    };
    // Any one lane takes the whole surplus, and the maker on the other lane has no way out.
    expect(Object.values(withSurplus().surplus).sort()).toEqual([0, 2]);
    expect(withSurplus(new Map([['iron-plate', new Map([['iron', 0.5], ['copper', 1.5]])]]))).toEqual({ surplus: { iron: 0.5, copper: 1.5 }, slots: ['iron', 'copper'] });
    // A maker without an outlet of its own is emptied first.
    expect(withSurplus(new Map([['iron-plate', new Map([['iron', 2]])]]))).toEqual({ surplus: { iron: 2, copper: 0 }, slots: ['copper', 'iron'] });
  });

  it('enumerates the clustering configurations deterministically from the superblock heights', () => {
    const sb = (height: number) => ({ northVariant: { spatial: { height } }, southVariant: { spatial: { height: height - 1 } } }) as unknown as Superblock;
    const configs = busLayoutConfigs([150, 110, 110, 66, 60, 30, 20, 10].map(sb));
    expect(configs.slice(0, 2)).toEqual([
      { policy: 'skyline', matching: 'best-fit' },
      { policy: 'balance-width', matching: 'locality' }
    ]);
    const tall = [...new Set(configs.slice(2).map(({ policy }) => (policy as { tallHeight: number }).tallHeight))];
    // `Infinity` (no forced tall wing) then the 5 tallest distinct heights below the maximum.
    expect(tall).toEqual([Infinity, 110, 66, 60, 30, 20]);
    expect(configs).toHaveLength(2 + (6 * 2 - 1) * 2);
    expect(busLayoutConfigs([150, 110, 110, 66, 60, 30, 20, 10].map(sb))).toEqual(configs);
  });
});
