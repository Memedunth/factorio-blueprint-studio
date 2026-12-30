import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedRail } from '@fbs/ir';
import {
  BlueprintCodec, RailSignallingRule, analyseRailTraffic, buildCityBlockCell, buildCityBlockField, buildRailBlocks, buildRailGraph,
  createRailwayValidation, findRailPath, getEntityFootprint, getRailBlockedTiles, renderGridToAscii, type CityBlockCell, type CityBlockTurns,
  type RailDriveSide
} from '@fbs/engine';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const DRIVES = ['right', 'left'] as const satisfies readonly RailDriveSide[];
const TURNS = ['ringless', 'all'] as const satisfies readonly CityBlockTurns[];
/** Trains by their length: every carriage takes seven tiles. */
const FITTING = [[100, '1-1', 14], [100, '1-2', 21], [100, '1-4', 35], [100, '2-4', 42], [64, '1-1', 14], [64, '1-2', 21]] as const;
const VARIANTS = DRIVES.flatMap((drive) => TURNS.flatMap((turns) => FITTING.map(([pitch, train, trainTiles]) => ({ drive, turns, pitch, train, trainTiles }))));
/** Most trains that can never block each other in a field with full four-way junctions. */
const SAFE_WITH_RINGS: Readonly<Record<string, number>> = { '100 1-1': 14, '100 1-2': 7, '100 1-4': 3, '100 2-4': 3, '64 1-1': 6, '64 1-2': 3 };

const key = ({ prototypeId, tx, ty, direction }: PlacedRail) => `${prototypeId}:${tx}:${ty}:${direction}`;
const errorsOf = (blueprint: CityBlockCell['blueprint']) => createRailwayValidation().run(blueprint, catalog)
  .filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`);

/** Number of separate electric networks: poles joined by the wires of the blueprint, each within reach. */
function networksOf({ entities, powerConnections }: CityBlockCell['blueprint']): number {
  const byId = new Map(entities.map((pole) => [pole.id, pole]));
  const group = new Map(entities.map(({ id }) => [id, id]));
  const find = (id: number): number => group.get(id) === id ? id : find(group.get(id)!);
  for (const [from, to] of powerConnections ?? []) {
    const [a, b] = [byId.get(from)!, byId.get(to)!];
    expect((a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2).toBeLessThanOrEqual(catalog.getEntity(a.prototypeId).wireReach! ** 2);
    group.set(find(from), find(to));
  }
  return new Set(entities.map(({ id }) => find(id))).size;
}

describe('city block cell', () => {
  it.each(VARIANTS)('$drive-hand, $pitch tiles, $turns, trains $train: one cell makes a correct field', ({ drive, turns, pitch, train, trainTiles }) => {
    const build = () => buildCityBlockCell(catalog, { drive, turns, pitch, trainTiles });
    const cell = build();
    const { blueprint } = cell;
    expect([blueprint.width, blueprint.height, blueprint.snapToGrid]).toEqual([pitch, pitch, { width: pitch, height: pitch, absolute: true }]);
    const text = codec.encode(blueprint, catalog);
    expect(codec.encode(build().blueprint, catalog)).toBe(text);
    const decoded = codec.fromDto(codec.decode(text), catalog, blueprint.id);
    expect(codec.decode(codec.encode(decoded, catalog))).toEqual(codec.decode(text));
    expect(decoded.rails!.map(key).sort()).toEqual(blueprint.rails!.map(key).sort());

    for (const size of [1, 2, 3]) {
      const field = buildCityBlockField(cell, size, size);
      const { blueprint: whole, ports } = field;
      expect(errorsOf(whole)).toEqual([]);
      // Copies of one cell and nothing else.
      expect([whole.rails!.length, whole.entities.length]).toEqual([size * size * blueprint.rails!.length, size * size * blueprint.entities.length]);
      expect(new Set(whole.rails!.map(key)).size).toBe(whole.rails!.length);
      expect(buildRailGraph(whole.rails!, catalog).components).toHaveLength(1);
      expect(networksOf(whole)).toBe(1);

      const report = analyseRailTraffic(whole.rails!, ports, trainTiles, catalog);
      expect([report.issues, report.stopsAcross, report.selfCollisions]).toEqual([[], [], []]);
      const safe = turns === 'all' && size > 1 ? SAFE_WITH_RINGS[`${pitch} ${train}`] : undefined;
      expect(report.deadlock && [report.deadlock.trains - 1, report.deadlock.exact]).toEqual(safe && [safe, true]);
      expect(new RailSignallingRule({ ports, trainTiles, ...(safe && { maxTrains: safe }) }).validate(whole, catalog)).toEqual([]);
    }
  });

  it('refuses trains that would stand across a junction', () => {
    for (const drive of DRIVES) {
      for (const turns of TURNS) {
        for (const trainTiles of [35, 42]) {
          expect(() => buildCityBlockCell(catalog, { drive, turns, pitch: 64, trainTiles })).toThrow(/does not fit between two junctions/);
        }
      }
      expect(() => buildCityBlockCell(catalog, { drive, pitch: 48, trainTiles: 14 })).toThrow(/no room for the station tracks/);
      expect(() => buildCityBlockCell(catalog, { drive, pitch: 99, trainTiles: 14 })).toThrow(/even number/);
    }
  });

  it('leads from every closed block to every other one', () => {
    for (const { drive, turns, pitch, trainTiles } of VARIANTS) {
      const { blueprint, ports } = buildCityBlockField(buildCityBlockCell(catalog, { drive, turns, pitch, trainTiles }), 4, 4);
      const blocks = buildRailBlocks(blueprint.rails!, catalog);
      const port = (id: string) => ports.find((item) => item.id === id)!;
      const closed = [1, 2, 3].flatMap((row) => [0, 1, 2].map((column) => ({
        out: port(`${column},${row}:station-out`),
        into: port(drive === 'right' ? `${column},${row - 1}:station-in` : `${column + 1},${row}:station-in`)
      })));
      const missing = closed.flatMap((from) => closed.filter((to) => !findRailPath(blocks, from.into, to.out)).map((to) => `${from.into.id} -> ${to.out.id}`));
      expect(missing).toEqual([]);
    }
  });

  it('keeps the inner rectangle free in the field and leaves room for the siding', () => {
    // 2026-12-19: the siding runs 4 tiles from the main track instead of 8 (76 -> 80 and 40 -> 44 tiles free, siding 92 -> 114
    // and 20 -> 42 tiles), so that a stop yard can fan out behind the half-diagonal rail of the cell.
    const expected = { 100: [80, 114], 64: [44, 42] } as const;
    for (const { drive, turns, pitch, trainTiles } of VARIANTS) {
      const cell = buildCityBlockCell(catalog, { drive, turns, pitch, trainTiles });
      const { inner, sidingTiles } = cell;
      expect([inner.width, inner.height, sidingTiles]).toEqual([expected[pitch][0], expected[pitch][0], expected[pitch][1]]);
      const { blueprint } = buildCityBlockField(cell, 3, 3);
      // The block of the cell in the middle.
      const isInside = (tx: number, ty: number) => tx >= inner.tx + pitch && tx < inner.tx + pitch + inner.width
        && ty >= inner.ty + pitch && ty < inner.ty + pitch + inner.height;
      const tiles = [
        ...blueprint.rails!.flatMap((rail) => catalog.getRailway(rail.prototypeId)?.kind === 'signal' ? [rail] : getRailBlockedTiles(rail, catalog)),
        ...blueprint.entities.flatMap((pole) => {
          const { width, height } = getEntityFootprint(catalog.getEntity(pole.prototypeId), pole.dir);
          return Array.from({ length: width * height }, (_, index) => ({ tx: pole.tx + index % width, ty: pole.ty + Math.floor(index / width) }));
        })
      ];
      expect(tiles.filter(({ tx, ty }) => isInside(tx, ty))).toEqual([]);
    }
  });

  it('draws the cell: the junction in the corner, two links, two station tracks and the poles between the tracks', () => {
    for (const drive of DRIVES) {
      const { blueprint } = buildCityBlockCell(catalog, { drive, pitch: 64, trainTiles: 21 });
      const picture = renderGridToAscii(blueprint, catalog);
      expect(picture.split('\n').length).toBeGreaterThanOrEqual(64);
      expect(picture).toMatchSnapshot(drive);
    }
  });
});
