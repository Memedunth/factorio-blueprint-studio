import { describe, expect, it } from 'vitest';
import { renderGridToAscii, type OutsideStop } from '@fbs/engine';
import { buildTerminal } from '../../packages/engine/src/railway/sideYard.js';
import { catalog, expectLook, expectPairs, expectRuns, limitedField } from '../support/denseField';

/**
 * The dense field: rectangular blocks side by side, small workshops two to a block, the second one turned by 180 degrees,
 * and the stops for the outside in terminals to the left of the rows. What a field delivers in the game is the matter of
 * the stand; larger fields are in `railway-field-look.test.ts`, with the timed tests.
 */
const timeout = 90_000;
const ITEM = 'logistic-science-pack';

describe('terminal beside a row of blocks', () => {
  const stops = (count: number, isFluid = false): OutsideStop[] => Array.from({ length: count }, (_, index) => (
    { station: `stop ${index}`, mode: 'load', itemId: isFluid ? 'petroleum-gas' : 'iron-ore', isFluid, fuelItemId: 'coal' }));

  it('gives every stop a track of its own with room for a train at it and one behind', () => {
    const terminal = buildTerminal(catalog, 68, stops(3), new Map(), 'yellow');
    expect(terminal.stops.map(({ station, queue }) => [station, queue.places])).toEqual([['stop 0', 2], ['stop 1', 2], ['stop 2', 2]]);
    const ascii = renderGridToAscii({ id: 'terminal', label: 'Terminal', width: terminal.width, height: 68, inputs: [], outputs: [], entities: [...terminal.entities], rails: [...terminal.rails] }, catalog);
    // Banks and stops of all tracks stand side by side, each with its fuel chest.
    expect(new Set(terminal.stops.map(({ area }) => area[1])).size, ascii).toBe(1);
    expect(terminal.stops.every(({ fuelArea }) => fuelArea)).toBe(true);
    // Three straight tracks side by side, and never more.
    expect(Math.max(...ascii.split('\n').map((line) => line.match(/\|\|/g)?.length ?? 0)), ascii).toBe(3);
  });

  it('is wider by one track for every stop, and by more for a tank', () => {
    const width = (count: number, isFluid = false) => buildTerminal(catalog, 68, stops(count, isFluid), new Map(), 'yellow').width;
    const [one, two, three] = [width(1), width(2), width(3)];
    expect(three - two).toBe(two - one);
    expect(width(2, true)).toBeGreaterThan(two);
  });

  it('refuses a row too low for the trains of its stops', () => {
    expect(() => buildTerminal(catalog, 54, stops(2), new Map([['stop 0', 2]]), 'yellow')).toThrow(/holds 1 trains/);
  });
});

describe('dense field', () => {
  it('of logistic science runs, with its four workshops two to a block', { timeout }, async () => {
    const { dense, network, issues } = await limitedField(ITEM);
    expect(dense).toBe(true);
    expectRuns({ network, issues });
    expectPairs(ITEM, network!);
  });

  it('has no empty block and is no emptier than measured', { timeout }, async () => {
    expectLook(ITEM, (await limitedField(ITEM)).network!);
  });

  it('has the stops for the outside in terminals along the left edge, with fuel at every one', { timeout }, async () => {
    const { blueprint: { entities }, external, modules } = (await limitedField(ITEM)).network!;
    const { origin } = modules[0]!.module;
    const outside = external.filter(({ station, mode }) => mode !== 'fuel' && station.startsWith('External '));
    expect(outside.length).toBeGreaterThan(0);
    const places = outside.map(({ station }) => {
      const stops = entities.filter((entity) => entity.station === station);
      expect(stops, station).toHaveLength(1);
      expect(external.some((other) => other.station === station && other.mode === 'fuel'), station).toBe(true);
      return stops[0]!.tx;
    });
    // Both blocks hold two workshops here, so neither has room for a yard.
    expect(Math.max(...places)).toBeLessThan(origin.tx);
  });
});
