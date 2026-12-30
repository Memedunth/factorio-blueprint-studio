import type { SpatialBlueprintIR } from '@fbs/ir';
import { Canvas2DRenderer } from './Canvas2DRenderer';
import type { RailwayGraphics } from './railway';
import type { EntitySkin } from './skin';
import type { TileRect } from './spatialIndex';
import type { EntityResolver } from './types';

/** A terrain image: 256 × 256 points, each point of level `n` is a square of 2ⁿ tiles. */
export const terrainTilePx = 256;
const maxTerrainLevel = 6;
const minScale = 1 / 48;
const maxScale = 64;

/** Map terrain. An image that does not exist yet is not returned by the source; it orders it and then asks to `refresh()`. */
export interface MapTerrain {
  image(level: number, cx: number, cy: number): CanvasImageSource | undefined;
}

/** A blueprint on the map: the player's base or a block they are placing. */
export interface SiteMapLayer {
  readonly id: string;
  readonly blueprint: SpatialBlueprintIR;
  /** The map tile under the top left corner. */
  readonly x: number;
  readonly y: number;
  readonly movable: boolean;
  /** Frame: selected, with a warning, forbidden. Without the field, no frame. */
  readonly frame?: 'selected' | 'warning' | 'blocked';
}

export interface SiteMapLabel {
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly color: string;
}

/** A frame around a building: the selected one or one the page asks about. It stays visible from far away. */
export interface SiteMapOutline {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly kind: 'selected' | 'question';
}

export interface SiteMapOptions {
  resolveEntity: EntityResolver;
  createSkin: () => EntitySkin;
  railway?: RailwayGraphics;
  /** The accessible name of the canvas. */
  label: string;
  /** A blueprint that can be moved was clicked, or the click missed all of them (`null`); `tile` is the map tile under the cursor. */
  onSelect?: (id: string | null, tile: { x: number; y: number }) => void;
  /** A blueprint is being dragged: the desired corner in tiles, not yet snapped to the grid. */
  onDrag?: (id: string, x: number, y: number) => void;
  onHover?: (tile: { x: number; y: number } | null) => void;
  onCamera?: (camera: { x: number; y: number; scale: number }) => void;
}

const frameColors = { selected: '#6fe3ff', warning: '#ffd36e', blocked: '#ff737b' } as const;
const backdrop = '#14120f';

/** The level of terrain images for a scale in device pixels per tile. */
export function terrainLevel(devicePxPerTile: number): number {
  return Math.min(maxTerrainLevel, Math.max(0, Math.round(-Math.log2(devicePxPerTile))));
}

/**
 * The game map with blueprints over it: terrain by seed, the player's base, blocks. The blueprints themselves are drawn
 * by `Canvas2DRenderer` with the same skin as on the rest of the site; here are the camera, layer order and dragging.
 */
export class SiteMapRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private observer: ResizeObserver | null = null;
  private terrain: MapTerrain | null = null;
  private layers: readonly SiteMapLayer[] = [];
  private painters = new Map<string, { blueprint: SpatialBlueprintIR; painter: Canvas2DRenderer }>();
  private marks: ReadonlyArray<{ readonly x: number; readonly y: number }> = [];
  private labels: readonly SiteMapLabel[] = [];
  private outlines: readonly SiteMapOutline[] = [];
  private grid: { width: number; height: number; x: number; y: number } | null = null;
  private width = 0;
  private height = 0;
  private scale = 2;
  /** The map tile in the center of the canvas: resizing the window does not shift it. */
  private centerX = 0;
  private centerY = 0;
  private frameRequest = 0;
  private drag: { pointer: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean; layer?: { id: string; x: number; y: number } } | null = null;

  constructor(private readonly options: SiteMapOptions) {}

  mount(container: HTMLElement): void {
    this.destroy();
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;cursor:grab';
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-label', this.options.label);
    container.appendChild(canvas);
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('pointerdown', this.onDown);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerleave', this.onLeave);
    canvas.addEventListener('lostpointercapture', this.onUp);
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(container);
    this.resize();
  }

  destroy(): void {
    if (this.frameRequest) cancelAnimationFrame(this.frameRequest);
    this.frameRequest = 0;
    this.observer?.disconnect();
    this.observer = null;
    this.canvas?.remove();
    this.canvas = null;
    this.context = null;
    this.drag = null;
    for (const { painter } of this.painters.values()) painter.destroy();
    this.painters.clear();
  }

  setTerrain(terrain: MapTerrain | null): void {
    this.terrain = terrain;
    this.refresh();
  }

  setLayers(layers: readonly SiteMapLayer[]): void {
    this.layers = layers;
    const ids = new Set(layers.map(({ id }) => id));
    for (const id of [...this.painters.keys()]) if (!ids.has(id)) this.painters.delete(id);
    this.refresh();
  }

  /** Tiles on which the selected blueprint will not fit. */
  setMarks(marks: ReadonlyArray<{ readonly x: number; readonly y: number }>): void {
    this.marks = marks;
    this.refresh();
  }

  setLabels(labels: readonly SiteMapLabel[]): void {
    this.labels = labels;
    this.refresh();
  }

  setOutlines(outlines: readonly SiteMapOutline[]): void {
    this.outlines = outlines;
    this.refresh();
  }

  /** Lines of the grid blocks snap to; `null` means no lines. */
  setGrid(grid: { width: number; height: number; x: number; y: number } | null): void {
    this.grid = grid;
    this.refresh();
  }

  get camera(): { x: number; y: number; scale: number } {
    return { x: this.centerX, y: this.centerY, scale: this.scale };
  }

  setCamera(camera: { x: number; y: number; scale?: number }): void {
    this.centerX = camera.x;
    this.centerY = camera.y;
    if (camera.scale !== undefined) this.scale = Math.min(maxScale, Math.max(minScale, camera.scale));
    this.moved();
  }

  /** Shows a map rectangle in full. */
  focus({ x0, y0, x1, y1 }: TileRect): void {
    const scale = Math.min(24, this.width * 0.8 / Math.max(1, x1 - x0), this.height * 0.8 / Math.max(1, y1 - y0)) || this.scale;
    this.setCamera({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, scale });
  }

  zoomBy(factor: number): void {
    this.setCamera({ ...this.camera, scale: this.scale * factor });
  }

  refresh(): void {
    if (!this.canvas || this.frameRequest) return;
    this.frameRequest = requestAnimationFrame(() => {
      this.frameRequest = 0;
      this.draw();
    });
  }

  private moved(): void {
    this.options.onCamera?.(this.camera);
    this.refresh();
  }

  private readonly resize = (): void => {
    const { canvas } = this;
    if (!canvas) return;
    const { width, height } = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    this.width = width;
    this.height = height;
    this.refresh();
  };

  private toTile(event: { readonly clientX: number; readonly clientY: number }): { x: number; y: number } {
    const bounds = this.canvas!.getBoundingClientRect();
    return {
      x: this.centerX + (event.clientX - bounds.left - this.width / 2) / this.scale,
      y: this.centerY + (event.clientY - bounds.top - this.height / 2) / this.scale
    };
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const at = this.toTile(event);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
    const next = Math.min(maxScale, Math.max(minScale, this.scale * Math.exp(-event.deltaY * unit * 0.0015)));
    const ratio = this.scale / next;
    this.centerX = at.x - (at.x - this.centerX) * ratio;
    this.centerY = at.y - (at.y - this.centerY) * ratio;
    this.scale = next;
    this.moved();
  };

  /** The topmost movable blueprint under a tile. */
  private layerAt(x: number, y: number): SiteMapLayer | undefined {
    return [...this.layers].reverse().find((layer) => layer.movable && x >= layer.x && y >= layer.y
      && x < layer.x + layer.blueprint.width && y < layer.y + layer.blueprint.height);
  }

  private readonly onDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !this.canvas || this.drag) return;
    const at = this.toTile(event);
    const layer = this.layerAt(at.x, at.y);
    this.drag = {
      pointer: event.pointerId, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false,
      ...(layer && { layer: { id: layer.id, x: layer.x, y: layer.y } })
    };
    this.canvas.setPointerCapture(event.pointerId);
    this.canvas.style.cursor = layer ? 'move' : 'grabbing';
    if (layer) this.options.onSelect?.(layer.id, { x: Math.floor(at.x), y: Math.floor(at.y) });
  };

  private readonly onMove = (event: PointerEvent): void => {
    const { drag } = this;
    if (!this.canvas) return;
    const at = this.toTile(event);
    if (!drag || drag.pointer !== event.pointerId) {
      this.canvas.style.cursor = this.layerAt(at.x, at.y) ? 'move' : 'grab';
      this.options.onHover?.({ x: Math.floor(at.x), y: Math.floor(at.y) });
      return;
    }
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
    drag.moved = true;
    if (drag.layer) {
      this.options.onDrag?.(drag.layer.id, drag.layer.x + (event.clientX - drag.startX) / this.scale, drag.layer.y + (event.clientY - drag.startY) / this.scale);
    } else {
      this.centerX -= (event.clientX - drag.lastX) / this.scale;
      this.centerY -= (event.clientY - drag.lastY) / this.scale;
      this.moved();
    }
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
  };

  private readonly onUp = (event: PointerEvent): void => {
    const { drag } = this;
    if (!drag || drag.pointer !== event.pointerId) return;
    this.drag = null;
    if (this.canvas) this.canvas.style.cursor = 'grab';
    if (drag.moved || drag.layer) return;
    const at = this.toTile({ clientX: drag.startX, clientY: drag.startY });
    this.options.onSelect?.(null, { x: Math.floor(at.x), y: Math.floor(at.y) });
  };

  private readonly onLeave = (): void => {
    if (!this.drag) this.options.onHover?.(null);
  };

  private painterOf({ id, blueprint }: SiteMapLayer): Canvas2DRenderer {
    const known = this.painters.get(id);
    if (known?.blueprint === blueprint) return known.painter;
    const { resolveEntity, createSkin, railway } = this.options;
    const painter = known?.painter ?? new Canvas2DRenderer(resolveEntity, {}, { skin: createSkin(), ...(railway && { railway }) });
    painter.render(blueprint, []);
    this.painters.set(id, { blueprint, painter });
    return painter;
  }

  private draw(): void {
    const { canvas, context: ctx, width, height, scale } = this;
    if (!canvas || !ctx || !width || !height) return;
    const pixelRatio = canvas.width / width;
    const x = width / 2 - this.centerX * scale;
    const y = height / 2 - this.centerY * scale;
    const view: TileRect = { x0: -x / scale, y0: -y / scale, x1: (width - x) / scale, y1: (height - y) / scale };
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = backdrop;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (this.terrain) this.drawTerrain(ctx, this.terrain, view, x * pixelRatio, y * pixelRatio, scale * pixelRatio);
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    this.drawLines(ctx, view, x, y);
    let pending = false;
    for (const layer of this.layers) {
      const camera = { x: x + layer.x * scale, y: y + layer.y * scale, scale, pixelRatio };
      if (this.painterOf(layer).paintLayer(ctx, camera, width, height)) pending = true;
    }
    if (this.marks.length) {
      ctx.fillStyle = 'rgba(255, 64, 72, 0.6)';
      const size = Math.max(scale, 1.5);
      for (const mark of this.marks) ctx.fillRect(x + mark.x * scale, y + mark.y * scale, size, size);
    }
    for (const { x: left, y: top, blueprint, frame } of this.layers) {
      if (!frame) continue;
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#000a';
      const box = [x + left * scale - 2, y + top * scale - 2, blueprint.width * scale + 4, blueprint.height * scale + 4] as const;
      ctx.strokeRect(box[0] - 1.5, box[1] - 1.5, box[2] + 3, box[3] + 3);
      ctx.strokeStyle = frameColors[frame];
      ctx.strokeRect(...box);
    }
    this.drawOutlines(ctx, x, y);
    this.drawSpawn(ctx, x, y);
    this.drawLabels(ctx, x, y);
    if (pending) this.refresh();
  }

  private drawOutlines(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    for (const { x: left, y: top, width, height, kind } of this.outlines) {
      const [w, h] = [Math.max(10, width * this.scale + 4), Math.max(10, height * this.scale + 4)];
      const [cx, cy] = [x + (left + width / 2) * this.scale, y + (top + height / 2) * this.scale];
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#000b';
      ctx.strokeRect(cx - w / 2, cy - h / 2, w, h);
      ctx.lineWidth = 2;
      ctx.strokeStyle = kind === 'question' ? frameColors.warning : frameColors.selected;
      ctx.strokeRect(cx - w / 2, cy - h / 2, w, h);
    }
  }

  private drawTerrain(ctx: CanvasRenderingContext2D, terrain: MapTerrain, view: TileRect, x: number, y: number, scale: number): void {
    const level = terrainLevel(scale);
    const side = terrainTilePx * 2 ** level;
    ctx.imageSmoothingEnabled = scale * 2 ** level < 1;
    for (let cy = Math.floor(view.y0 / side); cy * side < view.y1; cy++) {
      for (let cx = Math.floor(view.x0 / side); cx * side < view.x1; cx++) {
        const left = Math.round(x + cx * side * scale);
        const top = Math.round(y + cy * side * scale);
        const w = Math.round(x + (cx + 1) * side * scale) - left;
        const h = Math.round(y + (cy + 1) * side * scale) - top;
        const image = terrain.image(level, cx, cy);
        if (image) {
          ctx.drawImage(image, left, top, w, h);
          continue;
        }
        // While an image is being computed, a part of a coarser one stands in its place, if there is one already.
        const factor = 4;
        if (level + 2 > maxTerrainLevel) continue;
        const coarse = terrain.image(level + 2, Math.floor(cx / factor), Math.floor(cy / factor));
        const part = terrainTilePx / factor;
        if (coarse) ctx.drawImage(coarse, (cx - Math.floor(cx / factor) * factor) * part, (cy - Math.floor(cy / factor) * factor) * part, part, part, left, top, w, h);
      }
    }
    ctx.imageSmoothingEnabled = true;
  }

  private drawLines(ctx: CanvasRenderingContext2D, view: TileRect, x: number, y: number): void {
    const { scale, width, height } = this;
    const lines = (stepX: number, stepY: number, atX: number, atY: number, color: string) => {
      ctx.beginPath();
      for (let at = atX + Math.ceil((view.x0 - atX) / stepX) * stepX; at <= view.x1; at += stepX) {
        const px = Math.round(x + at * scale) + 0.5;
        ctx.moveTo(px, 0);
        ctx.lineTo(px, height);
      }
      for (let at = atY + Math.ceil((view.y0 - atY) / stepY) * stepY; at <= view.y1; at += stepY) {
        const py = Math.round(y + at * scale) + 0.5;
        ctx.moveTo(0, py);
        ctx.lineTo(width, py);
      }
      ctx.lineWidth = 1;
      ctx.strokeStyle = color;
      ctx.stroke();
    };
    if (scale >= 12) lines(1, 1, 0, 0, 'rgba(0, 0, 0, 0.14)');
    const { grid } = this;
    if (grid && Math.min(grid.width, grid.height) > 1 && Math.min(grid.width, grid.height) * scale >= 14) {
      lines(grid.width, grid.height, grid.x, grid.y, 'rgba(255, 176, 79, 0.45)');
    }
  }

  /** The player spawn point: (0, 0) of the map. */
  private drawSpawn(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#000b';
    for (const [style, line] of [['#000b', 4], ['#fff', 2]] as const) {
      ctx.strokeStyle = style;
      ctx.lineWidth = line;
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, 2 * Math.PI);
      ctx.moveTo(x - 11, y);
      ctx.lineTo(x + 11, y);
      ctx.moveTo(x, y - 11);
      ctx.lineTo(x, y + 11);
      ctx.stroke();
    }
  }

  private drawLabels(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    if (this.scale > 12) return;
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const taken: TileRect[] = [];
    for (const { x: at, y: top, text, color } of this.labels) {
      // Above the deposit, not on it: a small deposit would otherwise hide under its own label.
      const [cx, cy] = [x + at * this.scale, y + top * this.scale - 18];
      const half = ctx.measureText(text).width / 2 + 13;
      const box = { x0: cx - half, y0: cy - 10, x1: cx + half, y1: cy + 10 };
      if (box.x1 < 0 || box.y1 < 0 || box.x0 > this.width || box.y0 > this.height) continue;
      // Labels go from the most important: a smaller one that would overlap it is not shown.
      if (taken.some((other) => box.x0 < other.x1 && other.x0 < box.x1 && box.y0 < other.y1 && other.y0 < box.y1)) continue;
      taken.push(box);
      ctx.fillStyle = 'rgba(20, 18, 15, 0.82)';
      ctx.beginPath();
      ctx.roundRect(box.x0, box.y0, box.x1 - box.x0, 20, 5);
      ctx.fill();
      ctx.fillStyle = color;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1;
      ctx.fillRect(box.x0 + 6, cy - 4, 8, 8);
      ctx.strokeRect(box.x0 + 5.5, cy - 4.5, 9, 9);
      ctx.fillStyle = '#f0eadf';
      ctx.fillText(text, box.x0 + 20, cy + 0.5);
    }
  }
}
