import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { BlueprintWire, PlacedEntity, PlacedRail } from '@fbs/ir';
import { BlueprintCodec, capStopBehavior, placeStation, renderGridToAscii, type WiredBlueprint } from '@fbs/engine';
import { findStationBank, freeLeadArms, limitTourLoad } from '../../packages/engine/src/railway/stationCircuits.js';
import { CircuitRule } from '../../packages/engine/src/validators/circuitRule.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const LOAD = 'Bank load';
const UNLOAD = 'Bank unload';
const GREEN = 2;

/** A loading and an unloading station as they stand on a siding, each on a straight track of its own. */
function banks(rows: ReadonlyArray<readonly [row: number, mode: 'load' | 'unload', itemId: string, station?: string]> = [[0, 'load', 'copper-cable'], [1, 'unload', 'iron-plate']]): WiredBlueprint {
  const entities: PlacedEntity[] = [];
  const wires: BlueprintWire[] = [];
  const rails: PlacedRail[] = [];
  const powerConnections: Array<readonly [number, number]> = [];
  for (const [row, mode, itemId, station = `Bank ${mode}`] of rows) {
    const y = 20 * row + 1;
    const placed = placeStation(catalog, { station, mode, itemId, isFluid: false }, 1, 'yellow', { x: 0, y }, 0, true);
    const { bank, stop, pole } = placed;
    const first = entities.length;
    entities.push(...bank.entities.map((entity, index) => ({ ...entity, id: first + index + 1, tx: entity.tx + placed.tx, ty: entity.ty + placed.ty })));
    const last = entities.length;
    entities.push({ ...stop, id: last + 1, ...(mode === 'load' && { controlBehavior: capStopBehavior() }) }, { ...pole, id: last + 2 });
    wires.push(...(bank.wires ?? []).map(([a, from, b, to]) => [a + first, from, b + first, to] as const));
    powerConnections.push(...(bank.powerConnections ?? []).map(([a, b]) => [a + first, b + first] as const));
    for (let tx = 0; tx < 20; tx += 2) rails.push({ id: 0, prototypeId: 'straight-rail', tx, ty: y - 1, direction: 4 });
  }
  return {
    id: 'banks', label: 'banks', width: 24, height: 40, inputs: [], outputs: [], entities, wires, powerConnections,
    rails: rails.map((rail, index) => ({ ...rail, id: entities.length + index + 1 }))
  };
}
const byId = ({ entities }: WiredBlueprint) => new Map(entities.map((entity) => [entity.id, entity]));
const changed = (before: WiredBlueprint, after: WiredBlueprint) => after.entities.filter((entity, index) => JSON.stringify(entity) !== JSON.stringify(before.entities[index]));

describe('the same load for every trip', () => {
  const before = banks();
  const after = limitTourLoad(catalog, before, LOAD, 'copper-cable', 4999);
  const stop = after.entities.find(({ station }) => station === LOAD)!;

  it('limits the six arms at the wagon and nothing else', () => {
    const arms = findStationBank(catalog, before.entities, LOAD, 'copper-cable', 'load').map(({ wagonArm }) => wagonArm.id);
    expect(new Set(arms).size).toBe(6);
    expect(changed(before, after).map(({ id }) => id).sort((a, b) => a - b)).toEqual([...arms, stop.id].sort((a, b) => a - b));
    for (const id of arms) {
      expect(byId(before).get(id)!.controlBehavior).toBeUndefined();
      expect(byId(after).get(id)!.controlBehavior).toEqual({
        circuit_enabled: true, circuit_condition: { first_signal: { name: 'copper-cable' }, constant: 4999, comparator: '<' }
      });
    }
    // The limit of the block stays as it was.
    expect(stop.controlBehavior).toEqual({ ...capStopBehavior(), read_from_train: true });
    expect([before.entities.length, before.rails]).toEqual([after.entities.length, after.rails]);
  });

  it('joins them to the stop by green wires within reach, the nearest arm first', () => {
    expect(after.wires!.slice(0, before.wires!.length)).toEqual(before.wires);
    const added = after.wires!.slice(before.wires!.length);
    expect(added).toHaveLength(6);
    expect(added[0]![0]).toBe(stop.id);
    added.forEach(([from, a, to, b], index) => {
      expect([a, b]).toEqual([GREEN, GREEN]);
      if (index) expect(from).toBe(added[index - 1]![2]);
      expect(byId(after).get(to)!.tx).toBe(byId(after).get(added[0]![2])!.tx - index);
    });
    expect(new CircuitRule().validate(after, catalog)).toEqual([]);
    expect(renderGridToAscii(after, catalog).split('\n').slice(2, 6)).toEqual([
      '..↑↑↑↑↑↑P....PTT........',
      '.PCCCCCC......TT........',
      '..↑↑↑↑↑↑a...............',
      '..<<<<<<a...............'
    ]);
  });

  it('leaves alone the arms of another stop near by for the same item, as two workshops of one block can have', () => {
    const twins = banks([[0, 'load', 'copper-cable', 'First'], [0.6, 'load', 'copper-cable', 'Second']]);
    const armsOf = (station: string) => findStationBank(catalog, twins.entities, station, 'copper-cable', 'load').map(({ wagonArm }) => wagonArm);
    const [first, second] = [armsOf('First'), armsOf('Second')];
    expect([first.length, second.length, new Set([...first, ...second]).size]).toEqual([6, 6, 12]);
    // Both are within the reach of the search around each stop.
    const stop = twins.entities.find(({ station }) => station === 'First')!;
    expect(Math.max(...second.map(({ tx, ty }) => Math.hypot(tx - stop.tx, ty - stop.ty)))).toBeLessThan(20);
    const limited = limitTourLoad(catalog, twins, 'First', 'copper-cable', 100);
    expect(changed(twins, limited).map(({ id }) => id).sort((a, b) => a - b)).toEqual([...first.map(({ id }) => id), stop.id].sort((a, b) => a - b));
  });

  it('refuses what is not a loading bank of the item', () => {
    expect(() => limitTourLoad(catalog, before, 'Nowhere', 'copper-cable', 10)).toThrow('No stop named Nowhere');
    expect(() => limitTourLoad(catalog, before, LOAD, 'iron-plate', 10)).toThrow('0 columns of chests for iron-plate, expected 6');
    expect(() => limitTourLoad(catalog, before, UNLOAD, 'iron-plate', 10)).toThrow('expected 6');
    for (const load of [0, 2.5, Number.NaN]) expect(() => limitTourLoad(catalog, before, LOAD, 'copper-cable', load)).toThrow('Invalid load');
    // A stop too far from its arms for one wire.
    const far = { ...before, entities: before.entities.map((entity) => entity.station === LOAD ? { ...entity, tx: entity.tx + 4 } : entity) };
    expect(() => limitTourLoad(catalog, far, LOAD, 'copper-cable', 10)).toThrow('at most 9');
  });
});

describe('a full belt out of an unloading station', () => {
  const before = banks();
  const after = freeLeadArms(catalog, before, UNLOAD, 'iron-plate');

  it('frees the two arms beside the belt that leads away, one for each lane, and keeps the wires', () => {
    const freed = changed(before, after);
    expect(freed).toHaveLength(2);
    const [a, b] = freed as [PlacedEntity, PlacedEntity];
    expect([a.ty, Math.abs(a.tx - b.tx)]).toEqual([b.ty, 2]);
    const away = after.entities.find(({ tx, ty }) => tx === (a.tx + b.tx) / 2 && ty === a.ty + 1)!;
    expect([away.prototypeId, away.dir]).toEqual(['transport-belt', 'S']);
    for (const arm of freed) {
      expect(byId(before).get(arm.id)!.controlBehavior).toMatchObject({ circuit_enabled: true });
      expect(arm).not.toHaveProperty('controlBehavior');
    }
    expect(after.wires).toEqual(before.wires);
    expect(new CircuitRule().validate(after, catalog)).toEqual([]);
  });

  it('does not touch a loading bank', () => {
    expect(() => freeLeadArms(catalog, before, LOAD, 'copper-cable')).toThrow('expected 6');
  });

  it('refuses a bank whose belts lead away elsewhere, as in a stop yard', () => {
    const turned = { ...before, entities: before.entities.map((entity) => entity.prototypeId === 'transport-belt' && entity.dir === 'S' ? { ...entity, dir: 'E' as const } : entity) };
    expect(() => freeLeadArms(catalog, turned, UNLOAD, 'iron-plate')).toThrow('0 arms beside a belt that leads away');
  });
});

/**
 * `tour-loading.txt`: these two banks after import into Factorio 2.1.28 (2026-12-24), built there and exported again
 * by `create_blueprint` and `export_stack`. The game reported `read_from_train` for the loading stop only and
 * `circuit_enable_disable = false` for the two freed arms.
 */
describe('the format of the game', () => {
  type Dto = ReturnType<typeof codec.decode>['blueprint'];
  const normal = ({ entities, wires }: Dto) => {
    const [x0, y0] = [Math.min(...entities.map(({ position }) => position.x)), Math.min(...entities.map(({ position }) => position.y))];
    const nameOf = new Map(entities.map(({ entity_number: id, name, position }) => [id, `${name}@${position.x - x0},${position.y - y0}`]));
    return {
      entities: entities.map(({ entity_number: id, name: _name, position: _position, control_behavior: behavior, ...rest }) => {
        // The signal of a stopped train, which the game always writes.
        const { train_stopped_signal: _signal, ...own } = (behavior ?? {}) as Record<string, unknown>;
        return { at: nameOf.get(id)!, ...rest, ...(Object.keys(own).length && { behavior: own }) };
      }).sort((a, b) => (a.at < b.at ? -1 : 1)),
      wires: (wires ?? []).map(([a, from, b, to]) => [`${nameOf.get(a)}:${from}`, `${nameOf.get(b)}:${to}`].sort().join(' - ')).sort()
    };
  };
  const bp = freeLeadArms(catalog, limitTourLoad(catalog, banks(), LOAD, 'copper-cable', 4999), UNLOAD, 'iron-plate');

  it('writes both circuits as Factorio 2.1.28 exports them', () => {
    const exported = codec.decode(readFileSync(new URL('../fixtures/tour-loading.txt', import.meta.url), 'utf8').trim()).blueprint;
    expect(exported.entities).toHaveLength(bp.entities.length + bp.rails!.length);
    expect(normal(codec.decode(codec.encode(bp, catalog)).blueprint)).toEqual(normal(exported));
  });

  it('comes back from the codec as it went in', () => {
    const dto = codec.decode(codec.encode(bp, catalog)).blueprint;
    const again = codec.decode(codec.encode(codec.fromDto({ blueprint: dto }, catalog), catalog)).blueprint;
    expect(normal(again)).toEqual(normal(dto));
  });
});
