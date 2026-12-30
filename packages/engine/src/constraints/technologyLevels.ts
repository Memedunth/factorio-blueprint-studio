import type { IGameDataCatalog, PipelineTrace, ProductionIntent, ValidationIssue } from '@fbs/ir';
import { ResearchCatalog } from './researchCatalog.js';

/** The technology effect type that the engine reads from levels (`UserConstraints.technologyLevels`). */
export const recipeProductivityEffect = 'change-recipe-productivity';

/**
 * Typed diagnostics of the request's technology levels. Code and severity are in `technologyLevelIssue`.
 * An unknown technology is a warning (the level is ignored, like an unknown recipe in `recipes`); a level that cannot
 * exist is an error: the bonus cannot be computed then.
 */
export type TechnologyLevelDiagnostic =
  /** The catalog does not know the technology. */
  | { kind: 'unknown-technology'; technologyId: string }
  /** The level is negative, fractional or not a number. */
  | { kind: 'invalid-level'; technologyId: string; level: number }
  /** The level is above the technology's maximum (`maxLevel`; a technology without it has one level). */
  | { kind: 'above-maximum'; technologyId: string; level: number; maxLevel: number };

const codes: Readonly<Record<TechnologyLevelDiagnostic['kind'], { code: string; severity: ValidationIssue['severity'] }>> = {
  'unknown-technology': { code: 'TECHNOLOGY_LEVEL_UNKNOWN', severity: 'warning' },
  'invalid-level': { code: 'TECHNOLOGY_LEVEL_INVALID', severity: 'error' },
  'above-maximum': { code: 'TECHNOLOGY_LEVEL_ABOVE_MAXIMUM', severity: 'error' }
};

/** Diagnostic codes of technology levels. */
export const technologyLevelIssueCodes: readonly string[] = Object.values(codes).map(({ code }) => code);

function message(diagnostic: TechnologyLevelDiagnostic): string {
  switch (diagnostic.kind) {
    case 'unknown-technology':
      return `Unknown technology in the technology levels: ${diagnostic.technologyId}; its level is ignored`;
    case 'invalid-level':
      return `Technology ${diagnostic.technologyId} cannot have level ${diagnostic.level}: levels are whole numbers from 0`;
    case 'above-maximum':
      return `Technology ${diagnostic.technologyId} has at most ${diagnostic.maxLevel} level(s), the request gives ${diagnostic.level}`;
  }
}

export function technologyLevelIssue(diagnostic: TechnologyLevelDiagnostic): ValidationIssue {
  return { ...codes[diagnostic.kind], message: message(diagnostic) };
}

/** The request's levels, if at least one is given: otherwise the engine works as without the field. */
export function requestTechnologyLevels(intent: ProductionIntent): Readonly<Record<string, number>> | undefined {
  const levels = intent.options.constraints?.technologyLevels;
  return levels && Object.keys(levels).length > 0 ? levels : undefined;
}

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Checks levels against the catalog, in technology ID order. A level is an integer from 0. The maximum level: a numeric
 * `maxLevel`; `infinite` means no limit; without the field the technology has one level (researched only once).
 */
export function technologyLevelDiagnostics(
  levels: Readonly<Record<string, number>>, catalog: IGameDataCatalog
): TechnologyLevelDiagnostic[] {
  const diagnostics: TechnologyLevelDiagnostic[] = [];
  for (const technologyId of Object.keys(levels).sort(compareIds)) {
    const level = levels[technologyId]!;
    const technology = catalog.getTechnology?.(technologyId);
    if (!technology) {
      diagnostics.push({ kind: 'unknown-technology', technologyId });
      continue;
    }
    if (!Number.isInteger(level) || level < 0) {
      diagnostics.push({ kind: 'invalid-level', technologyId, level });
      continue;
    }
    const maxLevel = technology.maxLevel === 'infinite' ? undefined : technology.maxLevel ?? 1;
    if (maxLevel !== undefined && level > maxLevel) diagnostics.push({ kind: 'above-maximum', technologyId, level, maxLevel });
  }
  return diagnostics;
}

interface RecipeModifier { technologyId: string; change: number }
const modifierCache = new WeakMap<IGameDataCatalog, ReadonlyMap<string, readonly RecipeModifier[]>>();

/** `change-recipe-productivity` effects of the catalog by recipe, in dataset technology order. */
function recipeModifiers(catalog: IGameDataCatalog): ReadonlyMap<string, readonly RecipeModifier[]> {
  let found = modifierCache.get(catalog);
  if (!found) {
    const map = new Map<string, RecipeModifier[]>();
    for (const technology of catalog.listTechnologies?.() ?? []) {
      for (const { type, modifier, target } of technology.effects ?? []) {
        if (type !== recipeProductivityEffect || typeof modifier !== 'number' || target === undefined) continue;
        map.set(target, [...map.get(target) ?? [], { technologyId: technology.id, change: modifier }]);
      }
    }
    found = map;
    modifierCache.set(catalog, found);
  }
  return found;
}

/**
 * Recipe productivity from research: the sum of `change × level` over technologies whose `change-recipe-productivity`
 * effect targets the recipe. `totalProductivity` applies the limits (`productivity_limits`, `maximum_productivity`).
 * Levels that cannot exist throw with the diagnostic text (the engine checks them earlier and reports
 * `TECHNOLOGY_LEVEL_*`).
 */
export function researchProductivity(
  levels: Readonly<Record<string, number>> | undefined, catalog: IGameDataCatalog, recipeId: string | undefined
): number {
  if (!levels || recipeId === undefined) return 0;
  let total = 0;
  for (const { technologyId, change } of recipeModifiers(catalog).get(recipeId) ?? []) {
    const level = levels[technologyId];
    if (level === undefined || level === 0) continue;
    const invalid = technologyLevelDiagnostics({ [technologyId]: level }, catalog).find(({ kind }) => kind !== 'unknown-technology');
    if (invalid) throw new Error(message(invalid));
    total += change * level;
  }
  return Number(total.toPrecision(12));
}

export interface TechnologyLevelAnalysis {
  /** A catalog that carries levels to the validation rules (`ResearchCatalog`). */
  readonly catalog: ResearchCatalog;
  readonly diagnostics: readonly TechnologyLevelDiagnostic[];
  /** There is an error: there is nothing to build. */
  readonly blocked: boolean;
  blockedTrace(): PipelineTrace;
  /** Warnings for the trace of the finished factory. */
  readonly warnings: readonly ValidationIssue[];
}

/**
 * Technology levels of the request: the catalog for the engine and diagnostics before the calculation. `undefined` - there
 * are no levels, and the engine works with the catalog as is (default blueprints are byte-for-byte the same).
 */
export function analyzeTechnologyLevels(intent: ProductionIntent, catalog: IGameDataCatalog): TechnologyLevelAnalysis | undefined {
  const levels = requestTechnologyLevels(intent);
  if (!levels) return undefined;
  const diagnostics = technologyLevelDiagnostics(levels, catalog);
  const issues = diagnostics.map(technologyLevelIssue);
  // The catalog of another run may already carry levels (replication modules): the wrapper is not applied twice.
  const base = catalog instanceof ResearchCatalog ? catalog.base : catalog;
  return {
    catalog: new ResearchCatalog(base, levels),
    diagnostics,
    blocked: issues.some(({ severity }) => severity === 'error'),
    blockedTrace: () => ({
      graph: { nodes: [], edges: [], rawInputs: [] }, plan: { blocks: [], links: [] }, selectedStamps: {}, issues, timingsMs: {}
    }),
    warnings: issues.filter(({ severity }) => severity === 'warning')
  };
}
