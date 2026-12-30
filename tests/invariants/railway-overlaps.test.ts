import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { areRailsConnected, canRailsOverlap, getRailEnds, RAIL_SHAPE_SPECS, RailwayRule } from '@fbs/engine';
import type { PlacedRail, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const truth = JSON.parse(readFileSync(new URL('../fixtures/rail-overlaps.json', import.meta.url), 'utf8')) as {
  reach: number;
  bits: { placed: number; connected: number; sameBlock: number; overlap: number };
  shapes: string[];
  pairs: string[][];
};
const { bits, reach } = truth;
const side = reach + 1;
/** Keeps both rails of every pair inside the blueprint. */
const ORIGIN = reach + 4;

interface PairCase { a: PlacedRail; b: PlacedRail; value: number; name: string }

const cases: PairCase[] = RAIL_SHAPE_SPECS.flatMap((specA, i) => RAIL_SHAPE_SPECS.flatMap((specB, j) =>
  [...truth.pairs[i]![j]!].map((digit, k): PairCase => {
    const dtx = (k % side) * 2 - reach;
    const dty = Math.floor(k / side) * 2 - reach;
    return {
      a: { id: 1, prototypeId: specA.type, tx: ORIGIN, ty: ORIGIN, direction: specA.direction },
      b: { id: 2, prototypeId: specB.type, tx: ORIGIN + dtx, ty: ORIGIN + dty, direction: specB.direction },
      value: parseInt(digit, 16),
      name: `${truth.shapes[i]} + ${truth.shapes[j]} @ ${dtx},${dty}`,
    };
  })));

/** Two rail ends share a point almost head-on (45° or 67.5° off a straight line) without a connection. */
function isTrackBreak({ a, b, value }: PairCase): boolean {
  if ((value & bits.connected) !== 0) return false;
  const endsB = getRailEnds(b, catalog);
  return getRailEnds(a, catalog).some((endA) => endsB.some((endB) => endA.x2 === endB.x2 && endA.y2 === endB.y2
    && [5, 6, 10, 11].includes((endB.dir16 - endA.dir16 + 16) % 16)));
}

describe('every pair of rail shapes against Factorio 2.1.25', () => {
  it('covers 24x24 shapes at every even offset up to 8 tiles', () => {
    expect(truth.shapes).toEqual(RAIL_SHAPE_SPECS.map(({ type, direction }) => `${type}:${direction}`));
    expect(cases).toHaveLength(24 * 24 * 81);
    expect(cases.filter(({ value }) => (value & bits.placed) === 0)).toHaveLength(24);
  });

  it('agrees with the game on legal overlaps and connections', () => {
    const wrong = cases.filter(({ a, b, value }) =>
      canRailsOverlap(a, b, catalog) !== ((value & bits.placed) !== 0)
      || areRailsConnected(a, b, catalog) !== ((value & bits.connected) !== 0));
    expect(wrong.map(({ name }) => name)).toEqual([]);
  });

  it('reports errors only for exact duplicates and warns only about track breaks', () => {
    const rule = new RailwayRule();
    const wrong: string[] = [];
    let breaks = 0;
    for (const pair of cases) {
      const bp: SpatialBlueprintIR = {
        id: 'pair', label: 'pair', width: 2 * ORIGIN + 4, height: 2 * ORIGIN + 4,
        entities: [], inputs: [], outputs: [], rails: [pair.a, pair.b],
      };
      const actual = rule.validate(bp, catalog).map((issue) => `${issue.severity} ${issue.code}`).join();
      const isBreak = isTrackBreak(pair);
      if (isBreak) breaks++;
      const expected = (pair.value & bits.placed) === 0 ? 'error RAILWAY_OVERLAP' : isBreak ? 'warning RAILWAY_CONNECTION' : '';
      if (actual !== expected) wrong.push(`${pair.name}: ${actual || 'no issues'}`);
    }
    expect(wrong).toEqual([]);
    // The rule used to reject 432 pairs; the other 216 are crossings and branches. In 72 of the breaks the two
    // segments also overlap next to the shared point, but with both ends open it is still a dead end.
    expect(breaks).toBe(216);
  });
});
