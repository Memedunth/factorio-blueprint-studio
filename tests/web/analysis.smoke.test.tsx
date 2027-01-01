// @vitest-environment jsdom
import { encodeBlueprintJson, readSiteBlueprints } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { analysisHref, isAnalysisPath, isAnalysisSearch } from '../../apps/web/src/blueprint/analysisRoute';
import AnalysisPage from '../../apps/web/src/blueprint/AnalysisPage';
import { answerAnalysis } from '../../apps/web/src/blueprint/blueprintReader';
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from '../../apps/web/src/blueprint/blueprintReader';
import { exampleBlueprint } from '../../apps/web/src/blueprint/exampleBlueprint';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { mainPageHref, mapHref } from '../../apps/web/src/map/mapRoute';
import { SiteRoot } from '../../apps/web/src/SiteRoot';

/** The analysis without a separate thread: the calculation itself is real. */
class SameThreadWorker {
  onmessage: ((event: { data: AnalysisWorkerResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  private isStopped = false;
  postMessage(request: AnalysisWorkerRequest): void {
    void answerAnalysis(request).then((data) => !this.isStopped && this.onmessage?.({ data }));
  }
  terminate(): void {
    this.isStopped = true;
  }
}
const createWorker = () => new SameThreadWorker() as unknown as Worker;

const version = 562954250027018;
const entity = (name: string, x: number, y: number, more = {}) => ({ name, position: { x, y }, ...more });
const blueprintOf = (label: string, entities: object[]) => ({ blueprint: { item: 'blueprint', label, version, entities: entities.map((e, i) => ({ entity_number: i + 1, ...e })) } });
const belt = (y: number) => Array.from({ length: 6 }, (_, i) => entity('transport-belt', 0.5 + i, y, { direction: 4 }));
const arm = (y: number) => entity('fast-inserter', 1.5, y, { direction: 0 });
const furnace = blueprintOf('Smelter', [...belt(0.5), arm(1.5), entity('electric-furnace', 1.5, 3.5), arm(5.5), ...belt(6.5)]);
const gears = blueprintOf('Gears', [...belt(0.5), arm(1.5), entity('assembling-machine-2', 1.5, 3.5, { recipe: 'iron-gear-wheel' }), arm(5.5), ...belt(6.5), entity('some-mod-machine', 9.5, 0.5)]);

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
});

const open = (locale = 'en') => render(
  <StrictMode>
    <GameAssetsProvider load={false}>
      <I18nProvider initialLocale={locale}><AnalysisPage createWorker={createWorker} /></I18nProvider>
    </GameAssetsProvider>
  </StrictMode>
);
const paste = (text: string, label = 'Blueprint string') => fireEvent.paste(screen.getByLabelText(label), { clipboardData: { getData: () => text } });
const slow = { timeout: 10_000 };

describe('analysis page', () => {
  it('says what is wrong with a string it cannot read', () => {
    open();
    paste('nonsense');
    expect(screen.getByRole('alert').textContent).toBe('This is not a Factorio blueprint string.');
    paste(encodeBlueprintJson({ upgrade_planner: { item: 'upgrade-planner', version, settings: {} } }));
    expect(screen.getByRole('alert').textContent).toMatch(/^This is an upgrade or deconstruction planner/);
    paste(encodeBlueprintJson({ blueprint: { ...furnace.blueprint, version: 281479278886912 } }));
    expect(screen.getByRole('alert').textContent).toMatch(/before version 2\.0/);
  });

  it('shows what a page of a book makes, what holds it back, its machines and materials', { timeout: 30_000 }, async () => {
    open();
    paste(encodeBlueprintJson({ blueprint_book: { item: 'blueprint-book', label: 'Friend', version, blueprints: [{ index: 0, ...furnace }, { index: 1, ...gears }] } }));
    fireEvent.change(screen.getByLabelText('Blueprint of the book'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyse' }));
    expect(await screen.findByText('Makes Iron gear wheel 1.15 items/s', {}, slow)).toBeTruthy();
    expect(screen.getByText(/^Iron gear wheel: “Iron plate” does not reach the machines fast enough/)).toBeTruthy();
    expect(screen.getByText('Machines that lack something: 1. They are framed in yellow on the drawing.')).toBeTruthy();
    // The building of a mod is counted and named, and does not stop the reading.
    expect(screen.getByText(/^Unknown entities, probably of mods: 1 \(some-mod-machine\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Machines' }));
    expect(screen.getByRole('row', { name: /^Iron gear wheel 1 × Assembling machine 2 77% 1.15 items\/s 1 — short of materials/ })).toBeTruthy();
    expect(screen.getByRole('row', { name: 'Iron plate 0 2.3 −2.3' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Materials' }));
    expect(screen.getByRole('row', { name: 'Transport belt 12' })).toBeTruthy();
    expect(screen.getByText('10 × 7 tiles')).toBeTruthy();
    // A click on a recipe goes back to the drawing.
    fireEvent.click(screen.getByRole('tab', { name: 'Machines' }));
    fireEvent.click(screen.getByRole('button', { name: 'Iron gear wheel' }));
    expect(screen.getByRole('tab', { name: 'Blueprint' }).getAttribute('aria-selected')).toBe('true');
  });

  it('marks its guesses and counts in the answer of the player', { timeout: 30_000 }, async () => {
    open();
    paste(encodeBlueprintJson(furnace));
    expect(await screen.findByText(/^Makes Iron plate/, {}, slow)).toBeTruthy();
    expect(screen.getByText(/^Guessed inputs: 1/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(screen.queryByRole('button', { name: 'Forget my answer' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Item, or the right lane'), { target: { value: 'copper-ore' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/^Makes Copper plate/, {}, slow)).toBeTruthy();
    expect(screen.queryByText(/^Guessed inputs/)).toBeNull();
  });

  it('does not call drills idle when only the ground under them is unknown', { timeout: 30_000 }, async () => {
    open();
    paste(encodeBlueprintJson(blueprintOf('Wells', [entity('pumpjack', 1.5, 1.5)])));
    expect(await screen.findByText('What comes out depends on the field under it', {}, slow)).toBeTruthy();
    expect(screen.queryByText(/framed in yellow/)).toBeNull();
    paste(encodeBlueprintJson(blueprintOf('Mine', [entity('electric-mining-drill', 1.5, 1.5, { direction: 8 }), ...belt(3.5)])));
    expect(await screen.findByText('Makes Iron ore 0.5 items/s', {}, slow)).toBeTruthy();
    expect(screen.getByText(/^Guessed inputs: 1/)).toBeTruthy();
  });

  it('has an example with something to find, in both languages', { timeout: 30_000 }, async () => {
    expect(readSiteBlueprints(exampleBlueprint)).toHaveLength(1);
    open('uk');
    fireEvent.click(screen.getByRole('button', { name: 'Показати приклад' }));
    expect(await screen.findByText('Виробляє: Електронна схема 4 предм./с', {}, slow)).toBeTruthy();
    expect(screen.getByText(/стримує «Мідний дріт»/)).toBeTruthy();
    expect(document.title).toMatch(/^Аналіз креслень Factorio/);
  });
});

describe('address of the analysis page', () => {
  it('opens from the header of any page and leads back to the same factory', async () => {
    expect(isAnalysisPath('/factorio-blueprint-studio/uk/analysis/')).toBe(true);
    expect(isAnalysisSearch('?analysis=')).toBe(true);
    const from = { pathname: '/fbs/map/', search: '?r=abc&map=42&planet=gleba', hash: '#v1' };
    const href = new URL(analysisHref(from), 'https://x.y');
    expect([href.pathname, href.search, href.hash]).toEqual(['/fbs/', '?r=abc&analysis=', '#v1']);
    expect(mainPageHref(href)).toBe('/fbs/?r=abc#v1');
    expect(mapHref({ pathname: '/fbs/analysis/', search: '?analysis=', hash: '' })).toBe('/fbs/?map=');

    window.history.replaceState(null, '', '/?analysis=');
    render(<I18nProvider initialLocale="en"><GameAssetsProvider load={false}><SiteRoot app={<p>Generator page</p>} /></GameAssetsProvider></I18nProvider>);
    expect(await screen.findByRole('heading', { name: 'Analyse a blueprint' }, slow)).toBeTruthy();
    const nav = within(screen.getByRole('navigation', { name: 'Pages' }));
    expect(nav.getByText('Analysis').getAttribute('aria-current')).toBe('page');
    await waitFor(() => expect(nav.getByRole('link', { name: 'Map' }).getAttribute('href')).toBe('/?map='));
  });
});
