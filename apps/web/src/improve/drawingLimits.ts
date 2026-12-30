import { artifactScore, isLongStrip, sideRatio, tidyArea } from '@fbs/engine';
import type { BlueprintScore } from '@fbs/engine';
import type { ExportArtifact } from '@fbs/ir';

/** By what fraction of entities an improved blueprint may be costlier than the first one. */
const entityGrowth = 0.05;

/** What improvement does not worsen for the sake of area; counted from the first blueprint, so small steps do not move the limit. */
export interface DrawingLimits {
  maxEntities: number;
  /**
   * A single compact factory does not become a long strip, unless it was a strip itself, no shorter and no squarer, and a
   * short thin stack only if it is noticeably smaller (`area` is the first blueprint's area by `tidyArea`). Without the
   * field the shape does not matter.
   */
  strip?: { ratio: number; length: number; area: number };
}

const lengthOf = ({ width, height }: { width: number; height: number }) => Math.max(width, height);

/** `maxEntities` is the limit from the blueprint that the first one has already replaced: two steps of 5 % would be 10 %. */
export function drawingLimits(artifact: ExportArtifact, maxEntities = Infinity): DrawingLimits {
  const [drawing] = artifact.blocks;
  return {
    maxEntities: Math.min(maxEntities, Math.floor(artifactScore(artifact).entities * (1 + entityGrowth))),
    ...(artifact.mode === 'compact-factory' && drawing && {
      strip: {
        ...(isLongStrip(drawing.spatial) ? { ratio: sideRatio(drawing.spatial), length: lengthOf(drawing.spatial) } : { ratio: 0, length: 0 }),
        area: tidyArea(drawing.spatial)
      }
    })
  };
}

export function withinLimits({ artifact, score }: { artifact: ExportArtifact; score: BlueprintScore }, { maxEntities, strip }: DrawingLimits): boolean {
  return score.entities <= maxEntities
    && !(strip && artifact.blocks.some(({ spatial }) => isLongStrip(spatial) ? sideRatio(spatial) > strip.ratio || lengthOf(spatial) > strip.length
      : isThin(spatial) && tidyArea(spatial) >= strip.area));
}

const isThin = (size: { width: number; height: number }) => tidyArea(size) > size.width * size.height;

/** A short thin stack waits for the end of the step: the search may find a squarer blueprint a bit larger than it. */
export function waitsForEnd({ artifact }: { artifact: ExportArtifact }, { strip }: DrawingLimits): boolean {
  return !!strip && artifact.blocks.some(({ spatial }) => isThin(spatial) && !isLongStrip(spatial));
}
