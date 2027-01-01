// @vitest-environment jsdom
import { ENGINE_VERSION } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { baseGameData } from '../../apps/web/src/catalog/gameData';
import { settingsSummary } from '../../apps/web/src/components/settingsSummary';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import type { FactoryOptions } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import type { BlueprintGenerator } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { encodeFactoryHash } from '../../apps/web/src/share/factoryLink';

beforeAll(() => {
  // jsdom neither draws nor tracks sizes: it is enough that the canvas does not crash.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

const timeout = 30_000;
const versions = { engine: ENGINE_VERSION, catalog: catalog.version };

const openSite = (generator: BlueprintGenerator = new InProcessGenerator()) => render(<I18nProvider initialLocale="en">
  <App generator={generator} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} />
</I18nProvider>);
const openLink = (options: Partial<FactoryOptions>) => {
  const intent = buildIntent([newRow('iron-gear-wheel', '2')], { ...defaultOptions, ...options });
  window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions)}`);
  openSite();
};
const blueprint = async () => (await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout }) as HTMLTextAreaElement).value;
const generate = () => screen.getByRole('button', { name: 'Generate' }) as HTMLButtonElement;
const targets = () => within(screen.getByRole('group', { name: 'Targets' }));
const setRate = (value: string) => fireEvent.change(targets().getAllByRole('spinbutton', { name: 'Rate' })[0]!, { target: { value } });
const isNext = () => generate().classList.contains('is-next');
const row = (name: string) => screen.getAllByText(name).map((element) => element.closest('summary')).find(Boolean)!;

describe('settings changed since the drawing', () => {
  it('appears with a new rate and disappears when the rate is back', async () => {
    openSite();
    await blueprint();
    expect(isNext()).toBe(false);
    expect(screen.queryByText('Settings changed')).toBeNull();
    setRate('31');
    expect(screen.getByText('Settings changed')).toBeTruthy();
    expect(screen.getByText('The drawing is still the previous one: Iron plate, 30/s.')).toBeTruthy();
    expect(isNext()).toBe(true);
    setRate('30');
    expect(screen.queryByText('Settings changed')).toBeNull();
    expect(isNext()).toBe(false);
  }, timeout);

  it('is not caused by a link, even by what the form cannot show', async () => {
    const intent = buildIntent([newRow('iron-gear-wheel', '2')], defaultOptions);
    window.history.replaceState(null, '', `/#${encodeFactoryHash({ ...intent, options: { ...intent.options, fuelItemId: 'coal' } }, versions)}`);
    openSite();
    await blueprint();
    expect(screen.queryByText('Settings changed')).toBeNull();
    setRate('3');
    expect(screen.getByText('Settings changed')).toBeTruthy();
  }, timeout);

  it('stays when the old drawing is assembled into one factory', async () => {
    openSite();
    await blueprint();
    fireEvent.click(targets().getByRole('button', { name: 'Add target' }));
    setRate('1');
    fireEvent.click(generate());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Assemble into one factory' })).toBeTruthy(), { timeout });
    setRate('2');
    fireEvent.click(screen.getByRole('button', { name: 'Assemble into one factory' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show separate workshops' })).toBeTruthy(), { timeout });
    expect(isNext()).toBe(true);
    setRate('1');
    expect(isNext()).toBe(false);
  }, timeout);

  it('is shown for the other kinds too', async () => {
    openSite();
    await blueprint();
    fireEvent.click(screen.getByRole('radio', { name: 'Mining' }));
    const rate = await screen.findByRole('spinbutton', { name: /^Rate/ }, { timeout });
    expect(isNext()).toBe(true);
    fireEvent.click(generate());
    await blueprint();
    expect(isNext()).toBe(false);
    const before = (rate as HTMLInputElement).value;
    fireEvent.change(rate, { target: { value: '7' } });
    expect(isNext()).toBe(true);
    fireEvent.change(rate, { target: { value: before } });
    expect(isNext()).toBe(false);
  }, timeout);
});

describe('first visit and the next drawing', () => {
  it('says that the first drawing is an example, but not for a link', async () => {
    openSite();
    await blueprint();
    expect(screen.getByText(/^This is an example/)).toBeTruthy();
    cleanup();
    openLink({});
    await blueprint();
    expect(screen.queryByText(/^This is an example/)).toBeNull();
  }, timeout);

  it('keeps the previous drawing dimmed, without a string to copy, until the new one is ready', async () => {
    const inner = new InProcessGenerator();
    let release = () => {};
    let calls = 0;
    openSite({
      generate: (...request) => ++calls === 1 ? inner.generate(...request)
        : new Promise<void>((resolve) => { release = resolve; }).then(() => inner.generate(...request))
    });
    await blueprint();
    setRate('15');
    fireEvent.click(generate());
    expect(document.querySelector('.canvas-host')!.classList.contains('is-old')).toBe(true);
    expect(screen.queryByRole('textbox', { name: 'Blueprint string' })).toBeNull();
    expect(generate().getAttribute('aria-disabled')).toBe('true');
    release();
    await blueprint();
    expect(document.querySelector('.canvas-host')!.classList.contains('is-old')).toBe(false);
  }, timeout);
});

describe('closed rows of the form', () => {
  it('more settings say what a link has changed', async () => {
    openLink({ modulePreset: 'beaconed-t3' });
    const summary = row('More settings');
    expect(summary.closest('details')!.open).toBe(false);
    const { t } = createTranslator('en');
    expect(summary.querySelector('.value')!.textContent).toContain(t('modules.beaconed-t3'));
    // Simple mode hands the choice back to the program, and the row says so.
    fireEvent.click(screen.getByRole('radio', { name: 'Simple' }));
    expect(summary.querySelector('.value')!.textContent).toBe('automatic');
    fireEvent.click(screen.getByRole('radio', { name: 'Advanced' }));
    expect(summary.querySelector('.value')!.textContent).toContain(t('modules.beaconed-t3'));
    await blueprint();
  }, timeout);

  it('lists every group of choices, and "my own" when nothing differs', () => {
    const i18n = createTranslator('en');
    const say = (options: Partial<FactoryOptions>, others = {}) => settingsSummary({ ...defaultOptions, ...options }, { game: baseGameData }, i18n, others);
    expect(say({})).toBe('my own');
    const other = baseGameData.machineGroups.find(({ role }) => role === 'furnace')!;
    const furnace = other.machines.find((id) => id !== other.defaultId)!;
    expect(say({ machines: { ...defaultOptions.machines, furnace } })).toBe(i18n.entity(furnace));
    // Beacon density changes nothing without beacons.
    expect(say({ beaconDensity: 8 })).toBe('my own');
    expect(say({ modulePreset: 'beaconed-t3', beaconDensity: 8, optimizationProfile: 'ups', snapToGrid: true, disabledRecipes: ['iron-gear-wheel'] },
      { planner: 'highs', suppliedItems: ['wood'] }))
      .toBe([i18n.t('modules.beaconed-t3'), i18n.t('beacon.8'), i18n.t('profile.ups'), i18n.t('options.snap'), i18n.t('recipes.legend'),
        i18n.t('supplied.legendBase'), i18n.t('planner.highs')].join(', '));
  });

  it('research shows how many packs are chosen', async () => {
    openLink({ sciencePacks: ['automation-science-pack', 'logistic-science-pack'] });
    const value = () => row('Research').querySelector('.value')!.textContent;
    expect(value()).toBe('packs: 2');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Everything researched' }));
    expect(value()).toBe('all');
    fireEvent.click(screen.getByRole('button', { name: 'Up to blue' }));
    expect(value()).toBe('packs: 3');
    expect(screen.getByRole('button', { name: 'Up to blue' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Up to green' }).getAttribute('aria-pressed')).toBe('false');
    await blueprint();
  }, timeout);

  it('open by themselves when a field inside stops the generation', async () => {
    openSite();
    await blueprint();
    const field = screen.getByRole('spinbutton', { name: 'Rate (SPM)' });
    const details = field.closest('details')!;
    fireEvent.change(field, { target: { value: '-5' } });
    expect(details.open).toBe(false);
    fireEvent.click(generate());
    expect(details.open).toBe(true);
    expect(generate().disabled).toBe(false);
  }, timeout);
});

describe('targets', () => {
  it('a new target opens its picker, and only two or more can be removed', async () => {
    openSite();
    await blueprint();
    expect(targets().queryByRole('button', { name: /^Remove/ })).toBeNull();
    fireEvent.click(targets().getByRole('button', { name: 'Add target' }));
    const pickers = targets().getAllByRole('combobox', { name: 'Item' });
    expect(document.activeElement).toBe(pickers[1]);
    expect(pickers[1]!.getAttribute('aria-expanded')).toBe('true');
    // A focused field with a closed list opens it on a click as well.
    fireEvent.keyDown(pickers[1]!, { key: 'Escape' });
    expect(pickers[1]!.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(pickers[1]!);
    expect(pickers[1]!.getAttribute('aria-expanded')).toBe('true');
    // A removed button gives focus to its neighbour, the last one to "Add target".
    fireEvent.click(targets().getByRole('button', { name: 'Add target' }));
    fireEvent.click(targets().getAllByRole('button', { name: /^Remove/ })[2]!);
    expect(document.activeElement).toBe(targets().getAllByRole('button', { name: /^Remove/ })[1]);
    fireEvent.click(targets().getAllByRole('button', { name: /^Remove/ })[1]!);
    expect(document.activeElement).toBe(targets().getByRole('button', { name: 'Add target' }));
    expect(targets().getAllByRole('combobox', { name: 'Item' })).toHaveLength(1);
    expect(targets().queryByRole('button', { name: /^Remove/ })).toBeNull();
  }, timeout);

  it('a science pack is counted in SPM', async () => {
    openLink({});
    const unit = () => [...(targets().getAllByRole('combobox', { name: 'Unit' })[0] as HTMLSelectElement).options].map(({ text }) => text);
    expect(unit()).toEqual(['/s', '/min']);
    fireEvent.click(targets().getByRole('button', { name: 'Fill targets' }));
    expect(unit()).toEqual(['/s', 'SPM']);
    await blueprint();
  }, timeout);
});
