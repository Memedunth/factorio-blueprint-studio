import type { IBlueprintRenderer, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { cameraKey } from './cameraKeys';
import { LayerCache } from './layerCache';
import type { Camera } from './layerCache';
import { drawLaneCells, overlayKey, overlayShade } from './overlay';
import type { LaneOverlay, LaneOverlayCell } from './overlay';
import { PointerGestures } from './pointerGestures';
import type { ScreenPoint } from './pointerGestures';
import type { EntitySkin, SkinFrame } from './skin';
import { drawRailwayMap, railwayDrawEntities } from './railway';
import type { RailwayGraphics } from './railway';
import { SchematicSkin } from './skins/schematic';
import { SpatialIndex } from './spatialIndex';
import type { TileRect } from './spatialIndex';
import type { DetailLevel, DrawEntity, EntityHover, EntityResolver, RendererLabels } from './types';

const circuitColors: Partial<Record<number, string>> = { 1: '#ff6269', 2: '#75e68a', 3: '#ff6269', 4: '#75e68a' };
const issueColors = { warning: '#ffd36e', error: '#ff737b' } as const;
const focusColor = '#6fe3ff';
/** The largest scale the camera zooms in to when showing a spot on the blueprint. */
const focusMaxScale = 48;
const exportChunkPx = 512;
const exportSliceMs = 12;
export const drawingBackground = '#14191f';
/** Floor tiles (platform foundation): noticeably lighter than the background and grid, so that the ship's shape is visible. */
export const floorColor = '#5c6977';
/** Other floors: concrete under tracks is darker than platform foundation, so that rails and belts on it are readable. */
const floorColors: Readonly<Record<string, string>> = {
  concrete: '#454b50', 'refined-concrete': '#565b5f', 'stone-path': '#4f463a', 'refined-hazard-concrete-left': '#a5842c'
};
export const floorColorOf = (prototypeId: string): string => (Object.hasOwn(floorColors, prototypeId) ? floorColors[prototypeId]! : floorColor);
const floorSeamColor = '#46515d';

const defaultLabels: RendererLabels = {
  empty: 'Production block blueprint',
  blueprint: (label, width, height) => `Blueprint “${label}”, ${width} × ${height} tiles`
};
const fitPadding = 32;
/** Level-of-detail boundaries in CSS pixels per tile. */
export const detailThresholds = { mid: 4, near: 16 } as const;

export interface RendererOptions {
  /** Entity skin; by default, the fallback scheme without textures. */
  skin?: EntitySkin;
  /** Called when the cursor hovers over an entity or leaves it; a tap on an entity does the same. */
  onHover?: (hover: EntityHover | null) => void;
  /** Rail shapes and rolling stock sizes; without them a rail is drawn by its footprint. */
  railway?: RailwayGraphics;
}

/** A solid run of identical floor tiles: tiles `x0` … `x1 − 1` of row `y`. */
interface FloorRun { y: number; x0: number; x1: number; color: string }

/** Tiles are merged into runs: a platform foundation has thousands of tiles, while only tens of rectangles need drawing. */
function floorRuns(tiles: SpatialBlueprintIR['tiles']): FloorRun[] {
  const runs: FloorRun[] = [];
  for (const { prototypeId, tx, ty } of [...tiles ?? []].sort((a, b) => a.ty - b.ty || a.tx - b.tx)) {
    const last = runs.at(-1);
    const color = floorColorOf(prototypeId);
    if (last && last.y === ty && last.color === color && tx <= last.x1) last.x1 = Math.max(last.x1, tx + 1);
    else runs.push({ y: ty, x0: tx, x1: tx + 1, color });
  }
  return runs;
}

/** The railway takes no part in finding belt and pipe neighbors or in the tooltip under the cursor. */
const notRailway = (entity: DrawEntity) => entity.railway === undefined;

/** A spot on the blueprint to move the camera to: a tile, entities or both. */
export interface FocusTarget {
  tile?: { tx: number; ty: number };
  entityIds?: readonly number[];
  /** A rectangular area in tiles, for example a block inside a single factory. */
  area?: { tx: number; ty: number; width: number; height: number };
}

export function detailLevel(pxPerTile: number): DetailLevel {
  return pxPerTile < detailThresholds.mid ? 'far' : pxPerTile < detailThresholds.near ? 'mid' : 'near';
}

/**
 * The Canvas 2D blueprint renderer. The camera, draw order, culling and caching are here; the look of entities is in the
 * skin (`EntitySkin`).
 *
 * Redraws are merged into one `requestAnimationFrame` frame. Far away the whole plan is drawn as one image of map
 * colors, and closer in as chunks that are cached per scale and only copied while panning.
 */
export class Canvas2DRenderer implements IBlueprintRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private observer: ResizeObserver | null = null;
  private blueprint: SpatialBlueprintIR | null = null;
  private entities: DrawEntity[] = [];
  private entitiesById = new Map<number, DrawEntity>();
  private index = new SpatialIndex([]);
  private floor: FloorRun[] = [];
  private issues: ValidationIssue[] = [];
  private issueByEntity = new Map<number, ValidationIssue['severity']>();
  private width = 0;
  private height = 0;
  private scale = 1;
  private fitScale = 1;
  private x = 0;
  private y = 0;
  private fitted = true;
  private gestures: PointerGestures | null = null;
  private hovered: DrawEntity | null = null;
  private overlayCells: Map<number, LaneOverlayCell> | null = null;
  private highlight: TileRect | null = null;
  private frameRequest = 0;
  private skin: EntitySkin;
  private readonly cache: LayerCache;
  private readonly labels: RendererLabels;
  private readonly onHover?: (hover: EntityHover | null) => void;
  private readonly railway?: RailwayGraphics;
  /** Duration of the last frame in milliseconds (for measurements). */
  lastFrameMs = 0;

  constructor(
    private readonly resolveEntity: EntityResolver,
    labels: Partial<RendererLabels> = {},
    options: RendererOptions = {}
  ) {
    this.labels = { ...defaultLabels, ...labels };
    this.skin = options.skin ?? new SchematicSkin();
    this.onHover = options.onHover;
    this.railway = options.railway;
    this.cache = new LayerCache(createCanvas);
  }

  /** Changes the skin without rebuilding the blueprint. */
  setSkin(skin: EntitySkin): void {
    this.skin = skin;
    this.skin.prepare(this.entities, this.lookup);
    this.cache.clear();
    this.invalidate();
  }

  /**
   * Turns the lane load overlay on or off (`null`). The chunk cache is redrawn once, then panning again only copies
   * finished chunks.
   */
  setOverlay(overlay: LaneOverlay | null): void {
    const cells = overlay ? new Map(overlay.cells.map((cell) => [overlayKey(cell.tx, cell.ty), cell])) : null;
    if (!cells && !this.overlayCells) return;
    this.overlayCells = cells;
    this.cache.clear();
    this.invalidate();
  }

  /**
   * Moves the camera to a tile or entities and outlines them. Returns `false` if there is no such spot on the blueprint.
   * The outline stays until the next call or a new blueprint; `focus(null)` removes it.
   */
  focus(target: FocusTarget | null): boolean {
    const rect = target && this.blueprint ? this.targetRect(target) : null;
    this.highlight = rect;
    if (!rect) {
      this.invalidate();
      return false;
    }
    const w = rect.x1 - rect.x0;
    const h = rect.y1 - rect.y0;
    const padding = Math.min(fitPadding, this.width / 8, this.height / 8);
    const fitting = Math.min((this.width - 2 * padding) / (w + 6), (this.height - 2 * padding) / (h + 6));
    this.scale = Math.max(this.fitScale, Math.min(focusMaxScale, fitting || focusMaxScale));
    this.x = this.width / 2 - (rect.x0 + w / 2) * this.scale;
    this.y = this.height / 2 - (rect.y0 + h / 2) * this.scale;
    this.fitted = false;
    this.invalidate();
    return true;
  }

  private targetRect({ tile, entityIds, area }: FocusTarget): TileRect | null {
    let rect: TileRect | null = null;
    const grow = (x0: number, y0: number, x1: number, y1: number) => {
      rect = rect ? { x0: Math.min(rect.x0, x0), y0: Math.min(rect.y0, y0), x1: Math.max(rect.x1, x1), y1: Math.max(rect.y1, y1) }
        : { x0, y0, x1, y1 };
    };
    for (const id of entityIds ?? []) {
      const entity = this.entitiesById.get(id);
      if (entity) grow(entity.tx, entity.ty, entity.tx + entity.width, entity.ty + entity.height);
    }
    if (tile) grow(tile.tx, tile.ty, tile.tx + 1, tile.ty + 1);
    if (area && area.width > 0 && area.height > 0) grow(area.tx, area.ty, area.tx + area.width, area.ty + area.height);
    return rect;
  }

  mount(container: HTMLElement): void {
    this.destroy();
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;cursor:grab';
    canvas.tabIndex = 0;
    // The arrows belong to the canvas: screen readers would otherwise keep them.
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-label', this.labels.empty);
    container.appendChild(canvas);
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('keydown', this.onKey);
    this.gestures = new PointerGestures(canvas, {
      press: (_, isTouch) => {
        if (!this.blueprint) return false;
        canvas.style.cursor = 'grabbing';
        if (!isTouch) this.setHover(null);
        return true;
      },
      drag: (to, from) => this.pinch(from, to, 1),
      pinchStart: () => this.setHover(null),
      pinch: this.pinch,
      click: (at, isTouch) => {
        if (isTouch) this.hoverAt(at);
      },
      release: () => {
        canvas.style.cursor = 'grab';
      },
      hover: this.hoverAt,
      leave: () => this.setHover(null)
    }, 0);
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(container);
    window.addEventListener('resize', this.resize);
    window.addEventListener('pointerdown', this.onPressElsewhere);
    this.resize();
  }

  render(bp: SpatialBlueprintIR, issues: ValidationIssue[]): void {
    const before = this.blueprint;
    const changed = before !== bp;
    // Another version of the same drawing: the player compares one place in both.
    const isVersion = before !== null && before.id === bp.id && before.width === bp.width && before.height === bp.height && before.entities.length === bp.entities.length;
    this.blueprint = bp;
    if (changed) {
      // Draw order: the entity's bottom edge, then the left one. Tall sprites overlap those behind them.
      const railway = bp.rails?.length || bp.rollingStock?.length
        ? railwayDrawEntities(bp.rails ?? [], bp.rollingStock ?? [], this.railway) : [];
      const entities = bp.entities.map((entity): DrawEntity => ({ ...entity, ...this.resolveEntity(entity.prototypeId, entity.dir) }));
      this.entities = (railway.length ? [...entities, ...railway] : entities)
        .sort((a, b) => (a.ty + a.height) - (b.ty + b.height) || a.tx - b.tx || a.id - b.id);
      this.entitiesById = new Map(this.entities.map((entity) => [entity.id, entity]));
      this.index = new SpatialIndex(this.entities);
      this.floor = floorRuns(bp.tiles);
      this.skin.prepare(this.entities, this.lookup);
      this.setHover(null);
      this.highlight = null;
    }
    this.issues = issues.filter((issue) => !issue.blockId || issue.blockId === bp.id);
    this.issueByEntity.clear();
    for (const { severity, entityIds } of this.issues) {
      for (const id of entityIds ?? []) {
        if (this.issueByEntity.get(id) !== 'error') this.issueByEntity.set(id, severity);
      }
    }
    this.cache.clear();
    this.canvas?.setAttribute('aria-label', this.labels.blueprint(bp.label, bp.width, bp.height));
    if (changed && !isVersion) this.resetViewport();
    else this.invalidate();
  }

  private readonly lookup = (tx: number, ty: number) => this.index.at(tx + 0.5, ty + 0.5, notRailway);

  resetViewport(): void {
    this.fitted = true;
    this.fit();
    this.invalidate();
  }

  destroy(): void {
    if (!this.canvas) return;
    if (this.frameRequest && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.frameRequest);
    this.frameRequest = 0;
    this.observer?.disconnect();
    this.observer = null;
    window.removeEventListener('resize', this.resize);
    window.removeEventListener('pointerdown', this.onPressElsewhere);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('keydown', this.onKey);
    this.gestures?.detach();
    this.gestures = null;
    this.canvas.remove();
    this.canvas = null;
    this.context = null;
    this.cache.clear();
  }

  /** Draws a pending frame immediately (for measurements and tests). */
  flush(): void {
    if (!this.frameRequest) return;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.frameRequest);
    this.frameRequest = 0;
    this.draw();
  }

  private invalidate(): void {
    if (!this.canvas) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.draw();
      return;
    }
    if (this.frameRequest) return;
    this.frameRequest = requestAnimationFrame(() => {
      this.frameRequest = 0;
      this.draw();
    });
  }

  private fit(): void {
    const width = Math.max(1, this.blueprint?.width ?? 0);
    const height = Math.max(1, this.blueprint?.height ?? 0);
    const padding = Math.min(fitPadding, this.width / 8, this.height / 8);
    this.fitScale = Math.min(42, (this.width - 2 * padding) / width, (this.height - 2 * padding) / height) || 1;
    this.scale = this.blueprint ? this.fitScale : 24;
    this.x = (this.width - width * this.scale) / 2;
    this.y = (this.height - height * this.scale) / 2;
  }

  private resize = (): void => {
    const canvas = this.canvas;
    if (!canvas) return;
    const { width, height } = canvas.getBoundingClientRect();
    const pixelRatio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * pixelRatio);
    const pixelHeight = Math.round(height * pixelRatio);
    if (pixelWidth !== canvas.width) canvas.width = pixelWidth;
    if (pixelHeight !== canvas.height) canvas.height = pixelHeight;
    // The building moves away from the tooltip that a tap has left open: a phone was turned.
    if (width !== this.width || height !== this.height) this.setHover(null);
    this.x += (width - this.width) / 2;
    this.y += (height - this.height) / 2;
    this.width = width;
    this.height = height;
    if (this.fitted) this.fit();
    this.invalidate();
  };

  /** Moves the view by CSS pixels: with a positive `dx` the blueprint goes to the left. */
  panBy(dx: number, dy: number): void {
    this.moveView({ x: dx, y: dy }, { x: 0, y: 0 }, 1);
  }

  /** Changes the scale around the middle of the canvas. */
  zoomBy(factor: number): void {
    const middle = { x: this.width / 2, y: this.height / 2 };
    this.moveView(middle, middle, factor);
  }

  /** What was under `from` (CSS pixels of the canvas) comes under `to`, `factor` times larger. */
  private moveView(from: ScreenPoint, to: ScreenPoint, factor: number): void {
    if (!this.blueprint) return;
    const next = Math.min(128, Math.max(this.fitScale / 4, this.scale * factor));
    const ratio = next / this.scale;
    this.x = to.x - (from.x - this.x) * ratio;
    this.y = to.y - (from.y - this.y) * ratio;
    this.scale = next;
    this.fitted = false;
    this.invalidate();
  }

  private readonly pinch = (from: ScreenPoint, to: ScreenPoint, factor: number): void => {
    this.setHover(null);
    this.moveView(this.toCanvas(from), this.toCanvas(to), factor);
  };

  private toCanvas({ x, y }: ScreenPoint): ScreenPoint {
    const bounds = this.canvas!.getBoundingClientRect();
    return { x: x - bounds.left, y: y - bounds.top };
  }

  private readonly onWheel = (event: WheelEvent): void => {
    if (!this.canvas || !this.blueprint) return;
    event.preventDefault();
    const at = this.toCanvas({ x: event.clientX, y: event.clientY });
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
    this.moveView(at, at, Math.exp(-event.deltaY * unit * 0.0015));
  };

  private readonly onKey = (event: KeyboardEvent): void => {
    const key = this.blueprint && cameraKey(event);
    if (!key) return;
    event.preventDefault();
    this.setHover(null);
    if (key === 'fit') {
      this.highlight = null;
      this.resetViewport();
    } else if ('zoom' in key) this.zoomBy(key.zoom);
    else this.panBy(...key.pan);
  };

  /** What a tap opened has no cursor that leaves the canvas: a press outside closes it. */
  private readonly onPressElsewhere = (event: Event): void => {
    if (event.target !== this.canvas) this.setHover(null);
  };

  private readonly hoverAt = (at: ScreenPoint): void => {
    if (!this.canvas || !this.blueprint || detailLevel(this.scale) === 'far') {
      this.setHover(null);
      return;
    }
    const { x, y } = this.toCanvas(at);
    const entity = this.index.at((x - this.x) / this.scale, (y - this.y) / this.scale, notRailway) ?? null;
    this.setHover(entity, x, y);
  };

  private setHover(entity: DrawEntity | null, x = 0, y = 0): void {
    const changed = entity !== this.hovered;
    this.hovered = entity;
    if (changed) this.invalidate();
    if (entity) this.onHover?.({ entity, x, y });
    else if (changed) this.onHover?.(null);
  }

  private draw(): void {
    const { canvas, context: ctx, width, height, scale, x, y } = this;
    if (!canvas || !ctx || !width || !height) return;
    const started = now();
    const pixelRatio = canvas.width / width;
    ctx.setTransform(pixelRatio, 0, 0, canvas.height / height, 0, 0);
    ctx.fillStyle = drawingBackground;
    ctx.fillRect(0, 0, width, height);

    ctx.translate(x, y);
    ctx.scale(scale, scale);
    const view: TileRect = { x0: -x / scale, y0: -y / scale, x1: (width - x) / scale, y1: (height - y) / scale };
    this.drawGrid(ctx, view, scale);
    if (!this.blueprint) return;
    const level = detailLevel(scale);

    // The map image is always built: closer in it fills the chunks that have not been drawn yet.
    if (level === 'far' || this.cache.available) this.drawMap(ctx, level);
    if (level !== 'far') {
      if (this.cache.available) this.drawChunks(ctx, view, level, pixelRatio);
      else this.drawRegion(ctx, view, { level, pxPerTile: scale, devicePxPerTile: scale * pixelRatio });
    }

    this.drawAnnotations(ctx, level, scale);
    if (this.highlight) {
      const { x0, y0, x1, y1 } = this.highlight;
      const pad = 0.25;
      ctx.lineWidth = 3 / scale;
      ctx.strokeStyle = focusColor;
      ctx.strokeRect(x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad);
    }
    if (this.hovered && level !== 'far') {
      const { tx, ty, width: w, height: h } = this.hovered;
      ctx.lineWidth = 2 / scale;
      ctx.strokeStyle = '#ffffffd9';
      ctx.strokeRect(tx + 0.03, ty + 0.03, w - 0.06, h - 0.06);
    }
    this.lastFrameMs = now() - started;
  }

  /**
   * Draws only the blueprint itself on a foreign canvas (the Map page): without background, grid and notes. `camera` sets
   * where its top left tile lies, in CSS pixels. Returns `true` if a part is not drawn yet and a new frame is needed.
   */
  paintLayer(ctx: CanvasRenderingContext2D, { x, y, scale, pixelRatio }: Camera, width: number, height: number): boolean {
    if (!this.blueprint) return false;
    [this.x, this.y, this.scale] = [x, y, scale];
    const level = detailLevel(scale);
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    const view = clipTo({ x0: -x / scale, y0: -y / scale, x1: (width - x) / scale, y1: (height - y) / scale }, this.blueprint, this.skin.overdraw + 2);
    let pending = false;
    if (view) {
      if (level === 'far' || this.cache.available) this.drawMap(ctx, level);
      if (level !== 'far') {
        if (this.cache.available) pending = this.drawChunks(ctx, view, level, pixelRatio);
        else this.drawRegion(ctx, view, { level, pxPerTile: scale, devicePxPerTile: scale * pixelRatio });
      }
    }
    ctx.restore();
    return pending;
  }

  /** Draws a finished blueprint into an offscreen area. The context origin is the top left tile. */
  async paintForExport(ctx: CanvasRenderingContext2D, bounds: TileRect, scale: number, signal?: AbortSignal): Promise<void> {
    if (!this.blueprint) throw new Error('No blueprint to render');
    signal?.throwIfAborted();
    const frame: SkinFrame = { level: detailLevel(scale), pxPerTile: scale, devicePxPerTile: scale };
    const { x0, y0, x1, y1 } = bounds;
    ctx.save();
    try {
      ctx.beginPath();
      ctx.rect(x0, y0, x1 - x0, y1 - y0);
      ctx.clip();
      ctx.save();
      try {
        ctx.scale(scale, scale);
        this.drawGrid(ctx, toTiles(bounds, scale), scale);
      } finally {
        ctx.restore();
      }
      await this.drawExportChunks(ctx, bounds, frame, signal);
      ctx.scale(scale, scale);
      this.drawAnnotations(ctx, frame.level, scale);
    } finally {
      ctx.restore();
    }
  }

  private async drawExportChunks(ctx: CanvasRenderingContext2D, bounds: TileRect, frame: SkinFrame, signal?: AbortSignal): Promise<void> {
    const scale = frame.pxPerTile;
    const margin = Math.max(this.skin.overdraw, 1 / scale);
    let started = now();
    for (let y = bounds.y0; y < bounds.y1; y += exportChunkPx) {
      for (let x = bounds.x0; x < bounds.x1; x += exportChunkPx) {
        if (now() - started > exportSliceMs) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          signal?.throwIfAborted();
          started = now();
        }
        const right = Math.min(x + exportChunkPx, bounds.x1);
        const bottom = Math.min(y + exportChunkPx, bounds.y1);
        ctx.save();
        try {
          // Whole pixels at chunk borders; SpatialIndex accounts for neighboring sprites that stick out past their tiles.
          ctx.beginPath();
          ctx.rect(x, y, right - x, bottom - y);
          ctx.clip();
          ctx.scale(scale, scale);
          const rect = toTiles({ x0: x, y0: y, x1: right, y1: bottom }, scale);
          if (frame.level === 'far') this.drawMapColors(ctx, rect);
          else this.drawRegion(ctx, rect, frame, margin);
        } finally {
          ctx.restore();
        }
      }
    }
  }

  private drawGrid(ctx: CanvasRenderingContext2D, view: TileRect, scale: number): void {
    this.skin.drawBackground?.(ctx, view, scale);
    const step = Math.max(1, 2 ** Math.ceil(Math.log2(8 / scale)));
    ctx.beginPath();
    for (let tile = Math.ceil(view.x0 / step) * step; tile <= view.x1; tile += step) {
      ctx.moveTo(tile, view.y0);
      ctx.lineTo(tile, view.y1);
    }
    for (let tile = Math.ceil(view.y0 / step) * step; tile <= view.y1; tile += step) {
      ctx.moveTo(view.x0, tile);
      ctx.lineTo(view.x1, tile);
    }
    ctx.strokeStyle = this.skin.gridColor ?? '#242d35';
    ctx.lineWidth = 1 / scale;
    ctx.stroke();
  }

  /** Map colors: far away this is the whole plan, closer in an underlay while chunks are still being drawn. */
  private drawMap(ctx: CanvasRenderingContext2D, level: DetailLevel): void {
    const bp = this.blueprint!;
    const map = this.cache.map(bp.width, bp.height, (mapCtx) => this.drawMapColors(mapCtx));
    if (level !== 'far') return;
    if (map) {
      ctx.imageSmoothingEnabled = this.scale < map.pxPerTile;
      ctx.drawImage(map.canvas, 0, 0, bp.width, bp.height);
      ctx.imageSmoothingEnabled = true;
      return;
    }
    this.drawMapColors(ctx);
  }

  /** The floor under all entities, the same in both skins; seams between tiles only close up. */
  private drawFloor(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, rect?: TileRect, seamWidth = 0): void {
    if (!this.floor.length) return;
    const shown = rect ? this.floor.filter(({ y, x0, x1 }) => y < rect.y1 && y + 1 > rect.y0 && x0 < rect.x1 && x1 > rect.x0) : this.floor;
    for (const { y, x0, x1, color } of shown) {
      ctx.fillStyle = color;
      ctx.fillRect(x0, y, x1 - x0, 1);
    }
    if (!seamWidth || !shown.length) return;
    ctx.beginPath();
    for (const { y, x0, x1 } of shown) {
      ctx.moveTo(x0, y + 1);
      ctx.lineTo(x1, y + 1);
      for (let x = x0 + 1; x < x1; x++) {
        ctx.moveTo(x, y);
        ctx.lineTo(x, y + 1);
      }
    }
    ctx.strokeStyle = floorSeamColor;
    ctx.lineWidth = seamWidth;
    ctx.stroke();
  }

  private drawMapColors(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, rect?: TileRect): void {
    this.drawFloor(ctx, rect);
    const visible = rect ? this.index.within(rect) : [...this.entities.keys()];
    // The track lies under everything else: rails first, then the rest in draw order.
    for (const isElevated of [false, true]) for (const index of visible) {
      const entity = this.entities[index]!;
      if (entity.railway?.kind === 'rail' && Boolean(entity.railway.level) === isElevated) drawRailwayMap(ctx, entity);
    }
    for (const index of visible) {
      const entity = this.entities[index]!;
      if (entity.railway) {
        if (entity.railway.kind !== 'rail') drawRailwayMap(ctx, entity);
        continue;
      }
      ctx.fillStyle = this.skin.mapColor(entity);
      ctx.fillRect(entity.tx, entity.ty, entity.width, entity.height);
    }
    if (this.overlayCells) {
      const { width, height } = this.blueprint!;
      ctx.fillStyle = overlayShade;
      ctx.fillRect(0, 0, width, height);
      drawLaneCells(ctx, rect ? this.visibleLaneCells(visible) : this.overlayCells.values(), 0);
    }
  }

  private drawChunks(ctx: CanvasRenderingContext2D, view: TileRect, level: DetailLevel, pixelRatio: number): boolean {
    const devicePxPerTile = this.scale * pixelRatio;
    const pending = this.cache.drawVisible(ctx, view, level, devicePxPerTile, {
      scale: this.scale, x: this.x, y: this.y, pixelRatio
    }, (chunkCtx, rect, bucket) => this.drawRegion(chunkCtx, rect, {
      level, pxPerTile: bucket / pixelRatio, devicePxPerTile: bucket
    }));
    if (pending) this.invalidate();
    return pending;
  }

  /** Draws all entities that may fall into the rectangle, with all passes of the skin. */
  private drawRegion(ctx: CanvasRenderingContext2D, rect: TileRect, frame: SkinFrame, margin = this.skin.overdraw): void {
    const visible = this.index.within({ x0: rect.x0 - margin, y0: rect.y0 - margin, x1: rect.x1 + margin, y1: rect.y1 + margin });
    const { entities, skin } = this;
    this.drawFloor(ctx, rect, frame.level === 'near' ? 1 / frame.pxPerTile : 0);
    if (skin.drawGround) for (const i of visible) skin.drawGround(ctx, entities[i]!, frame);
    if (skin.drawShadow && frame.level === 'near') {
      ctx.globalAlpha = 0.5;
      for (const i of visible) skin.drawShadow(ctx, entities[i]!, frame);
      ctx.globalAlpha = 1;
    }
    for (const i of visible) skin.drawObject(ctx, entities[i]!, frame);
    if (skin.drawOverlay && frame.level === 'near') for (const i of visible) skin.drawOverlay(ctx, entities[i]!, frame);
    if (this.overlayCells) this.drawLaneOverlay(ctx, rect, visible, frame);
    for (const i of visible) {
      const entity = entities[i]!;
      const severity = this.issueByEntity.get(entity.id);
      if (!severity) continue;
      const inset = 0.05;
      ctx.lineWidth = 2 / frame.pxPerTile;
      ctx.strokeStyle = issueColors[severity];
      ctx.strokeRect(entity.tx + inset, entity.ty + inset, entity.width - 2 * inset, entity.height - 2 * inset);
    }
  }

  /** Dims the area and draws the lanes of visible belts in the color of their load. */
  private drawLaneOverlay(ctx: CanvasRenderingContext2D, rect: TileRect, visible: Iterable<number>, frame: SkinFrame): void {
    ctx.fillStyle = overlayShade;
    ctx.fillRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
    const inset = Math.min(0.12, 1 / frame.pxPerTile);
    drawLaneCells(ctx, this.visibleLaneCells(visible), inset);
  }

  private visibleLaneCells(visible: Iterable<number>): LaneOverlayCell[] {
    const cells = this.overlayCells!;
    const shown: LaneOverlayCell[] = [];
    for (const i of visible) {
      const { tx, ty, width, height } = this.entities[i]!;
      for (let dy = 0; dy < height; dy++) {
        for (let dx = 0; dx < width; dx++) {
          const cell = cells.get(overlayKey(tx + dx, ty + dy));
          if (cell) shown.push(cell);
        }
      }
    }
    return shown;
  }

  private drawAnnotations(ctx: CanvasRenderingContext2D, level: DetailLevel, scale: number): void {
    const bp = this.blueprint!;
    ctx.strokeStyle = '#4c5964';
    ctx.lineWidth = 1 / scale;
    ctx.strokeRect(0, 0, bp.width, bp.height);
    const snap = bp.snapToGrid;
    if (snap && snap.width > 0 && snap.height > 0) {
      const hasDash = typeof ctx.setLineDash === 'function';
      if (hasDash) ctx.setLineDash([0.4, 0.3]);
      ctx.strokeStyle = '#6db8e688';
      ctx.lineWidth = 1.5 / scale;
      const { tx, ty } = snap.positionRelativeToGrid ?? { tx: 0, ty: 0 };
      if (snap.absolute && (snap.width < bp.width || snap.height < bp.height)) {
        // The grid is finer than the blueprint: all its borders are visible where they will run in the game.
        const first = (at: number, step: number) => (((step - at) % step) + step) % step;
        ctx.beginPath();
        for (let x = first(tx, snap.width); x <= bp.width; x += snap.width) { ctx.moveTo(x, 0); ctx.lineTo(x, bp.height); }
        for (let y = first(ty, snap.height); y <= bp.height; y += snap.height) { ctx.moveTo(0, y); ctx.lineTo(bp.width, y); }
        ctx.stroke();
      } else ctx.strokeRect(0, 0, snap.width, snap.height);
      if (hasDash) ctx.setLineDash([]);
    }
    if (level !== 'far') this.drawCircuitWires(ctx, bp.wires ?? [], scale);
    this.drawIssues(ctx, level, scale);
  }

  private drawIssues(ctx: CanvasRenderingContext2D, level: DetailLevel, scale: number): void {
    const bp = this.blueprint!;
    ctx.lineWidth = 2 / scale;
    for (const { severity, tile } of this.issues) {
      if (!tile) continue;
      ctx.fillStyle = `${issueColors[severity]}40`;
      ctx.fillRect(tile.tx, tile.ty, 1, 1);
      ctx.strokeStyle = issueColors[severity];
      ctx.strokeRect(tile.tx, tile.ty, 1, 1);
    }
    if (level === 'far') {
      for (const [id, severity] of this.issueByEntity) {
        const entity = this.entitiesById.get(id);
        if (!entity) continue;
        ctx.strokeStyle = issueColors[severity];
        ctx.strokeRect(entity.tx, entity.ty, entity.width, entity.height);
      }
    }
    const blockIssue = this.issues.find((issue) => issue.severity === 'error' && !issue.tile && !issue.entityIds?.length)
      ?? this.issues.find((issue) => !issue.tile && !issue.entityIds?.length);
    if (blockIssue) {
      ctx.strokeStyle = issueColors[blockIssue.severity];
      ctx.strokeRect(0, 0, bp.width, bp.height);
    }
  }

  private drawCircuitWires(ctx: CanvasRenderingContext2D, wires: NonNullable<SpatialBlueprintIR['wires']>, scale: number): void {
    ctx.lineWidth = Math.max(0.06, 1.5 / scale);
    for (const [fromId, fromConnector, toId, toConnector] of wires) {
      const color = circuitColors[fromConnector];
      const from = this.entitiesById.get(fromId);
      const to = this.entitiesById.get(toId);
      if (!color || color !== circuitColors[toConnector] || !from || !to) continue;
      const offset = (fromConnector % 2 === 0 ? 1 : -1) * 0.13;
      ctx.beginPath();
      ctx.moveTo(from.tx + from.width / 2 + offset, from.ty + from.height / 2);
      ctx.lineTo(to.tx + to.width / 2 + offset, to.ty + to.height / 2);
      ctx.strokeStyle = color;
      ctx.stroke();
    }
  }
}

/** The visible part of the blueprint with a margin for sprites that stick out past the edge; `null` means the blueprint is off screen. */
function clipTo(view: TileRect, { width, height }: SpatialBlueprintIR, margin: number): TileRect | null {
  const x0 = Math.max(view.x0, -margin);
  const y0 = Math.max(view.y0, -margin);
  const x1 = Math.min(view.x1, width + margin);
  const y1 = Math.min(view.y1, height + margin);
  return x0 < x1 && y0 < y1 ? { x0, y0, x1, y1 } : null;
}

function toTiles({ x0, y0, x1, y1 }: TileRect, scale: number): TileRect {
  return { x0: x0 / scale, y0: y0 / scale, x1: x1 / scale, y1: y1 / scale };
}

function now(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now();
}

/** An offscreen canvas for the cache; in an environment without it (tests) the cache is turned off. */
function createCanvas(width: number, height: number): OffscreenCanvas | null {
  return typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : null;
}
