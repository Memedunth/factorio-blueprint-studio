import type { IGameDataCatalog, IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { constraintScopeOf } from '../constraints/constrainedCatalog.js';
import { constraintIssue } from '../constraints/userConstraints.js';

/**
 * Entities of a finished blueprint that need unresearched technologies (level `warning`). The stamp palette (inserters,
 * poles, underground belts) does not yet depend on the research level, so the rule honestly shows what is still locked.
 * Without player constraints (`options.constraints`) it reports nothing.
 * One warning per prototype, in order of first appearance in the blueprint.
 */
export class ResearchLockedEntityRule implements IValidationRule {
  readonly code = 'ENTITY_REQUIRES_RESEARCH';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const scope = constraintScopeOf(catalog);
    if (!scope?.research.restricted) return [];
    const locked = new Map<string, { gap: readonly string[]; entityIds: number[] }>();
    const open = new Set<string>();
    for (const { id, prototypeId } of bp.entities) {
      if (open.has(prototypeId)) continue;
      const known = locked.get(prototypeId);
      if (known) {
        known.entityIds.push(id);
        continue;
      }
      const gap = scope.research.entityGap(prototypeId);
      if (gap) locked.set(prototypeId, { gap, entityIds: [id] });
      else open.add(prototypeId);
    }
    return [...locked].map(([entityId, { gap, entityIds }]) => constraintIssue(
      { kind: 'entity-locked', entityId, technologies: [...gap] },
      { blockId: bp.id, entityIds }
    ));
  }
}
