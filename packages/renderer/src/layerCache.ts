import type { TileRect } from './spatialIndex';
import type { DetailLevel } from './types';

type Surface = OffscreenCanvas | HTMLCanvasElement;
type Surface2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
export type CanvasFactory = (width: number, height: number) => Surface | null;

/** Size of a cache chunk in device pixels. */
const chunkPx = 512;
/** How many chunks to keep; each is up to 1 MB of video memory. */
const maxChunks = 96;
/** How many milliseconds of a frame may be spent on drawing new chunks. */
const frameBudgetMs = 10;
/** Largest side of the map-colour image. */
const maxMapPx = 4096;

export interface Camera {
  scale: number;
  x: number;
  y: number;
  pixelRatio: number;
}

interface Chunk {
  surface: Surface;
}

/**
 * Blueprint layer cache. The map-colour image is drawn once per blueprint; closer levels are split into square
 * chunks of 512 device pixels, drawn at a resolution of "next power of two >= scale".
 * During panning the chunks are only copied; during zooming they are redrawn when the scale crosses a power of two.
 */
export class LayerCache {
  private chunks = new Map<string, Chunk>();
  private mapImage: { canvas: Surface; pxPerTile: number } | null = null;
  readonly available: boolean;

  constructor(private readonly create: CanvasFactory) {
    this.available = !!create(1, 1);
  }

  clear(): void {
    for (const chunk of this.chunks.values()) release(chunk.surface);
    this.chunks.clear();
    if (this.mapImage) release(this.mapImage.canvas);
    this.mapImage = null;
  }

  map(width: number, height: number, paint: (ctx: Surface2D) => void): { canvas: Surface; pxPerTile: number } | null {
    if (this.mapImage) return this.mapImage;
    const pxPerTile = Math.max(1, Math.min(4, Math.floor(maxMapPx / Math.max(width, height))));
    const canvas = this.create(Math.max(1, width * pxPerTile), Math.max(1, height * pxPerTile));
    const ctx = canvas?.getContext('2d') as Surface2D | null | undefined;
    if (!canvas || !ctx) return null;
    ctx.scale(pxPerTile, pxPerTile);
    paint(ctx);
    this.mapImage = { canvas, pxPerTile };
    return this.mapImage;
  }

  /**
   * Copies the visible chunks to the canvas, drawing missing ones within the frame budget.
   * Returns `true` if some chunks are not drawn yet and another frame is needed.
   */
  drawVisible(
    ctx: CanvasRenderingContext2D,
    view: TileRect,
    level: DetailLevel,
    devicePxPerTile: number,
    camera: Camera,
    paint: (ctx: CanvasRenderingContext2D, rect: TileRect, bucket: number) => void
  ): boolean {
    const map = this.mapImage;
    const bucket = Math.min(256, Math.max(4, 2 ** Math.ceil(Math.log2(devicePxPerTile))));
    const tiles = chunkPx / bucket;
    const cx0 = Math.floor(view.x0 / tiles);
    const cy0 = Math.floor(view.y0 / tiles);
    const cx1 = Math.floor(view.x1 / tiles);
    const cy1 = Math.floor(view.y1 / tiles);
    const started = performance.now();
    let pending = false;
    ctx.save();
    // Chunks are placed in device pixels with rounded edges, so there are no light seams between them.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const device = (tile: number, offset: number) => Math.round((tile * camera.scale + offset) * camera.pixelRatio);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = `${level}:${bucket}:${cx}:${cy}`;
        let chunk = this.chunks.get(key);
        if (chunk) {
          this.chunks.delete(key);
          this.chunks.set(key, chunk);
        } else {
          if (performance.now() - started > frameBudgetMs) {
            pending = true;
            if (map) {
              // Until a chunk is drawn, the map colours stand in its place.
              const left = device(cx * tiles, camera.x);
              const top = device(cy * tiles, camera.y);
              const k = map.pxPerTile;
              ctx.drawImage(map.canvas, cx * tiles * k, cy * tiles * k, tiles * k, tiles * k,
                left, top, device((cx + 1) * tiles, camera.x) - left, device((cy + 1) * tiles, camera.y) - top);
            }
            continue;
          }
          const made = this.paintChunk(cx, cy, tiles, bucket, paint);
          if (!made) continue;
          chunk = made;
          this.chunks.set(key, chunk);
          this.evict();
        }
        const left = device(cx * tiles, camera.x);
        const top = device(cy * tiles, camera.y);
        ctx.drawImage(chunk.surface, left, top, device((cx + 1) * tiles, camera.x) - left, device((cy + 1) * tiles, camera.y) - top);
      }
    }
    ctx.restore();
    return pending;
  }

  private paintChunk(
    cx: number, cy: number, tiles: number, bucket: number,
    paint: (ctx: CanvasRenderingContext2D, rect: TileRect, bucket: number) => void
  ): Chunk | null {
    const surface = this.create(chunkPx, chunkPx);
    const ctx = surface?.getContext('2d') as CanvasRenderingContext2D | null | undefined;
    if (!surface || !ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    ctx.setTransform(bucket, 0, 0, bucket, -cx * tiles * bucket, -cy * tiles * bucket);
    paint(ctx, { x0: cx * tiles, y0: cy * tiles, x1: (cx + 1) * tiles, y1: (cy + 1) * tiles }, bucket);
    return { surface };
  }

  private evict(): void {
    while (this.chunks.size > maxChunks) {
      const [oldest, chunk] = this.chunks.entries().next().value as [string, Chunk];
      release(chunk.surface);
      this.chunks.delete(oldest);
    }
  }
}

function release(surface: Surface): void {
  surface.width = 0;
  surface.height = 0;
}
