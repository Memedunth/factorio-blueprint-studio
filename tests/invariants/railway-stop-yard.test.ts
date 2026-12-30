import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedEntity } from '@fbs/ir';
import {
  BlueprintCodec, RailSignallingRule, analyseRailTraffic, buildCityBlockCell, buildCityBlockField, buildYardGeometry, createRailwayValidation,
  getRailSignalSlots, networkTrainField, placeStationModules, planStopYards, renderGridToAscii, yardCollisions,
  type RailDriveSide, type SidingStationRequest, type StopYard, type WiredBlueprint
} from '@fbs/engine';

/**
 * Stop yard of a city block (2026-12-19): every stop on a track of its own. In Factorio 2.1.25 (`npm run verify:rail-belts`)
 * the trains of a yard never waited on the main line; these are the rules that the measurements stood on.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const DRIVES = ['right', 'left'] as const satisfies readonly RailDriveSide[];
const STOPS: readonly SidingStationRequest[] = [
  { station: 'iron', mode: 'unload', itemId: 'iron-plate', isFluid: false },
  { station: 'circuits', mode: 'load', itemId: 'electronic-circuit', isFluid: false },
  { station: 'gas', mode: 'unload', itemId: 'petroleum-gas', isFluid: true }
];
const cellOf = (drive: RailDriveSide) => buildCityBlockCell(catalog, { drive, pitch: 100, trainTiles: 14 });

/** The yard as a module of the block of cell (0, 1) in a field of 2 by 2 cells. */
function fieldWith(drive: RailDriveSide, yard: StopYard) {
  const cell = cellOf(drive);
  const entities: PlacedEntity[] = yard.stations.flatMap(({ bank, tx, ty, stop, pole }) => [
    ...bank.entities.map((entity) => ({ ...entity, tx: entity.tx + tx, ty: entity.ty + ty })), stop, pole
  ]).map((entity, index) => ({ ...entity, id: index + 1 }));
  const blueprint: WiredBlueprint = {
    id: 'yard', label: 'yard', width: 100, height: 100, inputs: [], outputs: [], entities,
    rails: yard.rails.map((rail, index) => ({ ...rail, id: entities.length + index + 1 }))
  };
  // The poles of the banks join nothing here: a module wires them; the field only needs a pole to name.
  const pole = entities.find(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole')!;
  const module = { blueprint, origin: { tx: 0, ty: 0 }, gridWire: { fromId: pole.id, cellPoleId: 1 } };
  return placeStationModules(buildCityBlockField(cell, 2, 2), cell, [{ module, column: 0, row: 1 }], catalog);
}

describe('stop yard of a city block', () => {
  it.each(DRIVES.flatMap((drive) => [1, 2, 3].map((lanes) => ({ drive, lanes }))))('$drive-hand, $lanes lane(s): a track for every stop', ({ drive, lanes }) => {
    const stops = STOPS.slice(0, lanes).map((stop, index) => (index === lanes - 1 ? stop : { ...stop, isFluid: false, itemId: 'iron-plate' }));
    const yards = planStopYards(catalog, cellOf(drive), stops, 1, 'yellow');
    expect(yards.length).toBeGreaterThan(0);
    for (const yard of yards.slice(0, 4)) {
      expect(yard.geometry.lanes).toHaveLength(lanes);
      // Nothing stands on anything else; signals may stand next to the curves of other lanes.
      expect(yardCollisions(catalog, yard).filter((problem) => !problem.startsWith('signal'))).toEqual([]);
      // Every signal stands at an end of a rail of the yard or of the cell.
      const ends = new Set([...yard.rails, ...(cellOf(drive).blueprint.rails ?? [])]
        .filter(({ prototypeId }) => catalog.getRailway(prototypeId)?.kind !== 'signal')
        .flatMap((rail) => [0, 1].flatMap((end) => {
          const { entering, leaving } = getRailSignalSlots(rail, end as 0 | 1, catalog);
          return [...entering, ...leaving].map(({ tx, ty, direction }) => `${tx},${ty},${direction}`);
        })));
      for (const signal of yard.geometry.signals) expect(ends.has(`${signal.tx},${signal.ty},${signal.direction}`)).toBe(true);
      // A chain signal in front of the fan, a rail signal where every lane begins and a chain signal where it ends.
      const kinds = yard.geometry.signals.map(({ prototypeId }) => prototypeId).sort();
      expect(kinds).toEqual([...Array(lanes + 1).fill('rail-chain-signal'), ...Array(lanes).fill('rail-signal')]);
      // One train per stop.
      expect(yard.stations.map(({ stop }) => stop.trainLimit)).toEqual(stops.map(() => 1));
      // In the field: no error of the rail rules, and from every stop a way to every other one through the main line.
      const { blueprint, ports } = fieldWith(drive, yard);
      // Power is the module's: here the banks are not wired to the cell.
      expect(createRailwayValidation().run(blueprint, catalog).filter(({ severity, code }) => severity === 'error' && !code.startsWith('POWER_'))).toEqual([]);
      // The yard closes a ring round the block, as the siding did: one train per stop stays far below the trains that block it.
      const { deadlock } = analyseRailTraffic(blueprint.rails!, ports, 14, catalog);
      const maxTrains = deadlock ? deadlock.trains - 1 : Infinity;
      expect(maxTrains).toBeGreaterThan(2 * lanes);
      expect(new RailSignallingRule({ ports, trainTiles: 14, ...(deadlock && { maxTrains }) }).validate(blueprint, catalog)).toEqual([]);
      const trainField = networkTrainField(catalog, blueprint, new Map(), 16);
      for (const from of stops) for (const to of stops) if (from !== to) expect(trainField.distanceTiles(from.station, to.station)).toBeGreaterThan(0);
    }
  });

  it('builds the same yard twice, byte for byte', () => {
    for (const drive of DRIVES) {
      const encode = () => codec.encode(fieldWith(drive, planStopYards(catalog, cellOf(drive), STOPS, 1, 'yellow')[0]!).blueprint, catalog);
      expect(encode()).toBe(encode());
    }
  });

  it('holds three lanes in a block of 100 tiles and none in one of 64', () => {
    for (const drive of DRIVES) {
      const cell = cellOf(drive);
      expect(() => buildYardGeometry(catalog, cell, 3, 16)).not.toThrow();
      expect(() => buildYardGeometry(catalog, cell, 4, 16)).toThrow(/no straight part for a stop/);
      const lanes = buildYardGeometry(catalog, cell, 3, 16).lanes.map(({ legs }) => legs.map(({ tiles }) => tiles));
      // Lanes 4, 10 and 16 tiles from the main track: each turn of the fan and the bend takes straight track.
      expect(lanes).toEqual(drive === 'right' ? [[48, 46], [34, 32], [22, 20]] : [[48, 46], [34, 32], [22, 20]]);
      expect(() => buildYardGeometry(catalog, buildCityBlockCell(catalog, { drive, pitch: 64, trainTiles: 14 }), 1, 16)).toThrow();
    }
  });

  it('leads the goods of an outer stop under the inner tracks', () => {
    const [yard] = planStopYards(catalog, cellOf('right'), STOPS, 1, 'yellow');
    const outer = yard!.stations.find((_, index) => yard!.places[index]!.lane === 0)!;
    const underground = outer.bank.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'underground-belt');
    // Two inner tracks: per half of an unloading wagon one tunnel under each, as pairs of entrance and exit.
    expect(underground.length % 2).toBe(0);
    expect(underground.length).toBeGreaterThanOrEqual(4);
  });

  it('draws the yard', () => {
    for (const drive of DRIVES) {
      const { blueprint } = fieldWith(drive, planStopYards(catalog, cellOf(drive), STOPS, 1, 'yellow')[0]!);
      expect(renderGridToAscii(blueprint, catalog)).toMatchSnapshot(drive);
    }
  });
});
