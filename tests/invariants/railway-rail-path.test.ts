import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedEntity } from '@fbs/ir';
import {
  RAIL_UNITS_PER_TILE, buildCityBlockCell, buildCityBlockField, buildRailBlocks, findPortStates, findRailPath, getEntityFootprint, getRailEnds,
  networkTrainField, placeStationModules, planStopYards, stationPorts, type RailBlocks, type RailDriveSide, type RailPort, type WiredBlueprint
} from '@fbs/engine';

/**
 * Distances between the stops of a field: one search per stop over the points and joins of its track (2026-12-24) has to give
 * what `findRailPath` gives for every pair. A field of 31 blocks has some 180 stops, and one search per pair took minutes.
 */
const catalog = new VanillaCatalog();
const DRIVES = ['right', 'left'] as const satisfies readonly RailDriveSide[];
const NAMES = ['a', 'b', 'c'] as const;

/** Two yards of three stops, in the blocks of cells (0, 1) and (1, 1) of a field of 3 by 2 cells. */
function fieldOf(drive: RailDriveSide) {
  const cell = buildCityBlockCell(catalog, { drive, pitch: 100, trainTiles: 14 });
  const modules = [0, 1].map((column) => {
    const stops = NAMES.map((name) => ({ station: `${name}${column}`, mode: name === 'b' ? 'load' as const : 'unload' as const, itemId: name === 'c' ? 'petroleum-gas' : 'iron-plate', isFluid: name === 'c' }));
    const yard = planStopYards(catalog, cell, stops, 1, 'yellow')[0]!;
    const entities: PlacedEntity[] = yard.stations.flatMap(({ stop, pole }) => [stop, pole]).map((entity, index) => ({ ...entity, id: index + 1 }));
    const blueprint: WiredBlueprint = {
      id: 'yard', label: 'yard', width: 100, height: 100, inputs: [], outputs: [], entities,
      rails: yard.rails.map((rail, index) => ({ ...rail, id: entities.length + index + 1 }))
    };
    return { module: { blueprint, origin: { tx: 0, ty: 0 }, gridWire: { fromId: 2, cellPoleId: 1 } }, column, row: 1 };
  });
  return placeStationModules(buildCityBlockField(cell, 3, 2), cell, modules, catalog).blueprint;
}

/** Shortest lengths in units from a port, by going over all steps until nothing changes: no search order, no heap. */
function lengthsFrom(blocks: RailBlocks, from: RailPort): number[] {
  const lengths = blocks.next.map(() => Infinity);
  for (const state of findPortStates(blocks, from)) lengths[state] = blocks.lengthUnits[state >> 1]!;
  for (let changed = true; changed;) {
    changed = false;
    blocks.next.forEach((list, state) => list.forEach((following) => {
      const total = lengths[state]! + blocks.lengthUnits[following >> 1]!;
      if (total >= lengths[following]!) return;
      lengths[following] = total;
      changed = true;
    }));
  }
  return lengths;
}

describe('distances between the stops of a field', () => {
  it.each(DRIVES)('are those of findRailPath for every pair of stops, %s-hand', (drive) => {
    const blueprint = fieldOf(drive);
    const blocks = buildRailBlocks(blueprint.rails!, catalog);
    const starts = stationPorts(catalog, blueprint);
    const names = [...starts.keys()];
    expect(names).toHaveLength(6);
    const stopOf = (name: string) => blueprint.entities.find(({ station }) => station === name)!;
    const lengthOf = (name: string) => {
      const stop = stopOf(name);
      const { width, height } = getEntityFootprint(catalog.getEntity(stop.prototypeId), stop.dir);
      return stop.dir === 'E' || stop.dir === 'W' ? width : height;
    };
    /** The other end of the rail beside the stop, where the front of the train leaves it. */
    const endOf = (name: string): RailPort => {
      const { x2, y2, dir16 } = starts.get(name)!;
      const isHere = (end: { x2: number; y2: number }) => end.x2 === x2 && end.y2 === y2;
      const rail = blueprint.rails!.find((item) => catalog.getRailway(item.prototypeId)?.type === 'straight-rail'
        && getRailEnds(item, catalog).some((end) => isHere(end) && end.dir16 === (dir16 + 8) % 16))!;
      const end = getRailEnds(rail, catalog).find((item) => !isHere(item))!;
      return { id: name, role: 'out', x2: end.x2, y2: end.y2, dir16 };
    };
    const field = networkTrainField(catalog, blueprint, new Map(), 16);
    const found = new Set<number>();
    for (const from of names) {
      const lengths = lengthsFrom(blocks, starts.get(from)!);
      for (const to of names) {
        const path = findRailPath(blocks, starts.get(from)!, endOf(to));
        const units = path?.reduce((sum, state) => sum + blocks.lengthUnits[state >> 1]!, 0);
        const reference = Math.min(...findPortStates(blocks, endOf(to)).map((state) => lengths[state]!));
        expect(units ?? Infinity, `${from} -> ${to}`).toBe(reference);
        const tiles = field.distanceTiles(from, to);
        expect(tiles, `${from} -> ${to}`).toBe(units === undefined ? undefined : units / RAIL_UNITS_PER_TILE - (lengthOf(from) + lengthOf(to)) / 2);
        if (tiles !== undefined && from !== to) found.add(tiles);
      }
    }
    // The stops are really apart from each other, and the two directions of a pair differ.
    expect(found.size).toBeGreaterThan(names.length);
  });

  it('are undefined where the track to a stop is cut', () => {
    const blueprint = fieldOf('right');
    const all = networkTrainField(catalog, blueprint, new Map(), 16);
    expect(all.distanceTiles('a0', 'a1')).toBeGreaterThan(0);
    // The rails 5 to 12 tiles from the stop are missing.
    const stop = blueprint.entities.find(({ station }) => station === 'a1')!;
    const left = blueprint.rails!.filter(({ tx, ty }) => Math.abs(tx - stop.tx) + Math.abs(ty - stop.ty) > 12 || Math.abs(tx - stop.tx) + Math.abs(ty - stop.ty) < 5);
    const cut = networkTrainField(catalog, { ...blueprint, rails: left }, new Map(), 16);
    expect(cut.distanceTiles('a0', 'a1')).toBeUndefined();
    expect(cut.distanceTiles('a1', 'a0')).toBeUndefined();
  });
});
