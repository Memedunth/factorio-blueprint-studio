import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  buildLaneNetwork, EngineOrchestrator, LaneFlowValidationRule, laneFromSide, renderGridToAscii, ThroughputValidationRule
} from '@fbs/engine';
import type { CardinalDir, PlacedEntity, PortSpec, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const rule = new LaneFlowValidationRule();
const belt = 'transport-belt';

/** Hand-built block: `B` belts with a direction, `S` an east-facing splitter, `A` a 3x3 assembler, `i` an inserter. */
function sketch(width: number, height: number, parts: {
  belts: Array<[number, number, CardinalDir]>;
  splitters?: Array<[number, number]>;
  machines?: Array<[number, number, string]>;
  inserters?: Array<[number, number, CardinalDir]>;
  inputs: PortSpec[];
  outputs?: PortSpec[];
}): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...entity });
  for (const [tx, ty, dir] of parts.belts) add({ prototypeId: belt, tx, ty, dir });
  for (const [tx, ty] of parts.splitters ?? []) add({ prototypeId: 'splitter', tx, ty, dir: 'E' });
  for (const [tx, ty, recipeId] of parts.machines ?? []) add({ prototypeId: 'assembling-machine-2', tx, ty, dir: 'N', recipeId });
  for (const [tx, ty, dir] of parts.inserters ?? []) add({ prototypeId: 'fast-inserter', tx, ty, dir });
  return { id: 'sketch', label: 'sketch', width, height, entities, inputs: parts.inputs, outputs: parts.outputs ?? [] };
}
const port = (id: string, itemId: string, ratePerSec: number, side: PortSpec['side'], offsetTile: number): PortSpec =>
  ({ id, itemId, isFluid: false, ratePerSec, side, offsetTile });
const row = (from: number, to: number, ty: number, dir: CardinalDir = 'E') =>
  Array.from({ length: to - from + 1 }, (_, dx) => [from + dx, ty, dir] as [number, number, CardinalDir]);
const codes = (bp: SpatialBlueprintIR) => rule.validate(bp, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code);

describe('lane model', () => {
  it('puts a side feed on the near lane and a lone perpendicular feed through a curve', () => {
    // Lane 0 is right of travel: a feed from the north onto an east belt lands on the left lane.
    expect(laneFromSide('S', 'E')).toBe(1);
    expect(laneFromSide('N', 'E')).toBe(0);
    const curve = buildLaneNetwork(sketch(3, 2, { belts: [[0, 0, 'E'], [1, 0, 'S'], [1, 1, 'E']], inputs: [] }), catalog);
    expect(curve.edges.map(({ mapping }) => mapping)).toEqual(['keep', 'keep']);
    const side = buildLaneNetwork(sketch(3, 2, { belts: [[1, 0, 'S'], [0, 1, 'E'], [1, 1, 'E']], inputs: [] }), catalog);
    expect(side.edges.map(({ mapping }) => mapping).sort()).toEqual([1, 'keep']);
  });
});

describe('LaneFlowValidationRule', () => {
  it('accepts a straight belt and a half-belt T junction within lane capacity', () => {
    const straight = sketch(6, 1, {
      belts: row(0, 5, 0), inputs: [port('in', 'iron-plate', 14, 'left', 0)], outputs: [port('out', 'iron-plate', 14, 'right', 0)]
    });
    expect(codes(straight)).toEqual([]);
    // Two items enter a T from both sides: one lane each.
    const tee = sketch(6, 3, {
      belts: [[0, 0, 'E'], [1, 0, 'E'], [2, 0, 'S'], [0, 2, 'E'], [1, 2, 'E'], [2, 2, 'N'], ...row(2, 5, 1)],
      inputs: [port('a', 'iron-plate', 7, 'left', 0), port('b', 'copper-plate', 7, 'left', 2)],
      outputs: [port('out', 'iron-plate', 14, 'right', 1)]
    });
    expect(renderGridToAscii(tee, catalog)).toContain('>>v');
    expect(rule.validate(tee, catalog).filter(({ code }) => code === 'LANE_OVERLOAD')).toEqual([]);
  });

  it('rejects an overloaded lane', () => {
    // 5/s per lane from the port plus 12/s side-loaded onto the left lane of a 15/s yellow belt.
    const bp = sketch(6, 2, {
      belts: [[2, 0, 'S'], ...row(0, 5, 1)],
      inputs: [port('main', 'iron-plate', 10, 'left', 1), port('side', 'iron-plate', 12, 'top', 2)],
      outputs: [port('out', 'iron-plate', 22, 'right', 1)]
    });
    expect(codes(bp)).toContain('LANE_OVERLOAD');
  });

  it('rejects two items on one lane', () => {
    // Iron on both lanes and copper cable side-loaded onto the left lane feed one circuit assembler.
    const bp = sketch(8, 6, {
      belts: [[2, 0, 'S'], ...row(0, 7, 1)],
      machines: [[3, 3, 'electronic-circuit']],
      inserters: [[4, 2, 'N']],
      inputs: [port('iron', 'iron-plate', 2, 'left', 1), port('cable', 'copper-cable', 4, 'top', 2)]
    });
    expect(codes(bp)).toContain('LANE_MIX');
  });

  it('reports consumers starved by a lane limit', () => {
    // 14/s side-loaded onto one 7.5/s lane cannot feed five gear assemblers that need 3/s each.
    const machines = [2, 5, 8, 11, 14].map((tx) => [tx, 3, 'iron-gear-wheel'] as [number, number, string]);
    const bp = sketch(18, 6, {
      belts: [[1, 0, 'S'], ...row(0, 17, 1)],
      machines,
      inserters: machines.map(([tx]) => [tx + 1, 2, 'N'] as [number, number, CardinalDir]),
      inputs: [port('side', 'iron-plate', 14, 'top', 1)]
    });
    const found = codes(bp);
    expect(found).toContain('LANE_OVERLOAD');
    expect(found).toContain('LANE_STARVATION');
  });

  it('sends the unused share of a splitter branch to the other branch', () => {
    // A dead-end branch pushes all 14/s into the lower branch, which side-loads onto one 7.5/s lane.
    const lower = [[3, 2, 'E'], [4, 2, 'E'], [5, 2, 'E'], ...row(0, 6, 6, 'S').map(([ty]) => [6, ty, 'S'])] as
      Array<[number, number, CardinalDir]>;
    const base = { splitters: [[2, 1]] as Array<[number, number]>, inputs: [port('in', 'iron-plate', 14, 'left', 1)] };
    const deadEnd = sketch(7, 7, {
      ...base, belts: [[0, 1, 'E'], [1, 1, 'E'], [3, 1, 'E'], ...lower], outputs: [port('out', 'iron-plate', 14, 'bottom', 6)]
    });
    expect(codes(deadEnd)).toContain('LANE_OVERLOAD');
    // With demand on both branches each gets half: 7/s on the side-loaded lane fits.
    const open = sketch(7, 7, {
      ...base, belts: [[0, 1, 'E'], [1, 1, 'E'], [3, 1, 'N'], [3, 0, 'N'], ...lower],
      outputs: [port('top', 'iron-plate', 7, 'top', 3), port('out', 'iron-plate', 7, 'bottom', 6)]
    });
    expect(codes(open)).toEqual([]);
  });
});

describe('lane flow on generated blueprints', () => {
  const options: ProductionIntent['options'] = {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
    outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
  };
  it.each([
    ['iron-plate', 15, 8], ['processing-unit', 1, 4], ['logistic-science-pack', 1, 1]
  ] as const)('%s at %d/s with %d beacons has clean lanes', async (itemId, ratePerSec, beaconDensity) => {
    const { artifact } = await new EngineOrchestrator().run({ targets: [{ itemId, ratePerSec }], options: { ...options, beaconDensity } }, catalog);
    for (const { spatial } of artifact.blocks) {
      expect(rule.validate(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    }
  });
});

describe('output ports and unloading arms', () => {
  it('rejects a foreign item on the second lane of an output port', () => {
    // Processing units arrive on both lanes; advanced circuits side-load onto the left lane before the port.
    const bp = sketch(6, 2, {
      belts: [[2, 0, 'S'], ...row(0, 5, 1)],
      inputs: [port('pu', 'processing-unit', 2, 'left', 1), port('ac', 'advanced-circuit', 1, 'top', 2)],
      outputs: [port('out', 'processing-unit', 2, 'right', 1)]
    });
    expect(codes(bp)).toContain('LANE_WRONG_OUTPUT_RESOURCE');
  });

  it('rejects output ports that deliver less than planned', () => {
    const bp = sketch(6, 1, {
      belts: row(0, 5, 0),
      inputs: [port('in', 'iron-plate', 4, 'left', 0)], outputs: [port('out', 'iron-plate', 6, 'right', 0)]
    });
    expect(codes(bp)).toContain('LANE_OUTPUT_SHORTFALL');
  });

  it('rejects an arm that unloads a machine onto an empty tile', () => {
    const bp = sketch(5, 6, {
      belts: row(0, 4, 0),
      machines: [[1, 2, 'iron-gear-wheel']],
      inserters: [[2, 1, 'N'], [3, 5, 'N']],
      inputs: [port('in', 'iron-plate', 3, 'left', 0)]
    });
    const issues = new ThroughputValidationRule().validate(bp, catalog);
    expect(issues.map(({ code }) => code)).toContain('INSERTER_DROP_EMPTY');
  });
});
