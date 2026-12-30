// @vitest-environment jsdom
import { loadSpaceAgeCatalog } from '@fbs/data';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import type { BlueprintAnalyzer } from '../../apps/web/src/analysis/types';
import { loadGameData, surfaceProducible } from '../../apps/web/src/catalog/gameData';
import type { BlueprintGenerator } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';

// Load counter of the Space Age data set: a base game link does not call it.
vi.mock('@fbs/data', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fbs/data')>();
  return { ...actual, loadSpaceAgeCatalog: vi.fn(actual.loadSpaceAgeCatalog) };
});

const timeout = 120_000;
/** Generation is not needed here: the stub never answers, so the test checks only the form. */
const idleGenerator: BlueprintGenerator = { generate: () => new Promise(() => undefined) };
const idleAnalyzer: BlueprintAnalyzer = {
  laneLoads: () => new Promise(() => undefined), areaFloor: () => new Promise(() => undefined)
};

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

function importLink(link: string) {
  render(<I18nProvider initialLocale="en"><App generator={idleGenerator} analyzer={idleAnalyzer} /></I18nProvider>);
  fireEvent.change(screen.getByRole('textbox', { name: 'Paste a FactorioLab link' }), { target: { value: link } });
  fireEvent.click(screen.getByRole('button', { name: 'Import' }));
}

const packChecks = () => within(screen.getByRole('group', { name: 'Science packs' }));

// The tests run in order: before the first Space Age link the data set was not loaded in this file, so the counter is
// accurate.
describe('the FactorioLab field and Space Age', () => {
  it('a base game link never loads the Space Age data', async () => {
    importLink('https://factoriolab.github.io/2.0/list?o=electronic-circuit*60&ibe=fast-transport-belt&v=12');
    expect(await screen.findByText(/Filled 1 targets from FactorioLab \(2\.0\)/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Base game' })).toHaveProperty('checked', true);
    expect(screen.queryByRole('combobox', { name: 'Surface' })).toBeNull();
    expect((screen.getByRole('combobox', { name: 'Belts' }) as HTMLSelectElement).value).toBe('red');
    // The base game science preset is the six vanilla packs without surface marks.
    expect(packChecks().getAllByRole('checkbox')).toHaveLength(6);
    expect(packChecks().queryByText('not made on this surface')).toBeNull();
    expect(loadSpaceAgeCatalog).not.toHaveBeenCalled();
  });

  it('a Space Age link loads its data, opens Space Age on Nauvis with its belt and warns about planets', async () => {
    importLink('https://factoriolab.github.io/spa/list?o=electronic-circuit*60&ibe=turbo-transport-belt&mmr=electromagnetic-plant&loc=nauvis&v=12');
    expect(await screen.findByText(/Filled 1 targets from FactorioLab \(spa\)/, undefined, { timeout })).toBeTruthy();
    expect(loadSpaceAgeCatalog).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('radio', { name: 'Space Age' })).toHaveProperty('checked', true);
    expect((screen.getByRole('combobox', { name: 'Surface' }) as HTMLSelectElement).value).toBe('nauvis');
    expect((screen.getByRole('combobox', { name: 'Belts' }) as HTMLSelectElement).value).toBe('turbo');
    expect(screen.getByText(/^Planets \(this site plans one surface per factory/)).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    expect(screen.getByText(/^Планети \(сайт планує одну поверхню на завод/)).toBeTruthy();
  }, timeout);

  it('offers the Space Age science packs and marks those the surface cannot make', async () => {
    importLink('https://factoriolab.github.io/2x1/list?o=electronic-circuit*60&v=12');
    await screen.findByText(/Filled 1 targets from FactorioLab \(2x1\)/, undefined, { timeout });
    const spaceAge = await loadGameData('space-age');
    expect(packChecks().getAllByRole('checkbox')).toHaveLength(spaceAge.sciencePacks.length);
    const offOn = (surfaceId: string) => {
      const producible = surfaceProducible(spaceAge, surfaceId)!;
      return spaceAge.sciencePacks.filter((id) => !producible.has(id)).length;
    };
    expect(offOn('nauvis')).toBeGreaterThan(0);
    expect(packChecks().getAllByText('not made on this surface')).toHaveLength(offOn('nauvis'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Surface' }), { target: { value: 'vulcanus' } });
    expect(packChecks().getAllByText('not made on this surface')).toHaveLength(offOn('vulcanus'));
    expect(screen.getByText(/the 6 base game packs are selected/)).toBeTruthy();
  }, timeout);
});
