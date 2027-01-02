// @vitest-environment jsdom
import { anchorBase, decodeBlueprintJson, encodeBlueprintJson, SITE_TERRAIN } from '@fbs/engine';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { StrictMode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import type { BaseWorkerRequest, BaseWorkerResponse } from '../../apps/web/src/map/baseReader';
import { mapTileSize } from '../../apps/web/src/map/mapProtocol';
import type { MapPatch, MapWorkerRequest, MapWorkerResponse } from '../../apps/web/src/map/mapProtocol';
import MapPage from '../../apps/web/src/map/MapPage';
import { answerFieldBlock } from '../../apps/web/src/map/fieldBlock';
import type { FieldAnswer, FieldRequest } from '../../apps/web/src/map/fieldBuilder';
import { SiteReader } from '../../apps/web/src/map/siteReader';
import { IndexedDbSiteStore } from '../../apps/web/src/map/siteStore';
import type { SavedPiece } from '../../apps/web/src/map/siteStore';
import { decodeFactoryHash, decodeKindHash } from '../../apps/web/src/share/factoryLink';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { linkVersions } from '../../apps/web/src/share/linkVersions';

const ironPatch: MapPatch = { resource: 0, x: 44, y: 54, tile: { x: 40, y: 50 }, amount: 381_000, wells: 0, starting: true, width: 9, height: 9 };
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
      answer({ type: 'done', generation, id, result: { type: 'patches', patches: [ironPatch] } });
    } else if (job.type === 'anchor') {
      answer({ type: 'done', generation, id, result: { type: 'anchor', anchor: anchorBase(job.base, job.map) } });
    } else if (job.type === 'shore') {
      answer({ type: 'done', generation, id, result: { type: 'shore', at: { x: -101, y: job.y } } });
    } else if (job.type === 'field') {
      const isOre = job.x >= 40 && job.x < 49 && job.y >= 50 && job.y < 59;
      answer({ type: 'done', generation, id, result: { type: 'field', patch: isOre ? ironPatch : undefined } });
    } else if (job.type === 'ore') {
      const [side, spare] = [33, 12];
      const ore = Uint32Array.from({ length: side * side }, (_, i) => {
        const [x, y] = [i % side - spare, Math.floor(i / side) - spare];
        return x >= 0 && x < 9 && y >= 0 && y < 9 ? 4700 : 0;
      });
      answer({ type: 'done', generation, id, result: { type: 'ore', field: {
        x: 40 - spare, y: 50 - spare, width: side, height: side, ore, bits: new Uint8Array(side * side), foreign: new Uint8Array(side * side)
      } } });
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

/** The same map, but its ground is ready only when the test says so, and then at once. */
function heldMap() {
  let held: Array<() => void> | undefined = [];
  class HeldMapWorker extends SmallMapWorker {
    override postMessage(request: MapWorkerRequest): void {
      if (request.type === 'open' || request.job.type !== 'tile') return super.postMessage(request);
      const { generation, id, job: { level } } = request;
      const give = () => this.onmessage?.({ data: { type: 'done', generation, id, result: {
        type: 'tile', image: { close() {} } as ImageBitmap, ...(level === 0 && { bits: new Uint8Array(mapTileSize ** 2), wells: [] })
      } } });
      if (held) held.push(give);
      else queueMicrotask(give);
    }
  }
  const release = () => {
    const waiting = held ?? [];
    held = undefined;
    for (const give of waiting) give();
  };
  return { create: () => new HeldMapWorker() as unknown as Worker, release };
}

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

/** The same map with an oil field: two of its three wells are too close for two pumpjacks. */
class OilMapWorker extends SmallMapWorker {
  override postMessage(request: MapWorkerRequest): void {
    const answer = (message: MapWorkerResponse) => setTimeout(() => this.onmessage?.({ data: message }), 0);
    const { generation } = request;
    if (request.type === 'open') {
      answer({ type: 'opened', generation, info: { resources: [{ name: 'crude-oil', color: '#c3c', wells: true }], presets: ['default'], startingArea: 1, controls: [] } });
    } else if (request.job.type === 'patches') {
      const places = [{ x: 10, y: 20, amount: 600_000 }, { x: 12, y: 21, amount: 300_000 }, { x: 25, y: 24, amount: 300_000 }];
      answer({ type: 'done', generation, id: request.id, result: { type: 'patches', patches: [
        { resource: 0, x: 18, y: 22, tile: { x: 10, y: 20 }, amount: 4, wells: 3, places, starting: false, width: 18, height: 8 }
      ] } });
    } else if (request.job.type === 'ground') {
      answer({ type: 'done', generation, id: request.id, result: { type: 'ground', bits: new Uint8Array(request.job.width * request.job.height) } });
    } else if (request.job.type === 'ores') {
      answer({ type: 'done', generation, id: request.id, result: { type: 'ores', ores: Object.fromEntries(request.job.areas.map(({ id }) => [id, { 'crude-oil': 9 }])) } });
    } else super.postMessage(request);
  }
}
/** The Worker of fields without a separate thread. */
class SameThreadBuilder {
  onmessage: ((event: { data: FieldAnswer }) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage(request: FieldRequest & { id: number }): void {
    void loadSpaceAgeCatalog().then((catalog) => this.onmessage?.({ data: answerFieldBlock(request, catalog) }));
  }
  terminate(): void {}
}
const createBuilder = () => new SameThreadBuilder() as unknown as Worker;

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

function open(url: string, createMap = createWorker) {
  window.history.replaceState(null, '', url);
  return render(
    <StrictMode>
      <GameAssetsProvider load={false}>
        <I18nProvider initialLocale="en">
          <MapPage store={store} createWorker={createMap} createReader={createReader} createBuilder={createBuilder} />
        </I18nProvider>
      </GameAssetsProvider>
    </StrictMode>
  );
}

const paste = (label: string, text: string) => fireEvent.paste(screen.getByLabelText(label), { clipboardData: { getData: () => text } });
const section = (name: string) => within(screen.getByRole('region', { name }));

describe('map page', () => {
  it('puts pumpjacks on the wells of a chosen field, and says which well is left and why', { timeout: 20_000 }, async () => {
    open('/?map=77', () => new OilMapWorker() as unknown as Worker);
    fireEvent.click(await screen.findByRole('button', { name: 'wells: 3' }, { timeout: 10_000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Put pumpjacks on the wells: 3' }));
    const blocks = section('Blocks and workshops');
    expect(await blocks.findByText(/^Pumpjacks stand on 2 of 3 wells/, {}, { timeout: 10_000 })).toBeTruthy();
    expect(blocks.getByText(/Crude oil 30 /)).toBeTruthy();
    expect(blocks.getByText('12, 21 (100 %): too close to a richer well for two pumpjacks')).toBeTruthy();
    const x = () => blocks.getByLabelText('X of the left edge') as HTMLInputElement;
    // The left pumpjack is the left edge: its centre is on the well.
    expect(x().value).toBe('9');
    fireEvent.change(x(), { target: { value: '30' } });
    expect(blocks.getByText(/^The block is not in its place/)).toBeTruthy();
    fireEvent.click(blocks.getByRole('button', { name: 'Back to the wells' }));
    expect([x().value, blocks.queryByText(/^The block is not in its place/)]).toEqual(['9', null]);
    // The same field again shows its block.
    fireEvent.click(screen.getByRole('button', { name: 'wells: 3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Put pumpjacks on the wells: 3' }));
    expect(blocks.getAllByRole('button', { pressed: true })).toHaveLength(1);
    await waitFor(async () => expect((await store.load({ seed: 77, planet: 'nauvis', game: '2.1' }))?.pieces.map(({ wells }) => [wells?.used, wells?.mining])).toEqual([[2, { wellYield: 1.5 }]]), { timeout: 3000 });
    for (let steps = 0; steps < 3; steps++) fireEvent.click(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' }));
    expect(screen.getByText('New blocks: 0')).toBeTruthy();
  });

  it('offers the real wells to a block that lacks oil', { timeout: 20_000 }, async () => {
    open('/?map=77', () => new OilMapWorker() as unknown as Worker);
    await screen.findByLabelText('Block or workshop blueprint', {}, { timeout: 10_000 });
    paste('Block or workshop blueprint', blueprint('Refinery', [
      entity('oil-refinery', 2.5, 2.5, { recipe: 'basic-oil-processing' }), ...[1.5, 3.5].map((x) => entity('pipe', x, 5.5))
    ]));
    await screen.findByRole('region', { name: 'What is missing' }, { timeout: 10_000 });
    const needs = section('What is missing');
    fireEvent.click(await needs.findByRole('button', { name: 'Put pumpjacks on this field' }, { timeout: 10_000 }));
    expect(await section('Blocks and workshops').findByText(/^Pumpjacks stand on 2 of 3 wells/, {}, { timeout: 10_000 })).toBeTruthy();
    await waitFor(() => expect(needs.queryByText('Crude oil')).toBeNull(), { timeout: 5000 });
  });

  it('puts drills on a chosen ore patch, says how long the ore lasts, and builds again with other settings', { timeout: 20_000 }, async () => {
    open('/?map=77');
    fireEvent.click(await screen.findByRole('button', { name: '381K' }, { timeout: 10_000 }));
    const blocks = section('Blocks and workshops');
    expect(blocks.getByText('381K, 9 × 9 tiles')).toBeTruthy();
    // Nauvis without buildings of Space Age: the drill of the base game.
    expect((blocks.getByLabelText('Drill') as HTMLSelectElement).value).toBe('electric-mining-drill');
    fireEvent.click(blocks.getByRole('button', { name: 'Put drills on the ore' }));
    // Three rows of two drills reach all 81 tiles: 6 × 0.5 ore/s, 380 700 ore in 35 hours.
    expect(await blocks.findByText('Drills: 6, belts: 1. Together they give Iron ore 3 items/s.', {}, { timeout: 10_000 })).toBeTruthy();
    expect(blocks.getByText(/^The drills reach 381K of 381K ore. At full speed it lasts about 35.3 h/)).toBeTruthy();
    const x = () => blocks.getByLabelText('X of the left edge') as HTMLInputElement;
    const home = x().value;
    fireEvent.change(x(), { target: { value: '80' } });
    expect(blocks.getByText(/^The block is not in its place/)).toBeTruthy();
    fireEvent.click(blocks.getByRole('button', { name: 'Back to the ore' }));
    expect([x().value, blocks.queryByText(/^The block is not in its place/)]).toEqual([home, null]);

    fireEvent.change(blocks.getByLabelText('Mining productivity level'), { target: { value: '2' } });
    fireEvent.change(blocks.getByLabelText('Drill'), { target: { value: 'big-mining-drill' } });
    fireEvent.click(blocks.getByRole('button', { name: 'Build again' }));
    expect(await blocks.findByText(/^Drills: \d+, belts: 1. Together they give Iron ore (?!3 )/, {}, { timeout: 10_000 })).toBeTruthy();
    expect(screen.getByText('New blocks: 1')).toBeTruthy();
    await waitFor(async () => expect((await store.load({ seed: 77, planet: 'nauvis', game: '2.1' }))?.pieces.map(({ ore }) => [ore?.options.drillId, ore?.options.productivityLevel]))
      .toEqual([['big-mining-drill', 2]]), { timeout: 3000 });
    // Building again is one step back; then the move, its return and the block itself.
    fireEvent.click(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' }));
    fireEvent.click(screen.getByRole('button', { name: /^Iron ore × 6/ }));
    expect(blocks.getByText(/^Drills: 6, belts: 1/)).toBeTruthy();
    for (let steps = 0; steps < 3; steps++) fireEvent.click(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' }));
    expect(screen.getByText('New blocks: 0')).toBeTruthy();
  });

  it('brings back no block that was removed while it was being built again', { timeout: 20_000 }, async () => {
    open('/?map=77');
    fireEvent.click(await screen.findByRole('button', { name: '381K' }, { timeout: 10_000 }));
    const blocks = section('Blocks and workshops');
    fireEvent.click(blocks.getByRole('button', { name: 'Put drills on the ore' }));
    await blocks.findByText(/^Drills: 6, belts: 1/, {}, { timeout: 10_000 });
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    expect(await screen.findByText('New blocks: 2', {}, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(blocks.getAllByRole('button', { name: /^Iron ore × 6/ })[0]!);
    fireEvent.click(blocks.getByRole('button', { name: 'Build again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    // Long enough for the answer: a build of this patch takes a tenth of it.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(screen.getByText('New blocks: 1')).toBeTruthy();
  });

  it('warns when other ore settings have moved the deposit', { timeout: 20_000 }, async () => {
    open('/?map=77');
    fireEvent.click(await screen.findByRole('button', { name: '381K' }, { timeout: 10_000 }));
    const blocks = section('Blocks and workshops');
    fireEvent.click(blocks.getByRole('button', { name: 'Put drills on the ore' }));
    await blocks.findByText(/^Drills: 6, belts: 1/, {}, { timeout: 10_000 });
    expect(blocks.queryByText(/^The map settings have changed/)).toBeNull();
    for (const [percent, isOutdated] of [['2', true], ['1', false]] as const) {
      fireEvent.change(screen.getByLabelText('Iron ore: Size'), { target: { value: percent } });
      fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
      fireEvent.click(screen.getByRole('button', { name: /^Iron ore × 6/ }));
      expect(blocks.queryByText(/^The map settings have changed/) !== null, percent).toBe(isOutdated);
      await screen.findByLabelText('Iron ore: Size', {}, { timeout: 5000 });
    }
  });

  it('refuses a patch whose ore the base already digs, and points to a field on ideal ore', { timeout: 20_000 }, async () => {
    open('/?map=77');
    const patch = await screen.findByRole('button', { name: '381K' }, { timeout: 10_000 });
    paste('Base blueprint', base);
    await screen.findByText(/9 of 9/, {}, { timeout: 10_000 });
    fireEvent.click(patch);
    fireEvent.click(section('Blocks and workshops').getByRole('button', { name: 'Put drills on the ore' }));
    const refusal = within((await screen.findByText(/^No row of drills fits on this patch/, {}, { timeout: 10_000 })));
    expect(screen.getByText('New blocks: 0')).toBeTruthy();
    const link = new URL((refusal.getByRole('link', { name: 'Generate a field for ideal ore' }) as HTMLAnchorElement).href);
    expect(decodeKindHash(link.hash, linkVersions)).toMatchObject({ kind: 'ok', link: { kind: 'mining', record: { r: 'iron-ore', b: 'yellow', q: 15 } } });
  });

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
    expect((await screen.findByText(/9 of 9/, {}, { timeout: 5000 })).textContent).toMatch(/^Found the place|^The base is about here/);
    const x = section('My base').getByLabelText('X of the left edge') as HTMLInputElement;
    const y = section('My base').getByLabelText('Y of the top edge') as HTMLInputElement;
    expect([x.value, y.value]).toEqual(['40', '50']);
    // A number is typed freely: the base moves only to a whole one.
    for (const [typed, place] of [['', '40, 50'], ['-120', '-120, 50'], ['', '-120, 50']] as const) {
      fireEvent.change(x, { target: { value: typed } });
      expect([x.value, section('My base').queryByText(place) !== null]).toEqual([typed, true]);
    }
    fireEvent.blur(x);
    expect(x.value).toBe('-120');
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

    // A changed answer starts from the given rate, even when the furnace draws less.
    const openForm = () => {
      fireEvent.click(own.getByRole('button', { name: 'Change' }));
      return own.getByLabelText('How many items per second arrive') as HTMLInputElement;
    };
    const rate = openForm();
    expect(rate.value).toBe('0.5');
    for (const unreadable of ['abc', '5/s', '0']) {
      fireEvent.change(rate, { target: { value: unreadable } });
      fireEvent.click(own.getByRole('button', { name: 'Save' }));
      expect([rate.isConnected, rate.validationMessage]).toEqual([true, 'Enter a rate greater than zero.']);
    }
    fireEvent.change(rate, { target: { value: '5' } });
    expect(rate.validationMessage).toBe('');
    fireEvent.click(own.getByRole('button', { name: 'Save' }));
    expect(await own.findByText(/^Copper ore 0\.63 /)).toBeTruthy();
    expect(openForm().value).toBe('5');
    fireEvent.click(own.getByRole('button', { name: 'Save' }));
    const answers = async () => Object.values((await store.load({ seed: 77, planet: 'nauvis', game: '2.1' }))?.base?.answers ?? {});
    await waitFor(async () => expect(await answers()).toEqual([{ items: ['copper-ore'], ratePerSecond: 5 }]), { timeout: 3000 });
    // An empty one takes the limit away.
    fireEvent.change(openForm(), { target: { value: '' } });
    fireEvent.click(own.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect(await answers()).toEqual([{ items: ['copper-ore'] }]), { timeout: 3000 });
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
    expect(decodeKindHash(hashOf(needs.getByRole('link', { name: 'Generate a power plant for 1 MW' })), linkVersions))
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
    fireEvent.click(row.getByRole('button', { name: 'Put drills on this patch' }));
    expect(await blocks.findByText(/^Drills: 6, belts: 1/, {}, { timeout: 10_000 })).toBeTruthy();
    // So little needs one belt, not the whole patch.
    expect((blocks.getByLabelText('Belts, at most') as HTMLSelectElement).value).toBe('1');
    await waitFor(() => expect(needs.queryByText('Iron ore')).toBeNull(), { timeout: 5000 });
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

  it('keeps a seed typed the moment the form appears', { timeout: 20_000 }, async () => {
    const appeared = new Promise<HTMLElement>((resolve) => {
      const observer = new MutationObserver(() => {
        const field = screen.queryByLabelText('Seed');
        if (!field) return;
        observer.disconnect();
        resolve(field);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    open('/?map=77');
    // Before React has run the effects of the first picture, which `findBy` would wait for.
    fireEvent.change(await appeared, { target: { value: '5' } });
    await screen.findByRole('option', { name: 'Rail world' });
    expect((screen.getByLabelText('Seed') as HTMLInputElement).value).toBe('5');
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

  it('takes the block along to the seed a new player names, and leaves no copy behind', { timeout: 20_000 }, async () => {
    await store.sendBlueprint({ label: 'My smelter', text: smelter });
    open('/?map=');
    await screen.findByRole('button', { name: /^My smelter/ }, { timeout: 5000 });
    expect((screen.getByLabelText('Seed') as HTMLInputElement).value).toBe('123456');
    await waitFor(async () => expect(await store.list()).toHaveLength(1), { timeout: 3000 });
    cleanup();
    // The address names the sample map now, but the player still has not.
    open('/?map=123456');
    await screen.findByRole('button', { name: /^My smelter/ }, { timeout: 5000 });
    fireEvent.change(screen.getByLabelText('Seed'), { target: { value: '777' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
    await waitFor(async () => expect(await store.list()).toEqual([{ seed: 777, planet: 'nauvis', game: '2.1' }]), { timeout: 3000 });
    expect(screen.getByRole('button', { name: /^My smelter/ })).toBeTruthy();
    // From now on another seed is another map.
    fireEvent.change(screen.getByLabelText('Seed'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^My smelter/ })).toBeNull());
  });

  it('keeps a block that the player removed from the sample map away, and leaves its fields on their wells', { timeout: 20_000 }, async () => {
    const settings = { seed: 123456, planet: 'nauvis', game: '2.1', preset: 'default', controls: {} } as const;
    const { blueprint: furnaces } = decodeBlueprintJson(smelter) as { blueprint: SavedPiece['blueprint'] };
    const piece = { id: '1', label: 'My smelter', blueprint: furnaces, turns: 0, x: 0, y: 0 };
    const field = { ...piece, id: '2', label: 'My wells', x: 50, wells: { settings, field: { x: 50, y: 0 }, home: { x: 50, y: 0 }, used: 0, ratePerSecond: 0, mining: { wellYield: 1 }, left: [] } } as unknown as SavedPiece;
    await store.save({ schema: 1, settings, isSample: true, pieces: [piece] });
    open('/?map=');
    fireEvent.click(await screen.findByRole('button', { name: /^My smelter/ }, { timeout: 5000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(async () => expect((await store.load(settings))?.pieces).toEqual([]), { timeout: 3000 });
    cleanup();

    await store.save({ schema: 1, settings, isSample: true, pieces: [piece, field] });
    open('/?map=');
    await screen.findByRole('button', { name: /^My wells/ }, { timeout: 5000 });
    fireEvent.change(screen.getByLabelText('Seed'), { target: { value: '777' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
    await waitFor(async () => expect((await store.load({ ...settings, seed: 777 }))?.pieces).toMatchObject([{ label: 'My smelter' }]), { timeout: 3000 });
    expect((await store.load(settings))?.pieces).toMatchObject([{ label: 'My wells' }]);
  });

  it('keeps the last move on a map when another one is opened at once', { timeout: 20_000 }, async () => {
    const settings = { seed: 77, planet: 'nauvis', game: '2.1', preset: 'default', controls: {} } as const;
    const { blueprint: furnaces } = decodeBlueprintJson(smelter) as { blueprint: SavedPiece['blueprint'] };
    await store.save({ schema: 1, settings, pieces: [{ id: '1', label: 'My smelter', blueprint: furnaces, turns: 0, x: 0, y: 0 }] });
    open('/?map=77');
    fireEvent.click(await screen.findByRole('button', { name: /^My smelter/ }, { timeout: 5000 }));
    fireEvent.change(screen.getByLabelText('X of the left edge'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Seed'), { target: { value: '78' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^My smelter/ })).toBeNull());
    expect((await store.load(settings))?.pieces).toMatchObject([{ x: 30 }]);
  });

  describe('when the page is left at once', () => {
    const leave = () => {
      fireEvent(window, new Event('pagehide'));
      cleanup();
    };
    const kept = async () => (await store.load({ seed: 77, planet: 'nauvis', game: '2.1' }))?.pieces ?? [];
    const onMap = () => screen.findByRole('button', { name: /^My smelter/ }, { timeout: 5000 });
    beforeEach(() => store.sendBlueprint({ label: 'My smelter', text: smelter }));

    it('loses neither a passed block nor the last move', { timeout: 20_000 }, async () => {
      open('/?map=77', heldMap().create);
      await screen.findByText('Looking for a free place for “My smelter”…', {}, { timeout: 5000 });
      leave();
      expect(await store.passedBlueprint()).toBeDefined();
      open('/?map=77');
      await onMap();
      fireEvent.change(section('Blocks and workshops').getByLabelText('X of the left edge'), { target: { value: '30' } });
      leave();
      await waitFor(async () => expect(await kept()).toMatchObject([{ label: 'My smelter', x: 30 }]));
      expect(await store.passedBlueprint()).toBeUndefined();
    });

    it('does not lose a block whose place was found in this very moment', { timeout: 20_000 }, async () => {
      const map = heldMap();
      open('/?map=77', map.create);
      await screen.findByText('Looking for a free place for “My smelter”…', {}, { timeout: 5000 });
      map.release();
      // The place is found before the page has drawn the block.
      for (let i = 0; i < 200; i++) await Promise.resolve();
      leave();
      // Longer than the page waits before it saves a change: nothing of the page that was left may come later.
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect([...await kept(), await store.passedBlueprint()].filter(Boolean)).toHaveLength(1);
      open('/?map=77');
      await onMap();
      await waitFor(async () => expect(await kept()).toHaveLength(1), { timeout: 3000 });
      expect(await store.passedBlueprint()).toBeUndefined();
    });
  });

  it('does not search for the place of a base without drills and pumps', { timeout: 20_000 }, async () => {
    open('/?map=77');
    await screen.findByLabelText('Base blueprint');
    paste('Base blueprint', smelter);
    expect(await screen.findByText(/^This blueprint does not tell its place/)).toBeTruthy();
    expect(screen.queryByText(/^Looking for the place of the base/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    paste('Block or workshop blueprint', smelter);
    // Nobody can cover anything without a base.
    expect(await screen.findByText('The blocks need nothing ready-made.', {}, { timeout: 5000 })).toBeTruthy();
  });

  it('refuses a space platform', { timeout: 20_000 }, async () => {
    open('/?map=77');
    await screen.findByLabelText('Block or workshop blueprint');
    paste('Block or workshop blueprint', blueprint('Ship', [entity('space-platform-hub', 4, 4)]));
    expect((await section('Blocks and workshops').findByRole('alert')).textContent).toMatch(/space platform/);
  });

  describe('undo and redo', () => {
    const undo = () => screen.getByRole('button', { name: 'Undo (Ctrl+Z)' }) as HTMLButtonElement;
    const redo = () => screen.getByRole('button', { name: 'Redo (Ctrl+Shift+Z)' }) as HTMLButtonElement;
    const canvas = () => screen.getByRole('application', { name: 'Map with the base and blocks' });
    const pointer = (type: string, pointerId: number, clientX: number, clientY: number, pointerType = 'mouse') => {
      const event = createEvent(type, canvas(), { bubbles: true });
      Object.assign(event, { button: 0, pointerId, pointerType, clientX, clientY });
      fireEvent(canvas(), event);
    };
    /** `at` is the time of the press in milliseconds: a run of arrows ends with a pause. */
    const arrow = (key: string, at: number) => {
      const event = createEvent.keyDown(canvas(), { key, code: key });
      Object.defineProperty(event, 'timeStamp', { value: at });
      fireEvent(canvas(), event);
      return event;
    };
    const blocks = () => section('Blocks and workshops');
    const place = () => ['X of the left edge', 'Y of the top edge'].map((name) => Number((blocks().getByLabelText(name) as HTMLInputElement).value));
    async function openWithBlock() {
      HTMLCanvasElement.prototype.setPointerCapture = () => undefined;
      await store.sendBlueprint({ label: 'My smelter', text: smelter });
      open('/?map=77');
      await screen.findByRole('button', { name: /^My smelter/ }, { timeout: 5000 });
      fireEvent.change(screen.getByLabelText('Grid'), { target: { value: 'tile' } });
      fireEvent.change(blocks().getByLabelText('X of the left edge'), { target: { value: '10' } });
      fireEvent.change(blocks().getByLabelText('Y of the top edge'), { target: { value: '0' } });
    }

    it('takes back a drag, a run of arrows, a turn and a removal, each as one step', { timeout: 20_000 }, async () => {
      await openWithBlock();
      const [x, y] = place() as [number, number];
      const { camera } = (window as unknown as { __fbsMap?: { camera: { x: number; y: number; scale: number } } }).__fbsMap ?? { camera: undefined };
      expect(camera).toBeTruthy();
      // The canvas has no size in jsdom: its middle is the point (0, 0) of the window.
      const at = (tileX: number, tileY: number) => [(tileX - camera!.x) * camera!.scale, (tileY - camera!.y) * camera!.scale] as const;
      const [fromX, fromY] = at(x + 1, y + 1);
      pointer('pointerdown', 1, fromX, fromY);
      for (const tiles of [2, 5, 8]) pointer('pointermove', 1, fromX + tiles * camera!.scale, fromY);
      pointer('lostpointercapture', 1, fromX, fromY);
      expect(place()).toEqual([x + 8, y]);

      for (const [i, time] of [1000, 1100, 1200].entries()) {
        arrow('ArrowDown', time);
        expect(place()).toEqual([x + 8, y + i + 1]);
      }
      arrow('ArrowDown', 9000);
      fireEvent.keyDown(canvas(), { key: 'r', code: 'KeyR' });
      expect(blocks().getByText('2 × 6 tiles')).toBeTruthy();
      fireEvent.keyDown(canvas(), { key: 'Delete', code: 'Delete' });
      expect(screen.queryByRole('button', { name: /^My smelter/ })).toBeNull();

      // No block is selected and the focus is nowhere.
      fireEvent.keyDown(document.body, { key: 'z', code: 'KeyZ', ctrlKey: true });
      fireEvent.click(screen.getByRole('button', { name: /^My smelter/ }));
      expect(blocks().getByText('2 × 6 tiles')).toBeTruthy();
      fireEvent.keyDown(document.body, { key: 'z', code: 'KeyZ', metaKey: true });
      expect(blocks().getByText('6 × 2 tiles')).toBeTruthy();
      expect(place()).toEqual([x + 8, y + 4]);
      fireEvent.click(undo());
      expect(place()).toEqual([x + 8, y + 3]);
      fireEvent.click(undo());
      expect(place()).toEqual([x + 8, y]);
      fireEvent.click(undo());
      expect(place()).toEqual([x, y]);

      // A text field has its own undo.
      fireEvent.keyDown(screen.getByLabelText('Block or workshop blueprint'), { key: 'z', code: 'KeyZ', ctrlKey: true });
      expect(place()).toEqual([x, y]);
      fireEvent.keyDown(document.body, { key: 'y', code: 'KeyY', ctrlKey: true });
      expect(place()).toEqual([x + 8, y]);
      fireEvent.keyDown(document.body, { key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true });
      expect(place()).toEqual([x + 8, y + 3]);
      for (let i = 0; i < 3; i++) fireEvent.click(redo());
      expect(redo().disabled).toBe(true);
      expect(screen.queryByRole('button', { name: /^My smelter/ })).toBeNull();
    });

    it('puts a block back when a second finger joins its drag', { timeout: 20_000 }, async () => {
      await openWithBlock();
      const [x, y] = place() as [number, number];
      const map = (window as unknown as { __fbsMap: { camera: { x: number; y: number; scale: number } } }).__fbsMap;
      const { scale, ...center } = map.camera;
      const [fromX, fromY] = [(x + 1 - center.x) * scale, (y + 1 - center.y) * scale];
      pointer('pointerdown', 1, fromX, fromY, 'touch');
      pointer('pointermove', 1, fromX + 20 * scale, fromY, 'touch');
      expect(place()[0]).toBe(x + 20);
      pointer('pointerdown', 2, fromX + 20 * scale + 100, fromY, 'touch');
      expect(place()).toEqual([x, y]);
      expect(redo().disabled).toBe(true);
      pointer('pointermove', 2, fromX + 20 * scale + 200, fromY, 'touch');
      expect(map.camera.scale).toBeCloseTo(scale * 2);
    });

    it('takes back a pasted base together with its found place, and forgets the steps with another map', { timeout: 20_000 }, async () => {
      open('/?map=77');
      // The deposits show that the map workers are ready: without them the place is not looked for.
      await screen.findByRole('button', { name: '381K' }, { timeout: 5000 });
      expect(undo().disabled).toBe(true);
      paste('Base blueprint', base);
      await screen.findByText(/9 of 9/, {}, { timeout: 5000 });
      fireEvent.click(undo());
      expect(screen.getByLabelText('Base blueprint')).toBeTruthy();
      expect(undo().disabled).toBe(true);
      fireEvent.click(redo());
      expect((section('My base').getByLabelText('X of the left edge') as HTMLInputElement).value).toBe('40');
      fireEvent.change(screen.getByLabelText('Seed'), { target: { value: '78' } });
      fireEvent.click(screen.getByRole('button', { name: 'Show the map' }));
      await screen.findByLabelText('Base blueprint');
      expect([undo().disabled, redo().disabled]).toEqual([true, true]);
    });
  });

  it('moves the view with the keyboard while no block is selected', { timeout: 20_000 }, async () => {
    open('/?map=77');
    const canvas = await screen.findByRole('application', { name: 'Map with the base and blocks' });
    const map = (window as unknown as { __fbsMap: { camera: { x: number; y: number; scale: number } } }).__fbsMap;
    expect(canvas.tabIndex).toBe(0);
    const start = map.camera;
    fireEvent.keyDown(canvas, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(map.camera.x).toBeGreaterThan(start.x);
    fireEvent.keyDown(canvas, { key: '+', code: 'Equal', shiftKey: true });
    expect(map.camera.scale).toBeGreaterThan(start.scale);
    // The browser's page zoom.
    expect(fireEvent.keyDown(canvas, { key: '0', code: 'Digit0', ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(canvas, { key: '0', code: 'Digit0' })).toBe(false);
    expect(map.camera).toEqual(start);
  });
});
