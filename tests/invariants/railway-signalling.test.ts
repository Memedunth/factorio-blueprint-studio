import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedRail, RailDirection } from '@fbs/ir';
import {
  RailSignallingRule, RailwayRule, analyseRailTraffic, assembleRailJunction, buildJunctionTrack, buildRailBlocks, buildRailSegmentChain, buildStraightTrack,
  connectRailJunctions, findRailPath, getRailSignalSlots, rotateRailJunction, type RailJunctionDesign, type RailPort
} from '@fbs/engine';

const catalog = new VanillaCatalog();
type Signal = readonly [tx: number, ty: number, direction: number, chain: 0 | 1];
const signalsOf = (list: readonly Signal[], firstId: number) => list.map(([tx, ty, direction, chain], index): PlacedRail => (
  { id: firstId + index, prototypeId: chain ? 'rail-chain-signal' : 'rail-signal', tx, ty, direction: direction as RailDirection }));
const codesOf = (rails: readonly PlacedRail[], request: ConstructorParameters<typeof RailSignallingRule>[0]) =>
  [...new Set(new RailSignallingRule(request).validate({ id: 'test', label: 'test', width: 64, height: 64, entities: [], inputs: [], outputs: [], rails }, catalog).map(({ code }) => code))];

/** A one-way track along a row or a column, with signals after the given number of tiles: positive — rail, negative — chain. */
function line(direction: 0 | 4, across: number, tiles: number, marks: readonly number[], firstId: number): PlacedRail[] {
  const rails = buildStraightTrack(catalog, { direction, length: tiles / 2 }).rails!.map((rail, index): PlacedRail => (
    { ...rail, id: firstId + index, ...(direction === 4 ? { ty: across } : { tx: across }) }));
  const ordered = [...rails].sort((a, b) => direction === 4 ? a.tx - b.tx : b.ty - a.ty);
  return [...rails, ...marks.flatMap((mark, index): PlacedRail[] => {
    const rail = ordered[Math.abs(mark) / 2 - 1]!;
    const end = buildRailBlocks([rail], catalog).graph.nodes[0]!.ends[0].dir16 === direction ? 0 : 1;
    return [{ id: firstId + 100 + index, prototypeId: mark < 0 ? 'rail-chain-signal' : 'rail-signal', ...getRailSignalSlots(rail, end, catalog).leaving[0]! }];
  })];
}

describe('signalling rule: cases from the independent audit', () => {
  it('sees two trains that block each other in front of their exit signals', () => {
    // Factorio 2.1.25 ran exactly this layout: both trains stood for good ten seconds after the start.
    const track = buildJunctionTrack(catalog, 'tee', 'left', { trackGap: 4, farTurn: [
      { early: 0, diagonal: 1, late: 0 }, { early: 0, diagonal: 0, late: 0 }, { early: 0, diagonal: 0, late: 0 }, { early: 0, diagonal: 0, late: 0 }
    ] });
    const rails = [...track.rails, ...signalsOf([
      [-13, -2, 12, 0], [15, -2, 12, 0], [-16, 1, 4, 0], [-3, 1, 4, 1], [15, 1, 4, 0], [-2, 8, 9, 0], [-2, 15, 8, 0], [1, 15, 0, 0]
    ], 1000)];
    const report = analyseRailTraffic(rails, track.ports, 42, catalog, { routes: track.routes });
    expect(report.issues).toEqual([]);
    expect(report.deadlock).toMatchObject({ trains: 2, exact: true });
    expect(codesOf(rails, { ports: track.ports, routes: track.routes, trainTiles: 42 })).toEqual(expect.arrayContaining(['RAIL_DEADLOCK', 'RAIL_STOP_ACROSS']));
  });

  const ports: RailPort[] = [
    { id: 'W', role: 'in', x2: 0, y2: 26, dir16: 4 }, { id: 'E', role: 'out', x2: 48, y2: 26, dir16: 4 },
    { id: 'S', role: 'in', x2: 26, y2: 48, dir16: 0 }, { id: 'N', role: 'out', x2: 26, y2: 0, dir16: 0 }
  ];

  it('refuses a signal at which a train waits across another track, even without a deadlock', () => {
    const north = line(0, 12, 24, [-8, 16], 500);
    expect(codesOf([...line(4, 12, 24, [-10, 16], 1), ...north], { ports, trainTiles: 14 })).toEqual([]);
    const bad = [...line(4, 12, 24, [-10, 16, 20], 1).map((rail) => rail.prototypeId === 'rail-chain-signal' ? { ...rail, prototypeId: 'rail-signal' } : rail), ...north];
    const report = analyseRailTraffic(bad, ports, 14, catalog);
    expect(report.deadlock).toBeUndefined();
    expect(report.stopsAcross.length).toBeGreaterThan(0);
    expect(codesOf(bad, { ports, trainTiles: 14 })).toContain('RAIL_STOP_ACROSS');
  });

  it('says how much free track the exits need and checks a promised length', () => {
    const rails = [...line(4, 12, 24, [-10, 16], 1), ...line(0, 12, 24, [-8, 16], 500)];
    // 8 tiles lie behind the last signal of either track.
    expect(analyseRailTraffic(rails, ports, 14, catalog).exits).toEqual([{ port: 'E', freeTiles: 6 }, { port: 'N', freeTiles: 6 }]);
    expect(codesOf(rails, { ports, trainTiles: 14, freeTilesBehindExits: 6 })).toEqual([]);
    expect(codesOf(rails, { ports, trainTiles: 14, freeTilesBehindExits: 5 })).toEqual(['RAIL_EXIT_SHORT']);
  });

  it('closes a joint whose two signals do not face each other', () => {
    const track = line(4, 12, 24, [], 1);
    const from: RailPort = { id: 'W', role: 'in', x2: 0, y2: 26, dir16: 4 };
    const to: RailPort = { id: 'E', role: 'out', x2: 48, y2: 26, dir16: 4 };
    const path = (signals: readonly Signal[]) => findRailPath(buildRailBlocks([...track, ...signalsOf(signals, 900)], catalog), from, to);
    // Both at the end of the same rail, then each on its own rail of the joint.
    expect(path([[9, 14, 12, 0], [9, 11, 4, 0]])).toBeDefined();
    expect(path([[9, 14, 12, 0], [10, 11, 4, 0]])).toBeUndefined();
    expect(path([[9, 14, 12, 0]])).toBeDefined();
    expect(path([[9, 11, 4, 0]])).toBeUndefined();
  });

  it('refuses two signals for one direction at one joint', () => {
    const rails = [...line(4, 12, 24, [], 1), ...signalsOf([[9, 14, 12, 0], [10, 14, 12, 1]], 900)];
    const issues = new RailwayRule().validate({ id: 'test', label: 'test', width: 64, height: 64, entities: [], inputs: [], outputs: [], rails }, catalog);
    expect(issues.map(({ code }) => code)).toEqual(['RAILWAY_SIGNAL_DUPLICATE']);
  });

  it('reports ports that touch no track and entries without a way out', () => {
    const rails = [...line(4, 12, 24, [-10, 16], 1), ...line(0, 12, 24, [-8, 16], 500)];
    const shifted = ports.map((port) => ({ ...port, x2: port.x2 + 4 }));
    expect(codesOf(rails, { ports: shifted, trainTiles: 14 })).toContain('RAIL_PORT_OFF_TRACK');
    expect(codesOf(rails, { ports: ports.filter(({ id }) => id !== 'E'), trainTiles: 14 })).toContain('RAIL_NO_WAY');
    expect(codesOf(rails, { ports, trainTiles: 14, routes: [{ from: 'W', to: 'X' }] })).toContain('RAIL_UNKNOWN_PORT');
    expect(codesOf(rails, { ports, trainTiles: 14, routes: [{ from: 'W', to: 'N' }] })).toContain('RAIL_NO_PATH');
    expect(() => analyseRailTraffic(rails, ports, 0, catalog)).toThrow(/train length/);
  });

  it('checks the signals of ways that the request does not list', () => {
    const track = buildJunctionTrack(catalog, 'fork', 'right');
    const main = signalsOf([[2, 13, 8, 1], [2, 0, 8, 0]], 900);
    // The branch leaves through a chain signal only, although nobody asked about it.
    expect(codesOf([...track.rails, ...main], { ports: track.ports, trainTiles: 14, routes: [{ from: 'stem', to: 'main' }] })).toContain('RAIL_EXIT_CHAIN');
  });

  it('gives up on track with too many ways instead of running for ever', () => {
    // Passing loops in a row: every one of them doubles the number of ways. Two S-bends to the right and back.
    const steps = ['right', 'right', 'left', 'left', 'left', 'left', 'right', 'right'] as const;
    const bend = buildRailSegmentChain(catalog, { type: 'straight-rail', direction: 0, tx: 0, ty: 0 }, steps, { normalize: false }).rails!;
    const height = bend[0]!.ty + 2;
    const loops = 24;
    const list: PlacedRail[] = [];
    for (let count = 0; count < loops; count++) {
      for (const rail of bend) list.push({ ...rail, ty: rail.ty - count * height });
      for (let ty = 0; ty < height - 2; ty += 2) list.push({ ...bend[0]!, ty: ty - count * height });
    }
    const rails = list.map((rail, index) => ({ ...rail, id: index + 1 }));
    const entry: RailPort = { id: 'in', role: 'in', x2: 2, y2: 2 * height, dir16: 0 };
    const exit: RailPort = { id: 'out', role: 'out', x2: 2, y2: -2 * (loops - 1) * height, dir16: 0 };
    const signal = { id: 9000, prototypeId: 'rail-chain-signal', ...getRailSignalSlots(rails[0]!, 1, catalog).entering[0]! };
    const started = Date.now();
    const { issues } = analyseRailTraffic([...rails, signal], [entry, exit], 42, catalog);
    expect(issues.map(({ code }) => code)).toContain('TOO_COMPLEX');
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('one wrong signal', () => {
  const designs = JSON.parse(readFileSync(new URL('../../tools/rail-junctions/results/designs.json', import.meta.url), 'utf8')) as RailJunctionDesign[];

  it('is found wherever a chain signal of a junction turns into a rail signal', () => {
    for (const design of designs) {
      const { blueprint, ports, routes } = assembleRailJunction(catalog, design);
      const request = { ports, routes, trainTiles: 42 };
      expect([design.id, codesOf(blueprint.rails!, request)]).toEqual([design.id, []]);
      const missed: string[] = [];
      for (const signal of blueprint.rails!.filter(({ prototypeId }) => prototypeId === 'rail-chain-signal')) {
        const rails = blueprint.rails!.map((rail) => rail === signal ? { ...rail, prototypeId: 'rail-signal' } : rail);
        if (!codesOf(rails, request).length) missed.push(`${signal.tx},${signal.ty}`);
      }
      expect([design.id, missed]).toEqual([design.id, []]);
    }
  });

  it('is found wherever a signal of a junction is missing on a way out', () => {
    for (const design of designs) {
      const { blueprint, ports, routes } = assembleRailJunction(catalog, design);
      const exits = blueprint.rails!.filter(({ prototypeId }) => prototypeId === 'rail-signal');
      for (const signal of exits) {
        const rails = blueprint.rails!.filter((rail) => rail !== signal);
        expect([design.id, signal.tx, signal.ty, codesOf(rails, { ports, routes, trainTiles: 42 }).length > 0]).toEqual([design.id, signal.tx, signal.ty, true]);
      }
    }
  });
});

describe('networks of junctions', () => {
  const cross: RailJunctionDesign = { id: 'cross', kind: 'cross', drive: 'right', signals: [] };
  const bare = assembleRailJunction(catalog, cross);

  it('keeps every block of a link at least as long as asked', () => {
    for (const [gap, blockTiles, blocks] of [[70, 35, 1], [72, 35, 2], [104, 33, 3], [40, 42, 1], [130, 21, 5]] as const) {
      const { blueprint, links } = connectRailJunctions(catalog, [{ id: 'A', module: bare, tx: 0, ty: 0 }, { id: 'B', module: bare, tx: 32 + gap, ty: 0 }], { id: 'two', blockTiles });
      expect(links.map(({ tiles }) => tiles)).toEqual([gap, gap]);
      const marks = blueprint.rails!.filter(({ prototypeId, direction }) => prototypeId === 'rail-signal' && direction === 12).map(({ tx }) => tx + 1 - 32).sort((a, b) => a - b);
      expect(marks).toHaveLength(blocks - 1);
      const lengths = [...marks, gap].map((mark, index) => mark - (marks[index - 1] ?? 0));
      if (blocks > 1) expect(Math.min(...lengths)).toBeGreaterThanOrEqual(blockTiles);
    }
  });

  it('accepts trains of every length that fits a link', () => {
    const designs = JSON.parse(readFileSync(new URL('../../tools/rail-junctions/results/designs.json', import.meta.url), 'utf8')) as RailJunctionDesign[];
    for (const design of designs.filter(({ kind }) => kind === 'cross')) {
      const module = assembleRailJunction(catalog, design);
      const { blueprint, ports } = connectRailJunctions(catalog, [{ id: 'A', module, tx: 0, ty: 0 }, { id: 'B', module, tx: 100, ty: 0 }], { id: 'two', blockTiles: 68 });
      for (const trainTiles of [7, 8, 14, 21, 35, 42, 68]) expect([design.id, trainTiles, codesOf(blueprint.rails!, { ports, trainTiles })]).toEqual([design.id, trainTiles, []]);
      // Longer than the link and the ends of both junctions: the tail stands in the junction behind.
      expect(codesOf(blueprint.rails!, { ports, trainTiles: 98 })).toContain('RAIL_STOP_ACROSS');
    }
  });

  it('says so when a network has too many stopping places', () => {
    const design = (JSON.parse(readFileSync(new URL('../../tools/rail-junctions/results/designs.json', import.meta.url), 'utf8')) as RailJunctionDesign[])
      .find(({ id }) => id === 'cross-right')!;
    const module = assembleRailJunction(catalog, design);
    const grid = [0, 1, 2].flatMap((x) => [0, 1, 2].map((y) => ({ id: `${x}${y}`, module, tx: 32 * x, ty: 32 * y })));
    const { blueprint, ports } = connectRailJunctions(catalog, grid, { id: 'dense', blockTiles: 84 });
    const report = analyseRailTraffic(blueprint.rails!, ports, 84, catalog);
    expect(report.issues.map(({ code }) => code)).toContain('TOO_COMPLEX');
    expect(report.deadlock).toBeUndefined();
  });

  it('refuses a link that would run through another junction', () => {
    const tee = rotateRailJunction(assembleRailJunction(catalog, { ...cross, id: 'tee', kind: 'tee' }), catalog, 1);
    const row = [{ id: 'A', module: bare, tx: 0, ty: 0 }, { id: 'B', module: tee, tx: 64, ty: 0 }, { id: 'C', module: bare, tx: 128, ty: 0 }];
    // The turned T has no arm on one side, so a track of its neighbours would have to pass through it.
    expect(() => connectRailJunctions(catalog, row, { id: 'row', blockTiles: 20 })).toThrow(/runs through another junction/);
  });
});
