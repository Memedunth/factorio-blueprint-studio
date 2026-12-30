import type {
  EntityPrototype, IGameDataCatalog, IValidationRule, SpatialBlueprintIR, SurfaceCondition, ValidationIssue
} from '@fbs/ir';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';

const describe = (conditions: readonly SurfaceCondition[]) => conditions.map(({ property, min, max }) =>
  (min !== undefined && max !== undefined ? (min === max ? `${property} = ${min}` : `${property} in [${min}, ${max}]`)
    : min !== undefined ? `${property} >= ${min}` : `${property} <= ${max}`)).join(', ');

/**
 * Blueprint entities that cannot be placed on the request surface (level `error`): the surface conditions of the
 * building (`EntityPrototype.surfaceConditions`) or of the machine's recipe (`RecipePrototype.surfaceConditions`) are
 * not met. The rule sees the surface through the catalog (`SurfaceCatalog`, a request with `options.surfaceId`);
 * without it it reports nothing. Rails, signals, stops and rolling stock (`SpatialBlueprintIR.rails`, `rollingStock`,
 * a stop is among `entities`) are checked against `RailwayPrototype.surfaceConditions`. One error per prototype (and per
 * recipe), in order of first appearance: entities first, then rails and signals, then rolling stock.
 */
export class SurfaceConditionRule implements IValidationRule {
  readonly code = 'SURFACE_CONDITION';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const scope = surfaceScopeOf(catalog);
    if (!scope) return [];
    const surfaceId = scope.surface.id;
    // The surface catalog passes the railway through unchanged; the constraints wrapper does not carry it, so the prototype is taken from the base.
    const source = catalog.getRailway ? catalog : scope.base;
    const railway = (id: string) => source.getRailway?.(id);
    const prototypes = new Map<string, EntityPrototype | undefined>();
    const failed = new Map<string, { message: string; entityIds: number[] }>();
    const fail = (key: string, id: number, message: () => string) => {
      const entry = failed.get(key);
      if (entry) entry.entityIds.push(id);
      else failed.set(key, { message: message(), entityIds: [id] });
    };
    for (const { id, prototypeId, recipeId } of bp.entities) {
      if (!prototypes.has(prototypeId)) {
        let prototype: EntityPrototype | undefined;
        try {
          prototype = catalog.getEntity(prototypeId);
        } catch {
          prototype = undefined;
        }
        prototypes.set(prototypeId, prototype);
      }
      const conditions = prototypes.get(prototypeId)?.surfaceConditions ?? railway(prototypeId)?.surfaceConditions;
      if (conditions && !scope.meets(conditions)) {
        fail(`entity\n${prototypeId}`, id, () => `${prototypeId} cannot be placed on ${surfaceId}: needs ${describe(conditions)}`);
      }
      if (recipeId === undefined) continue;
      let recipeConditions: readonly SurfaceCondition[] | undefined;
      try {
        recipeConditions = catalog.getRecipe(recipeId).surfaceConditions;
      } catch {
        recipeConditions = undefined;
      }
      if (recipeConditions && !scope.meets(recipeConditions)) {
        fail(`recipe\n${recipeId}`, id, () => `Recipe ${recipeId} cannot be crafted on ${surfaceId}: needs ${describe(recipeConditions)}`);
      }
    }
    for (const { id, prototypeId } of [...bp.rails ?? [], ...bp.rollingStock ?? []]) {
      const conditions = railway(prototypeId)?.surfaceConditions;
      if (conditions && !scope.meets(conditions)) {
        fail(`entity\n${prototypeId}`, id, () => `${prototypeId} cannot be placed on ${surfaceId}: needs ${describe(conditions)}`);
      }
    }
    return [...failed.values()].map(({ message, entityIds }) => ({
      code: this.code, severity: 'error' as const, message, blockId: bp.id, entityIds
    }));
  }
}
