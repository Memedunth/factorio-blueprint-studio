import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent, ValidationIssue } from '@fbs/ir';
import { constraintScopeOf } from '../constraints/constrainedCatalog.js';
import { productionTargets } from './productionTargets.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';

/** Diagnostic codes of `options.suppliedItems`. */
export const suppliedItemIssueCodes = {
  unknown: 'SUPPLIED_ITEM_UNKNOWN',
  target: 'SUPPLIED_ITEM_IS_TARGET',
  fluid: 'SUPPLIED_FLUID_UNSUPPORTED',
  material: 'SUPPLIED_MATERIAL_UNSUPPORTED',
  duplicate: 'SUPPLIED_ITEM_DUPLICATE',
  unused: 'SUPPLIED_ITEM_UNUSED'
} as const;

export interface SuppliedItemAnalysis {
  /** Supplied items without repeats, in request order. */
  readonly itemIds: ReadonlySet<string>;
  /** Request errors: there is nothing to build. */
  readonly errors: readonly ValidationIssue[];
  /** Warnings for a finished plan: repeats and items that no recipe of the plan consumes. */
  warnings(graph: ProductionGraphIR): ValidationIssue[];
}

const none: ReadonlySet<string> = new Set();

/**
 * What the catalog knows about items: `true` is a fluid, `false` is solid, no entry is unknown. The catalog has no item
 * list, so an item is considered known if it is produced by a recipe or map resource or consumed by the chain of the
 * request targets, and also a supplied item with a stack size (wood, which is gathered on Nauvis): it is solid, and not
 * being needed is a warning.
 */
function knownMaterials(intent: ProductionIntent, catalog: IGameDataCatalog, itemIds: ReadonlySet<string>): Map<string, boolean> {
  const scope = constraintScopeOf(catalog);
  // A recipe and a deposit of another surface also make an item known: that is why it is supplied.
  const unscoped = surfaceScopeOf(catalog)?.base;
  const known = new Map<string, boolean>();
  for (const { results } of (unscoped ?? catalog).listResources?.() ?? []) for (const { itemId, isFluid } of results) known.set(itemId, isFluid);
  const queue = [...itemIds, ...productionTargets(intent).map(({ itemId }) => itemId)];
  const visited = new Set<string>();
  const recipesOf = (itemId: string) => {
    const own = scope?.candidates(itemId) ?? catalog.getRecipesProducing(itemId);
    if (!unscoped) return own;
    const ids = new Set(own.map(({ id }) => id));
    return [...own, ...unscoped.getRecipesProducing(itemId).filter(({ id }) => !ids.has(id))];
  };
  for (let itemId = queue.pop(); itemId !== undefined; itemId = queue.pop()) {
    if (visited.has(itemId)) continue;
    visited.add(itemId);
    if (itemIds.has(itemId) && !known.has(itemId) && catalog.getStackSize?.(itemId) !== undefined) known.set(itemId, false);
    // A recipe the player has not researched yet does not make an item unknown.
    for (const { ingredients, results } of recipesOf(itemId)) {
      for (const result of results) known.set(result.itemId, result.isFluid);
      for (const ingredient of ingredients) {
        known.set(ingredient.itemId, ingredient.isFluid);
        queue.push(ingredient.itemId);
      }
    }
  }
  return known;
}

/** Check of `options.suppliedItems`; `undefined` means the request supplies nothing, and the engine works as without the field. */
export function analyzeSuppliedItems(intent: ProductionIntent, catalog: IGameDataCatalog): SuppliedItemAnalysis | undefined {
  const supplied = intent.options.suppliedItems;
  if (!supplied?.length) return undefined;
  const itemIds = new Set(supplied.map(({ itemId }) => itemId));
  const known = knownMaterials(intent, catalog, itemIds);
  const targets = new Set(productionTargets(intent).map(({ itemId }) => itemId));
  const error = (code: string, message: string): ValidationIssue => ({ code, severity: 'error', message });
  const errors: ValidationIssue[] = [];
  for (const itemId of itemIds) {
    const entries = supplied.filter((entry) => entry.itemId === itemId);
    if (!known.has(itemId)) {
      errors.push(error(suppliedItemIssueCodes.unknown, `Supplied item ${itemId} is unknown to the catalog`));
    } else if (targets.has(itemId)) {
      errors.push(error(suppliedItemIssueCodes.target, `${itemId} is both a production target and a supplied item`));
    } else if (known.get(itemId)) {
      errors.push(error(suppliedItemIssueCodes.fluid, `Supplied item ${itemId} is a fluid: only solid items can be supplied`));
    } else if (entries.some(({ quality = 'normal', temperature }) => quality !== 'normal' || temperature !== undefined)) {
      errors.push(error(suppliedItemIssueCodes.material, `Supplied item ${itemId} must have normal quality and no temperature`));
    }
  }
  return {
    itemIds,
    errors,
    warnings: (graph) => [...itemIds].flatMap((itemId): ValidationIssue[] => [
      ...(supplied.filter((entry) => entry.itemId === itemId).length > 1 ? [{
        code: suppliedItemIssueCodes.duplicate, severity: 'warning' as const, message: `Supplied item ${itemId} is listed more than once`
      }] : []),
      ...(graph.nodes.some(({ inputs }) => inputs.some((flow) => flow.itemId === itemId)) ? [] : [{
        code: suppliedItemIssueCodes.unused, severity: 'warning' as const, message: `Supplied item ${itemId} is not used by the production plan`
      }])
    ])
  };
}

/**
 * Items the solver takes from outside instead of recipes. A common rule of all solvers; an invalid list is an exception,
 * so that a direct solver call does not give a plan the request did not ask for (the engine returns a typed diagnostic
 * before the calculation).
 */
export function suppliedItemIds(intent: ProductionIntent, catalog: IGameDataCatalog): ReadonlySet<string> {
  const analysis = analyzeSuppliedItems(intent, catalog);
  if (!analysis) return none;
  if (analysis.errors.length) throw new Error(analysis.errors.map(({ message }) => message).join('; '));
  return analysis.itemIds;
}
