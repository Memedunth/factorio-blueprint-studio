import type { CatalogDataset } from './dataset.js';
import type { CatalogProfile, DatasetCatalog } from './datasetCatalog.js';

/** The Space Age dataset as a separate chunk: the site loads it only when a request needs Space Age. */
export async function loadSpaceAgeDataset(): Promise<CatalogDataset> {
  return (await import('./spaceAgeCatalog.js')).spaceAgeDataset;
}

/** The Space Age catalog with the `spaceAgeProfile` profile, overlaid with the fields of `profile`. */
export async function loadSpaceAgeCatalog(profile: Partial<CatalogProfile> = {}): Promise<DatasetCatalog> {
  const { SpaceAgeCatalog } = await import('./spaceAgeCatalog.js');
  return new SpaceAgeCatalog(profile);
}
