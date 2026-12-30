import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedRail } from '@fbs/ir';
import {
  BlueprintCodec, RAIL_UNITS_PER_TILE, RailSignallingRule, WAITING_TRACK_SPACING, analyseRailTraffic, buildRailBlocks, buildRailDepot,
  buildRailJunction, buildRailPassingTrack, buildRailStacker, connectRailJunctions, createRailwayValidation, renderGridToAscii, rotateRailWaitingModule, type RailWaitingModule
} from '@fbs/engine';
import { fingerprint } from '../../tools/rail-junctions/src/stand.js';
import { waitingTrial, type WaitingRecord } from '../../tools/rail-junctions/src/waiting.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const PITCH = catalog.getRailway('locomotive')!.rollingStock!.lengthTiles;
const TRAINS = ([['1-1', 2], ['1-2', 3], ['1-4', 5], ['2-4', 6]] as const).map(([name, carriages]) => ({ name, tiles: carriages * PITCH }));
const DRIVES = ['right', 'left'] as const;
const station = 'Depot';

const errorsOf = ({ blueprint, ports, routes }: RailWaitingModule, trainTiles: number) => [
  ...createRailwayValidation(undefined, { requireConnected: true }).run(blueprint, catalog),
  ...new RailSignallingRule({ ports, routes, trainTiles }).validate(blueprint, catalog)
].map(({ code, message }) => `${code}: ${message}`);

/** Length of the plain track in the block of a waiting place, up to the stop if there is one. Counted apart from the builder. */
function roomFor({ blueprint, waiting }: RailWaitingModule): Array<{ block: number; tiles: number }> {
  const blocks = buildRailBlocks(blueprint.rails!, catalog);
  return waiting.map(({ x2, y2, stopId }) => {
    const at = blocks.graph.nodes.findIndex(({ ends: [front, back] }) => front.x2 + back.x2 === 2 * x2 && front.y2 + back.y2 === 2 * y2);
    const block = blocks.blockOf[at]!;
    const stop = blueprint.entities.find(({ id }) => id === stopId);
    let units = 0;
    blocks.graph.nodes.forEach(({ rail }, index) => {
      if (blocks.blockOf[index] !== block || (stop && rail.tx > stop.tx)) return;
      // The front of a stopped train stands level with the centre of the stop, half a rail further.
      units += stop && rail.tx === stop.tx ? RAIL_UNITS_PER_TILE : blocks.lengthUnits[index]!;
    });
    return { block, tiles: units / RAIL_UNITS_PER_TILE };
  });
}

const variants = TRAINS.flatMap(({ name, tiles }) => DRIVES.flatMap((drive) => [
  ...[2, 4, 8].flatMap((tracks) => [
    { id: `stacker ${tracks} x ${name} ${drive}`, tiles, count: tracks, build: () => buildRailStacker(catalog, { tracks, trainTiles: tiles, drive }) },
    { id: `depot ${tracks} x ${name} ${drive}`, tiles, count: tracks, build: () => buildRailDepot(catalog, { tracks, trainTiles: tiles, drive, station }) }
  ]),
  { id: `passing ${name} ${drive}`, tiles, count: 2, build: () => buildRailPassingTrack(catalog, { trainTiles: tiles, drive, station }) },
  { id: `passing without a stop ${name} ${drive}`, tiles, count: 2, build: () => buildRailPassingTrack(catalog, { trainTiles: tiles, drive }) }
]));

describe('places where trains wait', () => {
  it.each(variants.map((variant) => [variant.id, variant] as const))('%s: valid in all rotations, room for every train, same bytes', (_, variant) => {
    const { build, tiles, count } = variant;
    const base = build();
    const again = build();
    const rooms = roomFor(base);
    expect(new Set(rooms.map(({ block }) => block)).size).toBe(count);
    rooms.forEach((room, index) => {
      expect(room.tiles).toBeGreaterThanOrEqual(tiles);
      expect(room.tiles).toBeCloseTo(base.waiting[index]!.holdTiles, 6);
    });
    for (const quarters of [0, 1, 2, 3] as const) {
      const module = rotateRailWaitingModule(base, catalog, quarters);
      const { blueprint } = module;
      expect(errorsOf(module, tiles)).toEqual([]);
      const report = analyseRailTraffic(blueprint.rails!, module.ports, tiles, catalog, { routes: module.routes });
      expect([report.stopsAcross, report.deadlock, report.selfCollisions]).toEqual([[], undefined, []]);
      expect(report.stops).toBeGreaterThan(0);
      const centres = new Set(report.blocks.graph.nodes.map(({ ends: [front, back] }) => `${(front.x2 + back.x2) / 2},${(front.y2 + back.y2) / 2}`));
      for (const { x2, y2 } of module.waiting) expect(centres).toContain(`${x2},${y2}`);
      const text = codec.encode(blueprint, catalog);
      expect(codec.encode(rotateRailWaitingModule(again, catalog, quarters).blueprint, catalog)).toBe(text);
      const decoded = codec.fromDto(codec.decode(text), catalog, blueprint.id);
      expect(codec.decode(codec.encode(decoded, catalog))).toEqual(codec.decode(text));
      const key = ({ prototypeId, tx, ty, direction }: PlacedRail) => `${prototypeId}:${tx}:${ty}:${direction}`;
      expect(decoded.rails!.map(key).sort()).toEqual(blueprint.rails!.map(key).sort());
      const stopKey = ({ prototypeId, tx, ty, dir, station: name }: typeof blueprint.entities[number]) => `${prototypeId}:${tx}:${ty}:${dir}:${name}`;
      expect(decoded.entities.map(stopKey).sort()).toEqual(blueprint.entities.map(stopKey).sort());
    }
  });

  it('builds every number of tracks from 2 to 8 and refuses others', () => {
    for (let tracks = 2; tracks <= 8; tracks++) {
      for (const drive of DRIVES) {
        const module = buildRailStacker(catalog, { tracks, trainTiles: 21, drive });
        expect(module.waiting).toHaveLength(tracks);
        expect(module.blueprint.height).toBe(WAITING_TRACK_SPACING * tracks);
        expect(errorsOf(module, 21)).toEqual([]);
      }
    }
    for (const tracks of [1, 9, 2.5]) expect(() => buildRailStacker(catalog, { tracks, trainTiles: 21, drive: 'right' })).toThrow(/waiting tracks/);
    expect(() => buildRailStacker(catalog, { tracks: 2, trainTiles: 0, drive: 'right' })).toThrow(/train length/);
    expect(() => buildRailDepot(catalog, { tracks: 2, trainTiles: 21, drive: 'right', station: ' ' })).toThrow(/Station name/);
  });

  it('has no place for the signals with tracks closer than four tiles', () => {
    expect(() => buildRailStacker(catalog, { tracks: 4, trainTiles: 42, drive: 'right', trackSpacing: 2 })).toThrow(/No place for the signals/);
    expect(() => buildRailStacker(catalog, { tracks: 4, trainTiles: 42, drive: 'right', trackSpacing: 3 })).toThrow(/even/);
    const wide = buildRailStacker(catalog, { tracks: 4, trainTiles: 42, drive: 'right', trackSpacing: 6 });
    expect(errorsOf(wide, 42)).toEqual([]);
    expect(wide.blueprint.width * wide.blueprint.height).toBeGreaterThan(78 * 16);
  });

  it('keeps the area per waiting train', () => {
    const area = ({ blueprint: { width, height }, waiting }: RailWaitingModule) => width * height / waiting.length;
    const table = Object.fromEntries(TRAINS.map(({ name, tiles }) => [name, [2, 4, 8].flatMap((tracks) => [
      area(buildRailStacker(catalog, { tracks, trainTiles: tiles, drive: 'right' })),
      area(buildRailDepot(catalog, { tracks, trainTiles: tiles, drive: 'right', station }))
    ])]));
    // Stacker and depot for 2, 4 and 8 tracks.
    expect(table).toEqual({
      '1-1': [144, 168, 200, 216, 264, 280], '1-2': [168, 192, 232, 240, 296, 304],
      '1-4': [224, 248, 288, 296, 352, 360], '2-4': [256, 280, 312, 328, 376, 392]
    });
  });

  it('reports a train that is longer than the tracks', () => {
    const { blueprint, ports, routes } = buildRailStacker(catalog, { tracks: 4, trainTiles: 21, drive: 'right' });
    const codes = new RailSignallingRule({ ports, routes, trainTiles: 42 }).validate(blueprint, catalog).map(({ code }) => code);
    expect(codes).toContain('RAIL_STOP_ACROSS');
  });

  it('joins the branch of a library fork, so the line beside the stacker stays free', () => {
    for (const drive of DRIVES) {
      const fork = buildRailJunction(catalog, { kind: 'fork', drive, rotation: drive === 'right' ? 0 : 2 });
      const stacker = buildRailStacker(catalog, { tracks: 4, trainTiles: 42, drive });
      const branch = fork.ports.find(({ id }) => id === 'branch')!;
      const { blueprint, ports } = connectRailJunctions(catalog, [
        { id: 'A', module: fork, tx: 0, ty: 0 }, { id: 'B', module: stacker, tx: branch.x2 / 2 + 44, ty: (branch.y2 - stacker.ports[0]!.y2) / 2 }
      ], { id: 'beside', blockTiles: 44 });
      expect(ports.map(({ id }) => id).sort()).toEqual(['A:main', 'A:stem', 'B:exit']);
      const routes = [{ from: 'A:stem', to: 'A:main' }, { from: 'A:stem', to: 'B:exit' }];
      expect([
        ...createRailwayValidation().run(blueprint, catalog), ...new RailSignallingRule({ ports, routes, trainTiles: 42 }).validate(blueprint, catalog)
      ]).toEqual([]);
    }
  });

  it('draws the waiting tracks on the outer side of the line', () => {
    for (const drive of DRIVES) {
      const depot = buildRailDepot(catalog, { tracks: 4, trainTiles: 14, drive, station });
      expect(renderGridToAscii(depot.blueprint, catalog)).toMatchSnapshot(`depot ${drive}`);
      const [entry, exit] = depot.ports;
      expect(Math.sign(exit!.y2 - entry!.y2)).toBe(drive === 'right' ? 1 : -1);
      const passing = buildRailPassingTrack(catalog, { trainTiles: 14, drive, station });
      expect(renderGridToAscii(passing.blueprint, catalog)).toMatchSnapshot(`passing track ${drive}`);
      expect(passing.ports[0]!.y2).toBe(passing.ports[1]!.y2);
    }
    expect(renderGridToAscii(buildRailStacker(catalog, { tracks: 4, trainTiles: 14, drive: 'right' }).blueprint, catalog)).toMatchSnapshot('stacker right');
  });

  it('keeps the results of the game next to the same blueprints', () => {
    const records = JSON.parse(readFileSync(new URL('../../tools/rail-junctions/results/waiting.json', import.meta.url), 'utf8')) as WaitingRecord[];
    expect(records).toHaveLength(56);
    for (const { id, kind, train, fuel, rotation, blueprint, passed, factorioVersion } of records) {
      const [, drive, tracks] = id.split('-');
      const [front, wagons] = train.split('-').map(Number);
      const { job } = waitingTrial(kind, Number(tracks), drive as 'right' | 'left', { front: front!, wagons: wagons!, rear: 0, fuel }, (rotation / 90) as 0 | 1 | 2 | 3);
      expect([id, fingerprint(job.exportString), passed, factorioVersion]).toEqual([id, blueprint, true, '2.1.25']);
    }
  });
});
