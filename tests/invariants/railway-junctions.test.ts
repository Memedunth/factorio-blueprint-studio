import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedRail } from '@fbs/ir';
import {
  BlueprintCodec, RailSignallingRule, analyseRailTraffic, assembleRailJunction, buildJunctionTrack, buildRailBlocks, buildRailJunction,
  buildRailLayout, buildRailTrafficProblem, connectRailJunctions, createRailwayValidation, findRailPath, isChainSignal, listFarTurns,
  listSignalSlots, listVerifiedJunctions, mirrorRailBlueprint, placeJunctionSignals, railLayoutProblem, railTrafficKernel, renderGridToAscii,
  rotateRailJunction, searchRailSignals, type RailJunctionModule
} from '@fbs/engine';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const library = listVerifiedJunctions();
/** The 2-4 train of the bench: six carriages of seven tiles. */
const TRAIN = 42;
const UNITS = 256;

const errorsOf = (module: RailJunctionModule) => [
  ...createRailwayValidation().run(module.blueprint, catalog).filter(({ severity }) => severity === 'error'),
  ...new RailSignallingRule({ ports: module.ports, routes: module.routes, trainTiles: TRAIN }).validate(module.blueprint, catalog)
].map(({ code, message }) => `${code}: ${message}`);

/** Straight copy of a module with other signals. */
const withSignals = (module: RailJunctionModule, change: (prototypeId: string) => string): RailJunctionModule => ({
  ...module, blueprint: { ...module.blueprint, rails: module.blueprint.rails!.map((rail) => (
    catalog.getRailway(rail.prototypeId)?.kind === 'signal' ? { ...rail, prototypeId: change(rail.prototypeId) } : rail)) }
});

describe('library of verified junctions', () => {
  it('covers every kind for right-hand and left-hand running', () => {
    expect(library.map(({ design }) => `${design.kind} ${design.drive}`).sort()).toEqual(
      ['cross', 'fork', 'merge', 'roundabout', 'tee'].flatMap((kind) => [`${kind} left`, `${kind} right`]));
    for (const { provenMinutes, factorioVersion } of library) {
      expect(provenMinutes).toBeGreaterThanOrEqual(1000);
      expect(factorioVersion).toBe('2.1.25');
    }
  });

  it.each(library.map((entry) => [entry.design.id, entry] as const))('%s is valid in all four rotations and keeps its bytes', (_, entry) => {
    const { design } = entry;
    for (const rotation of [0, 1, 2, 3] as const) {
      const module = buildRailJunction(catalog, { kind: design.kind, drive: design.drive, rotation });
      const { blueprint } = module;
      expect(errorsOf(module)).toEqual([]);
      expect([blueprint.width, blueprint.height]).toEqual(rotation % 2 ? [entry.height, entry.width] : [entry.width, entry.height]);
      const text = codec.encode(blueprint, catalog);
      expect(codec.encode(buildRailJunction(catalog, { kind: design.kind, drive: design.drive, rotation }).blueprint, catalog)).toBe(text);
      const decoded = codec.fromDto(codec.decode(text), catalog, blueprint.id);
      expect(codec.decode(codec.encode(decoded, catalog))).toEqual(codec.decode(text));
      const key = ({ prototypeId, tx, ty, direction }: PlacedRail) => `${prototypeId}:${tx}:${ty}:${direction}`;
      expect(decoded.rails!.map(key).sort()).toEqual(blueprint.rails!.map(key).sort());
    }
  });

  it('stays within the area of the published compact junctions', () => {
    for (const { design, width, height } of library) {
      if (design.kind === 'cross') expect([width, height]).toEqual([32, 32]);
      if (design.kind === 'tee') expect([width <= 33, height <= 22]).toEqual([true, true]);
      if (design.kind === 'roundabout') expect([width, height]).toEqual([40, 40]);
    }
  });

  it('draws the four-way junction with its tracks on the lines of the ports', () => {
    const { blueprint, ports } = buildRailJunction(catalog, { kind: 'cross', drive: 'right' });
    const picture = renderGridToAscii(blueprint, catalog);
    expect(picture.split('\n').length).toBeGreaterThanOrEqual(32);
    expect(picture).toMatchSnapshot();
    // Right-hand running: trains from the south drive on the eastern track.
    const south = ports.filter(({ id }) => id.startsWith('S-'));
    expect(south.find(({ role }) => role === 'in')!.x2).toBeGreaterThan(south.find(({ role }) => role === 'out')!.x2);
    const left = buildRailJunction(catalog, { kind: 'cross', drive: 'left' }).ports.filter(({ id }) => id.startsWith('S-'));
    expect(left.find(({ role }) => role === 'in')!.x2).toBeLessThan(left.find(({ role }) => role === 'out')!.x2);
  });

  it('cannot make left-hand running by mirroring the signals', () => {
    const { blueprint, ports, routes } = buildRailJunction(catalog, { kind: 'cross', drive: 'right' });
    const mirrored = mirrorRailBlueprint(blueprint, catalog, 'x');
    const flipped = ports.map((port) => ({ ...port, x2: 2 * blueprint.width - port.x2, dir16: ((16 - port.dir16) % 16) as typeof port.dir16 }));
    const codes = new RailSignallingRule({ ports: flipped, routes, trainTiles: TRAIN }).validate(mirrored, catalog).map(({ code }) => code);
    expect(codes).toContain('RAIL_NO_PATH');
  });
});

describe('signals keep trains from blocking each other', () => {
  it('no train can stop inside any library junction', () => {
    for (const { design } of library) {
      const { blueprint, ports, routes } = assembleRailJunction(catalog, design);
      const report = analyseRailTraffic(blueprint.rails!, ports, TRAIN, catalog, { routes });
      expect([design.id, report.stops, report.deadlock, report.selfCollisions]).toEqual([design.id, 0, undefined, []]);
    }
  });

  it('finds the deadlock when the chain signals are replaced by rail signals', () => {
    for (const drive of ['right', 'left'] as const) {
      const broken = withSignals(buildRailJunction(catalog, { kind: 'cross', drive }), () => 'rail-signal');
      const report = analyseRailTraffic(broken.blueprint.rails!, broken.ports, TRAIN, catalog, { routes: broken.routes });
      expect(report.deadlock!.exact).toBe(true);
      expect(report.deadlock!.trains).toBeGreaterThanOrEqual(2);
      expect(errorsOf(broken).some((text) => text.startsWith('RAIL_DEADLOCK'))).toBe(true);
    }
  });

  it('reports an exit without a rail signal', () => {
    const broken = withSignals(buildRailJunction(catalog, { kind: 'tee', drive: 'right' }), () => 'rail-chain-signal');
    expect(errorsOf(broken).some((text) => text.startsWith('RAIL_EXIT_CHAIN'))).toBe(true);
  });

  it('tells how much free track the exits of every junction need', () => {
    for (const { design } of library) {
      const { blueprint, ports, routes } = assembleRailJunction(catalog, design);
      const { exits } = analyseRailTraffic(blueprint.rails!, ports, TRAIN, catalog, { routes });
      expect(exits.length).toBe(ports.filter(({ role }) => role === 'out').length);
      for (const { freeTiles } of exits) expect(freeTiles).toBeLessThanOrEqual(TRAIN);
      const codes = (freeTilesBehindExits: number) => new RailSignallingRule({ ports, routes, trainTiles: TRAIN, freeTilesBehindExits })
        .validate(blueprint, catalog).map(({ code }) => code);
      const need = Math.max(...exits.map(({ freeTiles }) => freeTiles));
      expect(codes(need)).toEqual([]);
      expect(codes(need - 1)).toContain('RAIL_EXIT_SHORT');
    }
  });

  it('counts the trains that fill the ring of four junctions', () => {
    const module = buildRailJunction(catalog, { kind: 'cross', drive: 'right' });
    const network = (trainTiles: number) => connectRailJunctions(catalog, [
      { id: 'A', module, tx: 0, ty: 0 }, { id: 'B', module, tx: 100, ty: 0 }, { id: 'C', module, tx: 0, ty: 100 }, { id: 'D', module, tx: 100, ty: 100 }
    ], { id: 'square', blockTiles: trainTiles + 2 });
    for (const [trainTiles, trains] of [[42, 4], [21, 8], [14, 16]] as const) {
      const { blueprint, ports, links } = network(trainTiles);
      expect([blueprint.width, blueprint.height, ports.length, links.length]).toEqual([132, 132, 16, 8]);
      expect(createRailwayValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const report = analyseRailTraffic(blueprint.rails!, ports, trainTiles, catalog);
      expect(report.issues).toEqual([]);
      expect(report.deadlock).toMatchObject({ trains, exact: true });
      const rule = (maxTrains: number) => new RailSignallingRule({ ports, trainTiles, maxTrains }).validate(blueprint, catalog);
      expect(rule(trains - 1)).toEqual([]);
      expect(rule(trains)[0]?.code).toBe('RAIL_DEADLOCK');
    }
  });
});

describe('search for signals', () => {
  it('lists the shapes of a far turn that fit between the tracks', () => {
    expect(listFarTurns(4)).toHaveLength(9);
    for (const trackGap of [4, 6]) {
      for (const farTurn of listFarTurns(trackGap)) {
        expect(() => buildJunctionTrack(catalog, 'cross', 'left', { trackGap, farTurn }), JSON.stringify(farTurn)).not.toThrow();
      }
    }
    expect(() => buildJunctionTrack(catalog, 'cross', 'right', { farTurn: { early: 2, diagonal: 0, late: 0 } })).toThrow(/does not fit/);
  });

  it('the flat layout gives the same traffic problem as the placed signals', () => {
    for (const { design } of library) {
      const track = buildJunctionTrack(catalog, design.kind, design.drive, design.track);
      const bare = buildRailBlocks(track.rails, catalog);
      const entries = track.ports.filter(({ role }) => role === 'in');
      const exits = track.ports.filter(({ role }) => role === 'out');
      const port = (id: string) => track.ports.find((item) => item.id === id)!;
      const routes = track.routes.map(({ from, to }) => ({
        entry: entries.indexOf(port(from)), exit: exits.indexOf(port(to)), weights: [1], path: findRailPath(bare, port(from), port(to))!
      }));
      const slots = listSignalSlots(bare, routes.map(({ path }) => path), catalog);
      const options = { trainUnits: TRAIN * UNITS, exitBlockUnits: 44 * UNITS };
      const words = buildRailLayout(bare, slots, routes, { entries: entries.length, exits: exits.length }, options, catalog);
      const wanted = new Set(design.signals.map((place) => place.join()));
      const chosen = Uint8Array.from(slots, ({ tx, ty, direction }) => wanted.has([tx, ty, direction].join()) ? 1 : 0);
      const placed = buildRailTrafficProblem(
        buildRailBlocks([...track.rails, ...placeJunctionSignals(track, design.signals, catalog)], catalog), track.ports,
        track.routes.map(({ from, to }) => ({ from, to, weight: 1 })), options
      );
      expect(railLayoutProblem(words, chosen, 0)).toEqual(placed.problem!.words);
    }
  });

  it('finds the same signals for the same seed', () => {
    const track = buildJunctionTrack(catalog, 'fork', 'right');
    const blocks = buildRailBlocks(track.rails, catalog);
    const port = (id: string) => track.ports.find((item) => item.id === id)!;
    const routes = track.routes.map(({ from, to }, exit) => ({ entry: 0, exit, weights: [1], path: findRailPath(blocks, port(from), port(to))! }));
    const slots = listSignalSlots(blocks, routes.map(({ path }) => path), catalog);
    const words = buildRailLayout(blocks, slots, routes, { entries: 1, exits: 2 }, { trainUnits: TRAIN * UNITS, exitBlockUnits: 44 * UNITS }, catalog);
    const table = Array.from({ length: 200 }, (_, tick) => Math.round(0.6 * tick * tick));
    const params = Int32Array.from([3, 2, 0, 1, 400, 1, 3600, 36000, 44 * UNITS, 350 * 1024, table.length, ...table]);
    const answer = searchRailSignals(words, params, railTrafficKernel);
    expect(answer).toEqual(searchRailSignals(words, params, railTrafficKernel));
    expect(answer[0]).toBeGreaterThan(100);
  });

  it('keeps the game results next to the designs', () => {
    const designs = JSON.parse(readFileSync(new URL('../../tools/rail-junctions/results/designs.json', import.meta.url), 'utf8')) as Array<{ id: string }>;
    for (const { design, measurements } of library) {
      expect(designs).toContainEqual(JSON.parse(JSON.stringify(design)));
      expect(measurements.length).toBeGreaterThan(0);
      expect(assembleRailJunction(catalog, design).blueprint.rails!.some((rail) => isChainSignal(rail, catalog))).toBe(design.kind !== 'merge');
    }
  });

  it('turns ports together with the blueprint', () => {
    const module = buildRailJunction(catalog, { kind: 'tee', drive: 'left' });
    const turned = rotateRailJunction(module, catalog, 1);
    expect(turned.ports.map(({ id }) => id)).toEqual(module.ports.map(({ id }) => id));
    expect(rotateRailJunction(turned, catalog, 3).ports).toEqual(module.ports);
  });
});
