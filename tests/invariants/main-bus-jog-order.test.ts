import { describe, expect, it } from 'vitest';
import { JogOrder } from '../../packages/engine/src/assemblers/mainBus/columnAssignment.js';
import { planJogZone } from '../../packages/engine/src/assemblers/mainBus/corridorPlan.js';
import type { BusEvent, BusSide, JogConn } from '../../packages/engine/src/assemblers/mainBus/types.js';

const event = (id: number, side: BusSide): BusEvent => ({ id, side } as BusEvent);
const conn = (id: string, topX: number, botX: number): JogConn =>
  ({ id, kind: 'item', resourceId: 'iron-plate', topX, botX, flowTopToBot: true, trackIndex: -1 });

describe('Main Bus shared exit columns (JogOrder)', () => {
  it('puts the exit conn above the port conn on the South wing and below it on the North wing', () => {
    const south = new JogOrder();
    south.share(event(1, 'S'), event(2, 'S'));
    expect(south.pairs).toEqual([[1, 2]]);
    const north = new JogOrder();
    north.share(event(1, 'N'), event(2, 'N'));
    expect(north.pairs).toEqual([[2, 1]]);
  });

  it('refuses sharing that would close a cycle, a different side, or the event itself', () => {
    const order = new JogOrder();
    const [a, b, c] = [event(1, 'S'), event(2, 'S'), event(3, 'S')];
    expect(order.canShare(a, b)).toBe(true);
    order.share(a, b);
    expect(order.canShare(b, c)).toBe(true);
    order.share(b, c);
    // c -> a would make a > b > c > a.
    expect(order.canShare(c, a)).toBe(false);
    expect(order.canShare(b, a)).toBe(false);
    expect(order.canShare(a, a)).toBe(false);
    expect(order.canShare(a, event(4, 'N'))).toBe(false);
    expect(order.canShare(a, undefined)).toBe(false);
  });
});

describe('Main Bus corridor jog tracks (planJogZone)', () => {
  it('packs non-overlapping jogs on one track and overlapping jogs on separate tracks (left-edge)', () => {
    const zone = planJogZone([conn('a', 0, 4), conn('b', 7, 10), conn('c', 2, 8), conn('straight', 12, 12)]);
    expect(zone.conns.map(({ id, trackIndex }) => [id, trackIndex])).toEqual([
      ['a', 0], ['b', 0], ['c', 1], ['straight', -1]
    ]);
    expect(zone.trackCount).toBe(2);
    // gap pair, then per track: track row + 2 gap rows.
    expect(zone.trackRows).toEqual([2, 5]);
    expect(zone.height).toBe(8);
  });

  it('places the lower conn of a shared column on a strictly later track, reversing the left-edge order', () => {
    // South wing: `upper` leaves the bus at column 6 and jogs east to its port at 12; `lower` comes from its exit
    // at column 1 and enters its port at column 6. Both use column 6, so `upper` must take the earlier track.
    const upper = conn('ev:1', 6, 12);
    const lower = conn('ev:2', 1, 6);
    const free = planJogZone([conn('ev:1', 6, 12), conn('ev:2', 1, 6)]);
    expect(free.conns.map(({ trackIndex }) => trackIndex)).toEqual([1, 0]);
    const ordered = planJogZone([upper, lower], false, [], [['ev:1', 'ev:2']]);
    expect(upper.trackIndex).toBe(0);
    expect(lower.trackIndex).toBe(1);
    expect(ordered.trackRows[upper.trackIndex]!).toBeLessThan(ordered.trackRows[lower.trackIndex]!);
  });

  it('defers a constrained conn until its upper conn is placed, regardless of west-to-east order', () => {
    const upper = conn('ev:7', 20, 3);
    const lower = conn('ev:8', 1, 20);
    planJogZone([lower, upper], false, [], [['ev:7', 'ev:8']]);
    expect(lower.trackIndex).toBeGreaterThan(upper.trackIndex);
  });

  it('rejects cyclic ordering instead of looping', () => {
    expect(() => planJogZone([conn('ev:1', 0, 5), conn('ev:2', 5, 0)], false, [], [['ev:1', 'ev:2'], ['ev:2', 'ev:1']]))
      .toThrow('Cyclic corridor jog ordering');
  });
});
