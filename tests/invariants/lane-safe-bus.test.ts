import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { LaneFlowValidationRule, renderGridToAscii } from '@fbs/engine';
import type { CardinalDir, PlacedEntity, PortSpec, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Belt items from behind have priority over side-loaded items. Measured in Factorio 2.1.25 with the `sideload-priority`
 * scenario of `tools/ingame-verify`: a red belt that is full from its own input lets nothing in from a side belt, and a
 * belt that arrives through a yellow segment (7.5/s a lane) takes exactly 7.5/s from the side belt.
 * The lane-safe merges of the main bus (`MergeUnit.entry`) rely on it: the donor side-loads behind the drained lanes.
 */
const catalog = new VanillaCatalog();
const rule = new LaneFlowValidationRule();
const errors = (bp: SpatialBlueprintIR) => rule.validate(bp, catalog).filter(({ severity }) => severity === 'error');

const port = (id: string, ratePerSec: number, side: PortSpec['side'], offsetTile: number): PortSpec =>
  ({ id, itemId: 'iron-plate', isFluid: false, ratePerSec, side, offsetTile });

function sketch(build: (belt: (tx: number, ty: number, dir: CardinalDir, prototypeId?: string) => void, add: (entity: Omit<PlacedEntity, 'id'>) => void) => void) {
  const entities: PlacedEntity[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...entity });
  build((tx, ty, dir, prototypeId = 'fast-transport-belt') => add({ prototypeId, tx, ty, dir }), add);
  return entities;
}

/** The in-game `sideload-priority` scenario: two red belts, each with a side belt that loads one of its lanes. */
function sideloadPriority(): SpatialBlueprintIR {
  const entities = sketch((belt) => {
    for (let tx = 0; tx < 12; tx++) belt(tx, 2, 'E');
    belt(5, 0, 'S');
    belt(5, 1, 'S');
    for (let tx = 0; tx < 12; tx++) belt(tx, 4, 'E', tx < 4 ? 'transport-belt' : 'fast-transport-belt');
    belt(7, 6, 'N');
    belt(7, 5, 'N');
  });
  return {
    id: 'sideload-priority', label: 'sideload priority', width: 12, height: 7, entities,
    inputs: [port('straight-full', 30, 'left', 2), port('side-full', 30, 'top', 5), port('straight-yellow', 15, 'left', 4), port('side-gaps', 30, 'bottom', 7)],
    outputs: [port('full-out', 30, 'right', 2), port('gaps-out', 22.5, 'right', 4)]
  };
}

/**
 * A lane-safe `straight` merge entry in miniature: trunk A (3/s, it ends at the consumer) runs straight into the
 * consumer belt (row 4), two gear assemblers take 6/s from it, and donor B (12/s, row 12) tops up through a tap splitter
 * with output priority towards the consumer. Its branch side-loads onto row 4 from the south, that is onto the right
 * lane; the rest of B (9/s) leaves through its own port. With `armsSouth` the arms stand south of row 4 and empty its
 * right lane first, so the donor lands on their near lane instead of the far one.
 */
function straightEntry(armsSouth: boolean): SpatialBlueprintIR {
  const entities = sketch((belt, add) => {
    for (let tx = 0; tx < 15; tx++) belt(tx, 4, 'E', 'transport-belt');
    for (const tx of [5, 9]) {
      add({ prototypeId: 'assembling-machine-2', tx, ty: armsSouth ? 6 : 0, dir: 'N', recipeId: 'iron-gear-wheel' });
      add({ prototypeId: 'fast-inserter', tx: tx + 1, ty: armsSouth ? 5 : 3, dir: armsSouth ? 'N' : 'S' });
    }
    belt(0, 12, 'E', 'transport-belt');
    belt(1, 12, 'E', 'transport-belt');
    add({ prototypeId: 'splitter', tx: 2, ty: 11, dir: 'E', splitterOutputPriority: 'left' });
    for (let ty = 11; ty >= 5; ty--) belt(3, ty, 'N', 'transport-belt');
    for (let tx = 3; tx < 15; tx++) belt(tx, 12, 'E', 'transport-belt');
  });
  return {
    id: 'straight-entry', label: 'straight merge entry', width: 15, height: 13, entities,
    inputs: [port('a', 3, 'left', 4), port('b', 12, 'left', 12)],
    outputs: [port('rest', 9, 'right', 12)]
  };
}

describe('straight lane over side-loading', () => {
  it('lets a side belt fill only the gaps of the straight lane, as measured in Factorio 2.1.25', () => {
    const bp = sideloadPriority();
    expect(renderGridToAscii(bp, catalog).split('\n')).toEqual([
      '.....v......',
      '.....v......',
      '>>>>>>>>>>>>',
      '............',
      '>>>>>>>>>>>>',
      '.......^....',
      '.......^....'
    ]);
    rule.validate(bp, catalog);
    const used = (tx: number, ty: number) => LaneFlowValidationRule.flowAt(bp, tx, ty, 'iron-plate')!.used;
    // Full straight belt: the side belt delivers nothing (in game 0.000/s), the straight input all of its 30/s.
    expect(used(5, 1)).toBeCloseTo(0, 6);
    expect(used(0, 2)).toBeCloseTo(30, 6);
    // Straight belt through a yellow segment: the side belt fills the 7.5/s gap of the right lane (in game 7.500/s).
    expect(used(7, 5)).toBeCloseTo(7.5, 6);
    expect(used(0, 4)).toBeCloseTo(15, 6);
  });

  it('takes from the donor of a straight merge entry exactly what the drained lane leaves open', () => {
    const bp = straightEntry(false);
    expect(renderGridToAscii(bp, catalog).split('\n')).toEqual([
      '.....AAA.AAA...',
      '.....AAA.AAA...',
      '.....AAA.AAA...',
      '......i...i....',
      '>>>>>>>>>>>>>>>',
      '...^...........',
      '...^...........',
      '...^...........',
      '...^...........',
      '...^...........',
      '...^...........',
      '..S^...........',
      '>>S>>>>>>>>>>>>'
    ]);
    expect(errors(bp)).toEqual([]);
    // The arms empty the left lane (1.5/s of A) first, then the right lane: A's other 1.5/s passes the side-loaded
    // donor, which fills the remaining 3/s and leaves 9/s for its own port.
    expect(LaneFlowValidationRule.flowAt(bp, 3, 6, 'iron-plate')!.used).toBeCloseTo(3, 6);
    expect(LaneFlowValidationRule.flowAt(bp, 0, 4, 'iron-plate')!.used).toBeCloseTo(3, 6);
  });

  it('overdraws a donor that side-loads onto the lane the arms empty first', () => {
    const bp = straightEntry(true);
    const issues = errors(bp);
    // The arms fill up on their near lane (A's 1.5/s and 4.5/s of the donor), A's far lane backs up, and B's own port
    // gets 7.5 of its 9/s.
    expect(LaneFlowValidationRule.flowAt(bp, 3, 6, 'iron-plate')!.used).toBeCloseTo(4.5, 6);
    expect(issues.map(({ code }) => code)).toContain('LANE_OUTPUT_SHORTFALL');
  });
});
