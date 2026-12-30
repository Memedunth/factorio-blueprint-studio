import { describe, expect, it } from 'vitest';
import { legendEntries } from '../../apps/web/src/components/DrawingLegend';
import { createTranslator } from '../../apps/web/src/i18n/translate';

describe('official game names', () => {
  it('are the default in both languages, whatever sprites are chosen', () => {
    const uk = createTranslator('uk');
    expect(uk.item('iron-gear-wheel')).toBe('Залізна шестерня');
    expect(uk.item('water')).toBe('Вода');
    expect(uk.entity('assembling-machine-2')).toBe('Складальний автомат 2');
    expect(uk.recipe('basic-oil-processing')).toBe('Базове нафтоперероблення');
    // A recipe without its own name is called like its item; the technology level is the number after the shared name.
    expect(uk.recipe('electronic-circuit')).toBe(uk.item('electronic-circuit'));
    expect(createTranslator('en').technology('automation-2')).toBe('Automation 2');
    // Engine pseudo-recipes explain the machine.
    expect(uk.item('research')).toBe('Дослідження (лабораторії)');
    expect(createTranslator('en').item('rocket-part')).toBe('Rocket part (rocket silo)');
  });
});

describe('drawing legend', () => {
  it('lists only entities present in the blueprint, most numerous first, with a stable order on ties', () => {
    const entities = [
      { id: 1, prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'N' as const },
      { id: 2, prototypeId: 'transport-belt', tx: 0, ty: 1, dir: 'N' as const },
      { id: 3, prototypeId: 'inserter', tx: 1, ty: 0, dir: 'N' as const },
      { id: 4, prototypeId: 'fast-inserter', tx: 2, ty: 0, dir: 'N' as const }
    ];
    expect(legendEntries({ id: 'b', label: 'b', width: 3, height: 2, inputs: [], outputs: [], entities })).toEqual([
      { prototypeId: 'transport-belt', count: 2 },
      { prototypeId: 'fast-inserter', count: 1 },
      { prototypeId: 'inserter', count: 1 }
    ]);
  });
});
