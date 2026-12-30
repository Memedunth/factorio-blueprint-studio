// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { App } from '../../apps/web/src/App';
import type { BlueprintAnalyzer } from '../../apps/web/src/analysis/types';
import type { BlueprintGenerator } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';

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

function renderApp() {
  render(<I18nProvider initialLocale="en"><App generator={idleGenerator} analyzer={idleAnalyzer} /></I18nProvider>);
}

describe('FactorioLab link field', () => {
  it('fills the form from a link, opens the advanced mode and lists what was not carried over', async () => {
    renderApp();
    expect(screen.getByRole('radio', { name: 'Simple' })).toHaveProperty('checked', true);
    const field = screen.getByRole('textbox', { name: 'Paste a FactorioLab link' });
    fireEvent.change(field, {
      target: { value: 'https://factoriolab.github.io/2x1/list?o=electronic-circuit*60&mpr=2&mmr=assembling-machine-3~steel-furnace&ibe=express-transport-belt&mbe=0&b=8*0*beacon&e=2*speed-module-3&mer=productivity-module-3&tre=A&v=12' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));

    expect(await screen.findByText(/Filled 1 targets from FactorioLab \(2x1\)/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Advanced' })).toHaveProperty('checked', true);
    const targets = screen.getByRole('group', { name: 'Targets' });
    expect((within(targets).getByRole('spinbutton', { name: 'Rate' }) as HTMLInputElement).value).toBe('1');
    expect((screen.getByRole('combobox', { name: 'Modules and beacons' }) as HTMLSelectElement).value).toBe('beaconed-t3');
    expect((screen.getByRole('combobox', { name: 'Beacon density' }) as HTMLSelectElement).value).toBe('8');
    expect((screen.getByRole('combobox', { name: 'Belts' }) as HTMLSelectElement).value).toBe('blue');
    expect(screen.getByText('Not carried over from the FactorioLab link:')).toBeTruthy();
    expect(screen.getByText('Researched technologies')).toBeTruthy();
    // The `2x1` data set opens as Space Age on Nauvis, not as the base game with a warning.
    expect(screen.getByRole('radio', { name: 'Space Age' })).toHaveProperty('checked', true);
    expect((screen.getByRole('combobox', { name: 'Surface' }) as HTMLSelectElement).value).toBe('nauvis');
    expect(screen.queryByText(/Data set Space Age/)).toBeNull();
    expect(localStorage.getItem('fbs.mode')).toBeNull();

    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    expect(screen.getByRole('textbox', { name: 'Вставити посилання FactorioLab' })).toBeTruthy();
    expect(screen.getByText('З посилання FactorioLab не перенесено:')).toBeTruthy();
    expect(screen.getByText('Досліджені технології')).toBeTruthy();
  });

  it('is available in the advanced mode and reports a link it cannot read', async () => {
    renderApp();
    fireEvent.click(screen.getByRole('radio', { name: 'Advanced' }));
    const field = screen.getByRole('textbox', { name: 'Paste a FactorioLab link' });
    fireEvent.change(field, { target: { value: 'https://factoriolab.github.io/1.1/list?v=12&o=coal*0.5&odr=0' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText(/FactorioLab data set “1.1” is not supported/)).toBeTruthy());
    const targets = screen.getByRole('group', { name: 'Targets' });
    expect((within(targets).getByRole('spinbutton', { name: 'Rate' }) as HTMLInputElement).value).toBe('30');
  });
});
