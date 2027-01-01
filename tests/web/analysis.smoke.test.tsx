// @vitest-environment jsdom
import { decodeBlueprintJson, encodeBlueprintJson, readSiteBlueprints } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { analysisHref, isAnalysisPath, isAnalysisSearch } from '../../apps/web/src/blueprint/analysisRoute';
import AnalysisPage from '../../apps/web/src/blueprint/AnalysisPage';
import { answerAnalysis } from '../../apps/web/src/blueprint/blueprintReader';
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from '../../apps/web/src/blueprint/blueprintReader';
import { exampleBlueprint } from '../../apps/web/src/blueprint/exampleBlueprint';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { runKind } from '../../apps/web/src/kinds/generation';
import { loadKindModule } from '../../apps/web/src/kinds/useKindModule';
import { mainPageHref, mapHref } from '../../apps/web/src/map/mapRoute';
import { normalizeIntent } from '../../apps/web/src/share/factoryLink';
import { SiteRoot } from '../../apps/web/src/SiteRoot';

/** The analysis without a separate thread: the calculation itself is real. */
class SameThreadWorker {
  onmessage: ((event: { data: AnalysisWorkerResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  private isStopped = false;
  postMessage(request: AnalysisWorkerRequest): void {
    const tell = (data: AnalysisWorkerResponse) => !this.isStopped && this.onmessage?.({ data });
    void answerAnalysis(request, (progress) => tell({ id: request.id, progress })).then(tell);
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
  sessionStorage.clear();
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
    const whole = encodeBlueprintJson(furnace);
    paste(whole.slice(0, whole.length - 20));
    expect(screen.getByRole('alert').textContent).toBe('This blueprint string is damaged or cut off. Copy it again, whole.');
  });

  it('shows what a page of a book makes, what holds it back, its machines and materials', { timeout: 30_000 }, async () => {
    open();
    paste(encodeBlueprintJson({ blueprint_book: { item: 'blueprint-book', label: 'Friend', version, blueprints: [{ index: 0, ...furnace }, { index: 1, ...gears }] } }));
    // The first page opens at once, and the list stays for the others.
    expect(await screen.findByText(/^Makes Iron plate/, {}, slow)).toBeTruthy();
    expect([...(screen.getByLabelText('Blueprint of the book') as HTMLSelectElement).options].map(({ text }) => text)).toEqual(['Smelter', 'Gears']);
    fireEvent.change(screen.getByLabelText('Blueprint of the book'), { target: { value: '1' } });
    expect(await screen.findByText('Makes Iron gear wheel 1.15 items/s', {}, slow)).toBeTruthy();
    expect((screen.getByLabelText('Blueprint of the book') as HTMLSelectElement).value).toBe('1');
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

  it('shows entities of a mod whose names every object knows', { timeout: 30_000 }, async () => {
    open();
    paste(encodeBlueprintJson(blueprintOf('Odd', [...furnace.blueprint.entities, entity('constructor', 9.5, 0.5), entity('__proto__', 11.5, 0.5), entity('assembling-machine-2', 15.5, 3.5, { recipe: 'constructor' })])));
    expect(await screen.findByText(/^Unknown entities, probably of mods: 2 \(constructor, __proto__\)/, {}, slow)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Machines' }));
    expect(screen.getByRole('row', { name: /^Constructor 1 × Assembling machine 2/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Materials' }));
    expect(screen.getByText('17 × 7 tiles')).toBeTruthy();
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

describe('upgrade in place', () => {
  const book = { blueprint_book: { item: 'blueprint-book', label: 'Friend', version, blueprints: [{ index: 0, ...furnace }, { index: 1, ...gears }] } };

  it('shows the rate before and after, what to replace, and copies the whole book with new names only', { timeout: 30_000 }, async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    open();
    paste(encodeBlueprintJson(book));
    fireEvent.change(screen.getByLabelText('Blueprint of the book'), { target: { value: '1' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Calculate the upgrade' }, slow));
    expect(await screen.findByRole('heading', { name: 'Iron gear wheel: 1.15 → 2.5 items/s' }, slow)).toBeTruthy();
    expect(screen.getAllByText(/^Now the limit is the machines that make “Iron gear wheel” \(Assembling machine 3: 1\).* The game has no better part/).length).toBeGreaterThan(0);
    expect(screen.getByRole('row', { name: 'Iron gear wheel 1.15 2.5 +1.35 (+117%)' })).toBeTruthy();
    expect(screen.getByText('1 × Assembling machine 2 → Assembling machine 3')).toBeTruthy();
    expect(screen.getByRole('row', { name: 'Bulk inserter 2' })).toBeTruthy();
    expect(screen.getByText(/^Calculated by the same model as the analysis\. 24 upgrades of generated factories were built in the game/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Copy the whole book' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    const expected = structuredClone(book);
    for (const entity of expected.blueprint_book.blueprints[1]!.blueprint.entities as Array<{ name?: string }>) {
      if (entity.name === 'fast-inserter') entity.name = 'bulk-inserter';
      if (entity.name === 'assembling-machine-2') entity.name = 'assembling-machine-3';
    }
    expect(decodeBlueprintJson(writeText.mock.calls[0]![0] as string)).toEqual(expected);

    // Every tab shows the chosen version.
    fireEvent.click(screen.getByRole('tab', { name: 'Materials' }));
    expect(screen.getByRole('row', { name: 'Bulk inserter 2' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Before'));
    expect(screen.getByRole('row', { name: 'Fast inserter 2' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Blueprint' }));
    fireEvent.click(screen.getByLabelText('After'));
    expect(screen.getByText('Yellow frames: replaced parts (3).')).toBeTruthy();
  });

  it('raises groups by hand within the research level, in Ukrainian', { timeout: 30_000 }, async () => {
    open('uk');
    paste(encodeBlueprintJson(blueprintOf('Gears', gears.blueprint.entities.slice(0, -1))), 'Рядок креслення');
    fireEvent.click(await screen.findByLabelText('Вручну', {}, slow));
    const assemblers = () => screen.getByLabelText(/^Автомати \d/) as HTMLSelectElement;
    expect([...assemblers().options].map(({ text, disabled }) => [text, disabled])).toEqual([['Лишити як є', false], ['Складальний автомат 3', false]]);
    fireEvent.change(assemblers(), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Розрахувати покращення' }));
    expect(await screen.findByRole('heading', { name: 'Залізна шестерня: так і лишається 1,15 предм./с' }, slow)).toBeTruthy();
    expect(screen.getAllByText(/^Тепер стримують маніпулятори, що носять «Залізна пластина»/).length).toBeGreaterThan(0);
    // Without the packs for it the machine cannot be chosen, and nothing is left to calculate.
    fireEvent.click(screen.getByRole('button', { name: 'До синіх' }));
    expect([...assemblers().options].map(({ text, disabled }) => [text, disabled])).toEqual([['Лишити як є', false], ['Складальний автомат 3 (не досліджено)', true]]);
    expect((screen.getByRole('button', { name: 'Розрахувати покращення' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('the blueprint of this tab', () => {
  it('comes back after a reload with its page, the answers and the upgrade, until another string takes its place', { timeout: 30_000 }, async () => {
    const book = { blueprint_book: { item: 'blueprint-book', label: 'Friend', version, blueprints: [{ index: 0, ...gears }, { index: 1, ...furnace }] } };
    open();
    paste(encodeBlueprintJson(book));
    fireEvent.change(screen.getByLabelText('Blueprint of the book'), { target: { value: '1' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }, slow));
    fireEvent.change(screen.getByLabelText('Item, or the right lane'), { target: { value: 'copper-ore' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/^Makes Copper plate/, {}, slow)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('By hand'));
    fireEvent.change(screen.getByLabelText(/^Belts \d/), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Calculate the upgrade' }));
    expect(await screen.findByRole('tab', { name: 'Upgrade' }, slow)).toBeTruthy();
    cleanup();

    open();
    expect((await screen.findByLabelText('Blueprint of the book') as HTMLSelectElement).value).toBe('1');
    expect(await screen.findByRole('tab', { name: 'Upgrade' }, slow)).toBeTruthy();
    expect((screen.getByLabelText(/^Belts \d/) as HTMLSelectElement).value).toBe('2');
    fireEvent.click(screen.getByRole('tab', { name: 'Blueprint' }));
    fireEvent.click(screen.getByLabelText('Before'));
    expect(screen.getByText(/^Makes Copper plate/)).toBeTruthy();

    // A wrong string does not leave the old blueprint under its message as if it were the answer.
    paste('hello world');
    expect(screen.getByRole('alert').textContent).toBe('This is not a Factorio blueprint string.');
    expect(screen.queryByText(/^Makes/)).toBeNull();
    expect(screen.queryByLabelText('Blueprint of the book')).toBeNull();
    cleanup();
    open();
    expect(screen.getByRole('button', { name: 'Show an example' })).toBeTruthy();
  });

  it('comes back when the page is left before the answer, but not when the page broke on it', async () => {
    open();
    paste(encodeBlueprintJson(gears));
    fireEvent(window, new Event('pagehide'));
    cleanup();
    open();
    expect(screen.queryByRole('button', { name: 'Show an example' })).toBeNull();
    // The page goes without a word, as after a crash.
    cleanup();
    open();
    expect(screen.getByRole('button', { name: 'Show an example' })).toBeTruthy();
    paste(encodeBlueprintJson(gears));
    expect(await screen.findByText('Makes Iron gear wheel 1.15 items/s', {}, slow)).toBeTruthy();
    cleanup();
    open();
    expect(screen.queryByRole('button', { name: 'Show an example' })).toBeNull();
  });
});

describe('blueprints of this site that the model follows badly', () => {
  const made = async (id: 'robots' | 'mall') => {
    const { engine } = await loadKindModule(id);
    const result = await runKind(id, engine.defaultRequest(catalog), catalog);
    if (result.kind !== 'success') throw new Error(id);
    return result.blueprintString;
  };

  it('says that robots are beyond the model, and not that nothing comes out', { timeout: 30_000 }, async () => {
    open();
    paste(await made('robots'));
    expect(await screen.findByText('Its rates cannot be worked out here', {}, slow)).toBeTruthy();
    expect(screen.getAllByText(/^Logistic chests: \d+\. Robots are taken to bring any amount at once/)).toHaveLength(2);
    expect(screen.queryByText(/does not leave fast enough|framed in yellow/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Test run' }));
    expect(await screen.findByText(/^No test run for this blueprint: robots carry its items/, {}, slow)).toBeTruthy();
  });

  it('does not call the machines of a mall hungry', { timeout: 30_000 }, async () => {
    open();
    paste(await made('mall'));
    expect(await screen.findByText(/^Makes very roughly/, {}, slow)).toBeTruthy();
    expect(screen.getByText(/^Chests with products: \d+\. All are taken for being emptied at once/)).toBeTruthy();
    expect(screen.queryByText(/framed in yellow/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Test run' }));
    expect(await screen.findByText(/^No test run for this blueprint: its products stay in chests/, {}, slow)).toBeTruthy();
  });

  it('frames no machine of a factory that gives its rate within the error of the model', { timeout: 30_000 }, async () => {
    const built = await runEngine(normalizeIntent(buildIntent([newRow('electronic-circuit', '5')], { ...defaultOptions, layoutMode: 'compact-factory' }, 'advanced')));
    if (built.kind !== 'success') throw new Error(built.kind);
    open();
    paste(built.artifact.blocks[0]!.blueprintString);
    expect(await screen.findByText(/^Makes Electronic circuit (4\.[89]|5)/, {}, slow)).toBeTruthy();
    expect(screen.queryByText(/framed in yellow/)).toBeNull();
  });
});

describe('an upgrade that has little to work with', () => {
  const splitter = { name: 'splitter', position: { x: 1, y: 1.5 }, direction: 0 };

  it('raises a balancer by hand, because its belts do not say what they carry', { timeout: 30_000 }, async () => {
    open();
    paste(encodeBlueprintJson(blueprintOf('Balancer', [splitter])));
    expect(await screen.findByText(/^Nothing known leaves this blueprint/, {}, slow)).toBeTruthy();
    expect(screen.queryByLabelText('The most')).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Belts \d/), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Calculate the upgrade' }));
    expect(await screen.findByRole('row', { name: 'Fast splitter 1' }, slow)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy the upgrade' })).toBeTruthy();
  });

  it('says at once that nothing can be raised', { timeout: 30_000 }, async () => {
    open();
    paste(encodeBlueprintJson(blueprintOf('Lamp', [{ name: 'small-lamp', position: { x: 0.5, y: 0.5 } }])));
    expect(await screen.findByText(/^There is nothing to upgrade here/, {}, slow)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Calculate the upgrade' })).toBeNull();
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
