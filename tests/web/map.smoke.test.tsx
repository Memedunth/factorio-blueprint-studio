// @vitest-environment jsdom
import { anchorBase, decodeBlueprintJson, encodeBlueprintJson, SITE_TERRAIN } from '@fbs/engine';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { StrictMode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import type { BaseWorkerRequest, BaseWorkerResponse } from '../../apps/web/src/map/baseReader';
import { mapTileSize } from '../../apps/web/src/map/mapProtocol';
import type { MapWorkerRequest, MapWorkerResponse } from '../../apps/web/src/map/mapProtocol';
import MapPage from '../../apps/web/src/map/MapPage';
import { SiteReader } from '../../apps/web/src/map/siteReader';
import { IndexedDbSiteStore } from '../../apps/web/src/map/siteStore';
import { decodeFactoryHash, decodeKindHash } from '../../apps/web/src/share/factoryLink';
import { linkVersions } from '../../apps/web/src/share/linkVersions';

/** Map: ore is a 9 × 9 square from (40, 50), a lake is everything left of x = -100. */
class SmallMapWorker {
  onmessage: ((event: { data: MapWorkerResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage(request: MapWorkerRequest): void {
    const answer = (message: MapWorkerResponse) => setTimeout(() => this.onmessage?.({ data: message }), 0);
    const { generation } = request;
    if (request.type === 'open') {
      answer({ type: 'opened', generation, info: {
        resources: [{ name: 'iron-ore', color: '#68a', wells: false }], presets: ['default', 'rail-world'], startingArea: 1,
        controls: [{ name: 'iron-ore', category: 'resource', richness: true, preset: { frequency: 1, size: 1, richness: 1 } }]
      } });
      return;
    }
    const { id, job } = request;
    if (job.type === 'patches') {
      answer({ type: 'done', generation, id, result: { type: 'patches', patches: [{ resource: 0, x: 44, y: 54, amount: 381_000, wells: 0, starting: true, width: 9, height: 9 }] } });
    } else if (job.type === 'anchor') {
      answer({ type: 'done', generation, id, result: { type: 'anchor', anchor: anchorBase(job.base, job.map) } });
    } else if (job.type === 'shore') {
      answer({ type: 'done', generation, id, result: { type: 'shore', at: { x: -101, y: job.y } } });
    } else if (job.type === 'ores') {
      const ores = Object.fromEntries(job.areas.map(({ id: area, x, y }) => [area, x >= 38 && x < 49 && y >= 48 && y < 59 ? { 'iron-ore': 20 } : {}]));
      answer({ type: 'done', generation, id, result: { type: 'ores', ores } });
    } else {
      const bits = Uint8Array.from({ length: mapTileSize ** 2 }, (_, i) => {
        const [x, y] = [i % mapTileSize + job.cx * mapTileSize, Math.floor(i / mapTileSize) + job.cy * mapTileSize];
        return (x < -100 ? SITE_TERRAIN.wet : 0) | (x >= 40 && x < 49 && y >= 50 && y < 59 ? SITE_TERRAIN.ore : 0);
      });
      answer({ type: 'done', generation, id, result: { type: 'tile', image: { close() {} } as ImageBitmap, ...(job.level === 0 && { bits, wells: [] }) } });
    }
  }
  terminate(): void {}
}
const createWorker = () => new SmallMapWorker() as unknown as Worker;

/** Base analysis without a separate thread: the computation itself is real. */
class SameThreadReader {
  onmessage: ((event: { data: BaseWorkerResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly reader = new SiteReader((data: BaseWorkerResponse) => this.onmessage?.({ data }));
  postMessage(request: BaseWorkerRequest): void {
    void this.reader.read(request);
  }
  terminate(): void {}
}
const createReader = () => new SameThreadReader() as unknown as Worker;

const version = 562954250027018;
const entity = (name: string, x: number, y: number, more = {}) => ({ name, position: { x, y }, ...more });
const blueprint = (label: string, entities: object[]) => encodeBlueprintJson({
  blueprint: { item: 'blueprint', label, version, entities: entities.map((e, i) => ({ entity_number: i + 1, ...e })) }
});
/** Nine 3 × 3 drills exactly on the ore: far from where they were copied. */
const base = blueprint('Start', [0, 1, 2].flatMap((row) => [0, 1, 2].map((col) => entity('electric-mining-drill', 1001.5 + col * 3, -498.5 + row * 3))));
const smelter = blueprint('Smelter', [0, 1, 2].map((i) => entity('stone-furnace', 1 + i * 2, 1)));

let store: IndexedDbSiteStore;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});
beforeEach(() => {
  store = new IndexedDbSiteStore(new IDBFactory());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function open(url: string) {
  window.history.replaceState(null, '', url);
  return render(
    <StrictMode>
      <GameAssetsProvider load={false}>
        <I18nProvider initialLocale="en">
          <MapPage store={store} createWorker={createWorker} createReader={createReader} />
        </I18nProvider>
      </GameAssetsProvider>
    </StrictMode>
  );
}

const paste = (label: string, text: string) => fireEvent.paste(screen.getByLabelText(label), { clipboardData: { getData: () => text } });
const section = (name: string) => within(screen.getByRole('region', { name }));

describe('map page', () => {
  it('shows the map of a seed and moves the address to another one', { timeout: 20_000 }, async () => {
    open('/?map=77&r=abc');
    expect((await screen.findByLabelText('Seed') as HTMLInputElement).value).toBe('77');
    expect(await screen.findByRole('button', { name: '381K' })).toBeTruthy();
    const seed = screen.getByLabelText('Seed');
    fireEvent.change(seed, { target: { value: 'my base' } });
    expect((screen.getByRole('button', { name: 'Show the map' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(seed, { target: { value: '78' } });
    fireEvent.change(screen.getByLabelText('Game version at the start'), { target: { value: '2.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
    await waitFor(() => expect(window.location.search).toBe('?r=abc&map=78&game=2.0'));
  });

  it('finds the place of a pasted base, and keeps it for the next visit', { timeout: 20_000 }, async () => {
    const first = open('/?map=77');
    await screen.findByLabelText('Base blueprint');
    paste('Base blueprint', 'nonsense');
    expect(section('My base').getByRole('alert').textContent).toBe('This is not a Factorio blueprint string.');
    paste('Base blueprint', base);
    expect((await screen.findByText(/9 of 9/)).textContent).toMatch(/^Found the place|^The base is about here/);
    const x = section('My base').getByLabelText('X of the left edge') as HTMLInputElement;
    const y = section('My base').getByLabelText('Y of the top edge') as HTMLInputElement;
    expect([x.value, y.value]).toEqual(['40', '50']);
    fireEvent.change(x, { target: { value: '41' } });
    await waitFor(async () => expect((await store.load({ seed: 77, planet: 'nauvis', game: '2.1' }))?.base?.x).toBe(41), { timeout: 3000 });
    first.unmount();
    open('/?map=');
    expect((await screen.findByLabelText('Seed') as HTMLInputElement).value).toBe('77');
    expect(screen.getByText('Start')).toBeTruthy();
  });

  it('says what comes into the base, asks where it is not sure and remembers the answer', { timeout: 20_000 }, async () => {
    // Furnaces without a recipe: the blueprint does not show what they smelt.
    const furnaces = blueprint('Plates', [
      ...Array.from({ length: 6 }, (_, i) => entity('transport-belt', 0.5 + i, 0.5, { direction: 4 })),
      entity('fast-inserter', 1.5, 1.5, { direction: 0 }), entity('electric-furnace', 1.5, 3.5), entity('fast-inserter', 1.5, 5.5, { direction: 0 }),
      ...Array.from({ length: 6 }, (_, i) => entity('transport-belt', 0.5 + i, 6.5, { direction: 4 }))
    ]);
    open('/?map=77');
    await screen.findByLabelText('Base blueprint');
    paste('Base blueprint', furnaces);
    const own = section('My base');
    expect(await own.findByText(/Unclear inputs: 1/, {}, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(own.getByRole('button', { name: 'Answer' }));
    fireEvent.change(own.getByLabelText('Item, or the right lane'), { target: { value: 'copper-ore' } });
    fireEvent.change(own.getByLabelText('How many items per second arrive'), { target: { value: '0,5' } });
    fireEvent.click(own.getByRole('button', { name: 'Save' }));
    expect(await own.findByText('Copper ore 0.5 items/s')).toBeTruthy();
    expect(own.queryByText(/Unclear inputs/)).toBeNull();
    fireEvent.click(own.getByText('What the base makes and uses'));
    expect(own.getByRole('row', { name: 'Copper plate 0.5 0' })).toBeTruthy();
    fireEvent.click(own.getByRole('button', { name: 'Belt' }));
    expect(within(own.getByRole('status', { name: 'Selected building' })).getAllByText('Copper ore 0.25 items/s')).toHaveLength(2);
    await waitFor(async () => expect(Object.values((await store.load({ seed: 77, planet: 'nauvis', game: '2.1' }))?.base?.answers ?? {}))
      .toEqual([{ items: ['copper-ore'], ratePerSecond: 0.5 }]), { timeout: 3000 });
  });

  it('lists what a new block lacks and links to a generator that makes it', { timeout: 20_000 }, async () => {
    const belt = (y: number) => Array.from({ length: 6 }, (_, i) => entity('transport-belt', 0.5 + i, y, { direction: 4 }));
    // The base smelts plates. The block makes belts from plates and gears: there are plates, there are no gears on the base.
    const plates = blueprint('Plates', [
      ...belt(0.5), entity('fast-inserter', 1.5, 1.5, { direction: 0 }), entity('electric-furnace', 1.5, 3.5, { recipe: 'iron-plate' }),
      entity('fast-inserter', 1.5, 5.5, { direction: 0 }), ...belt(6.5)
    ]);
    const belts = blueprint('Belts', [...belt(0.5), entity('inserter', 1.5, 1.5, { direction: 0 }), entity('assembling-machine-1', 1.5, 3.5, { recipe: 'transport-belt' })]);
    const plan = ['iron-gear-wheel', 'iron-plate'].map((itemId) => ({ x: 0, y: 0, itemId, ratePerSecond: 0.3 }));
    await store.sendBlueprint({ label: 'My belts', text: belts, inputs: [plan] });
    open('/?map=77');
    await screen.findByRole('button', { name: /^My belts/ }, { timeout: 5000 });
    paste('Base blueprint', plates);
    const needs = within(await screen.findByRole('region', { name: 'What is missing' }));
    const row = within((await needs.findByText('Iron gear wheel', {}, { timeout: 5000 })).closest('li')!);
    expect(row.getByText('missing 0.3 items/s')).toBeTruthy();
    expect(row.getByText(/^For: My belts 0.3/)).toBeTruthy();
    fireEvent.click(needs.getByText('Covered by the base: 1'));
    expect(needs.getByText('Iron plate 0.3 items/s')).toBeTruthy();

    const hashOf = (link: HTMLElement) => new URL((link as HTMLAnchorElement).href).hash;
    const link = decodeFactoryHash(hashOf(row.getByRole('link', { name: 'Generate a workshop' })), linkVersions);
    expect(link).toMatchObject({ kind: 'ok', intent: {
      layoutMode: 'compact-factory', targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 0.3 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', suppliedItems: [{ itemId: 'iron-plate' }] }
    } });
    expect(needs.getByText(/The base blueprint has no generators/)).toBeTruthy();
    expect(decodeKindHash(hashOf(needs.getByRole('link', { name: 'Generate a power station for 1 MW' })), linkVersions))
      .toMatchObject({ kind: 'ok', link: { kind: 'power', record: { t: 'steam', w: 1 } } });

    const details = needs.getByText('Materials for the new blocks').closest('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(await needs.findByRole('row', { name: 'Transport belt 6' })).toBeTruthy();
    expect(await needs.findByText(/^Raw materials to build it: .*Iron ore/, {}, { timeout: 5000 })).toBeTruthy();
  });

  it('asks about the inputs of a pasted block and counts it once they are answered', { timeout: 20_000 }, async () => {
    const furnace = blueprint('Smelting', [
      ...Array.from({ length: 6 }, (_, i) => entity('transport-belt', 0.5 + i, 0.5, { direction: 4 })), entity('fast-inserter', 1.5, 1.5, { direction: 0 }), entity('electric-furnace', 1.5, 3.5)
    ]);
    open('/?map=77');
    await screen.findByLabelText('Block or workshop blueprint');
    paste('Block or workshop blueprint', furnace);
    const needs = within(await screen.findByRole('region', { name: 'What is missing' }));
    expect(await needs.findByText(/^“Smelting” has unclear inputs: 1/, {}, { timeout: 5000 })).toBeTruthy();
    const blocks = section('Blocks and workshops');
    fireEvent.click(await blocks.findByRole('button', { name: 'Answer' }));
    fireEvent.change(blocks.getByLabelText('Item, or the right lane'), { target: { value: 'iron-ore' } });
    fireEvent.click(blocks.getByRole('button', { name: 'Save' }));
    // Electric furnace: 0.625 ore per second, that is two drills of 0.5; the page already knows the starting ore patch.
    const row = within((await needs.findByText('Iron ore')).closest('li')!);
    expect(row.getByText('missing 0.63 items/s')).toBeTruthy();
    expect(row.getByText(/^Drills: 2/)).toBeTruthy();
    expect(row.getByRole('button', { name: /patch of 381K/ })).toBeTruthy();
    expect(row.getByRole('link', { name: 'Generate a mine' })).toBeTruthy();
    expect(needs.queryByText(/unclear inputs/)).toBeNull();
  });

  it('places a block from the generator, turns it, warns about water and copies it with its place', { timeout: 20_000 }, async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => void written.push(text) } });
    await store.sendBlueprint({ label: 'My smelter', text: smelter });
    open('/?map=77');
    const block = await screen.findByRole('button', { name: /^My smelter/ }, { timeout: 5000 });
    expect(screen.getAllByRole('button', { name: /^My smelter/ })).toHaveLength(1);
    await waitFor(() => expect(block.textContent).toContain('fits'));
    const blocks = section('Blocks and workshops');
    expect(blocks.getByText('6 × 2 tiles')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Rotate (R)' }));
    expect(blocks.getByText('2 × 6 tiles')).toBeTruthy();

    fireEvent.change(blocks.getByLabelText('X of the left edge'), { target: { value: '-120' } });
    expect(await blocks.findByText('On water, tiles: 12')).toBeTruthy();
    // Copying is possible then too, so the paste hint stays next to the warning.
    expect(screen.getByText(/^Blocks that do not fit: 1/)).toBeTruthy();
    expect(screen.getByText(/^The string holds the new blocks only/)).toBeTruthy();
    fireEvent.change(blocks.getByLabelText('X of the left edge'), { target: { value: '30' } });
    fireEvent.change(blocks.getByLabelText('Y of the top edge'), { target: { value: '-20' } });
    await waitFor(() => expect(blocks.queryByText(/On water/)).toBeNull());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy for the game' }));
    });
    const { blueprint: copied } = decodeBlueprintJson(written[0]!) as { blueprint: {
      'absolute-snapping': boolean; 'snap-to-grid': { x: number }; 'position-relative-to-grid'?: { x: number; y: number }; entities: Array<{ position: { x: number; y: number } }>;
    } };
    expect(copied['absolute-snapping']).toBe(true);
    const grid = copied['snap-to-grid'].x;
    const { x = 0, y = 0 } = copied['position-relative-to-grid'] ?? {};
    const mod = (value: number) => ((value % grid) + grid) % grid;
    expect(copied.entities.map(({ position }) => [mod(position.x + x), mod(position.y + y)])).toEqual([[31, mod(-19)], [31, mod(-17)], [31, mod(-15)]]);
  });

  it('opens a saved seed with the preset chosen in the form', { timeout: 20_000 }, async () => {
    await store.save({ schema: 1, settings: { seed: 5, planet: 'nauvis', game: '2.1', preset: 'default', controls: {} }, pieces: [] });
    open('/?map=77');
    fireEvent.change(await screen.findByLabelText('Seed'), { target: { value: '5' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Rail world' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Map preset'), { target: { value: 'rail-world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
    await waitFor(async () => expect((await store.load({ seed: 5, planet: 'nauvis', game: '2.1' }))?.settings.preset).toBe('rail-world'), { timeout: 3000 });
  });

  it('refuses a space platform', { timeout: 20_000 }, async () => {
    open('/?map=77');
    await screen.findByLabelText('Block or workshop blueprint');
    paste('Block or workshop blueprint', blueprint('Ship', [entity('space-platform-hub', 4, 4)]));
    expect((await section('Blocks and workshops').findByRole('alert')).textContent).toMatch(/space platform/);
  });
});
