import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import {
  BlueprintCodec, buildFuelledSteamPlant, buildOreStation, buildShoreStation, buildWellStation, createResourceStationValidation,
  renderGridToAscii, turnStation
} from '@fbs/engine';
import type { OreStationRequest, ResourceStation, WiredBlueprint } from '@fbs/engine';
import { isEvenSplit, layBeltTree } from '../../packages/engine/src/railway/beltTree.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const stackSize = (id: string) => vanillaDataset.items.find((item) => item.id === id)!.stackSize;
const ore = (resourceId: string, ratePerSecond: number, request: Partial<OreStationRequest> = {}, field: Partial<OreStationRequest['field']> = {}) =>
  buildOreStation(catalog, {
    station: 'Ore', stackSize: stackSize(resourceId), ...request, field: { resourceId, beltTier: 'yellow', ratePerSecond, ...field }
  });
const spread = [[-12, 4], [0, 0], [9, 7], [2, 14], [-7, 17], [16, -2]];
const wells = (dx = 0, dy = 0, yieldPercent = 200) => buildWellStation(catalog, {
  station: 'Oil', field: { resourceId: 'crude-oil', wells: spread.map(([tx, ty]) => ({ tx: tx! + dx, ty: ty! + dy, yieldPercent })) }
});
const plant = (powerMW: number, wagonCount = 1) =>
  buildFuelledSteamPlant(catalog, { station: 'Coal', stackSize: stackSize('coal'), wagonCount, plant: { powerMW, beltTier: 'yellow' } });

const errors = (station: ResourceStation<unknown>, ports = station.ports, bp: WiredBlueprint = station.blueprint) =>
  createResourceStationValidation(station, ports).run(bp, catalog).filter(({ severity }) => severity === 'error');

const modules: Array<[string, () => ResourceStation<unknown>]> = [
  ['iron ore, one belt and one wagon', () => ore('iron-ore', 15)],
  ['copper ore, two belts and two wagons', () => ore('copper-ore', 24, { wagonCount: 2 })],
  ['coal, one belt split between four wagons', () => ore('coal', 10, { wagonCount: 4 })],
  ['stone, three belts and one wagon', () => ore('stone', 31)],
  ['iron ore, red belts and researched productivity', () => ore('iron-ore', 40, { wagonCount: 2 }, { beltTier: 'red', productivityLevel: 3 })],
  ['crude oil', () => wells()],
  ['crude oil, one well', () => buildWellStation(catalog, { station: 'Oil', field: { resourceId: 'crude-oil', wells: [{ tx: 3, ty: 5 }] } })],
  ['water, one pump', () => buildShoreStation(catalog, { station: 'Water', fluidId: 'water', ratePerSecond: 600 })],
  ['water, two pumps and two wagons', () => buildShoreStation(catalog, { station: 'Water', fluidId: 'water', ratePerSecond: 1_300, wagonCount: 2 })],
  ['steam plant, one fuel belt', () => plant(10)],
  ['steam plant, a long fuel belt', () => plant(40)],
  ['steam plant, two fuel belts and two wagons', () => plant(70, 2)]
];

describe('belt tree', () => {
  it('never puts two belts on one tile and ends at every target', () => {
    for (const [sources, targets] of [[[3], [0, 5, 7, 12]], [[0, 1, 2], [4, 5, 6]], [[9, 10, 11], [0, 4, 11]], [[0, 9], [3, 4, 5, 6]], [[5], [5]]]) {
      const { tiles, rows } = layBeltTree(sources!, targets!);
      const taken = tiles.flatMap(({ x, row, splitter }) => (splitter ? [`${x},${row}`, `${x + 1},${row}`] : [`${x},${row}`]));
      expect(new Set(taken).size).toBe(taken.length);
      const last = tiles.filter(({ row, turn, splitter }) => row === rows - 1 && turn === 'ahead' && !splitter).map(({ x }) => x).sort((a, b) => a - b);
      if (rows && last.length) expect(last).toEqual(targets);
    }
    expect([[1, 1], [1, 2], [1, 4], [2, 6], [3, 3], [2, 1], [2, 3]].map(([from, to]) => isEvenSplit(from!, to!)))
      .toEqual([true, true, true, false, true, false, false]);
  });
});

describe('resource stations', () => {
  it.each(modules)('%s: valid, the same bytes twice and lossless in every rotation', (_name, build) => {
    const station = build();
    for (const turns of [0, 1, 2, 3] as const) {
      const { blueprint, ports } = turnStation({ blueprint: station.blueprint, ports: station.ports }, catalog, turns);
      expect(errors(station, ports, blueprint)).toEqual([]);
      const encoded = codec.encode(blueprint, catalog);
      expect(codec.encode(turnStation(build(), catalog, turns).blueprint, catalog)).toBe(encoded);
      const imported = codec.fromDto(codec.decode(encoded), catalog);
      expect(imported.entities).toEqual(blueprint.entities);
      expect(imported.rails).toEqual(blueprint.rails);
      expect(codec.decode(codec.encode(imported, catalog))).toEqual(codec.decode(encoded));
      expect(errors(station, ports, imported)).toEqual([]);
    }
  });

  it('names the trains that the rate needs', () => {
    // 40 slots of 50 ore are 2 000 per wagon; six chests of 48 slots hold 14 400.
    expect(ore('iron-ore', 15).train).toMatchObject({ unitsPerTrain: 2_000, trainsPerHour: 27, bufferUnits: 14_400, bufferSeconds: 960 });
    // 6 wells × 10/s × 200 %, a wagon of 50 000, four tanks of 25 000.
    expect(wells().train).toMatchObject({ ratePerSecond: 120, unitsPerTrain: 50_000, trainsPerHour: 8.64, bufferUnits: 100_000 });
    const { train, source, stationUseMW } = plant(10);
    expect(stationUseMW).toBeCloseTo(12 * 0.169);
    expect(train.ratePerSecond).toBe(source.fuel.ratePerSecond);
    expect(train.trainsPerHour).toBeCloseTo(3600 * source.fuel.ratePerSecond / 2_000);
  });

  it('keeps wells on their places of the map and rails on even tiles for any parity', () => {
    const size = { pump: 3 };
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1], [-7, 5]]) {
      const { blueprint, origin, source } = wells(dx, dy);
      expect([origin.tx % 2, origin.ty % 2].map(Math.abs)).toEqual([0, 0]);
      const key = (tx: number, ty: number) => `${tx},${ty}`;
      const drills = blueprint.entities.filter(({ prototypeId }) => prototypeId === source.drillId).map(({ tx, ty }) => key(tx + origin.tx, ty + origin.ty));
      const deposit = catalog.getResource('crude-oil')!;
      const margin = (deposit.width - size.pump) / 2;
      expect(drills.sort()).toEqual(spread.map(([tx, ty]) => key(tx! + dx! + margin, ty! + dy! + margin)).sort());
    }
  });

  it('puts the station on every side of the wells where their pipe comes out', () => {
    const at = (list: number[][]) => buildWellStation(catalog, { station: 'Oil', field: { resourceId: 'crude-oil', wells: list.map(([tx, ty]) => ({ tx: tx!, ty: ty! })) } });
    const heads = [spread, spread.map(([x, y]) => [y!, x!]), spread.map(([x, y]) => [-x!, -y!]), spread.map(([x, y]) => [-y!, -x!]), [[0, 0]]].map((list) => {
      const station = at(list);
      expect(errors(station, station.ports)).toEqual([]);
      return station.ports[0]!.dir16;
    });
    expect(new Set(heads).size).toBeGreaterThan(1);
  });

  it('has water beyond the edge for every pump', () => {
    for (const { blueprint, tiles } of [
      ...[10, 40].map((power) => plant(power)).map(({ blueprint, waterTiles: tiles }) => ({ blueprint, tiles })),
      ...[600, 2_400].map((ratePerSecond) => buildShoreStation(catalog, { station: 'Water', fluidId: 'water', ratePerSecond }))
        .map(({ blueprint, source: { waterTiles: tiles } }) => ({ blueprint, tiles }))
    ]) {
      const pumps = blueprint.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).offshorePump);
      expect(tiles.map(({ tx, ty }) => [tx, ty + 1]).sort()).toEqual(pumps.map(({ tx, ty }) => [tx, ty]).sort());
      expect(tiles.every(({ ty }) => ty === -1)).toBe(true);
    }
  });

  it('refuses what it cannot build', () => {
    expect(() => ore('uranium-ore', 5)).toThrow(/needs a fluid/);
    expect(() => ore('iron-ore', 40)).toThrow(/split evenly/);
    expect(() => ore('iron-ore', 10, { stackSize: 0 })).toThrow(/stackSize/);
    expect(() => plant(10, 3)).toThrow(/fuel belts evenly/);
    // Two fuel belts carry more than one wagon unloads.
    expect(() => plant(70)).toThrow(/fuel belts evenly/);
    expect(() => buildShoreStation(catalog, { station: 'Water', fluidId: 'water', ratePerSecond: 0 })).toThrow(/positive/);
  });
});

describe('validation of a damaged resource station', () => {
  const without = (station: ResourceStation<unknown>, index: number, id: string): WiredBlueprint => {
    const target = station.blueprint.entities.filter(({ prototypeId }) => prototypeId === id).at(index)!;
    return {
      ...station.blueprint, entities: station.blueprint.entities.filter((entity) => entity !== target),
      powerConnections: station.blueprint.powerConnections!.filter((wire) => !wire.includes(target.id))
    };
  };
  const iron = ore('iron-ore', 15);
  const copper = ore('copper-ore', 15, { wagonCount: 2 });
  const oil = wells();
  const coal = plant(10);
  it.each([
    ['a drill', iron, 'electric-mining-drill', 3], ['a belt', iron, 'transport-belt', 10], ['the last feed belt', copper, 'transport-belt', -8],
    ['a splitter', copper, 'splitter', 0], ['a chest', iron, 'steel-chest', 0], ['an arm at the belt', iron, 'bulk-inserter', 0],
    ['the stop', iron, 'train-stop', 0], ['a pumpjack', oil, 'pumpjack', 2], ['a pipe', oil, 'pipe', 0], ['a station pump', oil, 'pump', 1],
    ['a tank', oil, 'storage-tank', 2], ['a boiler arm', coal, 'inserter', 0], ['a fuel belt', coal, 'transport-belt', 4],
    ['a steam engine', coal, 'steam-engine', 0], ['the shore pump', coal, 'offshore-pump', 0], ['a pole', iron, 'medium-electric-pole', 2],
    ['the pole between plant and station', coal, 'medium-electric-pole', -3]
  ] as const)('notices the loss of %s', (_name, station, id, index) => {
    expect(errors(station, station.ports, without(station, index, id))).not.toEqual([]);
  });
});

describe('layout', () => {
  it('draws the belts of two wagons', () => {
    const { blueprint } = ore('copper-ore', 4, { wagonCount: 2 });
    expect('\n' + renderGridToAscii(blueprint, catalog)).toMatchSnapshot();
  });
  it('draws the wells with the track on their side', () => {
    expect('\n' + renderGridToAscii(wells().blueprint, catalog)).toMatchSnapshot();
  });
  it('draws the shore pumps', () => {
    expect('\n' + renderGridToAscii(buildShoreStation(catalog, { station: 'Water', fluidId: 'water', ratePerSecond: 1_300 }).blueprint, catalog)).toMatchSnapshot();
  });
  it('draws the steam plant with its fuel station', () => {
    expect('\n' + renderGridToAscii(plant(10).blueprint, catalog)).toMatchSnapshot();
  });
});
