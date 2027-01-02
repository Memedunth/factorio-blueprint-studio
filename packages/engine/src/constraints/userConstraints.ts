import type {
  BeltTier, IGameDataCatalog, PipelineTrace, ProductionGraphIR, ProductionIntent, UserConstraints, ValidationIssue
} from '@fbs/ir';
import { modulePresetRequirements } from '../productionEffects.js';
import { preferredMachines } from '../solvers/machineSelection.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { ConstrainedCatalog, withoutRequestWrappers } from './constrainedCatalog.js';
import { ConstraintScope } from './constraintScope.js';
import type { ProductionShortfall } from './constraintScope.js';

/**
 * Typed diagnostics of player constraints. Code and severity are in `constraintIssue`; the UI builds text in its own
 * language from the fields, the engine puts English text with the same IDs into `PipelineTrace`.
 */
export type ConstraintDiagnostic =
  /** The target cannot be made from what is available: which technologies, recipes and machines are missing. */
  | ({ kind: 'target-unreachable'; itemId: string; sciencePacks: string[] } & ProductionShortfall)
  /** Belts of the chosen tier are not researched yet. */
  | { kind: 'belt-locked'; tier: BeltTier; entityId: string; technologies: string[]; sciencePacks: string[] }
  /** Modules or beacons of the preset are not researched yet. */
  | { kind: 'modules-locked'; items: string[]; technologies: string[]; sciencePacks: string[] }
  /** The preferred machine is not researched yet: recipes took the best available one. */
  | { kind: 'machine-fallback'; machineId: string; usedMachineId: string; recipes: string[]; technologies: string[] }
  /** A blueprint entity needs unresearched technologies (the stamp palette does not depend on research yet). */
  | { kind: 'entity-locked'; entityId: string; technologies: string[] }
  /** A recipe from the player's list is unknown to the catalog. */
  | { kind: 'unknown-recipe'; recipeId: string }
  /** A research level is set but the catalog has no technologies: research constraints are not applied. */
  | { kind: 'no-technology-data' };

const codes: Readonly<Record<ConstraintDiagnostic['kind'], { code: string; severity: ValidationIssue['severity'] }>> = {
  'target-unreachable': { code: 'CONSTRAINT_TARGET_UNREACHABLE', severity: 'error' },
  'belt-locked': { code: 'CONSTRAINT_BELT_LOCKED', severity: 'error' },
  'modules-locked': { code: 'CONSTRAINT_MODULES_LOCKED', severity: 'error' },
  'machine-fallback': { code: 'CONSTRAINT_MACHINE_FALLBACK', severity: 'warning' },
  'entity-locked': { code: 'ENTITY_REQUIRES_RESEARCH', severity: 'warning' },
  'unknown-recipe': { code: 'CONSTRAINT_UNKNOWN_RECIPE', severity: 'warning' },
  'no-technology-data': { code: 'CONSTRAINT_NO_TECHNOLOGY_DATA', severity: 'warning' }
};

/** Codes of constraint diagnostics (and of rule `ENTITY_REQUIRES_RESEARCH`). */
export const constraintIssueCodes: readonly string[] = Object.values(codes).map(({ code }) => code);

const list = (ids: readonly string[]) => ids.join(', ');

function constraintMessage(diagnostic: ConstraintDiagnostic): string {
  switch (diagnostic.kind) {
    case 'target-unreachable': {
      if (diagnostic.noRoute) return `${diagnostic.itemId} cannot be produced: no recipe has a machine in the catalog`;
      const parts = [
        diagnostic.technologies.length ? `research ${list(diagnostic.technologies)}` : '',
        diagnostic.sciencePacks.length ? `science packs ${list(diagnostic.sciencePacks)}` : '',
        diagnostic.disabledRecipes.length ? `allow recipes ${list(diagnostic.disabledRecipes)}` : ''
      ].filter(Boolean);
      return `${diagnostic.itemId} cannot be produced with the available research and recipes: ${parts.join('; ')}`;
    }
    case 'belt-locked':
      return `${diagnostic.tier} belts (${diagnostic.entityId}) need research: ${list(diagnostic.technologies)}`;
    case 'modules-locked':
      return `Modules and beacons (${list(diagnostic.items)}) need research: ${list(diagnostic.technologies)}`;
    case 'machine-fallback':
      return `${diagnostic.machineId} needs research (${list(diagnostic.technologies)}); ${diagnostic.usedMachineId} is used for ${list(diagnostic.recipes)}`;
    case 'entity-locked':
      return `${diagnostic.entityId} in the blueprint needs research: ${list(diagnostic.technologies)}`;
    case 'unknown-recipe':
      return `Unknown recipe in the constraints: ${diagnostic.recipeId}`;
    case 'no-technology-data':
      return 'The catalog has no technologies: the research level is ignored';
  }
}

export function constraintIssue(diagnostic: ConstraintDiagnostic, extra: Partial<ValidationIssue> = {}): ValidationIssue {
  return { ...codes[diagnostic.kind], message: constraintMessage(diagnostic), ...extra };
}

/** Empty constraints change nothing: the engine works as without them. */
export function hasUserConstraints(constraints: UserConstraints | undefined): constraints is UserConstraints {
  return constraints !== undefined && (constraints.sciencePacks !== undefined
    || (constraints.recipes?.enabled?.length ?? 0) > 0 || (constraints.recipes?.disabled?.length ?? 0) > 0);
}

export interface UserConstraintAnalysis {
  /** Catalog for solvers: only available and allowed recipes and machines. */
  readonly catalog: ConstrainedCatalog;
  readonly scope: ConstraintScope;
  /** Diagnostics before the calculation: unreachable targets, unavailable belts and modules, unknown recipes. */
  readonly diagnostics: readonly ConstraintDiagnostic[];
  /** There is an error: there is nothing to build. */
  readonly blocked: boolean;
  /** Trace for `BlueprintValidationError` when there is nothing to build. */
  blockedTrace(): PipelineTrace;
  /** Diagnostics after the calculation: machines taken instead of unresearched preferred ones. */
  planDiagnostics(graph: ProductionGraphIR): ConstraintDiagnostic[];
  /** Warnings for the trace of the finished factory: pre-calculation diagnostics without errors, and machine replacements. */
  warnings(graph: ProductionGraphIR): ValidationIssue[];
}

function beltDiagnostic(scope: ConstraintScope, tier: BeltTier): ConstraintDiagnostic | undefined {
  let entityId: string;
  try {
    entityId = scope.base.getBeltEntityId(tier);
  } catch {
    return undefined;
  }
  // Underground belts and splitters are the stamp palette: rule `ENTITY_REQUIRES_RESEARCH` reports them.
  const gap = scope.research.entityGap(entityId);
  if (!gap) return undefined;
  const technologies = [...gap];
  return { kind: 'belt-locked', tier, entityId, technologies, sciencePacks: scope.research.missingPacks(technologies) };
}

function modulesDiagnostic(scope: ConstraintScope, intent: ProductionIntent): ConstraintDiagnostic | undefined {
  const { moduleItems, beaconEntityId } = modulePresetRequirements(scope.base, intent.options.modulePreset);
  const locked = [...moduleItems.map((id) => ({ id, gap: scope.research.itemGap(id) })),
    ...beaconEntityId ? [{ id: beaconEntityId, gap: scope.research.entityGap(beaconEntityId) }] : []]
    .filter((entry): entry is { id: string; gap: readonly string[] } => entry.gap !== undefined);
  if (!locked.length) return undefined;
  const technologies = scope.research.mergeTechnologies(...locked.map(({ gap }) => gap));
  return { kind: 'modules-locked', items: locked.map(({ id }) => id), technologies, sciencePacks: scope.research.missingPacks(technologies) };
}

function machineFallbacks(scope: ConstraintScope, intent: ProductionIntent, graph: ProductionGraphIR): ConstraintDiagnostic[] {
  const preferred = preferredMachines(intent, scope.base);
  const grouped = new Map<string, Extract<ConstraintDiagnostic, { kind: 'machine-fallback' }>>();
  for (const node of graph.nodes) {
    let machines: readonly string[];
    try {
      machines = scope.base.getMachinesForRecipe(scope.base.getRecipe(node.recipeId)).map(({ id }) => id);
    } catch {
      continue;
    }
    for (const id of preferred) {
      if (id === node.machineId) break;
      const gap = machines.includes(id) ? scope.research.entityGap(id) : undefined;
      if (!gap) continue;
      const key = `${id}\n${node.machineId}`;
      const entry = grouped.get(key)
        ?? { kind: 'machine-fallback' as const, machineId: id, usedMachineId: node.machineId, recipes: [], technologies: [...gap] };
      if (!entry.recipes.includes(node.recipeId)) entry.recipes.push(node.recipeId);
      grouped.set(key, entry);
      break;
    }
  }
  return [...grouped.values()];
}

/**
 * Player constraints for a request: the solver catalog and diagnostics. `undefined` - there are no constraints, and the
 * engine works with the catalog as is (default blueprints are byte-for-byte the same).
 */
export function analyzeUserConstraints(intent: ProductionIntent, catalog: IGameDataCatalog): UserConstraintAnalysis | undefined {
  const constraints = intent.options.constraints;
  if (!hasUserConstraints(constraints)) return undefined;
  const base = withoutRequestWrappers(catalog);
  const supplied = new Set(intent.options.suppliedItems?.map(({ itemId }) => itemId));
  const scope = new ConstraintScope(base, constraints, supplied, intent.options.fuelItemId);
  const diagnostics: ConstraintDiagnostic[] = [];
  if (scope.research.missingTechnologyData) diagnostics.push({ kind: 'no-technology-data' });
  for (const recipeId of scope.unknownRecipes) diagnostics.push({ kind: 'unknown-recipe', recipeId });
  const seen = new Set<string>();
  for (const { itemId, ratePerSec } of productionTargets(intent)) {
    if (!(ratePerSec > 0) || seen.has(itemId) || scope.isProducible(itemId)) continue;
    seen.add(itemId);
    const shortfall = scope.shortfall(itemId);
    diagnostics.push({
      kind: 'target-unreachable', itemId, ...shortfall, sciencePacks: scope.research.missingPacks(shortfall.technologies)
    });
  }
  const belt = beltDiagnostic(scope, intent.options.beltTier);
  if (belt) diagnostics.push(belt);
  const modules = modulesDiagnostic(scope, intent);
  if (modules) diagnostics.push(modules);
  const issues = diagnostics.map((diagnostic) => constraintIssue(diagnostic));
  const blocked = issues.some(({ severity }) => severity === 'error');
  const constrained = new ConstrainedCatalog(base, scope);
  return {
    catalog: constrained,
    scope,
    diagnostics,
    blocked,
    blockedTrace: () => ({
      graph: { nodes: [], edges: [], rawInputs: [] }, plan: { blocks: [], links: [] }, selectedStamps: {}, issues, timingsMs: {}
    }),
    planDiagnostics: (graph) => machineFallbacks(scope, intent, graph),
    warnings: (graph) => [
      ...issues.filter(({ severity }) => severity === 'warning'),
      ...machineFallbacks(scope, intent, graph).map((diagnostic) => constraintIssue(diagnostic))
    ]
  };
}
