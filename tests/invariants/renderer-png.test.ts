import { getRotatedSize, VanillaCatalog } from '@fbs/data';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { exportBlueprintPng, planPngExport, PngExportSizeError, SpriteSkin } from '@fbs/renderer';
import type { EntityResolver, GameGraphicsManifest, PngExportOptions } from '@fbs/renderer';
import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const catalog = new VanillaCatalog();
const resolveEntity: EntityResolver = (id, dir) => {
  const prototype = catalog.getEntity(id);
  return { ...getRotatedSize(prototype, dir), category: prototype.category };
};

const blueprint: SpatialBlueprintIR = {
  id: 'large', label: 'Large', width: 800, height: 400, inputs: [], outputs: [],
  entities: [
    { id: 1, prototypeId: 'electric-furnace', tx: 123, ty: 20, dir: 'N' },
    { id: 2, prototypeId: 'electric-furnace', tx: 790, ty: 390, dir: 'N' },
    { id: 3, prototypeId: 'transport-belt', tx: 20, ty: 20, dir: 'E' }
  ]
};

const options: PngExportOptions = {
  drawings: [{ blueprint }], pixelsPerTile: 4, resolveEntity,
  caption: ['Iron plate · 30 items/s', 'Engine version 1.0']
};

const makeCanvas = vi.fn((width: number, height: number) => {
  const canvas = createCanvas(width, height);
  return Object.assign(canvas, {
    convertToBlob: () => new Blob([new Uint8Array(canvas.toBuffer('image/png'))], { type: 'image/png' })
  });
});

beforeEach(() => {
  makeCanvas.mockClear();
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(width: number, height: number) {
      return makeCanvas(width, height);
    }
  });
});
afterEach(() => vi.unstubAllGlobals());

async function pixels(blob: Blob) {
  expect(blob.type).toBe('image/png');
  const { data, info } = await sharp(Buffer.from(await blob.arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    data, width: info.width, height: info.height,
    at: (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x + 1) * 4)]
  };
}

it('exports deterministic schematic pixels across chunks of an 800 × 400 tile drawing', async () => {
  const first = await pixels(await exportBlueprintPng(options));
  const second = await pixels(await exportBlueprintPng(options));
  expect([first.width, first.height]).toEqual([3232, 1692]);
  expect(first.data.equals(second.data)).toBe(true);

  const furnaceColor = [212, 158, 105, 255];
  expect(first.at(511, 101)).toEqual(furnaceColor);
  expect(first.at(512, 101)).toEqual(furnaceColor);
  expect(first.at(3181, 1581)).toEqual(furnaceColor);
  expect(first.at(0, 1675)).toEqual([30, 38, 46, 255]);

  const withLanes = await pixels(await exportBlueprintPng({ ...options, drawings: [{ blueprint, overlay: { cells: [
    { tx: 20, ty: 20, dir: 'E', lanes: [1, 0] }
  ] } }] }));
  expect(withLanes.at(97, 99)).not.toEqual(first.at(97, 99));
  expect(withLanes.at(97, 99)).not.toEqual(withLanes.at(97, 96));
});

it('checks image dimensions before allocating the export canvas', async () => {
  await expect(exportBlueprintPng({ ...options, pixelsPerTile: 8 })).rejects.toBeInstanceOf(PngExportSizeError);
  expect(makeCanvas).not.toHaveBeenCalled();
});

it('renders every page of a modular factory into one PNG', async () => {
  const block = { ...blueprint, id: 'block', width: 12, height: 8, entities: [
    { id: 1, prototypeId: 'electric-furnace', tx: 1, ty: 1, dir: 'N' as const }
  ] };
  const pages = [block, { ...block, id: 'another' }];
  const plan = planPngExport(pages, 8);
  const png = await pixels(await exportBlueprintPng({ ...options, drawings: pages.map((page) => ({ blueprint: page })),
    pixelsPerTile: 8, caption: [] }));
  expect([png.width, png.height]).toEqual([plan.width, plan.height]);
  expect(plan.pages).toHaveLength(2);
  for (const { x, y } of plan.pages) {
    expect(png.at(x + plan.padding + 17, y + plan.labelHeight + plan.padding + 17)).toEqual([212, 158, 105, 255]);
  }
});

it('draws the selected sprite skin using a synthetic atlas', async () => {
  const atlas = createCanvas(32, 32);
  const ctx = atlas.getContext('2d');
  ctx.fillStyle = '#ad48ed';
  ctx.fillRect(0, 0, 32, 32);
  const manifest: GameGraphicsManifest = {
    format: 1, game: 'test', pages: [{ file: 'test.webp', width: 32, height: 32 }], rects: [[0, 0, 32, 32, 0]],
    entities: { 'electric-furnace': { map: '#ad48ed', dirs: { N: [{ rect: 0, x: -1.5, y: -1.5, w: 3, h: 3 }] } } },
    icons: {}, recipeIcons: {}
  };
  const sprite = new SpriteSkin(manifest, [atlas as unknown as CanvasImageSource]);
  const block = { ...blueprint, width: 4, height: 4, entities: [{ ...blueprint.entities[0]!, tx: 0, ty: 0 }] };
  const png = await pixels(await exportBlueprintPng({ ...options, drawings: [{ blueprint: block }], pixelsPerTile: 16, skin: sprite }));
  const centre = planPngExport([block], 16, sprite.overdraw).padding + 24;
  expect(png.at(centre, centre)).toEqual([173, 72, 237, 255]);
});
