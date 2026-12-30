// @vitest-environment jsdom
import type { SpatialBlueprintIR } from '@fbs/ir';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StartSeedNotes } from '../../apps/web/src/components/StartSeedNotes';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';

const drawing = (description: string): SpatialBlueprintIR => ({
  id: 'compact-factory', label: 'factory', width: 9, height: 3, inputs: [], outputs: [], description,
  entities: [
    { id: 1, prototypeId: 'centrifuge', tx: 0, ty: 0, dir: 'N', recipeId: 'uranium-processing' },
    { id: 2, prototypeId: 'centrifuge', tx: 3, ty: 0, dir: 'N', recipeId: 'kovarex-enrichment-process' },
    { id: 3, prototypeId: 'centrifuge', tx: 6, ty: 0, dir: 'N', recipeId: 'nuclear-fuel' }
  ]
});
const loop = 'Seed per centrifuge before start (23 machines): 40 uranium-235, 5 uranium-238 (optional: the input brings it).';
const show = (locale: 'en' | 'uk', ...descriptions: string[]) => {
  localStorage.setItem('fbs.locale', locale);
  render(<I18nProvider><StartSeedNotes layouts={descriptions.map(drawing)} /></I18nProvider>);
};

afterEach(() => { cleanup(); localStorage.clear(); });

describe('Start seed that the player places by hand', () => {
  it('in English: what, into which machine, how much into one and in total', () => {
    show('en', `Catalyst loop.\n${loop}\nBulk inserters require a bonus.`);
    const text = screen.getByRole('region', { name: 'Put in by hand before the start' }).textContent!;
    expect(text).toContain('Centrifuge with the recipe “Kovarex enrichment process”: put 40 × Uranium-235 into each machine by hand');
    expect(text).toContain('Machines: 23, in total 920 × Uranium-235.');
    expect(text).toContain('Optional: 5 × Uranium-238 into each machine, in total 115 × Uranium-238');
  });

  it('in Ukrainian, identical requests of the book blocks are merged', () => {
    show('uk', loop, loop);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('listitem').textContent).toMatch(/Центрифуга.*40 × Уран-235.*Машин: 46, разом 1\s840 × Уран-235/);
  });

  it('fuel and a late seed have their own words', () => {
    show('en', 'Seed per centrifuge of nuclear-fuel once it holds its other ingredients for two crafts (1 machine): 5 coal in the fuel slot.');
    expect(screen.getByRole('listitem').textContent).toMatch(/Nuclear fuel.*5 × Coal \(fuel slot\).*other ingredients for two crafts/);
  });

  it('without a seed line there is no note', () => {
    show('en', 'Bulk inserters require a bonus.');
    expect(screen.queryByRole('region')).toBeNull();
  });
});
