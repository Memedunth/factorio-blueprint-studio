import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedRail, RailDirection, SignalDirection } from '@fbs/ir';
import {
  RAIL_SHAPE_SPECS, buildRailBlocks, buildRailTrafficProblem, buildStraightTrack, composeRailBlueprints, doRailsOverlap, findSelfCollisions,
  getRailSignalSlots, isJointBlocked, railTrafficKernel, refusesForeignSignal, type RailPort
} from '@fbs/engine';
import { RAIL_LENGTH_UNITS } from '../../packages/engine/src/railway/railOverlaps.js';

const catalog = new VanillaCatalog();
const read = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')) as unknown;
const overlaps = read('rail-overlaps.json') as { reach: number; lengths: number[]; pairs: string[][] };
const clearance = read('rail-signal-clearance.json') as {
  reach: number; slots: Array<{ shape: number; end: 'front' | 'back'; slot: string; tx: number; ty: number; direction: number }>; rows: string[][];
};
const places = read('signal-places.json') as {
  junctions: Array<{ rails: Array<[string, number, number, number]>; places: Array<[number, number, number, 0 | 1]> }>;
};

function eachOffset(reach: number, visit: (dtx: number, dty: number, index: number) => void) {
  let index = 0;
  for (let dty = -reach; dty <= reach; dty += 2) for (let dtx = -reach; dtx <= reach; dtx += 2) visit(dtx, dty, index++);
}

describe('rail blocks against Factorio 2.1.25', () => {
  it('knows the length of every rail and which rails overlap', () => {
    expect(RAIL_LENGTH_UNITS).toEqual(overlaps.lengths.map((tiles) => Math.round(tiles * 256)));
    const wrong: string[] = [];
    RAIL_SHAPE_SPECS.forEach((a, row) => RAIL_SHAPE_SPECS.forEach((b, column) => eachOffset(overlaps.reach, (dtx, dty, index) => {
      const same = row === column && dtx === 0 && dty === 0;
      const game = same || (parseInt(overlaps.pairs[row]![column]![index]!, 16) & 8) !== 0;
      if (doRailsOverlap({ ...a, tx: 0, ty: 0 }, { ...b, tx: dtx, ty: dty }) !== game) wrong.push(`${row}:${column}:${dtx},${dty}`);
    })));
    expect(wrong).toEqual([]);
  });

  it('refuses a signal next to a foreign rail exactly where the game does', () => {
    const wrong: string[] = [];
    let refused = 0;
    clearance.slots.forEach((slot, row) => {
      const base = RAIL_SHAPE_SPECS[slot.shape]!;
      const rail: PlacedRail = { id: 1, prototypeId: base.type, tx: 0, ty: 0, direction: base.direction };
      const ends = getRailSignalSlots(rail, slot.end === 'front' ? 0 : 1, catalog);
      const usable = [...ends.entering, ...ends.leaving].some(({ tx, ty, direction }) => tx === slot.tx && ty === slot.ty && direction === slot.direction);
      expect(usable, `${base.type}:${base.direction} ${slot.end} ${slot.slot}`).toBe(clearance.rows[row]!.some((text) => text.includes('7')));
      if (!usable) return;
      RAIL_SHAPE_SPECS.forEach((other, column) => eachOffset(clearance.reach, (dtx, dty, index) => {
        const bits = parseInt(clearance.rows[row]![column]![index]!, 16);
        if (!(bits & 1) || bits & 8) return;
        const signal = { tx: slot.tx, ty: slot.ty, direction: slot.direction as SignalDirection };
        const own = refusesForeignSignal({ id: 2, prototypeId: other.type, tx: dtx, ty: dty, direction: other.direction }, signal, catalog);
        if (own) refused++;
        if (own === ((bits & 2) !== 0)) wrong.push(`${row}:${column}:${dtx},${dty}`);
      }));
    });
    expect(wrong).toEqual([]);
    expect(refused).toBeGreaterThan(1000);
  });

  it('predicts every refused signal place inside real junctions', () => {
    let checked = 0;
    for (const junction of places.junctions) {
      const rails = junction.rails.map(([prototypeId, tx, ty, direction], index): PlacedRail => (
        { id: index + 1, prototypeId, tx, ty, direction: direction as RailDirection }));
      const blocks = buildRailBlocks(rails, catalog);
      const blocked = new Set(blocks.joints.filter((joint) => isJointBlocked(blocks, joint)).flatMap(({ from, to }) => [from, to]));
      const servedBy = new Map<string, Array<{ index: number; end: number }>>();
      rails.forEach((rail, index) => ([0, 1] as const).forEach((end) => {
        const slots = getRailSignalSlots(rail, end, catalog);
        for (const slot of [...slots.entering, ...slots.leaving]) {
          const key = `${slot.tx},${slot.ty},${slot.direction}`;
          servedBy.set(key, [...servedBy.get(key) ?? [], { index, end: 2 * index + end }]);
        }
      }));
      for (const [tx, ty, direction, accepted] of junction.places) {
        const signal = { tx, ty, direction: direction as SignalDirection };
        const served = servedBy.get(`${tx},${ty},${direction}`) ?? [];
        const own = served.length > 0 && !served.some(({ end }) => blocked.has(end))
          && !rails.some((rail, index) => !served.some((item) => item.index === index) && refusesForeignSignal(rail, signal, catalog));
        expect(own, `${tx},${ty},${direction}`).toBe(accepted === 1);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(400);
  });
});

describe('traffic problem and kernel', () => {
  /** Two one-way tracks that cross: from the west to the east and from the south to the north. */
  function crossing(kind: 'rail-signal' | 'rail-chain-signal') {
    const east = buildStraightTrack(catalog, { direction: 4, length: 12 });
    const north = buildStraightTrack(catalog, { direction: 0, length: 12 });
    const bp = composeRailBlueprints([{ blueprint: east, dx: 0, dy: 12 }, { blueprint: north, dx: 12, dy: 0 }], catalog, { normalize: false });
    const rails = [...bp.rails!];
    const signal = (tx: number, ty: number, direction: RailDirection, leaving: boolean, prototypeId: string) => {
      const rail = rails.find((item) => item.tx === tx && item.ty === ty && item.direction === direction % 8)!;
      const node = buildRailBlocks([rail], catalog).graph.nodes[0]!;
      const endIndex = node.ends[0].dir16 === (leaving ? direction : (direction + 8) % 16) ? 0 : 1;
      const slots = getRailSignalSlots(rail, endIndex, catalog);
      rails.push({ id: rails.length + 1, prototypeId, ...(leaving ? slots.leaving : slots.entering)[0]! });
    };
    signal(8, 12, 4, true, kind);
    signal(16, 12, 4, true, 'rail-signal');
    signal(12, 16, 0, true, kind);
    signal(12, 8, 0, true, 'rail-signal');
    const ports: RailPort[] = [
      { id: 'W', role: 'in', x2: 0, y2: 26, dir16: 4 }, { id: 'E', role: 'out', x2: 48, y2: 26, dir16: 4 },
      { id: 'S', role: 'in', x2: 26, y2: 48, dir16: 0 }, { id: 'N', role: 'out', x2: 26, y2: 0, dir16: 0 }
    ];
    return { rails, ports, routes: [{ from: 'W', to: 'E', weight: 1 }, { from: 'S', to: 'N', weight: 1 }] };
  }

  it('splits a crossing into an approach, the crossing itself and an exit for both tracks', () => {
    const { rails, ports, routes } = crossing('rail-chain-signal');
    const blocks = buildRailBlocks(rails, catalog);
    expect(blocks.blockCount).toBe(5);
    const { problem, issues } = buildRailTrafficProblem(blocks, ports, routes, { trainUnits: 14 * 256, exitBlockUnits: 16 * 256 });
    expect(issues).toEqual([]);
    const body = problem!.words.slice(problem!.words[8]);
    // entry, exit, weight, length, visits, signals, approach, tail
    expect([...body.slice(0, 8)]).toEqual([0, 0, 1, 8 * 256, 1, 2, 10 * 256, 6 * 256]);
  });

  it('reports routes whose signals protect nothing', () => {
    const { rails, ports, routes } = crossing('rail-chain-signal');
    const options = { trainUnits: 14 * 256, exitBlockUnits: 16 * 256 };
    const without = (count: number) => buildRailTrafficProblem(buildRailBlocks(rails.slice(0, rails.length - count), catalog), ports, routes, options)
      .issues.map(({ code }) => code);
    expect(without(1)).toContain('EXIT_CHAIN');
    expect(without(2)).toContain('NO_SIGNAL');
  });

  const problemOf = (routes: number[][]) => {
    const header = [0x52414c31, 2, 2, 2, 2, routes.length, 10 * 256, 12 * 256];
    let offset = 8 + routes.length;
    const offsets = routes.map((body) => {
      const start = offset;
      offset += body.length;
      return start;
    });
    return Int32Array.from([...header, ...offsets, ...routes.flat()]);
  };
  /** Two routes through the blocks A and B in opposite order, with a place to stop between them. */
  const opposite = (kind: 0 | 1) => problemOf([[0, 1], [1, 0]].map(([first, second], index) => [
    index, index, 1, 5120, 2, 3, 0, 0, first!, 0, 2560, second!, 2560, 5120, 0, kind, 2560, kind, 5120, 0
  ]));

  it('finds the two trains that wait for each other and none behind chain signals', () => {
    expect([...railTrafficKernel.findDeadlock(opposite(0), Int32Array.of(1000))].slice(0, 2)).toEqual([1, 2]);
    expect([...railTrafficKernel.findDeadlock(opposite(1), Int32Array.of(1000))].slice(0, 2)).toEqual([0, 0]);
    expect(railTrafficKernel.findDeadlock(opposite(0), Int32Array.of(1))[0]).toBe(2);
  });

  it('repeats a simulation to the last word', () => {
    const params = Int32Array.from([7, 3600, 36000, 12 * 256, 300 * 1024, 4, 0, 100, 300, 600]);
    const answer = railTrafficKernel.simulateFlow(opposite(1), params);
    expect(answer).toEqual(railTrafficKernel.simulateFlow(opposite(1), params));
    expect(answer[0]).toBe(0);
    expect(answer[2]! + answer[3]!).toBeGreaterThan(100);
  });

  it('sees a train that would run into its own side', () => {
    const blocks = buildRailBlocks(crossing('rail-chain-signal').rails, catalog);
    const index = (tx: number, ty: number, direction: number) => blocks.graph.nodes.findIndex(({ rail }) => rail.tx === tx && rail.ty === ty && rail.direction === direction);
    // A made-up way that crosses itself after 24 tiles.
    const path = [index(12, 12, 4), ...[14, 16, 18, 20, 22].map((tx) => index(tx, 12, 4)), index(12, 12, 0)].map((rail) => 2 * rail);
    expect(findSelfCollisions(blocks, path, 8 * 256)).toEqual([]);
    expect(findSelfCollisions(blocks, path, 14 * 256)).not.toEqual([]);
  });
});
