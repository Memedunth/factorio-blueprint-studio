import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, LaneFlowValidationRule, createStampValidation, renderGridToAscii } from '@fbs/engine';
import type { CardinalDir, PlacedEntity, PortSpec, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Factorio moves, splits and blocks the two lanes of a belt independently, and an inserter that takes from a belt
 * empties its near lane first. Measured in Factorio 2.1.25 on `2 processing-unit/s` (compact-factory): a tap with output
 * priority towards a dead-end consumer takes the consumer's whole near lane, the trunk carries on with the far lane
 * only, and a merge of two such trunks puts everything on one lane.
 */
const catalog = new VanillaCatalog();
const rule = new LaneFlowValidationRule();
const errors = (bp: SpatialBlueprintIR) => rule.validate(bp, catalog).filter(({ severity }) => severity === 'error');

const port = (id: string, itemId: string, ratePerSec: number, side: PortSpec['side'], offsetTile: number): PortSpec =>
  ({ id, itemId, isFluid: false, ratePerSec, side, offsetTile });

/**
 * Two iron trunks A (row 1) and B (row 9), 12/s each from a balanced port. Each passes an east-facing tap splitter at
 * x = 2 whose south output feeds two gear assemblers (2 × 3 iron/s) through inserters south of the branch, that is from
 * its right lane. The trunks bend to a merge splitter at (12, 4) that feeds the 12/s output port.
 */
function twoTapsAndMerge(tapPriority: 'right' | undefined): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...entity });
  const belt = (tx: number, ty: number, dir: CardinalDir) => add({ prototypeId: 'transport-belt', tx, ty, dir });
  for (const top of [0, 8]) {
    belt(0, top + 1, 'E');
    belt(1, top + 1, 'E');
    add({ prototypeId: 'splitter', tx: 2, ty: top + 1, dir: 'E', ...(tapPriority && { splitterOutputPriority: tapPriority }) });
    for (let tx = 3; tx <= 7; tx++) belt(tx, top + 2, 'E');
    for (const tx of [3, 6]) {
      add({ prototypeId: 'fast-inserter', tx: tx + 1, ty: top + 3, dir: 'N' });
      add({ prototypeId: 'assembling-machine-2', tx, ty: top + 4, dir: 'N', recipeId: 'iron-gear-wheel' });
    }
    for (let tx = 3; tx <= 10; tx++) belt(tx, top + 1, 'E');
  }
  // Trunk A bends south and east into the left half, trunk B north and east into the right half of the merge.
  for (const ty of [1, 2, 3]) belt(11, ty, 'S');
  belt(11, 4, 'E');
  for (const ty of [9, 8, 7, 6]) belt(11, ty, 'N');
  belt(11, 5, 'E');
  add({ prototypeId: 'splitter', tx: 12, ty: 4, dir: 'E' });
  for (let tx = 13; tx <= 16; tx++) belt(tx, 4, 'E');
  return {
    id: 'two-taps', label: 'two taps and a merge', width: 17, height: 15, entities,
    inputs: [port('a', 'iron-plate', 12, 'left', 1), port('b', 'iron-plate', 12, 'left', 9)],
    outputs: [port('out', 'iron-plate', 12, 'right', 4)]
  };
}

describe('lane physics of taps and merges', () => {
  it('rejects a merge of two trunks that output-priority taps have drained to one lane', () => {
    const bp = twoTapsAndMerge('right');
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii.split('\n').slice(0, 7)).toEqual([
      '.................',
      '>>S>>>>>>>>v.....',
      '..S>>>>>...v.....',
      '....i..i...v.....',
      '...AAAAAA..>S>>>>',
      '...AAAAAA..>S....',
      '...AAAAAA..^.....'
    ]);
    // Each tap takes 6/s from the near (right) lane; both trunks carry on with 6/s on the left lane only, and the
    // merge would put 12/s on one 7.5/s lane. The pre-6.1 model split every item evenly over the lanes and saw 6 + 6.
    const issues = errors(bp);
    expect(issues.map(({ code }) => code)).toContain('LANE_OVERLOAD');
    expect(issues.find(({ code }) => code === 'LANE_OVERLOAD')!.message).toContain('Left lane carries 12.000 items/s of iron-plate');
    // With the lane limit the merge passes 7.5/s on its left lane and nothing on the right one: the output is short.
    expect(issues.map(({ code }) => code)).toContain('LANE_OUTPUT_SHORTFALL');
    expect(rule.laneLoads(bp, catalog).get('16,4')).toEqual([0, 7.5]);
    // Trunk A behind its tap: right lane empty, left lane 6/s.
    expect(rule.laneLoads(bp, catalog).get('10,1')![0]).toBe(0);
  });

  it('accepts the same geometry with even taps: each branch takes at most half of either lane', () => {
    const bp = twoTapsAndMerge(undefined);
    expect(errors(bp)).toEqual([]);
    const [right, left] = rule.laneLoads(bp, catalog).get('16,4')!;
    expect(right + left).toBeCloseTo(12, 6);
    expect(Math.max(right, left)).toBeLessThanOrEqual(7.5 + 1e-9);
  });
});

describe('an arm on a busy lane', () => {
  const beaconedRed: ProductionIntent['options'] = {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    modulePreset: 'beaconed-t3'
  };

  it('beaconed furnaces unload with bulk arms; a single-item arm behind six furnaces cannot keep its 1.65/s', async () => {
    // 13 furnaces at 1.65 plates/s: a bank of 7 and a bank of 6 share one output belt, one lane each.
    const { artifact } = await new EngineOrchestrator().run({ targetItem: 'copper-plate', targetRate: 21.4, options: beaconedRed }, catalog);
    const block = artifact.blocks[0]!.spatial;
    const ascii = renderGridToAscii(block, catalog).split('\n');
    // `I` is a bulk inserter between each furnace and the shared belt; `i` feeds ore from the outer belts.
    expect(ascii[5]).toBe('.BBB.I.....I...BBB.I.....I...BBB.I.....I...BBB.I...');
    expect(ascii[6]).toBe('.BBB>>>>>>>>>>>BBB>>>>>>>>>>>BBB>>>>>>>>>>>BBB>>>>>');
    expect(ascii[7]).toBe('.BBB.I.....I...BBB.I.....I...BBB.I.....I...BBB.....');
    expect(createStampValidation().run(block, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    // Measured in Factorio 2.1.25: with fast inserters the first six furnaces of a bank run at 100 % and every
    // further one at 67 %, because its arm gets about 1.1 swings/s onto a lane that is already two thirds full.
    const fast: SpatialBlueprintIR = {
      ...block,
      entities: block.entities.map((entity) => entity.prototypeId === 'bulk-inserter' ? { ...entity, prototypeId: 'fast-inserter' } : entity)
    };
    const busy = errors(fast);
    expect(busy.map(({ code }) => code)).toEqual(['LANE_BUSY_DROP']);
    expect(busy[0]!.message).toMatch(/drops 1\.64\d items\/s onto a lane that already carries 9\.8\d+ of 15: it keeps up to 1\.100/);
    // The seventh furnace of the upper bank.
    expect(busy[0]!.tile).toEqual({ tx: 47, ty: 5 });
  });
});
