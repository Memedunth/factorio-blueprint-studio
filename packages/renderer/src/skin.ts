import type { TileLookup } from './connections';
import type { TileRect } from './spatialIndex';
import type { DetailLevel, DrawEntity } from './types';

/** Parameters of one drawing pass: the context is already in tile coordinates. */
export interface SkinFrame {
  readonly level: DetailLevel;
  /** Device pixels per tile: the skin picks the texture resolution by this. */
  readonly devicePxPerTile: number;
  /** CSS pixels per tile: line widths are picked by this. */
  readonly pxPerTile: number;
}

/**
 * Blueprint skin: how to draw each entity. The renderer is responsible for the camera, order, culling and caching,
 * and the skin only for the look. A new skin is added as a separate class without changes in `Canvas2DRenderer`.
 *
 * Passes run in the order `drawGround` → `drawShadow` → `drawObject` → `drawOverlay` over all visible entities,
 * so belts lie under machines and shadows do not cover neighbours.
 */
export interface EntitySkin {
  readonly id: string;
  /** How many tiles the drawing may extend beyond the entity footprint (tall poles, shadows). */
  readonly overdraw: number;
  /** Grid colour on the background of this skin. */
  readonly gridColor?: string;
  /** Background under the grid and entities; the context is already in tiles. Without it the renderer's solid colour stays. */
  drawBackground?(ctx: CanvasRenderingContext2D, view: TileRect, pxPerTile: number): void;
  /** Recomputes the neighbour-dependent sprite choice after the blueprint changes. */
  prepare(entities: readonly DrawEntity[], at: TileLookup): void;
  /** Entity colour at the far level of detail. */
  mapColor(entity: DrawEntity): string;
  drawGround?(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void;
  drawShadow?(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void;
  drawObject(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void;
  /** Marks on top of everything, only up close: recipe, modules, filter. */
  drawOverlay?(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void;
}
