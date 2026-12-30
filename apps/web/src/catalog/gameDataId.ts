import { loadSpaceAgeCatalog, spaceAgeProfile, spaceAgeSurfaceIds } from '@fbs/data';
import type { DatasetCatalog, SpaceAgeSurfaceId } from '@fbs/data';
import type { ProductionIntent } from '@fbs/ir';
import { catalog } from './gameCatalog';

/**
 * Game data set for the belt factory: base game or Space Age. A request's set is its `options.gameVersion`, so Workers
 * learn the set from the request itself and load the catalog on their side. The module is lightweight (no derived
 * interface data): the generation, analysis and improvement Workers import it.
 */
export type GameDataId = 'base' | 'space-age';
export const gameDataIds: readonly GameDataId[] = ['base', 'space-age'];

export type GameVersion = ProductionIntent['options']['gameVersion'];

export function gameVersionOf(id: GameDataId): GameVersion {
  return id === 'space-age' ? 'space-age' : 'vanilla-2.0';
}

export function gameDataIdOf(version: GameVersion | undefined): GameDataId {
  return version === 'space-age' ? 'space-age' : 'base';
}

export function gameDataOfIntent(intent: ProductionIntent | undefined): GameDataId {
  return gameDataIdOf(intent?.options.gameVersion);
}

/** Space Age surfaces in selection order; Nauvis is the default. */
export const surfaceIds: readonly SpaceAgeSurfaceId[] = spaceAgeSurfaceIds;
export const defaultSurfaceId: SpaceAgeSurfaceId = 'nauvis';

export function isSurfaceId(value: unknown): value is SpaceAgeSurfaceId {
  return typeof value === 'string' && (surfaceIds as readonly string[]).includes(value);
}

/** Catalog version of a data set without loading the set itself (for links). */
export function catalogVersionOf(id: GameDataId): string {
  return id === 'space-age' ? spaceAgeProfile.version : catalog.version;
}

let spaceAge: Promise<DatasetCatalog> | undefined;

/** Catalog of a data set. Space Age is loaded as a separate chunk on the first call and then stays in this thread. */
export function loadGameCatalog(id: GameDataId): Promise<DatasetCatalog> {
  if (id === 'base') return Promise.resolve(catalog);
  if (!spaceAge) {
    const created = loadSpaceAgeCatalog();
    created.catch(() => {
      if (spaceAge === created) spaceAge = undefined;
    });
    spaceAge = created;
  }
  return spaceAge;
}
