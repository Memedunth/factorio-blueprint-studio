// @vitest-environment jsdom
import { encodeBlueprintJson } from '@fbs/engine';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { App } from '../../apps/web/src/App';
import AnalysisPage from '../../apps/web/src/blueprint/AnalysisPage';
import { answerAnalysis } from '../../apps/web/src/blueprint/blueprintReader';
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from '../../apps/web/src/blueprint/blueprintReader';
import { loadAnalysis } from '../../apps/web/src/blueprint/lastAnalysis';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import type { FactoryKindId } from '../../apps/web/src/kinds/contract';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { loadKindModule } from '../../apps/web/src/kinds/useKindModule';
import { encodeFactoryHash, encodeKindHash } from '../../apps/web/src/share/factoryLink';
import { linkVersions } from '../../apps/web/src/share/linkVersions';
import { forgetSettings } from '../../apps/web/src/storage/siteSettings';

/** The analysis without a separate thread: the calculation itself is real. */
class SameThreadWorker {
  onmessage: ((event: { data: AnalysisWorkerResponse }) => void) | null = null;
  postMessage(request: AnalysisWorkerRequest): void {
    void answerAnalysis(request).then((data) => this.onmessage?.({ data }));
  }
  terminate(): void {
    this.onmessage = null;
  }
}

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
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

const timeout = 60_000;
const slow = { timeout: 20_000 };
const generator = () => render(<I18nProvider initialLocale="en">
  <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} />
</I18nProvider>);
const analysis = () => render(<GameAssetsProvider load={false}><I18nProvider initialLocale="en">
  <AnalysisPage createWorker={() => new SameThreadWorker() as unknown as Worker} />
</I18nProvider></GameAssetsProvider>);
const ready = () => screen.findByRole('textbox', { name: 'Blueprint string' }, slow);
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
const rate = () => screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
const kindLink = async (kind: FactoryKindId, change: object = {}) => {
  const { engine } = await loadKindModule(kind);
  return `/#${encodeKindHash({ kind, schema: engine.schema, record: engine.encode({ ...engine.defaultRequest(catalog) as object, ...change }) }, linkVersions)}`;
};

describe('the way from a result to the analysis', () => {
  /** jsdom cannot open another address, and says so. */
  const openAnalysis = async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Open in Analysis' })[0]!));
    await waitFor(() => expect(loadAnalysis() ?? screen.queryByRole('alert')).toBeTruthy(), slow);
  };

  it('opens a book at the workshop on screen, under the name it has there', { timeout }, async () => {
    window.history.replaceState(null, '', `/#${encodeFactoryHash({ ...buildIntent([newRow('electronic-circuit', '2')], defaultOptions, 'simple'), layoutMode: 'modular' }, linkVersions)}`);
    generator();
    await ready();
    fireEvent.click(screen.getByTitle('Copper plate'));
    await openAnalysis();
    cleanup();
    analysis();
    expect(await screen.findByRole('heading', { name: 'Copper plate' })).toBeTruthy();
    const page = screen.getByLabelText('Blueprint of the book') as HTMLSelectElement;
    expect(page.selectedOptions[0]!.textContent).toMatch(/copper-plate$/);
    expect(await screen.findByText(/^Makes Copper plate/, {}, slow)).toBeTruthy();
  });

  it('passes the workshop alone when the book is too large for the tab, and says when nothing fits', { timeout }, async () => {
    window.history.replaceState(null, '', `/#${encodeFactoryHash({ ...buildIntent([newRow('electronic-circuit', '2')], defaultOptions, 'simple'), layoutMode: 'modular' }, linkVersions)}`);
    generator();
    const { value: book } = await ready() as HTMLTextAreaElement;
    const setItem = Storage.prototype.setItem;
    let most = book.length;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (value.length > most) throw new DOMException('full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    await openAnalysis();
    expect(loadAnalysis()!.page).toBe(0);
    expect(loadAnalysis()!.text.length).toBeLessThan(book.length);
    most = 100;
    await openAnalysis();
    expect(loadAnalysis()).toBeUndefined();
    expect(screen.getByRole('alert').textContent).toMatch(/^The browser could not pass the blueprint on/);
  });

  it('tells the analysis what ore a mine stands on', { timeout }, async () => {
    window.history.replaceState(null, '', await kindLink('mining', { resourceId: 'copper-ore' }));
    generator();
    await ready();
    fireEvent.click(screen.getByRole('tab', { name: 'Reports' }));
    expect(screen.getByText(/^The Analysis page shows how busy each machine is/)).toBeTruthy();
    await openAnalysis();
    cleanup();
    analysis();
    expect(await screen.findByText('Makes Copper ore 15 items/s', {}, slow)).toBeTruthy();
    expect(screen.queryByText(/^Guessed inputs/)).toBeNull();
  });

  it.each([['steam', 30, 'Gives up to 30.6 MW of electricity'], ['nuclear', 480, 'Gives up to 483.06 MW of electricity']])('says of a %s plant how much electricity it gives', { timeout }, async (plant, powerMW, answer) => {
    window.history.replaceState(null, '', await kindLink('power', { plant, powerMW }));
    generator();
    await ready();
    await openAnalysis();
    cleanup();
    analysis();
    expect(await screen.findByText(answer, {}, slow)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Power plant' })).toBeTruthy();
  });

  it.each(['robots', 'balancer'] as const)('is not offered for %s, of which the analysis has nothing to say', { timeout }, async (kind) => {
    window.history.replaceState(null, '', await kindLink(kind));
    generator();
    await ready();
    expect(screen.queryByRole('button', { name: 'Open in Analysis' })).toBeNull();
  });

  it('shows the icons in a name as words', { timeout }, async () => {
    const belt = { entity_number: 1, name: 'transport-belt', position: { x: 0.5, y: 0.5 } };
    const page = (label: string) => ({ blueprint: { item: 'blueprint', label, version: 562954250027018, entities: [belt] } });
    analysis();
    fireEvent.paste(screen.getByLabelText('Blueprint string'), { clipboardData: { getData: () => encodeBlueprintJson({ blueprint_book: {
      item: 'blueprint-book', label: '[color=red]Main[/color]', version: 562954250027018, blueprints: [{ index: 0, ...page('[item=iron-plate]') }, { index: 1, ...page('[fluid=water,x]<b>') }]
    } }) } });
    expect(await screen.findByRole('heading', { name: 'Main / Iron plate' }, slow)).toBeTruthy();
    expect(screen.getAllByRole('option').map(({ textContent }) => textContent)).toEqual(expect.arrayContaining(['Main / Iron plate', 'Main / [fluid=water,x]<b>']));
    const names: string[] = [];
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:list', revokeObjectURL: () => undefined }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Materials' }));
    const button = screen.getByRole('button', { name: 'Download CSV' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false), slow);
    fireEvent.click(button);
    expect(names).toEqual(['factorio-materials-Main-Iron-plate.csv']);
  });
});

describe('the data set of the game in every kind of factory', () => {
  const isSpaceAge = (expected: boolean) => waitFor(() => expect(radio('Space Age').checked).toBe(expected), slow);

  it('follows the last choice where the player has made none, and the example stays', { timeout }, async () => {
    generator();
    await ready();
    expect(radio('Base game').checked).toBe(true);
    fireEvent.click(radio('Mining'));
    await isSpaceAge(false);
    fireEvent.click(radio('Space Age'));
    fireEvent.click(radio('Production'));
    await isSpaceAge(true);
    expect(screen.getByText('This is an example. Choose your item and press Generate.')).toBeTruthy();
    expect(screen.queryByText('Settings changed')).toBeNull();
    for (const kind of ['Power', 'Robots']) {
      fireEvent.click(radio(kind));
      await isSpaceAge(true);
    }
    fireEvent.click(radio('Base game'));
    fireEvent.click(radio('Production'));
    await isSpaceAge(false);
    // Here the player has chosen.
    fireEvent.click(radio('Mining'));
    await isSpaceAge(true);
  });

  it('is kept for the next visit, until the player starts again', { timeout }, async () => {
    generator();
    await ready();
    fireEvent.click(radio('Space Age'));
    await waitFor(() => expect(screen.getByLabelText('Surface')).toBeTruthy(), slow);
    cleanup();
    sessionStorage.clear();
    generator();
    await ready();
    await isSpaceAge(true);
    expect(screen.getByText('This is an example. Choose your item and press Generate.')).toBeTruthy();
    cleanup();
    forgetSettings();
    generator();
    await ready();
    expect(radio('Base game').checked).toBe(true);
  });

  it('does not change a request of a link or a built one', { timeout }, async () => {
    window.history.replaceState(null, '', await kindLink('mining'));
    generator();
    await ready();
    fireEvent.click(radio('Power'));
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }, slow));
    await ready();
    fireEvent.click(radio('Production'));
    await ready();
    fireEvent.click(radio('Space Age'));
    for (const kind of ['Mining', 'Power']) {
      fireEvent.click(radio(kind));
      await isSpaceAge(false);
    }
    expect(screen.getByText(/^Ready/)).toBeTruthy();
    fireEvent.click(radio('Robots'));
    await isSpaceAge(true);
  });

  it('keeps what the player has filled in', { timeout }, async () => {
    generator();
    await ready();
    fireEvent.change(rate(), { target: { value: '12' } });
    fireEvent.click(radio('Mining'));
    await isSpaceAge(false);
    fireEvent.change(rate(), { target: { value: '7' } });
    fireEvent.click(radio('Power'));
    await isSpaceAge(false);
    fireEvent.click(radio('Space Age'));
    fireEvent.click(radio('Production'));
    await isSpaceAge(true);
    expect(rate().value).toBe('12');
    expect(screen.getByText('Settings changed')).toBeTruthy();
    fireEvent.click(radio('Mining'));
    await isSpaceAge(true);
    expect(rate().value).toBe('7');
  });
});
