import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, maxCopperWiresPerPole, ThroughputValidationRule } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { PlacedEntity, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { CompactRoutingError } from '../../packages/engine/src/assemblers/compactSearch.js';
import { planBayManifolds } from '../../packages/engine/src/assemblers/mainBus/corridorEmitter.js';
import { fluidSpanLimits, parallelPumpCount, planJogZone } from '../../packages/engine/src/assemblers/mainBus/corridorPlan.js';
import { BusEntitySink } from '../../packages/engine/src/assemblers/mainBus/entitySink.js';
import { emitFluidBus, maxBusCutPumps } from '../../packages/engine/src/assemblers/mainBus/fluidBus.js';
import { placeBusPoleBackbone } from '../../packages/engine/src/assemblers/mainBus/powerColumns.js';
import { isPoleCol } from '../../packages/engine/src/assemblers/mainBus/types.js';
import type { JogConn } from '../../packages/engine/src/assemblers/mainBus/types.js';
import { toPortSpec } from '../../packages/engine/src/stamps/blockPorts.js';

/**
 * Fluid cuts above one pump's capacity (`1200 fluid/s` in vanilla 2.0) get
 * `k = ceil(flow / capacity)` parallel pumps instead of a single throttling pump.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const pumpCapacity = catalog.getEntity('pump').fluidCapacity!;
const errors = (issues: ValidationIssue[]) => issues.filter(({ severity }) => severity === 'error');
const pumpsOf = (bp: { entities: readonly PlacedEntity[] }) => bp.entities.filter(({ prototypeId }) => prototypeId === 'pump');

/**
 * A 400-tile fluid bus fragment (one fluid band, top and bottom pole rows) carrying `rate` water/s from the west
 * edge to the east edge, so one horizontal pump cut is mandatory (`> safeFluidSpan`). Returned as a wired blueprint
 * with the bus pole backbone, ready for the full validation pipeline.
 */
function busFragment(
  rate: number,
  slotInBand: 0 | 1,
  capacity: number | undefined,
  { width = 400, safeFluidSpan = fluidSpanLimits(catalog.fluidSegmentLimit).safeFluidSpan, prefill }: {
    width?: number;
    safeFluidSpan?: number;
    prefill?: (sink: BusEntitySink) => void;
  } = {}
) {
  const geometry = { bands: [{ index: 0, kind: 'fluid' as const, localY: 2, height: 3 }], busTop: 0, busBottom: 7 };
  const noCorridor = planJogZone([]);
  const sink = new BusEntitySink(catalog, 'red');
  prefill?.(sink);
  const { placedPumps, rawFluidPorts, finalFluidPorts } = emitFluidBus(sink, {
    geometry,
    fluidIds: ['water'],
    fluidSlots: new Map([['water', { bandIndex: 0, slotInBand, localY: slotInBand === 0 ? 2 : 4 }]]),
    fluidDropEvents: [],
    rates: {
      rawItem: new Map(), finalItem: new Map(), surplusItem: new Map(),
      rawFluid: new Map([['water', rate]]), finalFluid: new Map([['water', rate]]), surplusFluid: new Map()
    },
    factoryWidth: width,
    busJogs: { N: noCorridor, S: noCorridor },
    safeFluidSpan,
    pumpCapacity: capacity
  });
  const backbone = placeBusPoleBackbone(sink, geometry, width, placedPumps);
  const idOf = (entity: object) => sink.entities.indexOf(entity as never) + 1;
  const bp: SpatialBlueprintIR & { powerConnections: Array<readonly [number, number]> } = {
    id: 'bus-fragment', label: 'bus fragment', width, height: 7,
    entities: sink.entities.map((entity, index) => ({ ...entity, id: index + 1 })),
    // Same boundary port conversion as the Main Bus factory assembly.
    inputs: rawFluidPorts.map(toPortSpec),
    outputs: finalFluidPorts.map(toPortSpec),
    powerConnections: backbone.wires.map(([a, b]) => [idOf(backbone.poles[a]!), idOf(backbone.poles[b]!)] as const)
  };
  return bp;
}

describe('Multi-pump fluid cuts — pump count', () => {
  it('needs ceil(flow / capacity) pumps, read from the catalog pump prototype', () => {
    expect(pumpCapacity).toBe(1200);
    expect(parallelPumpCount(1200, pumpCapacity)).toBe(1);
    expect(parallelPumpCount(1208.9, pumpCapacity)).toBe(2);
    expect(parallelPumpCount(2400, pumpCapacity)).toBe(2);
    expect(parallelPumpCount(3000, pumpCapacity)).toBe(3);
    expect(parallelPumpCount(5000, undefined)).toBe(1);
  });
});

describe('Multi-pump fluid cuts — horizontal bus cut', () => {
  it.each([
    { slot: 0 as const, slotY: 2, bypassY: 1 },
    { slot: 1 as const, slotY: 4, bypassY: 5 }
  ])('splits a 2000 fluid/s cut over 2 parallel powered pumps (slot $slot: bypass on the gap row y=$bypassY)', ({ slot, slotY, bypassY }) => {
    const bp = busFragment(2000, slot, pumpCapacity);
    const pumps = pumpsOf(bp);
    expect(pumps).toHaveLength(2);
    // Same columns, same flow direction (west -> east), main row and adjacent gap row.
    expect(new Set(pumps.map(({ tx }) => tx)).size).toBe(1);
    expect(pumps.map(({ dir }) => dir)).toEqual(['E', 'E']);
    expect(pumps.map(({ ty }) => ty).sort((a, b) => a - b)).toEqual([slotY, bypassY].sort((a, b) => a - b));
    // The boundary flow reaches the throughput validator (the assertions below are not vacuous).
    expect(bp.inputs).toMatchObject([{ itemId: 'water', isFluid: true, ratePerSec: 2000, side: 'left', offsetTile: slotY }]);
    // Full pipeline: no collisions, every pump powered, pole degree <= 5, no fluid mixing, throughput and segment limits.
    expect(errors(validation.run(bp, catalog))).toEqual([]);
    expect(errors(new ThroughputValidationRule().validate(bp, catalog))).toEqual([]);
    // Codec round-trip keeps both pumps and every coordinate.
    expect(codec.fromDto(codec.decode(codec.encode(bp, catalog)), catalog).entities).toEqual(bp.entities);
  });

  it('keeps one pump (no bypass) for a cut within one pump capacity', () => {
    const bp = busFragment(1000, 0, pumpCapacity);
    expect(pumpsOf(bp)).toHaveLength(1);
    expect(errors(validation.run(bp, catalog))).toEqual([]);
  });

  it('negative: a single pump on a 2000 fluid/s cut is a THROUGHPUT_PUMP error (the validator is not relaxed)', () => {
    // Without the catalog capacity the emitter falls back to a single pump per cut.
    const bp = busFragment(2000, 0, undefined);
    expect(pumpsOf(bp)).toHaveLength(1);
    const issues = errors(new ThroughputValidationRule().validate(bp, catalog));
    expect(issues.map(({ code }) => code)).toEqual(['THROUGHPUT_PUMP']);
    expect(issues[0]!.message).toMatch(/limits water flow to 1200\/s; network needs another 800(\.0+)?\/s/);
  });

  /** Occupies the slot-0 bypass row `y = 1` with belts except on the given free columns (pole columns stay empty). */
  const blockBypassRow = (width: number, free: (x: number) => boolean) => (sink: BusEntitySink) => {
    for (let x = 0; x < width; x++) if (!free(x) && !isPoleCol(x)) sink.belt(x, 1, 'E');
  };
  const bypassTiles = (bp: { entities: readonly PlacedEntity[] }) => pumpsOf(bp)
    .filter(({ ty }) => ty === 1)
    .map(({ tx }) => [tx - 1, tx, tx + 1, tx + 2]);

  it('regression: two k=2 cuts never share a bypass pipe (|p2.x - p1.x| >= 4) — fails loudly when only one bypass fits', () => {
    // Width 314, safeFluidSpan 160, 2000 water/s: two cuts, each needing 2 pumps; the bypass row is free only on
    // x in [149..155] (one pole interval). With p1 = 150, p2 = 153 both bypasses emitted a pipe at
    // (152, 1): `MainBus overlap ... between pipe and pipe`.
    const prefill = blockBypassRow(314, (x) => x >= 149 && x <= 155);
    let thrown: unknown;
    try {
      busFragment(2000, 0, pumpCapacity, { width: 314, safeFluidSpan: 160, prefill });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CompactRoutingError);
    expect((thrown as Error).message).toMatch(/No legal bus pump slot keeps fluid water within 160 tiles/);
    expect((thrown as Error).message).not.toMatch(/overlap/);
  });

  it('regression: with a second free pole interval the two k=2 cuts get disjoint bypasses', () => {
    const prefill = blockBypassRow(314, (x) => (x >= 149 && x <= 155) || (x >= 157 && x <= 163));
    const bp = busFragment(2000, 0, pumpCapacity, { width: 314, safeFluidSpan: 160, prefill });
    const mainPumps = pumpsOf(bp).filter(({ ty }) => ty === 2).map(({ tx }) => tx);
    expect(mainPumps).toHaveLength(2);
    expect(Math.abs(mainPumps[1]! - mainPumps[0]!)).toBeGreaterThanOrEqual(4);
    const tiles = bypassTiles(bp);
    expect(tiles).toHaveLength(2);
    expect(tiles[0]!.filter((x) => tiles[1]!.includes(x))).toEqual([]);
    expect(pumpsOf(bp).filter(({ ty }) => ty === 1).map(({ tx }) => tx).sort((a, b) => a - b))
      .toEqual([...mainPumps].sort((a, b) => a - b));
  });

  it(`negative: a cut needing more than ${maxBusCutPumps} pumps is not a legal bus pump slot (fails loudly, no silent throttle)`, () => {
    expect(() => busFragment(3000, 0, pumpCapacity)).toThrow(/No legal bus pump slot keeps fluid water/);
  });
});

describe('Multi-pump fluid cuts — vertical corridor pump bays', () => {
  const conn = (id: string, kind: 'item' | 'fluid', x: number, resourceId = 'crude-oil', pumpCount = 1, fluidDir: 'N' | 'S' = 'N'): JogConn => ({
    id, kind, resourceId, topX: x, botX: x, flowTopToBot: fluidDir === 'S', trackIndex: -1,
    ...(kind === 'fluid' && { fluidDir, pumpCount })
  });
  const manifolds = (conns: JogConn[], width = 100) => planBayManifolds(planJogZone(conns, false, [-1]), width);
  /** Orthogonally adjacent column pairs between manifolds of different connections. */
  const touchingManifolds = (byConn: Map<string, number[]>) => [...byConn].flatMap(([a, colsA]) => [...byConn]
    .filter(([b]) => b > a)
    .flatMap(([b, colsB]) => colsA.flatMap((x) => colsB.filter((y) => Math.abs(x - y) <= 1).map((y) => `${a}@${x}~${b}@${y}`))));

  it('places k parallel pump columns next to the high-flow column, right first, then left', () => {
    expect([...manifolds([conn('fl:1', 'fluid', 30, 'crude-oil', 2)]).values()][0]!.get('fl:1')).toEqual([30, 31]);
    expect([...manifolds([conn('fl:1', 'fluid', 30, 'crude-oil', 2), conn('ev:1', 'item', 31)]).values()][0]!.get('fl:1'))
      .toEqual([29, 30]);
    // Single-pump columns get no manifold.
    expect([...manifolds([conn('fl:1', 'fluid', 30)]).values()][0]!.size).toBe(0);
  });

  it('negative: refuses parallel pumps without room or touching another fluid manifold (no fluid mixing)', () => {
    expect(() => manifolds([conn('fl:1', 'fluid', 30, 'crude-oil', 3), conn('ev:1', 'item', 29), conn('ev:2', 'item', 31)]))
      .toThrow(/No room for 3 parallel crude-oil pumps/);
    expect(() => manifolds([conn('fl:1', 'fluid', 30, 'water', 2), conn('fl:2', 'fluid', 32, 'crude-oil', 2)]))
      .toThrow(/No room for 2 parallel crude-oil pumps/);
    expect([...manifolds([conn('fl:1', 'fluid', 30, 'water', 2), conn('fl:2', 'fluid', 33, 'crude-oil', 2)]).values()][0])
      .toEqual(new Map([['fl:1', [30, 31]], ['fl:2', [33, 34]]]));
  });

  it('regression: two k=2 manifolds of the SAME fluid never touch (no pump loop / merged superblock segments)', () => {
    // Allowing fl:1 on [10, 11] (S) next to fl:2 on [12, 13] (N) merged the 4-way manifold pipes.
    const opposing = () => manifolds([
      conn('fl:1', 'fluid', 10, 'light-oil', 2, 'S'), conn('fl:2', 'fluid', 12, 'light-oil', 2, 'N')
    ], 30);
    expect(opposing).toThrow(CompactRoutingError);
    expect(opposing).toThrow(/No room for 2 parallel light-oil pumps at corridor column 12/);
    // One free column between them is enough: separated manifolds, nothing orthogonally adjacent.
    const separated = [...manifolds([
      conn('fl:1', 'fluid', 10, 'light-oil', 2, 'S'), conn('fl:2', 'fluid', 13, 'light-oil', 2, 'N')
    ], 30).values()][0]!;
    expect(separated).toEqual(new Map([['fl:1', [10, 11]], ['fl:2', [13, 14]]]));
    expect(touchingManifolds(separated)).toEqual([]);
    // k = 3 next to a same-fluid k = 2 manifold is placed on the far side instead of touching it.
    const shifted = [...manifolds([
      conn('fl:1', 'fluid', 10, 'light-oil', 2), conn('fl:2', 'fluid', 13, 'light-oil', 3)
    ], 30).values()][0]!;
    expect(shifted.get('fl:2')).toEqual([13, 14, 15]);
    expect(touchingManifolds(shifted)).toEqual([]);
  });
});

describe('Multi-pump fluid cuts — integration', () => {
  // Valid through a validator-guided lane-safe twin (the plain layout stacks solid-fuel lanes on the bus).
  it('2.5 rocket-part/s red main-bus: the 1209 crude-oil/s refinery column gets 2 parallel pumps (before: THROUGHPUT_PUMP)', { timeout: 240_000 }, async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'rocket-part', ratePerSecond: 2.5 }],
      options: {
        gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
        modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
      }
    };
    const result = await new EngineOrchestrator().run(intent, catalog);
    const bp = result.artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(errors(result.trace.issues)).toEqual([]);
    expect(errors(validation.run(bp, catalog))).toEqual([]);
    expect(errors(new ThroughputValidationRule().validate(bp, catalog))).toEqual([]);

    // The raw crude-oil demand exceeds one pump.
    const crude = result.trace.plan.links.filter((link) => link.isFluid && link.itemId === 'crude-oil' && link.fromBlockId === 'RAW_INPUT');
    expect(crude.reduce((sum, link) => sum + link.ratePerSec, 0)).toBeGreaterThan(pumpCapacity);
    // At least one cut holds adjacent parallel pumps with the same row and flow direction.
    const pumps = pumpsOf(bp);
    const parallel = pumps.filter((a) => pumps.some((b) => b !== a && b.ty === a.ty && b.dir === a.dir && Math.abs(b.tx - a.tx) === 1));
    expect(parallel.length).toBeGreaterThanOrEqual(2);

    const degrees = new Map<number, number>();
    for (const [a, b] of bp.powerConnections ?? []) for (const id of [a, b]) degrees.set(id, (degrees.get(id) ?? 0) + 1);
    expect(Math.max(...degrees.values())).toBeLessThanOrEqual(maxCopperWiresPerPole);
    expect(codec.fromDto(codec.decode(result.artifact.blueprintString), catalog).entities).toEqual(bp.entities);
  });
});
