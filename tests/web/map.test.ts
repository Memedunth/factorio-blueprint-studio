import { readFileSync } from 'node:fs';
import { checkSitePlacement, SITE_TERRAIN, siteLayout } from '@fbs/engine';
import type { SiteBlueprintDTO } from '@fbs/engine';
import { buildingFootprints, loadSpaceAgeCatalog } from '@fbs/data';
import { MapSurface } from '@fbs/mapgen';
import type { MapGenData } from '@fbs/mapgen';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { MapClient } from '../../apps/web/src/map/mapClient';
import { mapResources, nearestShore, paintTile, patchesIn, sampleTile, terrainBits, wellsIn } from '../../apps/web/src/map/mapPainter';
import { mapTileSize } from '../../apps/web/src/map/mapProtocol';
import type { MapWorkerRequest, MapWorkerResponse } from '../../apps/web/src/map/mapProtocol';
import { isMapSearch, mainPageHref, mapHref, mapSearch, parseMapRoute, parseSeed } from '../../apps/web/src/map/mapRoute';
import { defaultMapSettings, isSameLand, mapControls, mapGenOptions, nearestStep } from '../../apps/web/src/map/mapSettings';
import type { MapSettings } from '../../apps/web/src/map/mapSettings';
import { freeCorner, SiteChecks, snapGrid } from '../../apps/web/src/map/siteLayouts';
import { IndexedDbSiteStore } from '../../apps/web/src/map/siteStore';

const data = JSON.parse(readFileSync('packages/mapgen/data/2.1.json', 'utf8')) as MapGenData;

describe('map address', () => {
  it('reads the seed, the planet and the game version', () => {
    expect(isMapSearch('?map=')).toBe(true);
    expect(isMapSearch('?r=abc')).toBe(false);
    expect(parseMapRoute('?map=')).toBeUndefined();
    expect(parseMapRoute('?map=42&planet=gleba&game=2.0')).toEqual({ seed: 42, planet: 'gleba', game: '2.0' });
    expect(parseMapRoute('?map=42&planet=moon&game=1.1')).toEqual({ seed: 42, planet: 'nauvis', game: '2.1' });
    expect([' 4294967295 ', '4294967296', '-1', '1e3', ''].map(parseSeed)).toEqual([4294967295, undefined, undefined, undefined, undefined]);
  });

  it('keeps the factory of the generator on the way there and back', () => {
    const search = mapSearch({ seed: 7, planet: 'fulgora', game: '2.0' }, '?r=abc&map=5');
    expect(search).toBe('?r=abc&map=7&planet=fulgora&game=2.0');
    expect(mainPageHref({ pathname: '/', search, hash: '#v1' })).toBe('/?r=abc#v1');
    expect(mapHref({ pathname: '/', search: '?r=abc', hash: '' })).toBe('/?r=abc&map=');
  });
});

describe('map settings', () => {
  it('adds the sliders of the player to the preset', () => {
    const settings = { ...defaultMapSettings, preset: 'rail-world', controls: { 'iron-ore': { richness: 2 } } };
    const { seed, controls } = mapGenOptions(data, settings);
    expect(seed).toBe(123456);
    expect(controls!['iron-ore']).toEqual({ frequency: 0.33333333333, size: 3, richness: 2 });
    expect(controls!['copper-ore']).toEqual({ frequency: 0.33333333333, size: 3 });
    expect(nearestStep(0.33333333333)).toBe(1 / 3);
    const names = mapControls(data, settings).map(({ name }) => name);
    expect(names.slice(0, 2)).toEqual(['iron-ore', 'copper-ore']);
    expect(names).toContain('water');
  });

  it('knows settings that give the same land: a slider put back to its preset changes nothing', () => {
    const info = { controls: mapControls(data, defaultMapSettings), startingArea: 1 };
    const isSame = (a: Partial<MapSettings>, b: Partial<MapSettings>) => isSameLand({ ...defaultMapSettings, ...a }, { ...defaultMapSettings, ...b }, info);
    expect(isSame({}, { controls: { coal: { size: 1, richness: 1 } }, startingArea: 1 })).toBe(true);
    expect(isSame({ controls: { coal: { size: 2 } } }, { controls: { stone: { size: 1 }, coal: { frequency: 1, size: 2 } } })).toBe(true);
    expect(isSame({}, { controls: { coal: { richness: 2 } } })).toBe(false);
    expect(isSame({}, { startingArea: 2 })).toBe(false);
    expect(isSame({}, { preset: 'rail-world' })).toBe(false);
  });
});

describe('map pictures', () => {
  const surface = new MapSurface(data, mapGenOptions(data, defaultMapSettings));

  it('paints the ore and marks what is in the way of buildings', () => {
    const grid = sampleTile(surface, 0, 0, -1);
    const bits = terrainBits(surface, grid);
    const pixels = paintTile(surface, grid);
    const at = (x: number, y: number) => (y + mapTileSize) * mapTileSize + x;
    const iron = mapResources(surface).findIndex(({ name }) => name === 'iron-ore');
    // The starting iron of this seed lies to the right of the start, the lake above it (checked against the game map in
// mapgen.test.ts).
    expect(grid.resource[at(95, -25)]).toBe(iron + 1);
    expect(bits[at(95, -25)]! & SITE_TERRAIN.ore).toBeTruthy();
    expect([...pixels.slice(at(95, -25) * 4, at(95, -25) * 4 + 4)]).toEqual([...surface.resources[iron]!.color, 255]);
    expect([...bits].filter((bit) => bit & SITE_TERRAIN.wet).length).toBeGreaterThan(500);
  });

  it('finds the nearest shore of a point', () => {
    const [x, y] = [95, -25];
    const shore = nearestShore(surface, x, y)!;
    const { tile } = surface.sample(x - 150, y - 150, 301, 301, 1);
    const nearest = Math.min(...[...tile].flatMap((id, i) => surface.tiles[id]!.water ? [Math.hypot(i % 301 - 150, Math.floor(i / 301) - 150)] : []));
    // The coarse pass every 16 tiles may pick a neighbouring shore, but not one further than its step.
    expect(Math.hypot(shore.x - x, shore.y - y)).toBeLessThan(nearest + 16);
    expect(surface.tiles[surface.sample(shore.x, shore.y, 1, 1, 1).tile[0]!]!.water).toBeTruthy();
  });

  it('measures every starting patch once', () => {
    const patches = patchesIn(surface, -150, -150, 150, 150);
    const names = patches.filter(({ starting }) => starting).map(({ resource }) => surface.resources[resource]!.name);
    expect(names.sort()).toEqual(['coal', 'copper-ore', 'iron-ore', 'stone']);
    expect(patches.every(({ amount }) => amount > 10_000)).toBe(true);
    // The generator does not report a center for Gleba's starting stone: it is visible only on the map itself.
    const gleba = new MapSurface(data, mapGenOptions(data, { ...defaultMapSettings, seed: 42, planet: 'gleba' }));
    expect(patchesIn(gleba, -150, 0, 50, 100).map(({ resource }) => gleba.resources[resource]!.name)).toContain('stone');
    expect(wellsIn(surface, 0, 0).every(({ x, y }) => Number.isInteger(x) && Number.isInteger(y))).toBe(true);
  });
});

/** A Worker that answers with a made-up map: a lake left of x = 0. */
class LakeWorker {
  static jobs: string[] = [];
  onmessage: ((event: { data: MapWorkerResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage(request: MapWorkerRequest): void {
    const answer = (message: MapWorkerResponse) => queueMicrotask(() => this.onmessage?.({ data: message }));
    const { generation } = request;
    if (request.type === 'open') answer({ type: 'opened', generation, info: { resources: [], presets: [], controls: [], startingArea: 1 } });
    else if (request.job.type === 'tile') {
      const { level, cx, cy } = request.job;
      LakeWorker.jobs.push(`${level}:${cx}:${cy}`);
      const bits = new Uint8Array(mapTileSize ** 2).fill(cx < 0 ? SITE_TERRAIN.wet : 0);
      answer({ type: 'done', generation, id: request.id, result: { type: 'tile', image: { close() {} } as ImageBitmap, ...(level === 0 && { bits, wells: [] }) } });
    } else if (request.job.type === 'patches') {
      const { y0 } = request.job;
      answer({ type: 'done', generation, id: request.id, result: { type: 'patches', patches: [
        { resource: 0, x: 1, y: 1, amount: 5, wells: 0, starting: true, width: 3, height: 3 }, { resource: 0, x: 9, y: y0, amount: 5, wells: 0, starting: false, width: 3, height: 3 }
      ] } });
    }
  }
  terminate(): void {}
}
const createWorker = () => new LakeWorker() as unknown as Worker;

describe('map workers', () => {
  it('computes a tile once, however many tiles of it a check asks for', async () => {
    LakeWorker.jobs = [];
    const client = new MapClient(createWorker, 2);
    client.open(defaultMapSettings);
    for (let i = 0; i < 20_000; i++) expect(client.bitsAt(i % 200, 3)).toBeUndefined();
    await client.load({ x0: -10, y0: 0, x1: 10, y1: 10 });
    expect(LakeWorker.jobs.sort()).toEqual(['0:-1:0', '0:0:0']);
    expect([client.bitsAt(-1, 3), client.bitsAt(0, 3)]).toEqual([SITE_TERRAIN.wet, 0]);
  });

  it('gives the land of a small block before the pictures of the screen, and of a large base after them', async () => {
    const order = async (side: number, asked = false) => {
      LakeWorker.jobs = [];
      const client = new MapClient(createWorker, 1);
      client.open(defaultMapSettings);
      for (let cx = 0; cx < 6; cx++) client.image(1, cx, 0);
      client.image(0, 0, 0);
      // The check of another block asked for the same land.
      if (asked) client.bitsAt(3, 3);
      await client.load({ x0: 0, y0: 0, x1: side, y1: side });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return LakeWorker.jobs;
    };
    const pictures = ['1:5:0', '1:4:0', '1:3:0', '1:2:0', '1:1:0', '1:0:0'];
    for (const asked of [false, true]) {
      const small = await order(300, asked);
      expect(small.slice(0, 4).sort()).toEqual(['0:0:0', '0:0:1', '0:1:0', '0:1:1']);
      expect(small.slice(4).sort()).toEqual([...pictures].sort());
    }
    const large = await order(1200);
    expect(large.slice(0, 6).sort()).toEqual([...pictures].sort());
    expect(large).toHaveLength(6 + 25);
  });

  it('forgets the old map when another one opens', async () => {
    const client = new MapClient(createWorker, 1);
    client.open(defaultMapSettings);
    const waiting = client.load({ x0: 0, y0: 0, x1: 10, y1: 10 });
    client.open({ ...defaultMapSettings, seed: 5 });
    await expect(waiting).rejects.toThrow('Another map');
    await client.load({ x0: 0, y0: 0, x1: 10, y1: 10 });
    expect(client.bitsAt(1, 1)).toBe(0);
  });

  it('names a patch on the border of two workers once', async () => {
    const client = new MapClient(createWorker, 2);
    client.open(defaultMapSettings);
    expect((await client.patches(100)).map(({ x, y }) => [x, y])).toEqual([[1, 1], [9, -100], [9, 0]]);
  });
});

describe('blocks on the map', async () => {
  const catalog = await loadSpaceAgeCatalog();
  const version = 562954250027018;
  const layout = (more: Partial<SiteBlueprintDTO> = {}) => siteLayout({
    version, entities: [0, 1, 2, 3].map((i) => ({ entity_number: i + 1, name: 'stone-furnace', position: { x: 1 + i * 2, y: 1 } })), ...more
  } as SiteBlueprintDTO, { catalog, footprints: buildingFootprints });
  const lake = (x: number) => x < 0 ? SITE_TERRAIN.wet : 0;

  it('puts a new block on the nearest free place, on its own grid', () => {
    const plain = layout();
    const at = freeCorner(plain, { x: -4, y: 0 }, [], lake);
    expect(at.x).toBeGreaterThanOrEqual(0);
    const next = freeCorner(plain, at, [{ layout: plain, ...at }], lake);
    expect(next).not.toEqual(at);
    const chunk = layout({ 'snap-to-grid': { x: 32, y: 32 }, 'absolute-snapping': true });
    const snapped = freeCorner(chunk, { x: 40, y: 3 }, [], lake);
    expect([Math.abs(snapped.x % 32), Math.abs(snapped.y % 32)]).toEqual([0, 0]);
    // A pump fits nowhere but at a shore: inland the block still must not land on another one.
    const pump = siteLayout({ version, entities: [{ entity_number: 1, name: 'offshore-pump', position: { x: 0.5, y: 1 } }, { entity_number: 2, name: 'boiler', position: { x: 4.5, y: 1 } }] } as SiteBlueprintDTO,
      { catalog, footprints: buildingFootprints });
    const inland = freeCorner(pump, { x: 100, y: 0 }, [{ layout: plain, x: 100, y: 0 }], lake);
    expect(checkSitePlacement({ layout: pump, ...inland }, [{ layout: plain, x: 100, y: 0 }], lake, new Set()).blocked.map(({ problem }) => problem)).toEqual(['needs-water']);
    expect(snapGrid('auto', plain)).toBeUndefined();
    expect(snapGrid('chunk', plain)).toEqual({ width: 32, height: 32, at: { x: 0, y: 0 } });
  });

  it('checks again only what changed', () => {
    const checks = new SiteChecks();
    let asked = 0;
    const terrain = (x: number) => {
      asked++;
      return lake(x);
    };
    const one = { id: 'one', layout: layout(), x: 0, y: 0 };
    const two = { id: 'two', layout: layout(), x: 50, y: 0 };
    checks.run([one, two], undefined, terrain, 1);
    expect(checks.run([one, { ...two, x: 3 }], undefined, terrain, 1).get('one')!.blocked).not.toHaveLength(0);
    const both = asked;
    checks.run([one, { ...two, x: 3 }], undefined, terrain, 2);
    expect(asked).toBe(both);
  });
});

describe('saved maps', () => {
  it('keeps one map per seed, opens the last one and hands a blueprint over once', async () => {
    const store = new IndexedDbSiteStore(new IDBFactory());
    const piece = { id: 'piece-1', label: 'Smelter', blueprint: { version: 1 } as SiteBlueprintDTO, turns: 1, x: 3, y: 4 };
    const first = { schema: 1 as const, settings: defaultMapSettings, pieces: [piece] };
    await store.save(first);
    await store.save({ schema: 1, settings: { ...defaultMapSettings, seed: 9 }, pieces: [] });
    expect((await store.last())?.settings.seed).toBe(9);
    expect(await store.load(defaultMapSettings)).toEqual(first);
    expect(await store.load({ ...defaultMapSettings, game: '2.0' })).toBeUndefined();
    expect(await store.list()).toEqual([{ seed: 123456, planet: 'nauvis', game: '2.1' }]);
    await store.sendBlueprint({ label: 'a', text: '0abc' });
    // It waits for the map to keep it, and the save of an older one does not take it away.
    const older = await store.passedBlueprint();
    expect(older).toMatchObject({ label: 'a', text: '0abc' });
    await store.sendBlueprint({ label: 'a', text: '0abc' });
    await store.save(first, older);
    const passed = await store.passedBlueprint();
    expect(passed).toMatchObject({ label: 'a', text: '0abc' });
    await store.save(first, passed);
    expect(await store.passedBlueprint()).toBeUndefined();
  });
});
