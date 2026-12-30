/**
 * Ground under the sprites: a warm dark background with patches and pebbles on which shadows and dark bodies are visible.
 * The texture is computed in code once and repeats seamlessly, so it depends on neither the game nor the atlas.
 */
export const groundColor = '#37312a';
export const groundGridColor = '#443d34';

/** Texture side in pixels and how many tiles it covers. */
const texturePx = 512;
const textureTiles = 16;

type Surface = HTMLCanvasElement | OffscreenCanvas;
let cached: Surface | null | undefined;

/** Pseudo-random number 0…1 from integer coordinates: the same in every run. */
function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Smoothed noise with a period of `cells`, so the texture edges meet. */
function noise(u: number, v: number, cells: number, seed: number): number {
  const x = u * cells;
  const y = v * cells;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = (x - x0) ** 2 * (3 - 2 * (x - x0));
  const fy = (y - y0) ** 2 * (3 - 2 * (y - y0));
  const at = (dx: number, dy: number) => hash((x0 + dx) % cells, (y0 + dy) % cells, seed);
  const top = at(0, 0) + (at(1, 0) - at(0, 0)) * fx;
  const bottom = at(0, 1) + (at(1, 1) - at(0, 1)) * fx;
  return top + (bottom - top) * fy;
}

/** RGBA ground pixels; separate from Canvas so that a test can check the joints and the repeatability. */
export function groundPixels(size = texturePx): Uint8ClampedArray {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      const patches = noise(u, v, 5, 1) * 0.55 + noise(u, v, 13, 2) * 0.30 + noise(u, v, 37, 3) * 0.15;
      const grain = noise(u, v, 128, 4) * 0.6 + hash(x, y, 5) * 0.4;
      // Pebbles are the rare light peaks of the fine noise.
      const pebble = Math.max(0, noise(u, v, 90, 6) - 0.86) * 120;
      const light = (patches - 0.5) * 30 + (grain - 0.5) * 11 + pebble;
      const dry = (noise(u, v, 7, 7) - 0.5) * 8;
      const i = (y * size + x) * 4;
      data[i] = 55 + light + dry;
      data[i + 1] = 49 + light * 0.94;
      data[i + 2] = 42 + light * 0.84 - dry;
      data[i + 3] = 255;
    }
  }
  return data;
}

function texture(): Surface | null {
  if (cached !== undefined) return cached;
  cached = null;
  const surface: Surface | null = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(texturePx, texturePx)
    : typeof document === 'undefined' ? null : Object.assign(document.createElement('canvas'), { width: texturePx, height: texturePx });
  const ctx = surface?.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;
  if (!surface || !ctx?.createImageData) return cached;
  const image = ctx.createImageData(texturePx, texturePx);
  image.data.set(groundPixels());
  ctx.putImageData(image, 0, 0);
  cached = surface;
  return cached;
}

/** Tiles the texture over the visible area; the context is already in tile units. */
export function drawGround(ctx: CanvasRenderingContext2D, view: { x0: number; y0: number; x1: number; y1: number }, scale: number): void {
  ctx.fillStyle = groundColor;
  ctx.fillRect(view.x0, view.y0, view.x1 - view.x0, view.y1 - view.y0);
  const image = scale < 2 ? null : texture();
  // From far away the patches blend into a flat colour: copies would cost time with no visible benefit.
  if (!image) return;
  // A one-pixel overlap hides the anti-aliasing gaps between adjacent copies.
  const side = textureTiles + 1 / scale;
  for (let y = Math.floor(view.y0 / textureTiles) * textureTiles; y < view.y1; y += textureTiles) {
    for (let x = Math.floor(view.x0 / textureTiles) * textureTiles; x < view.x1; x += textureTiles) {
      ctx.drawImage(image, x, y, side, side);
    }
  }
}
