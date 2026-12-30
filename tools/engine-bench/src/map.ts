import { getEntityFootprint } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { tileKind } from './metrics.js';
import type { TileKind } from './metrics.js';

/**
 * Blueprint map with one pixel (or square) per tile: empty space, block area, block entities by kind, and belts and
 * other entities between blocks in separate bright colours. The raster is built here, sharp in `cli.ts` writes the PNG.
 */
export type Rgb = readonly [number, number, number];

export const MAP_COLORS: Readonly<Record<'empty' | 'block' | 'gap' | 'interBelt' | 'interOther', Rgb> & Record<TileKind, Rgb>> = {
  empty: [24, 24, 28],
  block: [52, 64, 84],
  gap: [0, 0, 0],
  machine: [96, 160, 220],
  beacon: [170, 110, 210],
  inserter: [230, 210, 80],
  belt: [120, 200, 120],
  pipe: [90, 200, 200],
  pole: [200, 200, 200],
  other: [150, 150, 150],
  interBelt: [255, 120, 40],
  interOther: [240, 60, 90]
};

export interface Raster {
  width: number;
  height: number;
  /** RGB, row by row. */
  pixels: Uint8Array;
}

/** Places the blueprints of a book in a row with a gap; a single factory is one blueprint. */
export function rasterize(blueprints: readonly SpatialBlueprintIR[], catalog: IGameDataCatalog, maxSide = 2400): Raster {
  const gap = blueprints.length > 1 ? 2 : 0;
  const tilesWide = blueprints.reduce((sum, bp) => sum + bp.width, 0) + gap * Math.max(0, blueprints.length - 1);
  const tilesHigh = Math.max(1, ...blueprints.map(({ height }) => height));
  const scale = Math.max(1, Math.min(4, Math.floor(maxSide / Math.max(tilesWide, tilesHigh))));
  const width = Math.max(1, tilesWide * scale);
  const height = tilesHigh * scale;
  const pixels = new Uint8Array(width * height * 3);
  const paint = (tx: number, ty: number, color: Rgb) => {
    for (let y = ty * scale; y < (ty + 1) * scale; y++) {
      for (let x = tx * scale; x < (tx + 1) * scale; x++) {
        const offset = (y * width + x) * 3;
        pixels[offset] = color[0];
        pixels[offset + 1] = color[1];
        pixels[offset + 2] = color[2];
      }
    }
  };
  for (let ty = 0; ty < tilesHigh; ty++) for (let tx = 0; tx < tilesWide; tx++) paint(tx, ty, MAP_COLORS.gap);
  let originX = 0;
  for (const bp of blueprints) {
    for (let ty = 0; ty < bp.height; ty++) for (let tx = 0; tx < bp.width; tx++) paint(originX + tx, ty, MAP_COLORS.empty);
    const blocks = 'composition' in bp ? (bp as CompactBlueprint).composition.blocks : undefined;
    for (const block of blocks ?? []) {
      for (let ty = 0; ty < block.height; ty++) for (let tx = 0; tx < block.width; tx++) paint(originX + block.tx + tx, block.ty + ty, MAP_COLORS.block);
    }
    const inBlock = (id: number) => !blocks || blocks.some(({ firstEntityId, entityCount }) => id >= firstEntityId && id < firstEntityId + entityCount);
    for (const entity of bp.entities) {
      const kind = tileKind(catalog, entity.prototypeId);
      const color = inBlock(entity.id) ? MAP_COLORS[kind] : kind === 'belt' ? MAP_COLORS.interBelt : MAP_COLORS.interOther;
      const { width: w, height: h } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) paint(originX + entity.tx + x, entity.ty + y, color);
    }
    originX += bp.width + gap;
  }
  return { width, height, pixels };
}
