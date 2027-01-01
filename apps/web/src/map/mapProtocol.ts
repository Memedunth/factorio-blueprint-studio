import type { AnchorBase, AnchorMap, BaseAnchor, MapWell } from '@fbs/engine';
import type { MapControl, MapSettings } from './mapSettings';

/** Side of a terrain picture in pixels; matches the renderer's `terrainTilePx`. */
export const mapTileSize = 256;

export interface MapResource {
  readonly name: string;
  readonly color: string;
  /** Separate wells (oil), not solid ore. */
  readonly wells: boolean;
}

/** The same resource in the game data. */
export const resourceIdOf = ({ name }: Pick<MapResource, 'name'>) => name.replaceAll('_', '-');

export interface MapInfo {
  readonly resources: readonly MapResource[];
  readonly presets: readonly string[];
  readonly controls: readonly MapControl[];
  readonly startingArea: number;
}

/** Deposit near the start, or the one the player clicked. */
export interface MapPatch {
  readonly resource: number;
  readonly x: number;
  readonly y: number;
  /** A tile of the deposit itself: the middle of its rectangle can be bare. */
  readonly tile: { readonly x: number; readonly y: number };
  /** Amount of ore; for wells, the total yield where 100 % is `1`. */
  readonly amount: number;
  readonly wells: number;
  /** The wells themselves; only for a resource of wells. */
  readonly places?: readonly MapWell[];
  readonly starting: boolean;
  /** Rectangle of the deposit around `x`, `y`. */
  readonly width: number;
  readonly height: number;
}

/** Map rectangle; `id` is returned with the answer. */
export interface MapArea { readonly id: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** The ground of one ore patch with free land around it, row by row. */
export interface OreField extends Omit<MapArea, 'id'> {
  /** The `SITE_TERRAIN` bits. */
  readonly bits: Uint8Array;
  /** Ore the game puts on each tile of this patch. */
  readonly ore: Uint32Array;
  /** Where another ore or a well lies: 1 + its index among the resources of the map. */
  readonly foreign: Uint8Array;
}

/** Tiles of each resource by rectangle `id`. */
export type AreaOres = Readonly<Record<number, Readonly<Record<string, number>>>>;

export type MapJob =
  | { readonly type: 'tile'; readonly level: number; readonly cx: number; readonly cy: number }
  /** Deposits whose centre lies in a row band: Workers split the map among themselves. */
  | { readonly type: 'patches'; readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number }
  /** The ore patch or oil field on a tile. */
  | { readonly type: 'field'; readonly x: number; readonly y: number }
  /** The ground of the ore patch on a tile. */
  | { readonly type: 'ore'; readonly x: number; readonly y: number }
  /** What hinders building in a rectangle. */
  | { readonly type: 'ground'; readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  | { readonly type: 'anchor'; readonly base: AnchorBase; readonly map: AnchorMap }
  /** What lies under the drills. */
  | { readonly type: 'ores'; readonly areas: readonly MapArea[] }
  /** The nearest shore of water, lava or another surface fluid. */
  | { readonly type: 'shore'; readonly x: number; readonly y: number };

export interface MapTileResult {
  readonly type: 'tile';
  readonly image: ImageBitmap;
  /** Level 0 only: the `SITE_TERRAIN` bits of each tile. */
  readonly bits?: Uint8Array;
  readonly wells?: ReadonlyArray<{ readonly x: number; readonly y: number }>;
}

export type MapJobResult =
  | MapTileResult
  | { readonly type: 'patches'; readonly patches: readonly MapPatch[] }
  | { readonly type: 'field'; readonly patch: MapPatch | undefined }
  | { readonly type: 'ore'; readonly field: OreField | undefined }
  /** The `SITE_TERRAIN` bits, row by row. */
  | { readonly type: 'ground'; readonly bits: Uint8Array }
  | { readonly type: 'anchor'; readonly anchor: BaseAnchor | undefined }
  | { readonly type: 'ores'; readonly ores: AreaOres }
  | { readonly type: 'shore'; readonly at: { readonly x: number; readonly y: number } | undefined };

export type MapWorkerRequest =
  | { readonly type: 'open'; readonly generation: number; readonly settings: MapSettings }
  | { readonly type: 'job'; readonly generation: number; readonly id: number; readonly job: MapJob };

export type MapWorkerResponse =
  | { readonly type: 'opened'; readonly generation: number; readonly info: MapInfo }
  | { readonly type: 'done'; readonly generation: number; readonly id: number; readonly result: MapJobResult }
  | { readonly type: 'failed'; readonly generation: number; readonly id?: number; readonly message: string };
