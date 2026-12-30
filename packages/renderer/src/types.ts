import type { CardinalDir, EntityPrototype, PlacedEntity } from '@fbs/ir';
import type { RailwayDrawInfo } from './railway';

/** What the renderer learns about a prototype through the application: the rotated footprint and the role. */
export interface EntityStyle {
  width: number;
  height: number;
  category: EntityPrototype['category'];
  /**
   * Tiles outside the entity that its fluid outputs connect to, relative to the top-left tile,
   * with rotation applied. Needed so that an adjacent pipe picks the right connection sprite.
   */
  fluidConnections?: ReadonlyArray<readonly [number, number]>;
}

export type DrawEntity = PlacedEntity & EntityStyle & {
  /** Only rails, signals and rolling stock (`SpatialBlueprintIR.rails`, `rollingStock`); their `dir` is not meaningful. */
  railway?: RailwayDrawInfo;
};

export type EntityResolver = (prototypeId: string, dir: CardinalDir) => EntityStyle;

/** Accessible canvas labels. The application passes them in its language; English by default. */
export interface RendererLabels {
  /** Label of an empty canvas. */
  empty: string;
  /** Label of a canvas with a blueprint. */
  blueprint(label: string, width: number, height: number): string;
}

/** Level of detail by scale: block masses, silhouettes, full marks. */
export type DetailLevel = 'far' | 'mid' | 'near';

/** The entity under the cursor for the application's tooltip. */
export interface EntityHover {
  entity: DrawEntity;
  /** Cursor coordinates relative to the canvas in CSS pixels. */
  x: number;
  y: number;
}

export const vectors: Readonly<Record<CardinalDir, readonly [number, number]>> = {
  N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0]
};
