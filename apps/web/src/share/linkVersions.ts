import { ENGINE_VERSION } from '@fbs/engine';
import { catalog } from '../catalog/gameCatalog';
import { catalogVersionOf } from '../catalog/gameDataId';
import type { LinkVersions } from './factoryLink';

/** Versions that every link of this app carries. */
export const linkVersions: LinkVersions = { engine: ENGINE_VERSION, catalog: catalog.version, spaceAgeCatalog: catalogVersionOf('space-age') };
