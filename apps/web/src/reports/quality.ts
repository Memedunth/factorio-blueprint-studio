import { artifactScore, getEntityFootprint } from '@fbs/engine';
import type { BlueprintScore } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog } from '@fbs/ir';
import { distinctEntities } from './drawingMetrics';

export interface QualityFacts extends BlueprintScore {
  /** Share of the tiles of the bounding box with nothing on them (0…1), counted as the engine's quality scoreboard does. */
  emptyShare: number;
}

/**
 * Area, entities and share of empty tiles of the whole artifact (of all blocks together for a book). `undefined` when the
 * blueprint is empty or has an entity the catalog does not know (a record of an old version).
 */
export function qualityFacts(artifact: Pick<ExportArtifact, 'blocks'>, catalog: Pick<IGameDataCatalog, 'getEntity'>): QualityFacts | undefined {
  const score = artifactScore(artifact);
  if (!(score.area > 0)) return undefined;
  let occupied = 0;
  try {
    for (const [entities, copies] of distinctEntities(artifact.blocks.map(({ spatial }) => spatial))) {
      for (const { prototypeId, dir } of entities) {
        const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
        occupied += width * height * copies;
      }
    }
  } catch {
    return undefined;
  }
  return { ...score, emptyShare: 1 - occupied / score.area };
}
