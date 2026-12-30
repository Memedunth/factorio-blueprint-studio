import type { GameGraphicsManifest } from '@fbs/renderer';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { siteUrl } from '../siteUrl';
import { clearUserSpritePack, loadUserSpritePack } from './spriteStore';
import type { StoredUserSpritePack } from './spriteStore';
import { mergeGraphics } from './mergeGraphics';
import { importGameSpritesFromFiles, SpriteImportError } from './userGameSprites';
import type { SpriteImportErrorCode, SpriteImportProgress } from './userGameSprites';

/**
 * Control of blueprint and icon graphics:
 * - `own` (default): own legal 3D PBR sprites and icons (`apps/web/public/own-sprites/`).
 * - `game`: sprites from the user's local copy of Factorio (IndexedDB or dev `game-graphics/`).
 * - `schematic`: compact colour schematic without textures.
 */

export type GraphicsMode = 'own' | 'game' | 'schematic';

const STORAGE_KEY = 'fbs.graphicsMode';

export interface LoadedGraphics {
  manifest: GameGraphicsManifest;
  pages: ImageBitmap[];
  /** URLs of the atlas pages for CSS icons in the legend and lists. */
  pageUrls: string[];
  /** `true` if the URLs were created with `URL.createObjectURL` and must be revoked. */
  objectUrls?: boolean;
}

export interface GameAssets {
  /** Active sprite set for the renderer and icons (`null` in `schematic` mode). */
  graphics: LoadedGraphics | null;
  loading: boolean;
  mode: GraphicsMode;
  setMode: (mode: GraphicsMode) => void;
  hasOwnSprites: boolean;
  hasGameSprites: boolean;
  gameVersion?: string;
  gameEntityCount?: number;
  gameIconCount?: number;
  importProgress: SpriteImportProgress | null;
  importError: SpriteImportErrorCode | null;
  clearImportError: () => void;
  importFromFiles: (files: FileList | readonly File[]) => Promise<boolean>;
  clearGameSprites: () => Promise<void>;
}

const noop = () => undefined;
const noopAsync = async () => false;

/** Default value without a provider: keeps `SchematicSkin` in tests that mount `<App />` directly. */
const empty: GameAssets = {
  graphics: null,
  loading: false,
  mode: 'schematic',
  setMode: noop,
  hasOwnSprites: false,
  hasGameSprites: false,
  importProgress: null,
  importError: null,
  clearImportError: noop,
  importFromFiles: noopAsync,
  clearGameSprites: async () => undefined
};

/** Exported for tests: supply a ready set without loading the atlas. */
export const GameAssetsContext = createContext<GameAssets>(empty);

function readStoredMode(): GraphicsMode {
  try {
    const value = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY);
    if (value === 'own' || value === 'game' || value === 'schematic') return value;
  } catch {
    // Safe fallback.
  }
  return 'own';
}

function saveStoredMode(mode: GraphicsMode): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage limitations.
  }
}

function revokeGraphics(graphics: LoadedGraphics | null): void {
  if (!graphics) return;
  if (graphics.objectUrls && typeof URL?.revokeObjectURL === 'function') {
    for (const url of graphics.pageUrls) URL.revokeObjectURL(url);
  }
  for (const page of graphics.pages) page.close?.();
}

async function fetchJson<T>(url: string): Promise<T | null> {
  if (typeof fetch !== 'function') return null;
  try {
    const response = await fetch(url);
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) return null;
    return await response.json() as T;
  } catch {
    return null;
  }
}

async function loadAtlasFromFolder(folder: string): Promise<LoadedGraphics | null> {
  const manifest = await fetchJson<GameGraphicsManifest>(siteUrl(`${folder}/manifest.json`));
  if (!manifest || manifest.format !== 1 || typeof createImageBitmap !== 'function') return null;
  try {
    const pageUrls = manifest.pages.map((page) => siteUrl(`${folder}/${page.file}`));
    const pages = await Promise.all(pageUrls.map(async (url) => createImageBitmap(await (await fetch(url)).blob())));
    return { manifest, pages, pageUrls };
  } catch {
    return null;
  }
}

async function hydrateStoredPack(pack: StoredUserSpritePack): Promise<LoadedGraphics | null> {
  if (typeof createImageBitmap !== 'function') return null;
  try {
    const pageUrls = pack.pages.map((blob) => URL.createObjectURL(blob));
    const pages = await Promise.all(pack.pages.map((blob) => createImageBitmap(blob)));
    return { manifest: pack.manifest, pages, pageUrls, objectUrls: true };
  } catch {
    return null;
  }
}

export function GameAssetsProvider({ children, load = true }: { children: ReactNode; load?: boolean }) {
  const [mode, setModeState] = useState<GraphicsMode>(() => readStoredMode());
  const [ownGraphics, setOwnGraphics] = useState<LoadedGraphics | null>(null);
  const [gameGraphics, setGameGraphics] = useState<LoadedGraphics | null>(null);
  const [loading, setLoading] = useState(load);
  const [importProgress, setImportProgress] = useState<SpriteImportProgress | null>(null);
  const [importError, setImportError] = useState<SpriteImportErrorCode | null>(null);

  const ownRef = useRef<LoadedGraphics | null>(null);
  const gameRef = useRef<LoadedGraphics | null>(null);
  ownRef.current = ownGraphics;
  gameRef.current = gameGraphics;

  const setMode = useCallback((next: GraphicsMode) => {
    setModeState(next);
    saveStoredMode(next);
  }, []);

  useEffect(() => {
    if (!load) return;
    let alive = true;
    void (async () => {
      const [own, stored] = await Promise.all([
        loadAtlasFromFolder('own-sprites'),
        loadUserSpritePack()
      ]);
      const game = (stored && await hydrateStoredPack(stored)) ?? await loadAtlasFromFolder('game-graphics');

      if (!alive) {
        revokeGraphics(own);
        revokeGraphics(game);
        return;
      }
      setOwnGraphics(own);
      setGameGraphics(game);
      setLoading(false);
    })();
    return () => {
      alive = false;
      revokeGraphics(ownRef.current);
      revokeGraphics(gameRef.current);
    };
  }, [load]);

  const applyImportedPack = useCallback(async (pack: StoredUserSpritePack): Promise<boolean> => {
    const hydrated = await hydrateStoredPack(pack);
    if (!hydrated) {
      setImportError('missing-graphics');
      return false;
    }
    revokeGraphics(gameRef.current);
    setGameGraphics(hydrated);
    setMode('game');
    return true;
  }, [setMode]);

  const handleImport = useCallback(async (run: () => Promise<StoredUserSpritePack>): Promise<boolean> => {
    setImportError(null);
    setImportProgress({ stage: 'reading', done: 0, total: 1 });
    try {
      const pack = await run();
      return await applyImportedPack(pack);
    } catch (err) {
      if (err instanceof SpriteImportError) setImportError(err.code);
      else setImportError('missing-graphics');
      return false;
    } finally {
      setImportProgress(null);
    }
  }, [applyImportedPack]);

  const importFromFiles = useCallback(
    (files: FileList | readonly File[]) => handleImport(() => importGameSpritesFromFiles(files, setImportProgress)),
    [handleImport]
  );

  const clearGameSprites = useCallback(async () => {
    await clearUserSpritePack();
    revokeGraphics(gameRef.current);
    setGameGraphics(null);
    if (mode === 'game') setMode('own');
  }, [mode, setMode]);

  // What is missing from the game folder (Space Age, trains) is filled in by the site's sprites.
  const gameWithOwn = useMemo(() => gameGraphics && ownGraphics ? mergeGraphics(gameGraphics, ownGraphics) : gameGraphics,
    [gameGraphics, ownGraphics]);

  const value = useMemo<GameAssets>(() => {
    const active = mode === 'schematic'
      ? null
      : mode === 'game'
        ? (gameWithOwn ?? ownGraphics)
        : (ownGraphics ?? gameGraphics);
    return {
      graphics: active,
      loading,
      mode,
      setMode,
      hasOwnSprites: ownGraphics !== null,
      hasGameSprites: gameGraphics !== null,
      gameVersion: gameGraphics?.manifest.game,
      gameEntityCount: gameGraphics ? Object.keys(gameGraphics.manifest.entities).length : undefined,
      gameIconCount: gameGraphics ? Object.keys(gameGraphics.manifest.icons).length : undefined,
      importProgress,
      importError,
      clearImportError: () => setImportError(null),
      importFromFiles,
      clearGameSprites
    };
  }, [mode, setMode, ownGraphics, gameGraphics, gameWithOwn, loading, importProgress, importError, importFromFiles, clearGameSprites]);

  return <GameAssetsContext.Provider value={value}>{children}</GameAssetsContext.Provider>;
}

export function useGameAssets(): GameAssets {
  return useContext(GameAssetsContext);
}
