import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { isPipe, isPump, isStorageTank, isUndergroundPipe } from '../../grid/entityRoles.js';
import type { ValidationPipeline } from '../../validators/validationPipeline.js';
import type { BusLayout } from './busLayout.js';

/** `ThroughputValidationRule.code` and its issue for a fluid segment longer than the game allows (`fluidSegmentLimit`). */
const throughputRuleCode = 'THROUGHPUT';
const segmentCode = 'THROUGHPUT_PIPE_SEGMENT';

/**
 * The check of an emitted bus layout for an overlong fluid segment, before the factory is assembled. The pipework is
 * final by then: the superblocks bring theirs, the bus and its corridors have emitted the rest, and assembly adds only
 * belts, limiters and poles (not so on a surface with heating, where this check is not used). So the pipeline's own
 * throughput rule, run on the fluid entities alone, finds exactly the segments it would find in the whole factory.
 * A pipeline without that rule never finds one.
 */
export function createFluidSpanCheck(validation: ValidationPipeline, catalog: IGameDataCatalog): (layout: BusLayout) => ValidationIssue | undefined {
  const isFluidEntity = ({ prototypeId, recipeId }: Pick<PlacedEntity, 'prototypeId' | 'recipeId'>): boolean => {
    const prototype = catalog.getEntity(prototypeId);
    return isPipe(prototype) || isUndergroundPipe(prototype) || isStorageTank(prototype) || isPump(prototype)
      || (recipeId !== undefined && !!prototype.fluidBoxes?.length);
  };
  // Every layout places the same few superblock variants.
  const partOf = new Map<SpatialBlueprintIR, PlacedEntity[]>();
  return ({ placedSuperblocks, northHeight, southTop, factoryWidth, factoryHeight, sink }) => {
    if (!catalog.fluidSegmentLimit) return undefined;
    const entities: PlacedEntity[] = [];
    for (const { variant: { spatial }, side, tx, height } of placedSuperblocks) {
      let part = partOf.get(spatial);
      if (!part) partOf.set(spatial, part = spatial.entities.filter(isFluidEntity));
      const ty = side === 'N' ? northHeight - height : southTop;
      for (const entity of part) entities.push({ ...entity, id: entities.length + 1, tx: entity.tx + tx, ty: entity.ty + ty });
    }
    for (const entity of sink.entities) if (isFluidEntity(entity)) entities.push({ ...entity, id: entities.length + 1 });
    if (!entities.length) return undefined;
    const pipework: SpatialBlueprintIR = {
      id: 'main-bus', label: 'main-bus', width: factoryWidth, height: factoryHeight, entities, inputs: [], outputs: []
    };
    return validation.runFirst(pipework, catalog, throughputRuleCode).issues.find(({ code }) => code === segmentCode);
  };
}
