import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import {
  BeltRoutingRule, BlueprintCodec, BlueprintValidationError, BoundsConsistencyRule, CircuitRule, collectCopperWires,
  createStampValidation, EngineOrchestrator, FluidRoutingRule, LaneFlowValidationRule, maxMainBusFallbacks, NoOverlapRule,
  PowerCoverageRule, skylineFootprintCost, ThroughputValidationRule, ValidationPipeline
} from '@fbs/engine';
import type {
  FactoryPlanIR, IGameDataCatalog, IValidationRule, PlacedEntity, ProductionIntent, SpatialBlueprintIR, ValidationIssue
} from '@fbs/ir';
import { CompactRoutingError } from '../../packages/engine/src/assemblers/compactSearch.js';
import { rankMainBusLayouts } from '../../packages/engine/src/assemblers/mainBus/busLayout.js';
import { emitFluidBus } from '../../packages/engine/src/assemblers/mainBus/fluidBus.js';
import { fluidDropBusSpan, planCorridors, planJogZone } from '../../packages/engine/src/assemblers/mainBus/corridorPlan.js';
import type { JogZone } from '../../packages/engine/src/assemblers/mainBus/corridorPlan.js';
import { BusEntitySink } from '../../packages/engine/src/assemblers/mainBus/entitySink.js';
import { stitchMegabasePower } from '../../packages/engine/src/assemblers/mainBus/powerStitching.js';
import type { FluidDropEvent, JogConn } from '../../packages/engine/src/assemblers/mainBus/types.js';
import type { PlacedSuperblock } from '../../packages/engine/src/assemblers/superblocks.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const pole = (id: number, tx: number, ty: number): PlacedEntity => ({ id, prototypeId: 'medium-electric-pole', tx, ty, dir: 'N' });
const errorCodes = (issues: ValidationIssue[]) => issues.filter(({ severity }) => severity === 'error').map(({ code }) => code);

/** Hub pole wired to `spokes` poles on a ring within medium-pole reach (9 tiles). */
function hub(spokes: number): SpatialBlueprintIR & { powerConnections: Array<readonly [number, number]> } {
  const ring: Array<[number, number]> = [[0, 6], [12, 6], [6, 0], [6, 12], [0, 0], [12, 12], [0, 12]];
  const entities = [pole(1, 6, 6), ...ring.slice(0, spokes).map(([tx, ty], index) => pole(index + 2, tx, ty))];
  return {
    id: 'hub', label: 'hub', width: 13, height: 13, entities, inputs: [], outputs: [],
    powerConnections: entities.slice(1).map(({ id }) => [1, id] as const)
  };
}

/** Encode → decode → `fromDto`: the decoded blueprint carries copper wires only in `bp.wires`. */
function roundTrip(bp: SpatialBlueprintIR & { powerConnections?: ReadonlyArray<readonly [number, number]> }): SpatialBlueprintIR {
  const decoded = codec.fromDto(codec.decode(codec.encode(bp, catalog)), catalog);
  expect('powerConnections' in decoded).toBe(false);
  return decoded;
}

describe('hardening — copper wires of decoded blueprints (PowerCoverageRule)', () => {
  const pipeline = createStampValidation();

  it('parses pole_copper (connector 5) wires from bp.wires and ignores circuit wires', () => {
    const decoded = roundTrip(hub(2));
    expect(decoded.wires).toEqual([[1, 5, 2, 5], [1, 5, 3, 5]]);
    expect(collectCopperWires(decoded)).toEqual([[1, 2], [1, 3]]);
    expect(collectCopperWires({ ...decoded, wires: [[1, 1, 2, 1]] })).toBeUndefined();
    expect(collectCopperWires({ ...decoded, wires: [] })).toBeUndefined();
  });

  it('accepts a decoded pole with exactly 5 copper wires', () => {
    const decoded = roundTrip(hub(5));
    expect(errorCodes(pipeline.run(decoded, catalog))).toEqual([]);
  });

  it('round-trip negative: a decoded pole with 6 copper wires fails POWER_WIRE_DEGREE in the ValidationPipeline', () => {
    const decoded = roundTrip(hub(6));
    const issues = pipeline.run(decoded, catalog);
    expect(errorCodes(issues)).toEqual(['POWER_WIRE_DEGREE']);
    expect(issues.find(({ code }) => code === 'POWER_WIRE_DEGREE')!.entityIds).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('round-trip negative: a decoded copper wire longer than the medium-pole reach fails POWER_WIRE_REACH', () => {
    const farApart = {
      id: 'far', label: 'far', width: 20, height: 1, inputs: [], outputs: [],
      entities: [pole(1, 0, 0), pole(2, 19, 0)],
      powerConnections: [[1, 2] as const]
    };
    const issues = pipeline.run(roundTrip(farApart), catalog);
    expect(errorCodes(issues)).toContain('POWER_WIRE_REACH');
    // The explicit (invalid) wire is the only topology: the network is reported as disconnected too.
    expect(errorCodes(issues)).toContain('POWER_NETWORK_DISCONNECTED');
  });

  it('rejects a decoded copper self-loop and merges composer-side and decoded wires', () => {
    const decoded = roundTrip(hub(1));
    const selfLoop = { ...decoded, wires: [...decoded.wires!, [2, 5, 2, 5] as const] };
    expect(errorCodes(new PowerCoverageRule().validate(selfLoop, catalog))).toEqual(['POWER_WIRE_REACH']);
    // 3 composer wires + 3 decoded wires on the hub = 6 distinct neighbours.
    const mixed = { ...hub(6), powerConnections: hub(6).powerConnections.slice(0, 3), wires: hub(6).powerConnections.slice(3).map(([a, b]) => [a, 5, b, 5] as const) };
    expect(errorCodes(new PowerCoverageRule().validate(mixed, catalog))).toEqual(['POWER_WIRE_DEGREE']);
  });
});

describe('hardening — stitchMegabasePower self-loop guard', () => {
  it('drops an existing self-loop wire instead of spending two copper slots on it', () => {
    const entities = [pole(1, 0, 0), pole(2, 6, 0)];
    const wires = stitchMegabasePower(entities, [[1, 1], [1, 2]], [], 10, 3, catalog);
    expect(wires).toEqual([[1, 2]]);
  });
});

describe('hardening — skyline fluid bias', () => {
  it('keeps a negative same-side bias even when end + bias falls below the width estimate', () => {
    const [widthEstimate, end, other, northH, southH] = [600, 300, 300, 60, 40];
    const biased = skylineFootprintCost(widthEstimate, end, -240, other, northH, southH, northH + southH);
    const unbiased = skylineFootprintCost(widthEstimate, end, 0, other, northH, southH, northH + southH);
    expect(biased).toBeLessThan(unbiased);
    // Folding the bias into `end` let the `max` clip it: both costs were equal.
    expect(Math.max(widthEstimate, end - 240, other)).toBe(Math.max(widthEstimate, end, other));
  });

  it('never inverts the height penalty when width + bias <= 0 (a taller wing always costs more)', () => {
    // Narrow early factory: width 120, fluid bias -240 (+ affinity), so `width + bias < 0`.
    const [widthEstimate, end, other, baseline] = [120, 100, 80, 30];
    const short = skylineFootprintCost(widthEstimate, end, -300, other, 30, 0, baseline);
    const tall = skylineFootprintCost(widthEstimate, end, -300, other, 90, 0, baseline);
    expect(tall).toBeGreaterThan(short);
    // The formula `(width + bias) * height` ranked the taller wing as cheaper.
    const sheetCost = (h: number) => (Math.max(widthEstimate, end, other) - 300) * (h + 48);
    expect(sheetCost(90)).toBeLessThan(sheetCost(30));
  });
});

describe('hardening — fluid bus edge cases', () => {
  const placement = (tx: number, width: number, height = 20) => ({ tx, width, height, side: 'N' }) as unknown as PlacedSuperblock;
  const drop = (id: number, placedX: number, portWorldX: number, sb: PlacedSuperblock, direction: 'in' | 'out' = 'in'): FluidDropEvent => ({
    id, resourceId: 'water', placement: sb, port: {} as FluidDropEvent['port'], side: 'N', portWorldX, direction,
    bandIndex: 0, slotInBand: 0, fluidY: 0, placedX
  });
  const fluidConn = (id: number, topX: number, botX: number): JogConn =>
    ({ id: `fl:${id}`, kind: 'fluid', resourceId: 'water', topX, botX, flowTopToBot: false, fluidDir: 'N', trackIndex: -1 });

  it('counts the horizontal jog on the bus side of a vertical pump bay (North corridor: bus below)', () => {
    const sb = placement(100, 120);
    const d = drop(1, 40, 150, sb);
    // Pump bay after track 0: the jog row (track 0) sits above the bay, i.e. on the superblock side.
    const farBay = planJogZone([fluidConn(1, 150, 40)], false, [0]);
    expect(farBay.trackRows[0]).toBeLessThan(farBay.pumpBays[0]!.localY);
    expect(fluidDropBusSpan(d, 'N', farBay)).toEqual({ left: 40, right: 41 });
    // Pump bay before the first track: the jog row sits between the bay and the bus, so the jog joins the bus segment.
    const nearBay = planJogZone([fluidConn(1, 150, 40)], false, [-1]);
    expect(nearBay.trackRows[0]).toBeGreaterThan(nearBay.pumpBays[0]!.localY);
    expect(fluidDropBusSpan(d, 'N', nearBay)).toEqual({ left: 40, right: 151 });
    // Without a pump bay the whole superblock stays coupled.
    expect(fluidDropBusSpan(d, 'N', planJogZone([fluidConn(1, 150, 40)]))).toEqual({ left: 40, right: 220 });
  });

  it('never emits a silent oversized segment when one superblock alone is wider than safeFluidSpan', () => {
    const safeFluidSpan = 80;
    const wide = placement(10, safeFluidSpan + 20);
    const zone = planJogZone([fluidConn(1, 30, 30)]);
    const inputs = (busJogs: Record<'N' | 'S', Pick<JogZone, 'conns' | 'pumpBays' | 'trackRows' | 'height'>>) => ({
      geometry: { bands: [{ index: 0, kind: 'fluid' as const, localY: 0, height: 3 }], busTop: 0, busBottom: 3 },
      fluidIds: ['water'],
      fluidSlots: new Map([['water', { bandIndex: 0, slotInBand: 0 as const, localY: 1 }]]),
      fluidDropEvents: [drop(1, 30, 30, wide)],
      rates: { rawItem: new Map(), finalItem: new Map(), surplusItem: new Map(), rawFluid: new Map([['water', 100]]), finalFluid: new Map(), surplusFluid: new Map() },
      factoryWidth: 200,
      busJogs,
      safeFluidSpan
    });
    expect(() => emitFluidBus(new BusEntitySink(catalog, 'red'), inputs({ N: zone, S: zone })))
      .toThrow(/without a vertical pump bay/);
    // A vertically decoupled corridor (pump bay on the column) makes the same layout legal.
    const decoupled = planJogZone([fluidConn(1, 30, 30)], false, [-1]);
    const sink = new BusEntitySink(catalog, 'red');
    expect(() => emitFluidBus(sink, inputs({ N: decoupled, S: zone }))).not.toThrow();
  });

  it('forces a vertical pump bay for any fluid superblock at least as wide as safeFluidSpan', () => {
    const limits = { safeFluidSpan: 80, maxVertFluidSeg: 230 };
    const wide = placement(10, 90, 10);
    const event = drop(1, 30, 30, wide);
    const corridors = planCorridors({
      placedSuperblocks: [wide], busEvents: [], fluidDropEvents: [event], mergeUnitsBySide: { N: [], S: [] }, jogAbove: []
    }, ['water'], new Map(), 4, limits);
    expect(corridors.N.busJog.pumpBays.length).toBeGreaterThan(0);
    expect(fluidDropBusSpan(event, 'N', corridors.N.busJog)).toEqual({ left: 30, right: 31 });
  });

  it('counts the horizontal corridor jog when forcing a vertical pump bay (superblock narrower than safeFluidSpan)', () => {
    const limits = { safeFluidSpan: 80, maxVertFluidSeg: 230 };
    // 70 tiles wide (width + 1 < 80), but the bus column x=5 sits 15 tiles left of it: span 5..90 = 85 tiles.
    const narrow = placement(20, 70, 10);
    const event = drop(1, 5, 50, narrow);
    const corridors = planCorridors({
      placedSuperblocks: [narrow], busEvents: [], fluidDropEvents: [event], mergeUnitsBySide: { N: [], S: [] }, jogAbove: []
    }, ['water'], new Map(), 4, limits);
    expect(corridors.N.busJog.pumpBays.length).toBeGreaterThan(0);
    expect(fluidDropBusSpan(event, 'N', corridors.N.busJog)).toEqual({ left: 5, right: 6 });
    // Same superblock with the bus column inside its footprint: no forced bay.
    const inside = drop(1, 50, 50, narrow);
    const plain = planCorridors({
      placedSuperblocks: [narrow], busEvents: [], fluidDropEvents: [inside], mergeUnitsBySide: { N: [], S: [] }, jogAbove: []
    }, ['water'], new Map(), 4, limits);
    expect(plain.N.busJog.pumpBays).toEqual([]);
  });
});

describe('hardening — rankMainBusLayouts error policy', () => {
  /** A plan whose links cannot be read: `layoutSuperblocks` fails with `error` for every candidate. */
  const failingPlan = (error: Error) => ({ get links(): never { throw error; } }) as unknown as FactoryPlanIR;
  const base = {
    rates: { rawItem: new Map(), finalItem: new Map(), surplusItem: new Map(), rawFluid: new Map(), finalFluid: new Map(), surplusFluid: new Map() },
    beltCap: 30,
    beltTier: 'red' as const
  };

  it('skips routing failures (CompactRoutingError) and reports them through onError', () => {
    const seen: unknown[] = [];
    const routing = new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'no slot');
    const layouts = [...rankMainBusLayouts([], failingPlan(routing), base, catalog, { configs: [], onError: (e) => seen.push(e) })];
    expect(layouts).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((e) => e === routing)).toBe(true);
  });

  it('propagates any other error (e.g. a MainBus overlap) instead of masking it with the fallback', () => {
    const seen: unknown[] = [];
    const bug = new Error('MainBus overlap at (1,1) between pipe and pipe');
    expect(() => [...rankMainBusLayouts([], failingPlan(bug), base, catalog, { configs: [], onError: (e) => seen.push(e) })])
      .toThrow(bug);
    expect(seen).toEqual([]);
  });
});

/** Rejects the first `failures` composed main-bus factories (or all of them), recording every footprint seen. */
class RejectMainBus implements IValidationRule {
  readonly code = 'TEST_REJECT_MAIN_BUS';
  readonly seen: string[] = [];
  constructor(private readonly failures: number) {}
  validate(bp: SpatialBlueprintIR, _catalog: IGameDataCatalog): ValidationIssue[] {
    if (bp.id !== 'main-bus') return [];
    this.seen.push(`${bp.width}x${bp.height}:${bp.entities.length}`);
    if (this.seen.length > this.failures) return [];
    return [{ code: this.code, severity: 'error', message: 'injected post-emission failure' }];
  }
}

describe('hardening — chooseMainBusLayout post-emission fallback', () => {
  const intent: ProductionIntent = {
    layoutMode: 'main-bus',
    targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 0.25 })),
    options: {
      gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2,
      outputMode: 'blueprint-book', modulePreset: 'none'
    }
  };
  const engineWith = (rule: IValidationRule) => new EngineOrchestrator({
    validation: new ValidationPipeline([...createStampValidationRules(), rule])
  });

  it('falls back deterministically to the next ranked candidate when the most compact one fails validation', { timeout: 120_000 }, async () => {
    // `RejectMainBus(0)` only records: the preferred result may be a lane-safe twin of the first
    // candidate (`LaneSafeMerges`), which an injected non-lane failure skips.
    const probe = new RejectMainBus(0);
    const preferred = await engineWith(probe).run(intent, catalog);
    const firstRule = new RejectMainBus(1);
    const fallback = await engineWith(firstRule).run(intent, catalog);
    expect(firstRule.seen.length).toBeGreaterThanOrEqual(2);
    expect(firstRule.seen[0]).toBe(probe.seen[0]);
    expect(fallback.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(fallback.quality.factory.area).toBeGreaterThanOrEqual(preferred.quality.factory.area);
    const again = await engineWith(new RejectMainBus(1)).run(intent, catalog);
    expect(again.artifact.blueprintString).toBe(fallback.artifact.blueprintString);
  });

  it('stops after the bounded fallback chain (legacy last) and reports the first invalid composition', { timeout: 120_000 }, async () => {
    const always = new RejectMainBus(Infinity);
    const error = await engineWith(always).run(intent, catalog).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BlueprintValidationError);
    expect((error as BlueprintValidationError).trace.issues.map(({ code }) => code)).toContain('TEST_REJECT_MAIN_BUS');
    expect(always.seen.length).toBeGreaterThan(1);
    expect(always.seen.length).toBeLessThanOrEqual(maxMainBusFallbacks + 1);
  });
});

/** The full `createStampValidation()` rule set (no rule weakened) plus the injected test rule. */
function createStampValidationRules(): IValidationRule[] {
  return [
    new NoOverlapRule(), new BoundsConsistencyRule(), new PowerCoverageRule(), new BeltRoutingRule(),
    new FluidRoutingRule(), new CircuitRule(), new ThroughputValidationRule(), new LaneFlowValidationRule()
  ];
}
