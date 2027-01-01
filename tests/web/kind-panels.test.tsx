// @vitest-environment jsdom
import { encodeBlueprintJson } from '@fbs/engine';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import type { FactoryKindUi, KindResult, KindSuccess } from '../../apps/web/src/kinds/contract';
import { runKind } from '../../apps/web/src/kinds/generation';
import { KindResultPanel, KindWorkbench, splitFacts, useKindView } from '../../apps/web/src/kinds/KindViews';
import { miningEngine } from '../../apps/web/src/kinds/mining/engine';
import type { MiningRequest } from '../../apps/web/src/kinds/mining/engine';
import { miningUi } from '../../apps/web/src/kinds/mining/ui';
import { controlRailRequest, targetsRailRequest } from '../../apps/web/src/kinds/rail/request';
import type { RailRequest } from '../../apps/web/src/kinds/rail/request';
import { railKindUi } from '../../apps/web/src/kinds/rail/ui';
import { robotsKindUi } from '../../apps/web/src/kinds/robots/ui';
import { shipUi } from '../../apps/web/src/kinds/ship/ui';
import type { KindGenerationState } from '../../apps/web/src/kinds/useKindGeneration';
import MapPage from '../../apps/web/src/map/MapPage';
import { mapTileSize } from '../../apps/web/src/map/mapProtocol';
import type { MapWorkerRequest, MapWorkerResponse } from '../../apps/web/src/map/mapProtocol';
import { IndexedDbSiteStore } from '../../apps/web/src/map/siteStore';

const unknownUi = <Request,>(ui: FactoryKindUi<Request>) => ui as unknown as FactoryKindUi<unknown>;
const site = (children: ReactNode) => <GameAssetsProvider load={false}><I18nProvider initialLocale="en">{children}</I18nProvider></GameAssetsProvider>;

let mined: KindSuccess;

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  const result = await runKind('mining', miningEngine.defaultRequest(catalog), catalog);
  if (result.kind !== 'success') throw new Error(JSON.stringify(result));
  mined = result;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

function Result({ result, changed = false, previous = false }: { result: KindResult; changed?: boolean; previous?: boolean }) {
  const view = useKindView(result);
  const state: KindGenerationState = { status: 'done', kind: 'mining', request: undefined, result, elapsedMs: 1200 };
  return (
    <KindResultPanel state={state} view={view} elapsedMs={1200} onCancel={() => undefined} ui={unknownUi(miningUi)} notices={[]} link="https://site/#k=1" changed={changed} goal="Iron ore, 15/s">
      <KindWorkbench result={result} view={view} title="Mining field" analyzer={new InProcessAnalyzer()} previous={previous} />
    </KindResultPanel>
  );
}
const copyButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Copy (blueprint|book)$/ });

describe('kind result', () => {
  it('moves between the tabs and the book pages with the arrow keys', () => {
    render(site(<Result result={{ ...mined, pages: ['Field', 'Train 1', 'Train 2'].map((label) => ({ label, spatial: mined.pages[0]!.spatial })) }} />));
    const tab = (name: string) => screen.getByRole('tab', { name });
    tab('Blueprint').focus();
    fireEvent.keyDown(tab('Blueprint'), { key: 'ArrowRight' });
    expect(tab('Reports').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('Reports'));
    fireEvent.keyDown(tab('Reports'), { key: 'Home' });
    expect(tab('Blueprint').getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(tab('Field'), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tab('Train 2'));
    expect(tab('Train 2').getAttribute('aria-selected')).toBe('true');
    expect(tab('Field').tabIndex).toBe(-1);
    expect(copyButton().textContent).toBe('Copy book');
  });

  it('names the pages of a book of trains in the language of the site, not as the game shows them', () => {
    const { spatial } = mined.pages[0]!;
    const pages = [{ label: 'Field: Sulfur 1/s', spatial }, { label: 'Train 1: Coal', spatial, cargo: 'coal' }, { label: 'Train 2: Iron ore', spatial, cargo: 'iron-ore' }];
    render(<GameAssetsProvider load={false}><I18nProvider initialLocale="uk"><Result result={{ ...mined, pages }} /></I18nProvider></GameAssetsProvider>);
    const tabs = within(screen.getByRole('tablist', { name: 'Сторінки креслення' })).getAllByRole('tab');
    expect(tabs.map(({ textContent }) => textContent)).toEqual(['Поле', 'Потяг 1: Вугілля', 'Потяг 2: Залізна руда']);
    expect(document.querySelector('canvas')!.getAttribute('aria-label')).toMatch(/^Креслення «Поле»/);
    fireEvent.click(tabs[1]!);
    expect(document.querySelector('canvas')!.getAttribute('aria-label')).toMatch(/^Креслення «Потяг 1: Вугілля»/);
  });

  it('gives neither PNG nor reports of the previous drawing while a new one is generated', () => {
    const png = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Export PNG' });
    const { rerender } = render(site(<Result result={mined} />));
    expect(png().disabled).toBe(false);
    rerender(site(<Result result={mined} previous />));
    expect(png().disabled).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Reports' }));
    expect(screen.queryByRole('heading', { name: 'Bill of materials' })).toBeNull();
    expect(screen.getByText('Reports will appear after generation.')).toBeTruthy();
    rerender(site(<Result result={mined} />));
    expect(screen.getByRole('heading', { name: 'Bill of materials' })).toBeTruthy();
  });

  it('offers copying as the next step until the form changes, and keeps it working after that', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => void written.push(text) } });
    const { rerender } = render(site(<Result result={mined} />));
    expect(copyButton().classList.contains('is-next')).toBe(true);
    rerender(site(<Result result={mined} changed />));
    expect(copyButton().classList.contains('is-next')).toBe(false);
    expect(screen.getByText('The drawing is still the previous one: Iron ore, 15/s.')).toBeTruthy();
    await act(async () => { fireEvent.click(copyButton()); });
    expect(written).toEqual([mined.blueprintString]);
  });

  it('opens the string for manual copying when the clipboard refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
    render(site(<Result result={mined} />));
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Blueprint string' });
    expect(field.closest('details')!.open).toBe(false);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(field.closest('details')!.open).toBe(true);
    expect(field.closest<HTMLDetailsElement>('details.sheet')!.open).toBe(true);
    expect(document.activeElement).toBe(field);
  });

  it('gives the reason of a failure and nothing to copy', () => {
    render(site(<Result result={{ kind: 'failure', issues: [{ code: 'MINING_AREA_TOO_SMALL', severity: 'error', message: 'raw' }] }} />));
    expect(screen.getByRole('alert').textContent).toBe('The blueprint could not be built.');
    expect(screen.getByText(/The area is too small for this rate/)).toBeTruthy();
    expect(copyButton().disabled).toBe(true);
    expect(screen.queryByText('Details')).toBeNull();
  });

  it('puts what the player has to do into “How to start” and the numbers into “Details”', () => {
    const i18n = createTranslator('en');
    const labels = (list: ReadonlyArray<{ label: string }>) => list.map(({ label }) => label);
    const rail = splitFacts([
      { key: 'fact.trains', value: 9 }, { key: 'fact.start.wait', value: 5 },
      { key: 'fact.computedWorkshop', value: 2, params: { workshop: 'Workshop W1', item: 'iron-plate', rate: 2 } }
    ], unknownUi(railKindUi), i18n);
    expect(labels(rail.start)).toEqual([expect.stringMatching(/^Start, step 5/)]);
    expect(labels(rail.details)).toEqual(['Trains', 'Workshop: Iron plate, 2/s. Its stops in the game begin with “Workshop W1”']);
    const robots = splitFacts([{ key: 'fact.entities', value: 40 }, { key: 'fact.robots', value: 12 }], unknownUi(robotsKindUi), i18n);
    expect([labels(robots.start), labels(robots.details)]).toEqual([['Robots to put into the roboports: 12'], ['Entities: 40']]);
    const ship = splitFacts([{ key: 'fact.magazines', value: 300 }, { key: 'fact.speed', value: 160 }], unknownUi(shipUi), i18n);
    expect(ship).toEqual({ start: [{ label: 'Magazines in the hub before the first departure', value: '300' }], details: [{ label: 'Cruise speed, km/s', value: '160' }] });
  });
});

describe('closed rows of the kind forms', () => {
  const row = (name: string) => screen.getByText(name, { selector: 'summary *' }).closest('summary')!.querySelector('.value')!.textContent;

  it('say what differs from the defaults', () => {
    function Mining({ start, advanced }: { start: MiningRequest; advanced: boolean }) {
      const [value, setValue] = useState(start);
      return <miningUi.Form value={value} advanced={advanced} onChange={setValue} />;
    }
    const start = miningEngine.defaultRequest(catalog);
    render(site(<Mining start={start} advanced={false} />));
    expect(row('More settings')).toBe('automatic');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Mining productivity level' }), { target: { value: '3' } });
    expect(row('More settings')).toBe('Mining productivity level: 3');
    cleanup();
    render(site(<Mining start={start} advanced />));
    expect(row('More settings')).toBe('my own');
    fireEvent.change(screen.getByRole('combobox', { name: 'Electric pole' }), { target: { value: 'small-electric-pole' } });
    expect(row('More settings')).toBe('Small electric pole');
  });

  it('name the look of the field and workshops by hand, and one note stands under each group of cards', () => {
    function Rail({ start }: { start: RailRequest }) {
      const [value, setValue] = useState(start);
      return <railKindUi.Form value={value} advanced={false} onChange={setValue} />;
    }
    render(site(<Rail start={targetsRailRequest()} />));
    const { en } = railKindUi.messages;
    expect(row('More settings')).toBe('automatic');
    expect(row('Look of the field')).toBe('Compact junction, Dense');
    fireEvent.click(screen.getByRole('radio', { name: en['crossing.boulevard'] }));
    fireEvent.click(screen.getByRole('radio', { name: en['finish.paved'] }));
    expect(row('Look of the field')).toBe('Boulevard, Dense, Lamps and concrete');
    expect(screen.getByText(en['crossing.boulevard.note']!)).toBeTruthy();
    expect(screen.queryByText(en['crossing.compact.note']!)).toBeNull();
    expect(screen.getByRole('radio', { name: en['crossing.compact'] }).closest('label')!.title).toBe(en['crossing.compact.note']);
    cleanup();
    render(site(<Rail start={controlRailRequest()} />));
    expect(row('More settings')).toBe('Workshops by hand');
  });
});

/** A map without ore and water: the base location cannot be seen from it. */
class EmptyMapWorker {
  onmessage: ((event: { data: MapWorkerResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage(request: MapWorkerRequest): void {
    const { generation } = request;
    const answer = (data: MapWorkerResponse) => setTimeout(() => this.onmessage?.({ data }), 0);
    if (request.type === 'open') answer({ type: 'opened', generation, info: { resources: [], presets: ['default'], startingArea: 1, controls: [] } });
    else if (request.job.type === 'patches') answer({ type: 'done', generation, id: request.id, result: { type: 'patches', patches: [] } });
    else if (request.job.type === 'anchor') answer({ type: 'done', generation, id: request.id, result: { type: 'anchor', anchor: undefined } });
    else if (request.job.type === 'tile') answer({ type: 'done', generation, id: request.id, result: {
      type: 'tile', image: { close() {} } as ImageBitmap, ...(request.job.level === 0 && { bits: new Uint8Array(mapTileSize ** 2), wells: [] })
    } });
  }
  terminate(): void {}
}
/** Base analysis that does not answer: it is not needed here. */
const silentReader = () => ({ postMessage() {}, terminate() {}, onmessage: null, onerror: null }) as unknown as Worker;
const furnaces = encodeBlueprintJson({ blueprint: { item: 'blueprint', label: 'Smelter', version: 562954250027018, entities: [
  { entity_number: 1, name: 'stone-furnace', position: { x: 1, y: 1 } }, { entity_number: 2, name: 'stone-furnace', position: { x: 3, y: 1 } }
] } });

describe('map panel', () => {
  let store: IndexedDbSiteStore;
  beforeEach(() => {
    store = new IndexedDbSiteStore(new IDBFactory());
  });
  function open(url: string) {
    window.history.replaceState(null, '', url);
    render(site(<MapPage store={store} createWorker={() => new EmptyMapWorker() as unknown as Worker} createReader={silentReader} />));
  }
  const rowOf = (text: string | RegExp) => screen.getByText(text, { selector: 'summary *' }).closest('details')!;
  const paste = (label: string) => fireEvent.paste(screen.getByLabelText(label), { clipboardData: { getData: () => furnaces } });

  it('asks for a seed on the first visit and closes the row once a map is shown', async () => {
    open('/?map=');
    const seed = await screen.findByLabelText('Seed');
    expect(rowOf(/^Seed \d+$/).open).toBe(true);
    fireEvent.change(seed, { target: { value: '77' } });
    screen.getByRole('button', { name: 'Show the map' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
    await waitFor(() => expect(rowOf('Seed 77').open).toBe(false));
    expect(document.activeElement).toBe(rowOf('Seed 77').querySelector('summary'));
    cleanup();
    open('/?map=78');
    await screen.findByLabelText('Seed');
    expect(rowOf('Seed 78').open).toBe(false);
    expect(rowOf('Seed 78').querySelector('.value')!.textContent).toBe('Nauvis · 2.1');
  });

  it('opens “Position” by itself when the base does not tell its place', { timeout: 20_000 }, async () => {
    open('/?map=77');
    // The patches are counted: the map Workers are already answering.
    await screen.findByText('There is no ore within 500 tiles of the start.');
    paste('Base blueprint');
    expect(await screen.findByText(/^This blueprint does not tell its place/, {}, { timeout: 15_000 })).toBeTruthy();
    const base = within(screen.getByRole('region', { name: 'My base' }));
    expect(base.getByLabelText('Lock the base').closest('details')!.open).toBe(true);
  });

  it('brings the fields of a selected block into sight only where the panel scrolls by itself', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      for (const overflow of ['visible', 'auto']) {
        open('/?map=77');
        await screen.findByLabelText('Block or workshop blueprint');
        document.querySelector<HTMLElement>('.parameters')!.style.overflowY = overflow;
        paste('Block or workshop blueprint');
        await screen.findByRole('toolbar', { name: 'Selected block' });
        expect(scrolled).toHaveBeenCalledTimes(overflow === 'auto' ? 1 : 0);
        cleanup();
        store = new IndexedDbSiteStore(new IDBFactory());
      }
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('shows the buttons of a block on the map only while it is selected, and the arrows of the grid field leave it in place', async () => {
    open('/?map=77');
    await screen.findByLabelText('Block or workshop blueprint');
    expect(rowOf('Add a blueprint').open).toBe(true);
    expect(screen.queryByRole('button', { name: 'Rotate (R)' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Copy for the game' }).disabled).toBe(true);
    screen.getByLabelText('Block or workshop blueprint').focus();
    paste('Block or workshop blueprint');
    const bar = within(await screen.findByRole('toolbar', { name: 'Selected block' }));
    expect(rowOf('Add a blueprint').open).toBe(false);
    expect(document.activeElement).toBe(rowOf('Add a blueprint').querySelector('summary'));
    expect(screen.getByText('New blocks: 1')).toBeTruthy();
    const x = () => screen.getByLabelText<HTMLInputElement>('X of the left edge').value;
    const before = x();
    fireEvent.keyDown(bar.getByRole('combobox', { name: 'Grid' }), { code: 'ArrowRight' });
    expect(x()).toBe(before);
    fireEvent.keyDown(bar.getByRole('button', { name: 'Rotate (R)' }), { code: 'ArrowRight' });
    expect(x()).not.toBe(before);
    fireEvent.click(bar.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('button', { name: 'Rotate (R)' })).toBeNull();
    expect(rowOf('Add a blueprint').open).toBe(true);
  });
});
