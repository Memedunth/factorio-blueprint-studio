import { BlueprintCodec } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { layoutMetrics } from './metrics.js';
import type { LayoutMetrics } from './metrics.js';

/**
 * Blueprints made by people. The manifest `references.json` is in git, the strings themselves are in
 * `tools/engine-bench/.work/references/<id>.txt` under `.gitignore` (the rights belong to their authors). The
 * scoreboard downloads nothing from the network.
 */
export interface ReferenceEntry {
  id: string;
  /** Where the blueprint comes from (page, author). */
  source: string;
  /** Product, a catalog item. */
  product: string;
  /** Declared output, items/s. */
  ratePerSecond: number;
  beltTier: 'yellow' | 'red' | 'blue' | 'turbo';
  /** Modules and beacons as the author describes them. */
  modules: string;
  /** Name of the blueprint on the page. */
  title?: string;
  /** The book entry that is measured (for books). */
  entry?: string;
  /** Author as the page shows them. */
  author?: string;
  /** Blueprint page. */
  url?: string;
  /** Game version from the blueprint string; strings before 2.0 are parsed as foreign data. */
  version?: string;
  /** Whether the signature matches the probe class exactly (`exact`) or is only close (`close`). */
  signature?: 'exact' | 'close';
}

export interface ReferenceResult {
  id: string;
  product: string;
  ratePerSecond: number;
  status: 'measured' | 'missing' | 'error';
  error?: string;
  area?: number;
  entities?: number;
  tilesPerItem?: number;
  entitiesPerItem?: number;
  layout?: LayoutMetrics;
}

export function parseManifest(text: string): ReferenceEntry[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error('references.json: an array is expected');
  return data as ReferenceEntry[];
}

/**
 * A blueprint or book string -> layouts through `BlueprintCodec`. A book gives several blueprints, their metrics are
 * summed the same way as for an engine book.
 */
export function decodeReference(blueprintString: string, catalog: IGameDataCatalog): SpatialBlueprintIR[] {
  const codec = new BlueprintCodec();
  const trimmed = blueprintString.trim();
  try {
    return [codec.fromDto(codec.decode(trimmed), catalog)];
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('Expected a Factorio blueprint')) throw error;
  }
  return codec.decodeBook(trimmed).blueprint_book.blueprints
    .map(({ blueprint }, index) => codec.fromDto({ blueprint }, catalog, `${blueprint.label ?? 'imported'}-${index + 1}`));
}

export function measureReference(entry: ReferenceEntry, blueprintString: string | undefined, catalog: IGameDataCatalog): ReferenceResult {
  const base = { id: entry.id, product: entry.product, ratePerSecond: entry.ratePerSecond };
  if (blueprintString === undefined) return { ...base, status: 'missing' };
  try {
    const layouts = decodeReference(blueprintString, catalog);
    const layout = layoutMetrics(layouts, catalog);
    return {
      ...base, status: 'measured', area: layout.area, entities: layout.entityCount,
      tilesPerItem: layout.area / entry.ratePerSecond, entitiesPerItem: layout.entityCount / entry.ratePerSecond, layout
    };
  } catch (error) {
    return { ...base, status: 'error', error: error instanceof Error ? error.message : String(error) };
  }
}
