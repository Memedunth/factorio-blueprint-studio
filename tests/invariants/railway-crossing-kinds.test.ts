import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import {
  BLOCK_SHAPES, BlueprintCodec, CROSSING_KINDS, RailSignallingRule, blockSizes, buildCityBlockCell, catalogWithImports, createRailwayValidation, crossingHalf, isOnChunks,
  isPowerPole, planAndBuild, planAndBuildDense, poleCoversEntity, renderGridToAscii, sparseBlockSize, stationPorts, trainLengthTiles,
  type BlockShape, type CrossingKind, type DenseBuild, type DenseBuildRequest
} from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { finishField } from '../../packages/engine/src/railway/fieldFinish.js';
import { finishes } from '../../apps/web/src/kinds/rail/finishes';
import { findRailPreset } from '../../apps/web/src/kinds/rail/presets';
import { PHYSICS, STACK_SIZES, mainLineAxis } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';
import { crossingModule } from '../../tools/rail-junctions/src/crossings.js';
import { previewSource } from '../../tools/rail-junctions/src/previews.js';
import { fingerprint } from '../../tools/rail-junctions/src/stand.js';
import { schedulesOf } from '../support/denseField';

/** Kinds of roads, shapes of blocks and the finish of a field that a player can choose. */
const timeout = 240_000;
const preset = findRailPreset('rhd-100-1-1')!;
const LAMP = 'small-lamp';
const FLOOR = 'concrete';
let catalog: IGameDataCatalog;

const request = (crossing: CrossingKind) => ({
  targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 1 }],
  options: { gameVersion: preset.options.gameVersion, beltTier: 'yellow', furnaceTier: preset.options.furnaceTier, assemblerTier: preset.options.assemblerTier, outputMode: 'blueprint-book' },
  cell: { ...preset.cell, crossing }, physics: PHYSICS, stackSizes: STACK_SIZES, policy: preset.policy
}) satisfies DenseBuildRequest;
const build = (crossing: CrossingKind, shape: BlockShape, more: Partial<DenseBuildRequest> = {}): Promise<DenseBuild> => planAndBuildDense(catalog, { ...request(crossing), shape, ...more });

/** No errors, and the proof that its trains go on for ever. */
function expectSound({ network, dense, issues }: DenseBuild, label: string) {
  expect({ label, dense, errors: issues.filter(({ severity }) => severity === 'error') }).toEqual({ label, dense: true, errors: [] });
  const { blueprint, ports, modules, balance } = network!;
  expect(createRailwayValidation().run(blueprint, catalog), label).toEqual([]);
  let proven: boolean | undefined;
  const found = new RailSignallingRule({
    ports, trainTiles: modules[0]!.module.cell.options.trainTiles, maxTrains: balance.trains,
    stationTrains: { stations: stationPorts(catalog, blueprint), trains: schedulesOf(network!), onProof: (proof) => { proven = proof.proven; } }
  }).validate(blueprint, catalog);
  expect({ label, found, proven }).toEqual({ label, found: [], proven: true });
}

function expectRoundTrip({ network }: DenseBuild) {
  const codec = new BlueprintCodec();
  for (const { blueprint: page } of codec.decodeBook(network!.bookString).blueprint_book.blueprints) {
    expect(codec.decode(codec.encode(codec.fromDto({ blueprint: page }, catalog), catalog))).toEqual({ blueprint: page });
  }
}

beforeAll(async () => {
  const full = await loadSpaceAgeCatalog();
  catalog = catalogWithImports(full, full.getSurface('nauvis')!);
}, timeout);

describe('a block of every kind and shape', () => {
  const trainTiles = () => trainLengthTiles({ front: 1, wagons: 1, rear: 0 }, catalog);

  it('has room for its crossing in every size that the search tries, and the roads run where the sizes say', () => {
    for (const crossing of CROSSING_KINDS) for (const shape of BLOCK_SHAPES) for (const size of [...blockSizes(crossing, shape), sparseBlockSize(crossing, shape)]) {
      const label = `${crossing} ${shape} ${size.pitch}x${size.height}`;
      const { blueprint, options } = buildCityBlockCell(catalog, { drive: 'right', ...size, crossing, trainTiles: trainTiles() });
      expect(options, label).toMatchObject(size);
      expect(createRailwayValidation().run(blueprint, catalog), `${label}\n${renderGridToAscii(blueprint, catalog)}`).toEqual([]);
      if (shape === 'square') expect(size.pitch, label).toBe(size.height);
      if (shape === 'chunks') expect(isOnChunks(size), label).toBe(true);
    }
  }, timeout);

  it('takes the tracks of every road as far apart as its kind says', () => {
    expect(CROSSING_KINDS.map((crossing) => [crossing, 2 * crossingHalf({ crossing }).lane - 2])).toEqual([['compact', 4], ['overpass', 4], ['wide', 8], ['wide-tight', 8], ['boulevard', 12], ['plaza', 16], ['overpass-wide', 8]]);
  });

  it('has the pictures of the form drawn from the same track', () => {
    expect(readFileSync('apps/web/src/kinds/rail/crossingPreviews.ts', 'utf8').replaceAll('\r\n', '\n')).toBe(previewSource());
  });
});

describe('a field of every kind and shape', () => {
  // Tiles measured on 2026-12-28; a larger field is a regression.
  const measured: Readonly<Record<CrossingKind, Readonly<Record<BlockShape, number>>>> = {
    compact: { dense: 24_992, square: 31_588, chunks: 27_068 },
    overpass: { dense: 33_672, square: 42_700, chunks: 46_460 },
    wide: { dense: 27_200, square: 32_616, chunks: 28_016 },
    'wide-tight': { dense: 27_600, square: 33_220, chunks: 28_428 },
    boulevard: { dense: 30_368, square: 35_796, chunks: 38_364 },
    plaza: { dense: 34_128, square: 39_772, chunks: 44_084 },
    'overpass-wide': { dense: 37_800, square: 49_580, chunks: 48_204 }
  };

  for (const crossing of CROSSING_KINDS) {
    it(`is sound and no larger than measured with ${crossing} crossings`, async () => {
      for (const shape of BLOCK_SHAPES) {
        const label = `${crossing} ${shape}`;
        const field = await build(crossing, shape);
        expectSound(field, label);
        const { blueprint } = field.network!;
        expect(blueprint.width * blueprint.height, label).toBeLessThanOrEqual(measured[crossing][shape]);
        // A field snaps to its own size, and one on the chunk grid to chunks.
        // The stand counts waits on the main line from this axis: the two longest lines of rails lie at both sides of it.
        const { pitch, height: rows } = field.network!.modules[0]!.module.cell.options;
        const lane = crossingHalf({ crossing }).lane;
        const [axisX, axisY] = mainLineAxis(field.network!);
        const lines = (rail: 'tx' | 'ty', direction: number, axis: number, step: number) => {
          const offsets = blueprint.rails!.filter((item) => item.prototypeId === 'straight-rail' && item.direction % 8 === direction).map((item) => (((item[rail] + 1 - axis) % step) + step) % step);
          return [...Map.groupBy(offsets, (offset) => offset)].sort((a, b) => b[1].length - a[1].length).slice(0, 2).map(([offset]) => offset).sort((a, b) => a - b);
        };
        expect(lines('ty', 4, axisY, rows), label).toEqual([lane, rows - lane]);
        expect(lines('tx', 0, axisX, pitch).some((offset) => offset === lane || offset === pitch - lane), label).toBe(true);
        const { width, height, absolute, positionRelativeToGrid } = blueprint.snapToGrid!;
        expect([width, height, absolute], label).toEqual(shape === 'chunks' ? [32, 32, true] : [blueprint.width, blueprint.height, true]);
        if (shape === 'chunks') {
          // The junctions are the only places where rails of a column cross those of a row: their middles stand on corners of chunks.
          const { tx, ty } = positionRelativeToGrid!;
          const upright = Map.groupBy(blueprint.rails!.filter(({ prototypeId, direction }) => prototypeId === 'straight-rail' && direction % 8 === 0), (rail) => rail.tx);
          const flat = Map.groupBy(blueprint.rails!.filter(({ prototypeId, direction }) => prototypeId === 'straight-rail' && direction % 8 === 4), (rail) => rail.ty);
          const longest = (lines: ReadonlyMap<number, readonly unknown[]>) => [...lines].reduce((best, line) => (line[1].length > best[1].length ? line : best))[0] + 1;
          const beside = (at: number, offset: number) => [lane, 32 - lane].includes((((at + offset) % 32) + 32) % 32);
          expect([beside(longest(upright), tx), beside(longest(flat), ty)], label).toEqual([true, true]);
        }
        if (shape !== 'dense') expectRoundTrip(field);
      }
    }, timeout);
  }
});

describe('a field with a block of its own for every stop', () => {
  it('stands on the chunk grid too, and names areas that hold the chests of its outside stops', async () => {
    const { network } = await planAndBuild(catalog, { ...request('compact'), cell: { ...preset.cell, ...sparseBlockSize('compact', 'chunks') } });
    const { blueprint, external, modules } = network!;
    const { middle, options: { pitch, height } } = modules[0]!.module.cell;
    expect([pitch, height]).toEqual([128, 96]);
    const { tx, ty } = blueprint.snapToGrid!.positionRelativeToGrid!;
    expect([blueprint.snapToGrid!.width, (middle.tx + tx) % 32, (middle.ty + ty) % 32]).toEqual([32, 0, 0]);
    const storage = blueprint.entities.filter(({ prototypeId }) => /chest|storage-tank/.test(prototypeId));
    for (const { station, area: [left, top, right, bottom] } of external) {
      expect(storage.some((item) => item.tx >= left && item.ty >= top && item.tx <= right && item.ty <= bottom), station).toBe(true);
    }
  }, timeout);
});

describe('the measurements of the crossings', () => {
  it('were made with the crossings that the engine builds now', () => {
    for (const file of ['crossings', 'crossings-long']) {
      const records = JSON.parse(readFileSync(`tools/rail-junctions/results/${file}.json`, 'utf8')) as ReadonlyArray<{ design: CrossingKind; blueprint: string }>;
      expect(records.length).toBeGreaterThan(0);
      for (const { design, blueprint } of records) {
        expect(blueprint, `${file} ${design}`).toBe(fingerprint(new BlueprintCodec().encode(crossingModule(design).blueprint, catalog)));
      }
    }
  });
});

describe('the finish of a field', () => {
  it('lays the floor below bridges too, and its book holds the same lamps and floor', async () => {
    const { network } = await build('overpass', 'dense', { finish: { lampId: LAMP, tileId: FLOOR } });
    const { blueprint, bookString } = network!;
    const floor = new Set(blueprint.tiles!.map(({ tx, ty }) => `${tx},${ty}`));
    const bridges = blueprint.rails!.filter(({ prototypeId }) => prototypeId === 'elevated-straight-rail');
    expect(bridges.length).toBeGreaterThan(0);
    for (const { tx, ty } of bridges) for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) expect(floor.has(`${tx + x},${ty + y}`), `${tx + x},${ty + y}`).toBe(true);
    const page = new BlueprintCodec().decodeBook(bookString).blueprint_book.blueprints[0]!.blueprint;
    expect(page.tiles).toHaveLength(blueprint.tiles!.length);
    expect(page.entities!.filter(({ name }) => name === LAMP)).toHaveLength(blueprint.entities.filter(({ prototypeId }) => prototypeId === LAMP).length);
  }, timeout);

  it('adds lit lamps and a floor, moves nothing, and comes back from the book', async () => {
    const [plain, paved] = await Promise.all([build('wide', 'dense'), build('wide', 'dense', { finish: { lampId: LAMP, tileId: FLOOR } })]);
    expectSound(paved, 'paved');
    expectRoundTrip(paved);
    const [before, after] = [plain.network!.blueprint, paved.network!.blueprint];
    expect([after.width, after.height, after.rails, after.wires]).toEqual([before.width, before.height, before.rails, before.wires]);
    const lamps = after.entities.filter(({ prototypeId }) => prototypeId === LAMP);
    expect(after.entities.filter(({ prototypeId }) => prototypeId !== LAMP)).toEqual(before.entities);
    const poles = after.entities.filter(({ prototypeId }) => isPowerPole(catalog.getEntity(prototypeId)));
    expect(lamps.length).toBeGreaterThan(0);
    for (const lamp of lamps) expect(poles.some((pole) => poleCoversEntity(catalog.getEntity(pole.prototypeId), pole, catalog.getEntity(LAMP), lamp)), `lamp ${lamp.tx},${lamp.ty}`).toBe(true);
    const floor = new Set(after.tiles!.map(({ tx, ty }) => `${tx},${ty}`));
    expect(floor.size).toBe(after.tiles!.length);
    for (const { prototypeId, tx, ty } of after.tiles!) {
      expect(prototypeId).toBe(FLOOR);
      expect(tx >= 0 && ty >= 0 && tx < after.width && ty < after.height, `${tx},${ty}`).toBe(true);
    }
    for (const { prototypeId, tx, ty } of after.rails!) if (prototypeId === 'straight-rail') expect(floor.has(`${tx},${ty}`), `${tx},${ty}`).toBe(true);
  }, timeout);

  it('lays every floor once, with the walkway beside the road and yards under the buildings', async () => {
    const { blueprint } = (await build('compact', 'dense')).network!;
    for (const name of ['avenue', 'industrial', 'solar-paved'] as const) {
      const finish = finishes[name];
      const done = finishField(catalog, blueprint, finish, 2 * crossingHalf({}).lane - 2);
      expect(createRailwayValidation().run(done, catalog), name).toEqual([]);
      const tiles = done.tiles!;
      expect(new Set(tiles.map(({ tx, ty }) => `${tx},${ty}`)).size, name).toBe(tiles.length);
      expect(new Set(tiles.map(({ prototypeId }) => prototypeId)), name).toEqual(new Set([finish.tileId, finish.border!.tileId, finish.yardTileId]));
      const road = new Set(tiles.filter(({ prototypeId }) => prototypeId === finish.tileId).map(({ tx, ty }) => `${tx},${ty}`));
      for (const { prototypeId, tx, ty } of done.rails!) if (prototypeId === 'straight-rail') expect(road.has(`${tx},${ty}`), `${name} ${tx},${ty}`).toBe(true);
      expect(finishField(catalog, blueprint, finish, 2 * crossingHalf({}).lane - 2)).toEqual(done);
    }
  }, timeout);

  it.each(['compact', 'plaza'] as const)('fills the empty ground of %s blocks with panels that hang on the grid of the field', async (crossing) => {
    const [plain, solar] = await Promise.all([build(crossing, 'dense'), build(crossing, 'dense', { finish: finishes.solar })]);
    expectSound(solar, `${crossing} solar`);
    expectRoundTrip(solar);
    const [before, after] = [plain.network!.blueprint, solar.network!.blueprint];
    expect([after.width, after.height, after.rails]).toEqual([before.width, before.height, before.rails]);
    const known = new Set(before.entities.map(({ id }) => id));
    const added = after.entities.filter(({ id, prototypeId }) => !known.has(id) && prototypeId !== LAMP);
    const count = (id: string) => added.filter(({ prototypeId }) => prototypeId === id).length;
    expect(count('solar-panel')).toBeGreaterThan(500);
    // The game needs 0.84 accumulators per panel to last the night.
    expect(count('accumulator') / count('solar-panel')).toBeGreaterThan(0.7);
    const poles = after.entities.filter(({ prototypeId }) => isPowerPole(catalog.getEntity(prototypeId)));
    for (const item of added.filter(({ prototypeId }) => /solar-panel|accumulator/.test(prototypeId))) {
      const own = catalog.getEntity(item.prototypeId);
      if (!poles.some((pole) => poleCoversEntity(catalog.getEntity(pole.prototypeId), pole, own, item))) throw new Error(`${item.prototypeId} ${item.tx},${item.ty} has no pole`);
    }
    // One grid: every pole is reached over wires from the first one, and none has more than the game allows.
    const wires = new Map<number, number[]>(poles.map(({ id }) => [id, []]));
    for (const [a, b] of after.powerConnections!) {
      wires.get(a)!.push(b);
      wires.get(b)!.push(a);
    }
    expect(Math.max(...[...wires.values()].map(({ length }) => length))).toBeLessThanOrEqual(5);
    const seen = new Set([poles[0]!.id]);
    for (const id of seen) for (const next of wires.get(id)!) seen.add(next);
    expect(seen.size).toBe(poles.length);
  }, timeout);

  it('writes the floor and the snap to chunks as the game does', () => {
    const { exportString, snap, relative } = JSON.parse(readFileSync('tests/fixtures/paved-track.json', 'utf8')) as {
      exportString: string; snap: { x: number; y: number }; relative: { x: number; y: number };
    };
    const codec = new BlueprintCodec();
    const dto = codec.decode(exportString);
    const spatial = codec.fromDto(dto, catalog);
    expect(spatial.tiles).toHaveLength(120);
    expect(spatial.entities.some(({ prototypeId }) => prototypeId === LAMP)).toBe(true);
    expect(spatial.snapToGrid).toEqual({ width: snap.x, height: snap.y, absolute: true, positionRelativeToGrid: { tx: relative.x, ty: relative.y } });
    const again = codec.toDto(spatial, catalog).blueprint as unknown as Record<string, unknown>;
    expect(again['snap-to-grid']).toEqual(snap);
    expect(again['position-relative-to-grid']).toEqual(relative);
    expect(again['absolute-snapping']).toBe(true);
    const places = (tiles: unknown) => (tiles as { name: string; position: { x: number; y: number } }[]).map(({ name, position }) => `${name} ${position.x},${position.y}`).sort();
    expect(places(again.tiles)).toHaveLength(120);
  });
});
