import { analyzeSurface, analyzeUserConstraints, constraintIssueCodes } from '@fbs/engine';
import type { ConstraintDiagnostic } from '@fbs/engine';
import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import type { Translator } from '../i18n/translate';

/**
 * Diagnostics of the player's constraints for the interface: the same engine function over the same request and catalog as
 * in generation, so the text is built in the user's language from fields, not from the English trace message.
 * Before the calculation: unreachable targets, unavailable belts and modules; after it: machine replacements (from the
 * result's graph) and unresearched blueprint entities (one mark per prototype). Constraints are applied over the surface
 * catalog, as in the engine: over the whole Space Age set iron ore would have only the asteroid recipe, and every target
 * would look unreachable.
 */
export function constraintDiagnostics(
  intent: ProductionIntent | undefined, catalog: IGameDataCatalog,
  graph?: ProductionGraphIR, layouts?: readonly SpatialBlueprintIR[]
): ConstraintDiagnostic[] {
  if (!intent) return [];
  const surface = analyzeSurface(intent, catalog);
  if (surface?.blocked) return [];
  const analysis = analyzeUserConstraints(intent, surface?.catalog ?? catalog);
  if (!analysis) return [];
  const result = [...analysis.diagnostics];
  if (analysis.blocked) return result;
  if (graph) result.push(...analysis.planDiagnostics(graph));
  if (analysis.scope.research.restricted) {
    const seen = new Set<string>();
    for (const layout of layouts ?? []) {
      for (const { prototypeId } of layout.entities) {
        if (seen.has(prototypeId)) continue;
        seen.add(prototypeId);
        const gap = analysis.scope.research.entityGap(prototypeId);
        if (gap) result.push({ kind: 'entity-locked', entityId: prototypeId, technologies: [...gap] });
      }
    }
  }
  return result;
}

/** Trace codes that the interface shows through `constraintDiagnostics` in its own language. */
export const localizedConstraintCodes: ReadonlySet<string> = new Set(constraintIssueCodes);

/** Text lines of one diagnostic in the translator's language. */
export function constraintText(diagnostic: ConstraintDiagnostic, i18n: Pick<Translator, 't' | 'item' | 'recipe' | 'entity' | 'technology'>): string[] {
  const { t, item, recipe, entity, technology } = i18n;
  const join = (ids: readonly string[], name: (id: string) => string) => ids.map(name).join(', ');
  switch (diagnostic.kind) {
    case 'target-unreachable':
      if (diagnostic.noRoute) return [t('constraints.noRoute', { item: item(diagnostic.itemId) })];
      return [
        t('constraints.unreachable', { item: item(diagnostic.itemId) }),
        ...diagnostic.technologies.length ? [t('constraints.research', { list: join(diagnostic.technologies, technology) })] : [],
        ...diagnostic.sciencePacks.length ? [t('constraints.packs', { list: join(diagnostic.sciencePacks, item) })] : [],
        ...diagnostic.disabledRecipes.length ? [t('constraints.allow', { list: join(diagnostic.disabledRecipes, recipe) })] : []
      ];
    case 'belt-locked':
      return [t('constraints.beltLocked', {
        belt: t(`belt.${diagnostic.tier}`), entity: entity(diagnostic.entityId), list: join(diagnostic.technologies, technology)
      })];
    case 'modules-locked':
      return [t('constraints.modulesLocked', { items: join(diagnostic.items, item), list: join(diagnostic.technologies, technology) })];
    case 'machine-fallback':
      return [t('constraints.machineFallback', {
        machine: entity(diagnostic.machineId), list: join(diagnostic.technologies, technology),
        used: entity(diagnostic.usedMachineId), recipes: join(diagnostic.recipes, recipe)
      })];
    case 'entity-locked':
      return [t('constraints.entityLocked', { entity: entity(diagnostic.entityId), list: join(diagnostic.technologies, technology) })];
    case 'unknown-recipe':
      return [t('constraints.unknownRecipe', { recipe: diagnostic.recipeId })];
    case 'no-technology-data':
      return [t('constraints.noTechnologyData')];
  }
}
