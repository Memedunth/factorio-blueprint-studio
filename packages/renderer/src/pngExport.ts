import type { SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { Canvas2DRenderer, drawingBackground } from './Canvas2DRenderer';
import type { LaneOverlay } from './overlay';
import type { RailwayGraphics } from './railway';
import type { EntitySkin } from './skin';
import type { EntityResolver } from './types';

// Limit the size and memory of one resulting canvas before the browser allocates the buffer.
const maxSide = 4096;
const paddingPx = 16;
const minImageWidth = 240;
const minPageWidth = 128;
const labelHeight = 24;
const captionLineHeight = 22;
const captionFont = '16px system-ui, sans-serif';

type Surface = OffscreenCanvas | HTMLCanvasElement;

export class PngExportSizeError extends Error {
  readonly maxSide = maxSide;

  constructor(readonly width: number, readonly height: number) {
    super(`PNG dimensions ${width} × ${height} exceed ${maxSide} × ${maxSide}`);
    this.name = 'PngExportSizeError';
  }
}

interface Page {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PngExportPlan {
  width: number;
  height: number;
  padding: number;
  labelHeight: number;
  pages: readonly Page[];
}

export interface PngExportDrawing {
  blueprint: SpatialBlueprintIR;
  label?: string;
  overlay?: LaneOverlay | null;
}

export interface PngExportOptions {
  drawings: readonly PngExportDrawing[];
  pixelsPerTile: number;
  caption: readonly string[];
  resolveEntity: EntityResolver;
  /** A separate skin instance for export: prepare() remembers the neighbours of the current blueprint. */
  skin?: EntitySkin;
  /** Rail shapes and rolling stock sizes, as in `RendererOptions.railway`. */
  railway?: RailwayGraphics;
  issues?: readonly ValidationIssue[];
  signal?: AbortSignal;
}

function checkSize(width: number, height: number): void {
  if (width > maxSide || height > maxSide) throw new PngExportSizeError(width, height);
}

/** Layout of book pages in blueprint order; the caption height depends on its text. */
export function planPngExport(
  blueprints: readonly SpatialBlueprintIR[], pixelsPerTile: number, overdraw = 0
): PngExportPlan {
  if (!blueprints.length) throw new RangeError('No blueprints to export');
  if (!Number.isSafeInteger(pixelsPerTile) || pixelsPerTile <= 0) throw new RangeError('Invalid PNG scale');
  const withLabels = blueprints.length > 1;
  const padding = Math.max(paddingPx, Math.ceil(overdraw * pixelsPerTile) + 1);
  const pages = blueprints.map(({ width, height }) => ({
    width: Math.max(withLabels ? minPageWidth : minImageWidth, Math.max(1, width) * pixelsPerTile + padding * 2),
    height: Math.max(1, height) * pixelsPerTile + padding * 2 + (withLabels ? labelHeight : 0)
  }));
  let widest = 0;
  let area = 0;
  for (const { width, height } of pages) {
    checkSize(width, height);
    widest = Math.max(widest, width);
    area += width * height;
  }

  function arrange(rowWidth: number): PngExportPlan {
    let x = 0;
    let y = 0;
    let rowHeight = 0;
    let width = minImageWidth;
    const positioned = pages.map((page) => {
      if (x + page.width > rowWidth) {
        y += rowHeight;
        x = 0;
        rowHeight = 0;
      }
      const position = { ...page, x, y };
      x += page.width;
      width = Math.max(width, x);
      rowHeight = Math.max(rowHeight, page.height);
      return position;
    });
    return { width, height: y + rowHeight, padding, labelHeight: withLabels ? labelHeight : 0, pages: positioned };
  }

  const balanced = arrange(Math.min(maxSide, Math.max(widest, Math.ceil(Math.sqrt(area)))));
  const plan = balanced.height > maxSide ? arrange(maxSide) : balanced;
  checkSize(plan.width, plan.height);
  return plan;
}

function createSurface(width: number, height: number): { surface: Surface; ctx: CanvasRenderingContext2D } {
  if (typeof OffscreenCanvas === 'function') {
    const surface = new OffscreenCanvas(width, height);
    const ctx = typeof surface.convertToBlob === 'function' && surface.getContext('2d');
    if (ctx) return { surface, ctx: ctx as unknown as CanvasRenderingContext2D };
    surface.width = surface.height = 0;
  }
  const surface = Object.assign(document.createElement('canvas'), { width, height });
  const ctx = surface.getContext('2d');
  if (!ctx) throw new Error('Cannot create a canvas for PNG export');
  return { surface, ctx };
}

function wrapCaption(ctx: CanvasRenderingContext2D, caption: readonly string[], width: number): string[] {
  ctx.font = captionFont;
  const fits = (value: string) => ctx.measureText(value).width <= width;
  const lines: string[] = [];
  for (const text of caption) {
    let line = '';
    for (const word of text.trim().split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (fits(next)) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const character of word) {
        if (line && !fits(line + character)) {
          lines.push(line);
          line = '';
        }
        line += character;
      }
    }
    lines.push(line);
  }
  return lines;
}

function drawCaption(ctx: CanvasRenderingContext2D, lines: readonly string[], width: number, top: number, height: number): void {
  if (!lines.length) return;
  ctx.fillStyle = '#1e262e';
  ctx.fillRect(0, top, width, height - top);
  ctx.fillStyle = '#e3eaf1';
  ctx.font = captionFont;
  ctx.textBaseline = 'top';
  lines.forEach((line, index) => ctx.fillText(line, paddingPx, top + paddingPx / 2 + index * captionLineHeight));
}

function encode(surface: Surface): Promise<Blob> {
  if ('convertToBlob' in surface) return surface.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    surface.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Cannot encode PNG')), 'image/png');
  });
}

/** One PNG with all the given blueprints and the captions under them. */
export async function exportBlueprintPng({
  drawings, pixelsPerTile, caption, resolveEntity, skin, railway, issues = [], signal
}: PngExportOptions): Promise<Blob> {
  signal?.throwIfAborted();
  const plan = planPngExport(drawings.map(({ blueprint }) => blueprint), pixelsPerTile, skin?.overdraw);
  const measuring = createSurface(1, 1);
  const lines = wrapCaption(measuring.ctx, caption, plan.width - paddingPx * 2);
  measuring.surface.width = measuring.surface.height = 0;
  const height = plan.height + (lines.length ? lines.length * captionLineHeight + paddingPx : 0);
  checkSize(plan.width, height);
  // Let the UI show the export state before preparing a large blueprint.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  signal?.throwIfAborted();
  const { surface, ctx } = createSurface(plan.width, height);
  try {
    ctx.fillStyle = drawingBackground;
    ctx.fillRect(0, 0, plan.width, height);
    ctx.imageSmoothingQuality = 'high';
    const renderer = new Canvas2DRenderer(resolveEntity, {}, { skin, ...(railway ? { railway } : {}) });
    const validation = [...issues];
    for (const [index, { blueprint, label, overlay }] of drawings.entries()) {
      const page = plan.pages[index]!;
      if (plan.labelHeight) {
        ctx.fillStyle = '#e3eaf1';
        ctx.font = captionFont;
        ctx.textBaseline = 'top';
        ctx.fillText(label ?? blueprint.label, page.x + paddingPx, page.y + 8, page.width - paddingPx * 2);
      }
      const { padding } = plan;
      renderer.render(blueprint, validation);
      renderer.setOverlay(overlay ?? null);
      ctx.save();
      try {
        ctx.translate(page.x + padding, page.y + plan.labelHeight + padding);
        await renderer.paintForExport(ctx, {
          x0: -padding, y0: -padding, x1: page.width - padding, y1: page.height - plan.labelHeight - padding
        }, pixelsPerTile, signal);
      } finally {
        ctx.restore();
      }
    }
    drawCaption(ctx, lines, plan.width, plan.height, height);
    const blob = await encode(surface);
    signal?.throwIfAborted();
    return blob;
  } finally {
    surface.width = surface.height = 0;
  }
}
