// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GraphicsControl } from '../../apps/web/src/components/GraphicsControl';
import { packShelves } from '../../apps/web/src/graphics/packShelves';
import { clearUserSpritePack, loadUserSpritePack, saveUserSpritePack } from '../../apps/web/src/graphics/spriteStore';
import { importGameSpritesFromFiles, SpriteImportError, withoutMissing } from '../../apps/web/src/graphics/userGameSprites';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import type { LoadedGraphics } from '../../apps/web/src/graphics/GameAssets';
import { mergeGraphics } from '../../apps/web/src/graphics/mergeGraphics';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';

function makeFile(relPath: string, content: string, type = 'text/plain'): File {
  const file = new File([content], relPath.split('/').pop()!, { type });
  Object.defineProperty(file, 'webkitRelativePath', { value: relPath, configurable: true });
  return file;
}

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  await clearUserSpritePack();
});

describe('browser Factorio sprite loader', () => {
  it('packs rectangles deterministically without overlap', () => {
    const items = Array.from({ length: 24 }, (_, i) => ({ width: 20 + (i * 11) % 40, height: 18 + (i * 7) % 36 }));
    const result = packShelves(items, 256, 2);
    expect(result.placements).toHaveLength(items.length);
    for (let i = 0; i < items.length; i++) {
      const a = result.placements[i]!;
      expect(a.x + items[i]!.width).toBeLessThanOrEqual(256);
      expect(a.y + items[i]!.height).toBeLessThanOrEqual(256);
      for (let j = i + 1; j < items.length; j++) {
        const b = result.placements[j]!;
        if (a.page !== b.page) continue;
        const apart = a.x + items[i]!.width <= b.x || b.x + items[j]!.width <= a.x
          || a.y + items[i]!.height <= b.y || b.y + items[j]!.height <= a.y;
        expect(apart).toBe(true);
      }
    }
  });

  it('rejects folders that do not match Factorio or pre-built game-graphics layout', async () => {
    const bad = [makeFile('MyFolder/readme.txt', 'hello')];
    await expect(importGameSpritesFromFiles(bad)).rejects.toMatchObject({
      name: 'SpriteImportError',
      code: 'not-factorio-folder'
    } satisfies Partial<SpriteImportError>);
  });

  it('imports a pre-built game-graphics folder and persists it in IndexedDB', async () => {
    const manifest = {
      format: 1,
      game: '2.1.25',
      pages: [{ file: 'atlas-0.webp', width: 64, height: 64 }],
      rects: [[0, 0, 64, 64, 0]],
      entities: {},
      icons: { 'iron-plate': 0 },
      recipeIcons: {}
    };
    const files = [
      makeFile('game-graphics/manifest.json', JSON.stringify(manifest), 'application/json'),
      makeFile('game-graphics/atlas-0.webp', 'RIFFfake', 'image/webp')
    ];
    const pack = await importGameSpritesFromFiles(files);
    expect(pack.gameVersion).toBe('2.1.25');

    const stored = await loadUserSpritePack();
    expect(stored?.gameVersion).toBe('2.1.25');
    expect(stored?.manifest.icons['iron-plate']).toBe(0);

    await clearUserSpritePack();
    expect(await loadUserSpritePack()).toBeNull();
  });

  it('finds the game in any folder above it and skips what the folder lacks', async () => {
    const plan = {
      format: 1, game: '2.1.25', pxPerTile: 64, iconPx: 64, entities: {}, recipeIcons: {},
      icons: { 'iron-plate': 0, 'tungsten-plate': 1 },
      requests: ['__base__/graphics/icons/iron-plate.png', '__space-age__/graphics/icons/tungsten-plate.png']
        .map((file) => ({ kind: 'icon', width: 64, height: 64, layers: [{ file, size: 64 }] }))
    };
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => plan }));
    vi.stubGlobal('createImageBitmap', async () => ({ width: 64, height: 64, close: () => undefined }));
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return { drawImage: () => undefined }; }
      async convertToBlob() { return new Blob(['atlas']); }
    });
    for (const folder of ['steamapps/common/Factorio/data/', 'Factorio/data/', 'data/', '']) {
      const pack = await importGameSpritesFromFiles([
        makeFile(`${folder}core/info.json`, '{"version":"0"}'),
        makeFile(`${folder}base/info.json`, '{"version":"2.1.28"}'),
        makeFile(`${folder}base/graphics/icons/iron-plate.png`, 'png')
      ]);
      expect(pack.gameVersion).toBe('2.1.28');
      expect(pack.manifest.icons).toEqual({ 'iron-plate': 0 });
        }
    vi.unstubAllGlobals();
  });

  it('fills gaps of the game set with the site sprites', () => {
    const layer = (rect: number) => ({ rect, x: 0, y: 0, w: 1, h: 1 });
    const set = (name: string, entities: LoadedGraphics['manifest']['entities'], icons: Record<string, number>): LoadedGraphics => ({
      manifest: { format: 1, game: name, pages: [{ file: name, width: 8, height: 8 }], rects: [[0, 0, 1, 1, 0], [1, 0, 1, 1, 0]], entities, icons, recipeIcons: {} },
      pages: [], pageUrls: [name]
    });
    const game = set('game', { belt: { map: '#000000', dirs: { N: [layer(0)] } }, foundry: { map: '#000000', dirs: { N: [layer(1)] } } }, { plate: 0, ore: 1 });
    const own = set('own', { belt: { map: '#ffffff' }, foundry: { map: '#ffffff', icon: 0, dirs: { N: [layer(1)] } } }, { plate: 1, ore: 1 });
    const trimmed = { ...game, manifest: withoutMissing(game.manifest, new Set([1])) };
    expect(Object.keys(trimmed.manifest.entities)).toEqual(['belt']);
    const merged = mergeGraphics(trimmed, own);
    expect(merged.manifest.entities.belt!.map).toBe('#000000');
    expect(merged.manifest.entities.foundry).toEqual({ map: '#ffffff', icon: 2, dirs: { N: [layer(3)] } });
    expect(merged.manifest.icons).toEqual({ plate: 0, ore: 3 });
    expect(merged.manifest.rects[3]).toEqual([1, 0, 1, 1, 1]);
    expect(merged.pageUrls).toEqual(['game', 'own']);
  });

  it('supports IndexedDB save, load, and clear round-trip', async () => {
    await saveUserSpritePack({
      manifest: { format: 1, game: '2.1.25', pages: [], rects: [], entities: {}, icons: {}, recipeIcons: {} },
      pages: [],
      savedAt: 123,
      gameVersion: '2.1.25'
    });
    const loaded = await loadUserSpritePack();
    expect(loaded?.savedAt).toBe(123);
    await clearUserSpritePack();
    expect(await loadUserSpritePack()).toBeNull();
  });
});

describe('GraphicsControl UI', () => {
  it('switches between own sprites and schematic mode and opens the import dialog', () => {
    render(
      <I18nProvider initialLocale="en">
        <GameAssetsProvider load={false}>
          <GraphicsControl />
        </GameAssetsProvider>
      </I18nProvider>
    );
    const select = screen.getByRole('combobox', { name: 'Graphics' }) as HTMLSelectElement;
    expect(select.value).toBe('own');
    fireEvent.change(select, { target: { value: 'schematic' } });
    expect(select.value).toBe('schematic');
    expect(localStorage.getItem('fbs.graphicsMode')).toBe('schematic');

    const pick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
    const openBtn = screen.getByRole('button', { name: 'Load game sprites' });
    expect(openBtn).toBeTruthy();
    fireEvent.click(openBtn);
    // One click opens the system folder picker, without an intermediate button.
    expect(pick).toHaveBeenCalledTimes(1);
    const input = pick.mock.contexts[0] as HTMLInputElement;
    expect(input.hasAttribute('webkitdirectory')).toBe(true);
    fireEvent.focus(window);
    expect(screen.getByText(/going through the game folder/)).toBeTruthy();
    fireEvent(input, new Event('cancel', { bubbles: true }));
    expect(screen.queryByText(/going through the game folder/)).toBeNull();
    expect(screen.getByText(/The game files are only read on your computer and are never sent anywhere/)).toBeTruthy();
  });
});
