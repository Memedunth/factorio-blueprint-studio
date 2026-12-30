import type { AtlasRect, EntityGraphics, GameGraphicsManifest, SpriteLayer } from '@fbs/renderer';
import { siteUrl } from '../siteUrl';
import { packShelves } from './packShelves';
import { saveUserSpritePack } from './spriteStore';
import type { StoredUserSpritePack } from './spriteStore';

/**
 * A fully client-side importer of sprites from the user's local Factorio folder.
 * Files are read locally in the browser, packed into a WebP atlas and saved in IndexedDB:
 * no game data is sent to a server.
 */

export type SpriteImportErrorCode =
  | 'not-factorio-folder'
  | 'missing-plan'
  | 'missing-graphics'
  | 'canvas-unavailable';

export class SpriteImportError extends Error {
  constructor(public readonly code: SpriteImportErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'SpriteImportError';
  }
}

export interface SpriteImportProgress {
  readonly stage: 'reading' | 'packing' | 'saving';
  readonly done: number;
  readonly total: number;
}

interface PlanSpriteRef {
  readonly file: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly shift: readonly [number, number];
  readonly scale: number;
  readonly shadow: boolean;
}

interface PlanIconLayer {
  readonly file: string;
  readonly size: number;
  readonly scale?: number;
  readonly shift?: readonly [number, number];
}

type PlanImageRequest =
  | { readonly kind: 'sprite'; readonly ref: PlanSpriteRef; readonly width: number; readonly height: number }
  | { readonly kind: 'icon'; readonly layers: readonly PlanIconLayer[]; readonly width: number; readonly height: number };

interface BrowserSpritePlan {
  readonly format: 1;
  readonly game: string;
  readonly pxPerTile: number;
  readonly iconPx: number;
  readonly requests: readonly PlanImageRequest[];
  readonly entities: Readonly<Record<string, EntityGraphics>>;
  readonly icons: Readonly<Record<string, number>>;
  readonly recipeIcons: Readonly<Record<string, string>>;
}

/** Files of the chosen folder in which game data was found. Paths are relative to the `data` folder (or a ready set). */
interface FolderSource {
  readonly layout: 'game' | 'prebuilt';
  readFile(relPath: string): File | undefined;
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsText(blob);
  });
}

/** `__base__/graphics/x.png` → `base/graphics/x.png`. */
function gamePathToDataRel(gamePath: string): string | null {
  const match = /^__([a-z0-9-]+)__\/(.+)$/.exec(gamePath);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * Looks for game data anywhere in the chosen folder, so that `Factorio`, `data`, `common` or the whole Steam library
 * all work. `null` — the game is not there.
 */
function findGame(files: readonly File[]): FolderSource | null {
  const byPath = new Map<string, File>();
  let prefix: string | null = null;
  let layout: FolderSource['layout'] = 'game';
  for (const file of files) {
    const path = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
    byPath.set(path, file);
    const slash = path.indexOf('/');
    if (path.slice(slash + 1) === 'manifest.json') {
      prefix = path.slice(0, slash + 1);
      layout = 'prebuilt';
    } else if (layout === 'game') {
      const match = /^(|.*\/)base\/(?:info\.json$|graphics\/)/.exec(path);
      if (match && (prefix === null || match[1]!.length < prefix.length)) prefix = match[1]!;
    }
  }
  if (prefix === null) return null;
  const root = prefix;
  return { layout, readFile: (relPath) => byPath.get(root + relPath) };
}

/** Keeps in the manifest only what is really drawn: without Space Age the folder lacks some game files. */
export function withoutMissing(manifest: GameGraphicsManifest, missing: ReadonlySet<number>): GameGraphicsManifest {
  if (missing.size === 0) return manifest;
  const complete = ({ dirs, variants, hand }: EntityGraphics) => [
    ...Object.values(dirs ?? {}).flat(), ...Object.values(variants ?? {}).flat(), ...Object.values(hand ?? {})
  ].every((layer: SpriteLayer) => !missing.has(layer.rect));
  const entities: Record<string, EntityGraphics> = {};
  for (const [id, entity] of Object.entries(manifest.entities)) {
    if (complete(entity) && !(entity.icon !== undefined && missing.has(entity.icon))) entities[id] = entity;
  }
  const icons = Object.fromEntries(Object.entries(manifest.icons).filter(([, rect]) => !missing.has(rect)));
  return { ...manifest, entities, icons };
}

function makeCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  if (typeof document !== 'undefined') return Object.assign(document.createElement('canvas'), { width, height });
  throw new SpriteImportError('canvas-unavailable', 'Canvas API is unavailable in this browser.');
}

async function canvasToBlob(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<Blob> {
  if ('convertToBlob' in canvas) {
    try {
      return await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 });
    } catch {
      return await canvas.convertToBlob({ type: 'image/png' });
    }
  }
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('toBlob failed')), 'image/webp', 0.9);
  });
}

async function fetchSpritePlan(): Promise<BrowserSpritePlan> {
  const response = await fetch(siteUrl('game-sprite-plan.json'));
  if (!response.ok) throw new SpriteImportError('missing-plan', 'Failed to load game-sprite-plan.json');
  const plan = await response.json() as BrowserSpritePlan;
  if (!plan || plan.format !== 1 || !Array.isArray(plan.requests)) {
    throw new SpriteImportError('missing-plan', 'Invalid game-sprite-plan.json format');
  }
  return plan;
}

async function importPrebuilt(source: FolderSource, onProgress?: (p: SpriteImportProgress) => void): Promise<StoredUserSpritePack> {
  const manifestBlob = source.readFile('manifest.json');
  if (!manifestBlob) throw new SpriteImportError('not-factorio-folder');
  const manifest = JSON.parse(await readBlobText(manifestBlob)) as GameGraphicsManifest;
  if (manifest.format !== 1 || !Array.isArray(manifest.pages)) throw new SpriteImportError('not-factorio-folder');
  const pages: Blob[] = [];
  for (let i = 0; i < manifest.pages.length; i++) {
    onProgress?.({ stage: 'reading', done: i, total: manifest.pages.length });
    const blob = source.readFile(manifest.pages[i]!.file);
    if (!blob) throw new SpriteImportError('missing-graphics', `Missing atlas page ${manifest.pages[i]!.file}`);
    pages.push(blob);
  }
  return { manifest, pages, savedAt: Date.now(), gameVersion: manifest.game };
}

/** How many images ahead game files are read. */
const DECODE_AHEAD = 24;

async function importFromSource(source: FolderSource, onProgress?: (p: SpriteImportProgress) => void): Promise<StoredUserSpritePack> {
  if (source.layout === 'prebuilt') {
    const pack = await importPrebuilt(source, onProgress);
    onProgress?.({ stage: 'saving', done: 1, total: 1 });
    await saveUserSpritePack(pack);
    return pack;
  }

  const plan = await fetchSpritePlan();
  let gameVersion = plan.game;
  const infoBlob = source.readFile('base/info.json');
  if (infoBlob) {
    try {
      const parsed = JSON.parse(await readBlobText(infoBlob)) as { version?: string };
      if (parsed.version) gameVersion = parsed.version;
    } catch {
      // Take the version from the plan.
    }
  }

  // Decode each game PNG only once (many sprites are cut from one sheet).
  const bitmapCache = new Map<string, Promise<ImageBitmap | null>>();
  const loadBitmap = (gameFile: string): Promise<ImageBitmap | null> => {
    let entry = bitmapCache.get(gameFile);
    if (!entry) {
      entry = (async () => {
        const rel = gamePathToDataRel(gameFile);
        if (!rel) return null;
        const blob = source.readFile(rel);
        if (!blob) return null;
        return await createImageBitmap(blob);
      })();
      bitmapCache.set(gameFile, entry);
    }
    return entry;
  };

  const packed = packShelves(plan.requests, 4096, 4);
  const canvases = packed.pages.map(({ width, height }) => makeCanvas(Math.max(1, width), Math.max(1, height)));
  const contexts = canvases.map((c) => c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null);
  const total = plan.requests.length;
  const missing = new Set<number>();

  for (let i = 0; i < total; i++) {
    const req = plan.requests[i]!;
    // The next sheets are decoded in parallel while this one is drawn.
    const ahead = plan.requests[i + DECODE_AHEAD];
    if (ahead) for (const { file } of ahead.kind === 'sprite' ? [ahead.ref] : ahead.layers) void loadBitmap(file).catch(() => undefined);
    const place = packed.placements[i]!;
    const ctx = contexts[place.page];
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      if (req.kind === 'sprite') {
        const bmp = await loadBitmap(req.ref.file);
        if (!bmp) missing.add(i);
        else {
          const sx = Math.max(0, Math.min(req.ref.x, bmp.width - 1));
          const sy = Math.max(0, Math.min(req.ref.y, bmp.height - 1));
          const sw = Math.max(1, Math.min(req.ref.width, bmp.width - sx));
          const sh = Math.max(1, Math.min(req.ref.height, bmp.height - sy));
          ctx.drawImage(bmp, sx, sy, sw, sh, place.x, place.y, req.width, req.height);
        }
      } else {
        let drewAny = false;
        const iconPx = plan.iconPx;
        for (let li = 0; li < req.layers.length; li++) {
          const layer = req.layers[li]!;
          const bmp = await loadBitmap(layer.file);
          if (!bmp) continue;
          drewAny = true;
          const scale = layer.scale ?? (li === 0 ? 1 : 0.5) * 64 / layer.size;
          const size = Math.max(1, Math.round(layer.size * scale * iconPx / 64));
          const [shiftX, shiftY] = layer.shift ?? [0, 0];
          const dx = Math.round((iconPx - size) / 2 + shiftX * iconPx / 64);
          const dy = Math.round((iconPx - size) / 2 + shiftY * iconPx / 64);
          const sw = Math.max(1, Math.min(layer.size, bmp.width));
          const sh = Math.max(1, Math.min(layer.size, bmp.height));
          ctx.drawImage(bmp, 0, 0, sw, sh, place.x + dx, place.y + dy, size, size);
        }
        if (!drewAny) missing.add(i);
      }
    }
    if (i % 24 === 0 || i === total - 1) {
      onProgress?.({ stage: 'reading', done: i + 1, total });
    }
  }

  // Free the decoded large game sheets from memory.
  for (const promise of bitmapCache.values()) {
    const bmp = await promise;
    bmp?.close?.();
  }

  if (missing.size === total) throw new SpriteImportError('missing-graphics');

  onProgress?.({ stage: 'packing', done: 0, total: canvases.length });
  const pages: Blob[] = [];
  const pageMeta: Array<{ file: string; width: number; height: number }> = [];
  for (let i = 0; i < canvases.length; i++) {
    pages.push(await canvasToBlob(canvases[i]!));
    pageMeta.push({ file: `user-atlas-${i}.webp`, width: Math.max(1, packed.pages[i]!.width), height: Math.max(1, packed.pages[i]!.height) });
    onProgress?.({ stage: 'packing', done: i + 1, total: canvases.length });
  }

  const rects: AtlasRect[] = plan.requests.map((req, i) => [
    packed.placements[i]!.x, packed.placements[i]!.y, req.width, req.height, packed.placements[i]!.page
  ]);
  const manifest = withoutMissing({
    format: 1,
    game: gameVersion,
    pages: pageMeta,
    rects,
    entities: plan.entities as Record<string, EntityGraphics & { dirs?: Partial<Record<'N' | 'E' | 'S' | 'W', readonly SpriteLayer[]>> }>,
    icons: plan.icons,
    recipeIcons: plan.recipeIcons
  }, missing);

  const pack: StoredUserSpritePack = { manifest, pages, savedAt: Date.now(), gameVersion };
  onProgress?.({ stage: 'saving', done: 1, total: 1 });
  await saveUserSpritePack(pack);
  return pack;
}

export async function importGameSpritesFromFiles(
  files: FileList | readonly File[],
  onProgress?: (p: SpriteImportProgress) => void
): Promise<StoredUserSpritePack> {
  const source = findGame(Array.from(files));
  if (!source) throw new SpriteImportError('not-factorio-folder');
  return importFromSource(source, onProgress);
}
