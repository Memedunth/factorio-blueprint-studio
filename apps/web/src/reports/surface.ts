import { analyzeSurface, surfaceIssueCodes, surfaceScopeOf } from '@fbs/engine';
import type { SurfaceShortfall } from '@fbs/engine';
import type { DatasetCatalog } from '@fbs/data';
import type { ProductionGraphIR, ProductionIntent, SpatialBlueprintIR, SurfaceCondition } from '@fbs/ir';
import type { Translator } from '../i18n/translate';
import { rawTargets, surfaceAdvice } from './surfaceAdvice';
import type { RawTarget, SurfaceAdvice } from './surfaceAdvice';

/**
 * Surface diagnostics of the request for the UI: the engine's `analyzeSurface` over the same request and catalog as in
 * generation, so the text is built in the UI's own language from fields, not from the English trace message.
 * After the calculation: entities and recipes of the blueprints whose surface conditions are not met here
 * (rule `SURFACE_CONDITION`).
 */
export type SurfaceNote =
  | { kind: 'unknown'; surfaceId: string; known: readonly string[] }
  | ({ kind: 'unreachable'; itemId: string; surfaceId: string; advice?: SurfaceAdvice } & SurfaceShortfall)
  /** The target is not crafted here but mined, pumped or gathered. */
  | ({ kind: 'raw-target' } & RawTarget)
  | { kind: 'entity'; entityId: string; surfaceId: string }
  | { kind: 'recipe'; recipeId: string; surfaceId: string };

export function surfaceNotes(
  intent: ProductionIntent | undefined, catalog: DatasetCatalog, layouts?: readonly SpatialBlueprintIR[],
  /** The result graph; `null` when the request failed before the calculation. Without it raw targets are not marked. */
  graph?: ProductionGraphIR | null
): SurfaceNote[] {
  if (!intent) return [];
  const analysis = analyzeSurface(intent, catalog);
  if (!analysis) return [];
  const advice = new Map((analysis.blocked ? surfaceAdvice(intent, catalog) : []).map((entry) => [entry.itemId, entry]));
  const notes: SurfaceNote[] = analysis.diagnostics.map((diagnostic) => diagnostic.kind === 'unknown-surface'
    ? { kind: 'unknown', surfaceId: diagnostic.surfaceId, known: diagnostic.known }
    : {
      kind: 'unreachable', itemId: diagnostic.itemId, surfaceId: diagnostic.surfaceId, rawMaterials: diagnostic.rawMaterials,
      forbiddenRecipes: diagnostic.forbiddenRecipes, forbiddenMachines: diagnostic.forbiddenMachines, noRoute: diagnostic.noRoute,
      ...(advice.has(diagnostic.itemId) && { advice: advice.get(diagnostic.itemId)! })
    });
  const scope = analysis.catalog && surfaceScopeOf(analysis.catalog);
  if (analysis.blocked || !scope) return notes;
  if (graph !== undefined) notes.push(...rawTargets(intent, catalog, graph).map((target) => ({ kind: 'raw-target' as const, ...target })));
  const surfaceId = scope.surface.id;
  const seen = new Set<string>();
  const failed = (conditions: readonly SurfaceCondition[] | undefined) => !!conditions && !scope.meets(conditions);
  for (const layout of layouts ?? []) {
    for (const { prototypeId, recipeId } of layout.entities) {
      if (!seen.has(`e:${prototypeId}`)) {
        seen.add(`e:${prototypeId}`);
        let conditions: readonly SurfaceCondition[] | undefined;
        try {
          conditions = catalog.getEntity(prototypeId).surfaceConditions;
        } catch {
          conditions = undefined;
        }
        if (failed(conditions)) notes.push({ kind: 'entity', entityId: prototypeId, surfaceId });
      }
      if (recipeId === undefined || seen.has(`r:${recipeId}`)) continue;
      seen.add(`r:${recipeId}`);
      let conditions: readonly SurfaceCondition[] | undefined;
      try {
        conditions = catalog.getRecipe(recipeId).surfaceConditions;
      } catch {
        conditions = undefined;
      }
      if (failed(conditions)) notes.push({ kind: 'recipe', recipeId, surfaceId });
    }
  }
  return notes;
}

/** Trace codes that the UI shows through `surfaceNotes` in its own language. */
export const localizedSurfaceCodes: ReadonlySet<string> = new Set([...surfaceIssueCodes, 'SURFACE_CONDITION']);

/** Where the target is made and what to bring for it; without advice on what would help, what the engine finds missing. */
function adviceText(
  { itemId, rawMaterials, advice }: Extract<SurfaceNote, { kind: 'unreachable' }>,
  { t, item, surface }: Pick<Translator, 't' | 'item'> & { surface: (id: string) => string }
): string[] {
  const list = (ids: readonly string[], name: (id: string) => string) => ids.map(name).join(', ');
  const lines = advice ? [
    ...advice.foundOn.length ? [t('surfaceNotes.foundOn', { list: list(advice.foundOn, surface) })] : [],
    ...advice.madeOn.length ? [t('surfaceNotes.madeOn', { list: list(advice.madeOn, surface) })] : [],
    ...advice.bring.length ? [t('surfaceNotes.bring', { list: list(advice.bring, item) })] : [],
    ...advice.elsewhere ? [t('surfaceNotes.elsewhere', { surface: surface(advice.elsewhere.surfaceId), list: list(advice.elsewhere.bring, item) })] : []
  ] : [];
  const missing = rawMaterials.filter((id) => id !== itemId);
  return lines.length ? lines : missing.length ? [t('surfaceNotes.raw', { list: list(missing, item) })] : [];
}

/** Text lines of one note in the translator's language; `surface` is the surface name. */
export function surfaceText(
  note: SurfaceNote, i18n: Pick<Translator, 't' | 'item' | 'recipe' | 'entity'> & { surface: (id: string) => string }
): string[] {
  const { t, item, recipe, entity, surface } = i18n;
  const join = (ids: readonly string[], name: (id: string) => string) => ids.map(name).join(', ');
  switch (note.kind) {
    case 'unknown':
      return [t('surfaceNotes.unknown', { surface: note.surfaceId, list: join(note.known, surface) })];
    case 'unreachable':
      if (note.noRoute) return [t('surfaceNotes.noRoute', { item: item(note.itemId) })];
      return [
        t('surfaceNotes.unreachable', { item: item(note.itemId), surface: surface(note.surfaceId) }),
        ...adviceText(note, i18n),
        ...note.forbiddenRecipes.length ? [t('surfaceNotes.recipes', { list: join(note.forbiddenRecipes, recipe) })] : [],
        ...note.forbiddenMachines.length ? [t('surfaceNotes.machines', { list: join(note.forbiddenMachines, entity) })] : []
      ];
    case 'raw-target':
      return [t(note.from === 'deposit' ? 'surfaceNotes.mined' : note.from === 'pump' ? 'surfaceNotes.pumped' : 'surfaceNotes.gathered', { item: item(note.itemId), surface: surface(note.surfaceId) })];
    case 'entity':
      return [t('surfaceNotes.entity', { entity: entity(note.entityId), surface: surface(note.surfaceId) })];
    case 'recipe':
      return [t('surfaceNotes.recipe', { recipe: recipe(note.recipeId), surface: surface(note.surfaceId) })];
  }
}
