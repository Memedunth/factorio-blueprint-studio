// @vitest-environment jsdom
import { artifactScore } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import * as gameData from '../../apps/web/src/catalog/gameData';
import { buildIntent, defaultOptions, initialIntent, newRow } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import type { GenerationSuccess } from '../../apps/web/src/generation/types';
import type { BlueprintImprover, ImproveOptions, ImprovementOutcome } from '../../apps/web/src/improve/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { miningEngine } from '../../apps/web/src/kinds/mining/engine';
import { encodeFactoryHash, encodeKindHash } from '../../apps/web/src/share/factoryLink';
import { linkVersions } from '../../apps/web/src/share/linkVersions';
import { IndexedDbResultStore } from '../../apps/web/src/storage/indexedDbResultStore';
import type { ResultStore } from '../../apps/web/src/storage/resultStore';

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
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

const timeout = 20_000;
const restored = /The changes you had not built yet are back/;
const rate = () => screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
const ready = () => screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
const miningHash = `#${encodeKindHash({ kind: 'mining', schema: miningEngine.schema, record: miningEngine.encode({ ...miningEngine.defaultRequest(catalog), ratePerSecond: 5 }) }, linkVersions)}`;
const copper = buildIntent([newRow('copper-plate', '3')], defaultOptions, 'simple');

/** An improver that ends when the test says so. */
class WaitingImprover implements BlueprintImprover {
  finish: () => void = () => undefined;
  constructor(private readonly better: GenerationSuccess) {}
  improve(_intent: unknown, _baseline: unknown, options: ImproveOptions): Promise<ImprovementOutcome> {
    const best = { result: this.better, score: artifactScore(this.better.artifact), variant: 'd4' };
    return new Promise((resolve) => {
      this.finish = () => {
        options.onImprovement?.(best);
        resolve({ reason: 'exhausted', best, tried: 1, total: 1, seed: options.seed });
      };
    });
  }
}
async function betterPlate(): Promise<GenerationSuccess> {
  const better = await new InProcessGenerator().generate({ ...initialIntent, layoutMode: 'compact-factory' });
  if (better.kind !== 'success') throw new Error(better.kind);
  return better;
}

function open({ type = 'navigate', from = '', improver, store }: {
  type?: 'navigate' | 'reload'; from?: string; improver?: BlueprintImprover; store?: ResultStore;
} = {}) {
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type } as unknown as PerformanceEntry]);
  vi.spyOn(document, 'referrer', 'get').mockReturnValue(from);
  return render(<I18nProvider initialLocale="en">
    <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} {...(improver && { improver })} {...(store && { store })} />
  </I18nProvider>);
}
function leave() {
  fireEvent(window, new Event('pagehide'));
  cleanup();
}

describe('a changed form and the other pages of the site', () => {
  it('comes back from the map and the analysis, but not by a link from another site', async () => {
    const edit = async () => {
      open();
      await ready();
      fireEvent.change(rate(), { target: { value: '12' } });
      leave();
    };
    for (const from of [`${window.location.origin}/?map=123456`, `${window.location.origin}/uk/analysis/`]) {
      await edit();
      open({ from });
      expect(await screen.findByText(restored)).toBeTruthy();
      expect(rate().value).toBe('12');
      cleanup();
    }
    await edit();
    open({ from: 'https://example.com/?map=1' });
    await ready();
    expect(rate().value).toBe('30');
  }, timeout);

  it('opens with the kind the player left, and their next choice wins over the draft', async () => {
    window.history.replaceState(null, '', `/#${encodeFactoryHash(copper, linkVersions)}`);
    open();
    await ready();
    fireEvent.click(radio('Mining'));
    await waitFor(() => expect(rate().value).toBe('15'), { timeout });
    fireEvent.change(rate(), { target: { value: '33' } });
    leave();
    open({ type: 'reload' });
    // At once, not after the blueprint of the address.
    expect(radio('Mining').checked).toBe(true);
    await waitFor(() => expect(rate().value).toBe('33'), { timeout });
    leave();
    open({ type: 'reload' });
    fireEvent.click(radio('Production'));
    await ready();
    expect(radio('Production').checked).toBe(true);
    expect(rate().value).toBe('3');
    expect(screen.queryByText(restored)).toBeNull();
  }, timeout);

  it('survives an improvement that ends while the page is hidden', async () => {
    const improver = new WaitingImprover(await betterPlate());
    const store = new IndexedDbResultStore(new IDBFactory());
    open({ improver, store });
    await ready();
    fireEvent.change(rate(), { target: { value: '7' } });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    improver.finish();
    await waitFor(() => expect(window.location.search).toContain('r='), { timeout });
    cleanup();
    open({ type: 'reload', store });
    expect(await screen.findByText(restored)).toBeTruthy();
    expect(rate().value).toBe('7');
  }, timeout);
});

describe('the address and the blueprint of belts beside another factory kind', () => {
  it('keeps the address of the kind when an improvement of belts ends late', async () => {
    const improver = new WaitingImprover(await betterPlate());
    open({ improver, store: new IndexedDbResultStore(new IDBFactory()) });
    await ready();
    fireEvent.click(radio('Mining'));
    await waitFor(() => expect(rate().value).toBe('15'), { timeout });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await ready();
    const { hash } = window.location;
    expect(hash).toMatch(/^#k=/);
    improver.finish();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([window.location.search, window.location.hash]).toEqual(['', hash]);
    // Back at belts the address is the saved result; the example has no request of its own.
    fireEvent.click(radio('Production'));
    await waitFor(() => expect(window.location.search).toContain('r='));
    expect(window.location.hash).toBe('');
  }, timeout);

  it('names the same saved result again when its request is built again', async () => {
    const improver = new WaitingImprover(await betterPlate());
    open({ improver, store: new IndexedDbResultStore(new IDBFactory()) });
    await ready();
    fireEvent.change(rate(), { target: { value: '20' } });
    const ids: Array<string | null> = [];
    for (let time = 0; time < 2; time++) {
      improver.finish = () => undefined;
      fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
      await waitFor(() => expect(window.location.search).toBe(''), { timeout });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Generate' }).getAttribute('aria-disabled')).toBeNull(), { timeout });
      await waitFor(() => {
        improver.finish();
        expect(window.location.search).toContain('r=');
      }, { timeout });
      ids.push(new URLSearchParams(window.location.search).get('r'));
    }
    expect(ids[0]).toBe(ids[1]);
  }, timeout);

  it('shows a saved result again after a look at another kind', async () => {
    const improver = new WaitingImprover(await betterPlate());
    const store = new IndexedDbResultStore(new IDBFactory());
    open({ improver, store });
    await ready();
    improver.finish();
    await waitFor(() => expect(window.location.search).toContain('r='), { timeout });
    cleanup();
    open({ store });
    await screen.findAllByText(/Saved improved blueprint/, {}, { timeout });
    fireEvent.click(radio('Mining'));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Space Age' })).toBeTruthy(), { timeout });
    fireEvent.click(radio('Space Age'));
    fireEvent.click(radio('Production'));
    // A saved result has its own data set.
    await gameData.loadGameData('space-age');
    expect(radio('Base game').checked).toBe(true);
    expect(screen.getAllByText(/Saved improved blueprint/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/This is an example/)).toBeNull();
    expect(window.location.search).toContain('r=');
  }, timeout);

  it('does not build the example under a form that asks for something else', async () => {
    window.history.replaceState(null, '', `/${miningHash}`);
    open();
    await ready();
    fireEvent.click(radio('Production'));
    await ready();
    expect(screen.getByText(/This is an example/)).toBeTruthy();
    cleanup();
    window.history.replaceState(null, '', '/space-age/');
    // The Space Age page has its form without a blueprint.
    const entry = document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'fbs-entry', content: '{"game":"space-age"}' }));
    open();
    await waitFor(() => expect(radio('Space Age').checked).toBe(true), { timeout });
    fireEvent.click(radio('Mining'));
    fireEvent.click(radio('Production'));
    await waitFor(() => expect(screen.getAllByText('No blueprint yet').length).toBeGreaterThan(0));
    expect(screen.queryByText(/This is an example/)).toBeNull();
    entry.remove();
  }, timeout);
});

describe('a request that is still loading', () => {
  const space = (ratePerMinute: string, game: gameData.GameData) => encodeFactoryHash(
    buildIntent([newRow('iron-plate', ratePerMinute)], defaultOptions, 'simple', { game, surfaceId: 'nauvis' }), linkVersions, 'highs');

  it('does not overwrite a later link or the choice of the base game', async () => {
    const game = await gameData.loadGameData('space-age');
    let arrive: () => void = () => undefined;
    vi.spyOn(gameData, 'loadGameData').mockImplementation(() => new Promise((resolve) => {
      arrive = () => resolve(game);
    }));
    open();
    await ready();
    window.history.replaceState(null, '', `/#${space('7', game)}`);
    fireEvent(window, new HashChangeEvent('hashchange'));
    window.history.replaceState(null, '', `/#${encodeFactoryHash(copper, linkVersions)}`);
    fireEvent(window, new HashChangeEvent('hashchange'));
    arrive();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rate().value).toBe('3');
    expect(radio('Base game').checked).toBe(true);

    window.history.replaceState(null, '', `/#${space('7', game)}`);
    fireEvent(window, new HashChangeEvent('hashchange'));
    await waitFor(() => expect(radio('Space Age').checked).toBe(true));
    fireEvent.click(radio('Base game'));
    arrive();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rate().value).toBe('3');
    expect(radio('Base game').checked).toBe(true);
  }, timeout);

  it('follows the choice in another kind after a reload too', async () => {
    const isSpaceAge = (expected: boolean) => waitFor(() => expect(radio('Space Age').checked).toBe(expected), { timeout });
    open();
    await ready();
    fireEvent.click(radio('Mining'));
    await isSpaceAge(false);
    leave();
    open({ type: 'reload' });
    expect(await screen.findByText(restored)).toBeTruthy();
    fireEvent.click(radio('Power'));
    await isSpaceAge(false);
    fireEvent.click(radio('Space Age'));
    fireEvent.click(radio('Mining'));
    await isSpaceAge(true);
  }, timeout);

  it('carries the choice to an edited form that came back after a reload', async () => {
    open();
    await ready();
    fireEvent.change(rate(), { target: { value: '12' } });
    leave();
    open({ type: 'reload' });
    expect(await screen.findByText(restored)).toBeTruthy();
    fireEvent.click(radio('Mining'));
    await waitFor(() => expect(radio('Base game').checked).toBe(true), { timeout });
    fireEvent.click(radio('Space Age'));
    fireEvent.click(radio('Production'));
    await waitFor(() => expect(radio('Space Age').checked).toBe(true), { timeout });
    expect(rate().value).toBe('12');
  }, timeout);

  it('leaves the form as it is when the data of a set chosen elsewhere does not come', async () => {
    localStorage.setItem('fbs.gameData', 'space-age');
    vi.spyOn(gameData, 'loadGameData').mockRejectedValue(new Error('offline'));
    open();
    await ready();
    expect(radio('Base game').checked).toBe(true);
    expect(screen.queryByText(/Space Age data/)).toBeNull();
  }, timeout);

  it('takes its error away with the choice of the base game', async () => {
    vi.spyOn(gameData, 'loadGameData').mockRejectedValue(new Error('offline'));
    open();
    await ready();
    fireEvent.click(radio('Space Age'));
    expect(await screen.findByText(/Could not load the Space Age data/)).toBeTruthy();
    fireEvent.click(radio('Base game'));
    expect(screen.queryByText(/Could not load the Space Age data/)).toBeNull();
  }, timeout);
});
