import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import {
  BlueprintCodec, CircuitRule, createStampValidation, EngineOrchestrator, LaneFlowValidationRule, renderGridToAscii,
  ThroughputValidationRule
} from '@fbs/engine';
import type { CardinalDir, PlacedEntity, PortSpec, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';

/**
 * Stationary Factorio 2.0 splitter physics (output / input priority, 50/50 with backpressure) in the lane-flow
 * validator, the merge invariant of the generators, and the closed fluid-segment / circuit-wire blind spots.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const laneFlow = new LaneFlowValidationRule();
const validation = createStampValidation();
const errors = (issues: ValidationIssue[]) => issues.filter(({ severity }) => severity === 'error');
const codes = (issues: ValidationIssue[]) => errors(issues).map(({ code }) => code);

const port = (id: string, itemId: string, ratePerSec: number, offsetTile: number): PortSpec =>
  ({ id, itemId, isFluid: false, ratePerSec, side: 'left', offsetTile });
const run = (from: number, to: number, ty: number, dir: CardinalDir = 'E') =>
  Array.from({ length: to - from + 1 }, (_, dx) => [from + dx, ty, dir] as [number, number, CardinalDir]);

/**
 * Two iron-plate belts A (row `a`) and B (row 3) meet in an east-facing merge splitter at (4, 1) whose output feeds
 * the gear assembler MM (3/s). B always passes a tap splitter at (2, 2) and continues (south, then east) to MB (3/s).
 * - `donors`: A also passes a tap splitter at (2, 0) and continues east to MA (3/s): both merge inputs are donors.
 * - otherwise A ends at the merge (`isLast`): it is drained into it.
 */
function mergeSketch({ donors, inputPriority }: { donors: boolean; inputPriority?: 'left' | 'right' }): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...entity });
  const belts: Array<[number, number, CardinalDir]> = [
    // B: source, tap, through branch down to row 8 and east to MB; merge branch at (3, 2).
    ...run(0, 1, 3), [3, 3, 'E'], ...run(3, 7, 4, 'S').map(([ty]) => [4, ty, 'S'] as [number, number, CardinalDir]), ...run(4, 10, 8),
    [3, 2, 'E'],
    // Merge output to MM.
    ...run(5, 9, 1)
  ];
  if (donors) {
    belts.push(...run(0, 1, 0), ...run(3, 14, 0), [3, 1, 'E']);
    add({ prototypeId: 'splitter', tx: 2, ty: 0, dir: 'E' });
  } else {
    belts.push(...run(0, 3, 1));
  }
  for (const [tx, ty, dir] of belts) add({ prototypeId: 'transport-belt', tx, ty, dir });
  add({ prototypeId: 'splitter', tx: 2, ty: 2, dir: 'E' });
  add({ prototypeId: 'splitter', tx: 4, ty: 1, dir: 'E', ...(inputPriority && { splitterInputPriority: inputPriority }) });
  const machines: Array<[number, number]> = [[7, 3], [8, 10], ...(donors ? [[12, 2] as [number, number]] : [])];
  for (const [tx, ty] of machines) {
    add({ prototypeId: 'assembling-machine-2', tx, ty, dir: 'N', recipeId: 'iron-gear-wheel' });
    add({ prototypeId: 'fast-inserter', tx: tx + 1, ty: ty - 1, dir: 'N' });
  }
  return {
    id: 'merge', label: 'merge', width: 15, height: 13, entities, outputs: [],
    inputs: donors
      ? [port('a', 'iron-plate', 5.5, 0), port('b', 'iron-plate', 3.5, 3)]
      : [port('a', 'iron-plate', 2.5, 1), port('b', 'iron-plate', 3.5, 3)]
  };
}

const red: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', optimizationProfile: 'compact'
};
const redBeaconAuto: ProductionIntent['options'] = { ...red, beaconDensity: 'auto' };
const spm60: ProductionIntent = {
  layoutMode: 'main-bus', targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })), options: redBeaconAuto
};
const yellowCompact: ProductionIntent = {
  layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }],
  options: { ...red, beltTier: 'yellow', modulePreset: 'none' }
};
const generate = async (intent: ProductionIntent) => {
  const result = await new EngineOrchestrator().run(intent, catalog);
  return { result, bp: result.artifact.blocks[0]!.spatial };
};
const without = (bp: SpatialBlueprintIR, field: 'splitterInputPriority' | 'splitterOutputPriority'): SpatialBlueprintIR => ({
  ...bp,
  entities: bp.entities.map((entity) => {
    const copy = { ...entity };
    delete copy[field];
    return copy;
  })
});

describe('merge splitter physics', () => {
  it('starves a consumer behind an unprioritised 50/50 merge of two donor lanes', () => {
    const bp = mergeSketch({ donors: true });
    expect(renderGridToAscii(bp, catalog)).toContain('>');
    // 50/50 takes from both donors, lane by lane: MM empties its near lane on both inputs first and
    // B keeps 2.25/s for its own 3/s consumer (2/s in a per-item model).
    const issues = laneFlow.validate(bp, catalog);
    expect(codes(issues)).toContain('LANE_STARVATION');
    expect(errors(issues).some(({ code, message }) => code === 'LANE_STARVATION' && /receives 2\.250 of 3\.000 iron-plate/.test(message))).toBe(true);
  });

  it('input priority on the drained (isLast) lane takes the least from the donor', () => {
    const shortfall = (inputPriority?: 'left' | 'right') => {
      const issue = errors(laneFlow.validate(mergeSketch({ donors: false, ...(inputPriority && { inputPriority }) }), catalog))
        .find(({ code }) => code === 'LANE_STARVATION');
      return issue ? Number(/receives (\d+\.\d+) of 3\.000 iron-plate/.exec(issue.message)![1]) : 3;
    };
    // A (2.5/s) ends at the merge and B tops up 0.5/s. A splitter applies input priority to each lane on its own, and MM
    // empties its near lane first: on that lane A runs out and B fills in, so B's consumer keeps 2.625/s.
    // A per-item model sees 3/s here; in Factorio 2.1.25 this top-up from a lane that runs on left 46
    // furnaces without coal in `5 processing-unit/s` on a yellow main bus.
    expect(shortfall('left')).toBeCloseTo(2.625, 3);
    // Without priority the merge takes more from B, with priority on the donor half still more.
    expect(shortfall()).toBeCloseTo(2.188, 3);
    expect(shortfall('right')).toBeCloseTo(1.75, 3);
  });

  it('compact factory: producer splits need output priority and consumer merges need input priority', { timeout: 120_000 }, async () => {
    const { bp } = await generate(yellowCompact);
    const splitters = bp.entities.filter(({ prototypeId }) => prototypeId.endsWith('splitter'));
    expect(splitters.some(({ splitterOutputPriority }) => splitterOutputPriority)).toBe(true);
    expect(splitters.some(({ splitterInputPriority }) => splitterInputPriority)).toBe(true);
    expect(codes(laneFlow.validate(bp, catalog))).toEqual([]);
    expect(codes(laneFlow.validate(without(bp, 'splitterOutputPriority'), catalog))).toContain('LANE_STARVATION');
    expect(codes(laneFlow.validate(without(bp, 'splitterInputPriority'), catalog))).toContain('LANE_STARVATION');
  });

  it.each([
    ['main-bus 60 SPM', spm60],
    ['compact 2 PU/s yellow', yellowCompact]
  ] as const)('%s: codec round-trip keeps input_priority / output_priority', { timeout: 120_000 }, async (_label, intent) => {
    const { result, bp } = await generate(intent);
    const decoded = codec.fromDto(codec.decode(result.artifact.blueprintString), catalog);
    const priorities = (entities: readonly PlacedEntity[]) => entities
      .filter(({ prototypeId }) => prototypeId.endsWith('splitter'))
      .map(({ tx, ty, splitterInputPriority, splitterOutputPriority }) => ({ tx, ty, splitterInputPriority, splitterOutputPriority }));
    expect(priorities(bp.entities).some(({ splitterInputPriority }) => splitterInputPriority)).toBe(true);
    expect(priorities(bp.entities).some(({ splitterOutputPriority }) => splitterOutputPriority)).toBe(true);
    expect(priorities(decoded.entities)).toEqual(priorities(bp.entities));
    const dto = codec.decode(result.artifact.blueprintString);
    const json = JSON.stringify(dto);
    expect(json).toContain('"input_priority"');
    expect(json).toContain('"output_priority"');
  });
});

describe('validator blind spots', () => {
  it('counts the footprint of machines connected to a fluid segment against the 320-tile limit', () => {
    // 318 pipes reach the refinery's first input (fluid box (1, 4) facing south); the 5×5 refinery sticks out east.
    const pipes: PlacedEntity[] = Array.from({ length: 318 }, (_, i) => ({ id: i + 1, prototypeId: 'pipe', tx: i, ty: 5, dir: 'N' }));
    const refinery: PlacedEntity = {
      id: 400, prototypeId: 'oil-refinery', tx: 316, ty: 0, dir: 'N', recipeId: 'advanced-oil-processing'
    };
    const bp: SpatialBlueprintIR = { id: 'segment', label: 'segment', width: 321, height: 6, entities: [...pipes, refinery], inputs: [], outputs: [] };
    const segment = (issues: ValidationIssue[]) => issues.filter(({ code }) => code === 'THROUGHPUT_PIPE_SEGMENT');
    expect(segment(new ThroughputValidationRule().validate(bp, catalog))).toMatchObject([{ severity: 'error' }]);
    expect(segment(new ThroughputValidationRule().validate(bp, catalog))[0]!.message).toContain('321 × 6');
    // The pipes alone stay within the limit.
    expect(segment(new ThroughputValidationRule().validate({ ...bp, entities: pipes }, catalog))).toEqual([]);
  });

  it('rejects circuit and copper wires longer than the reach of their shorter end', () => {
    const tank: PlacedEntity = { id: 1, prototypeId: 'storage-tank', tx: 0, ty: 0, dir: 'E' };
    // Pump centres: (x + 0.5, y + 1); tank centre (1.5, 1.5).
    const pump = (tx: number): PlacedEntity => ({ id: 2, prototypeId: 'pump', tx, ty: 0, dir: 'N' });
    const bp = (pumpTx: number, wires: SpatialBlueprintIR['wires'], extra: PlacedEntity[] = []): SpatialBlueprintIR => ({
      id: 'wires', label: 'wires', width: 40, height: 4, entities: [tank, pump(pumpTx), ...extra], inputs: [], outputs: [], wires
    });
    const rule = new CircuitRule();
    // 10 tiles apart (11.5 − 1.5, Δy 0.5 → 10.01): beyond the 9-tile circuit reach; 8.02 tiles is within it.
    expect(codes(rule.validate(bp(11, [[1, 1, 2, 1]]), catalog))).toEqual(['CIRCUIT_WIRE']);
    expect(codes(rule.validate(bp(9, [[1, 1, 2, 1]]), catalog))).toEqual([]);
    // Copper wires join only power poles, within the shorter pole reach (medium 9, substation 18 → 9).
    const medium: PlacedEntity = { id: 3, prototypeId: 'medium-electric-pole', tx: 0, ty: 3, dir: 'N' };
    const substation = (tx: number): PlacedEntity => ({ id: 4, prototypeId: 'substation', tx, ty: 2, dir: 'N' });
    expect(codes(rule.validate(bp(9, [[3, 5, 4, 5]], [medium, substation(8)]), catalog))).toEqual([]);
    expect(codes(rule.validate(bp(9, [[3, 5, 4, 5]], [medium, substation(10)]), catalog))).toEqual(['CIRCUIT_WIRE']);
    expect(codes(rule.validate(bp(9, [[1, 5, 3, 5]], [medium]), catalog))).toEqual(['CIRCUIT_WIRE']);
  });
});

describe('generated factories validate with zero errors and no starving machine', () => {
  const scenarios: Array<[string, ProductionIntent]> = [
    ['60 SPM red main-bus (auto)', spm60],
    ['60 SPM + Labs + Silo red snap', {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }],
      options: { ...redBeaconAuto, snapToGrid: true }
    }],
    ['10 PU/s red main-bus', { layoutMode: 'main-bus', targets: [{ itemId: 'processing-unit', ratePerSecond: 10 }], options: redBeaconAuto }],
    ['2 PU/s red compact (1 beacon)', {
      layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: { ...redBeaconAuto, beaconDensity: 1 }
    }],
    ['2 PU/s red compact (auto)', { layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: redBeaconAuto }],
    ['2 PU/s yellow compact, no modules', yellowCompact]
  ];
  it.each(scenarios)('%s', { timeout: 240_000 }, async (_label, intent) => {
    const { result, bp } = await generate(intent);
    expect(errors(result.trace.issues)).toEqual([]);
    const issues = validation.run(bp, catalog);
    expect(errors(issues)).toEqual([]);
    expect(issues.filter(({ code }) => code === 'LANE_STARVATION')).toEqual([]);
  });
});
