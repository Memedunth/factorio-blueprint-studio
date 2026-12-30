import type { CardinalDir } from '@fbs/ir';

/**
 * The manifest of the game texture atlas that `tools/sprite-gen` builds from a locally installed Factorio.
 * The atlas and manifest themselves do not go into the repository: they are in `apps/web/public/game-graphics/` under
 * `.gitignore`.
 */

/** A rectangle on an atlas page in pixels: `[x, y, width, height, page]`. */
export type AtlasRect = readonly [x: number, y: number, width: number, height: number, page: number];

/**
 * One layer of an entity sprite. `x`, `y` are the offset of the top left corner from the entity center in tiles,
 * `w`, `h` the size on the map in tiles. The shadow layer is drawn in a separate pass with translucency.
 */
export interface SpriteLayer {
  readonly rect: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly shadow?: true;
}

/** An inserter arm: the sprites are drawn vertically, the renderer rotates them towards the pickup side. */
export interface InserterHandGraphics {
  readonly base: SpriteLayer;
  readonly open: SpriteLayer;
  readonly baseShadow?: SpriteLayer;
  readonly openShadow?: SpriteLayer;
}

export interface EntityGraphics {
  /** The entity color on the game map, `#rrggbb`. */
  readonly map: string;
  /** The entity icon (an index into `rects`). */
  readonly icon?: number;
  /** Layers for each direction. Non-rotatable entities have all four the same. */
  readonly dirs?: Readonly<Partial<Record<CardinalDir, readonly SpriteLayer[]>>>;
  /**
   * Variants that depend on neighbors: belts (`E`, `W>N`: enters from the west, exits north, …), pipes
   * (`straight_vertical`, `t_up`, …), underground belts (`in-N`, `out-N`), the belt under a splitter and an underground
   * belt (`belt-N`).
   */
  readonly variants?: Readonly<Record<string, readonly SpriteLayer[]>>;
  readonly hand?: InserterHandGraphics;
}

export interface GameGraphicsManifest {
  readonly format: 1;
  /** The game version the atlas was built from. */
  readonly game: string;
  /** Atlas page files relative to the manifest and their sizes. */
  readonly pages: readonly { readonly file: string; readonly width: number; readonly height: number }[];
  readonly rects: readonly AtlasRect[];
  readonly entities: Readonly<Record<string, EntityGraphics>>;
  /** Item and fluid icons by ID. */
  readonly icons: Readonly<Record<string, number>>;
  /** Recipe → ID of the item or fluid whose icon to show on the machine. */
  readonly recipeIcons: Readonly<Record<string, string>>;
}

/** Names from the game's locale files for one language. */
export interface GameNames {
  readonly entity: Readonly<Record<string, string>>;
  readonly item: Readonly<Record<string, string>>;
  readonly fluid: Readonly<Record<string, string>>;
  readonly recipe: Readonly<Record<string, string>>;
}
