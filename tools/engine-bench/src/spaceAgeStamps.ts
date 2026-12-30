import { spaceAgePreferredMachines, type CatalogDataset } from '@fbs/data';
import { createDefaultStampRegistry, createStampValidation, EngineOrchestrator, SurfaceScope } from '@fbs/engine';
import type { ValidatorKernelFactory } from '@fbs/engine';
import type {
  BlockSpec, BuildContext, IGameDataCatalog, IProductionSolver, PipelineTrace, ProductionIntent, ProductionNode, RecipePrototype
} from '@fbs/ir';
import { normalizeReason } from './sweep.js';

/**
 * Stamp sweep on the Space Age set. Two parts:
 *
 * - **direct stamp sweep**: every active non-recycling recipe is a synthetic block at 1/s with one machine taken from the
 *   list `SPACE_AGE_MACHINE_ORDER`; the block goes into `StampRegistry.select` with the default validation;
 * - **end-to-end sweep**: every product of these recipes at 0.1 and 1/s through `EngineOrchestrator` with the given
 *   solver (HiGHS), a book, red belts.
 *
 * Both sweeps are deterministic: recipes are in data set order, items alphabetical; time is not measured.
 */
export const SPACE_AGE_MACHINE_ORDER = [
  'foundry', 'electromagnetic-plant', 'biochamber', 'cryogenic-plant', 'crusher', 'recycler', 'captive-biter-spawner',
  'oil-refinery', 'chemical-plant', 'centrifuge', 'assembling-machine-3', 'electric-furnace', 'rocket-silo', 'biolab', 'lab'
] as const;
export const SPACE_AGE_STAMP_RATES = [0.1, 1] as const;
const BARREL_SUBGROUPS = new Set(['fill-barrel', 'empty-barrel']);

export type StampStatus = 'pass' | 'warnings' | 'no-machine' | 'no-stamp' | 'build-failed' | 'validation-failed' | 'exception';
export type EndToEndStatus = 'built' | 'warnings' | 'unbuildable' | 'validation' | 'exception';

export interface StampOutcome {
  recipe: string;
  machine: string;
  /** Solid and fluid inputs and outputs, for example `1s+2f->1s+0f`. */
  shape: string;
  status: StampStatus;
  /** Validation error codes (comma separated) or the normalised refusal text. */
  reason?: string;
}

export interface EndToEndOutcome {
  item: string;
  rate: number;
  status: EndToEndStatus;
  reason?: string;
}

export interface Group { status: string; reason: string; count: number; examples: string[] }

export interface MachineSummary {
  machine: string;
  total: number;
  pass: number;
  warnings: number;
  noStamp: number;
  buildFailed: number;
  validationFailed: number;
  exception: number;
  reasons: Group[];
}

/** Active recipes of the set: without hidden, parameter, barrel and recycling ones, in data set order. */
export function activeRecipes(dataset: CatalogDataset, catalog: IGameDataCatalog): RecipePrototype[] {
  return dataset.recipes
    .filter((recipe) => !recipe.hidden && !recipe.parameter && !BARREL_SUBGROUPS.has(recipe.subgroup ?? ''))
    .map(({ id }) => catalog.getRecipe(id))
    .filter(({ category }) => category !== 'recycling');
}

export function pickMachine(recipe: RecipePrototype, catalog: IGameDataCatalog): string | undefined {
  const candidates = catalog.getMachinesForRecipe(recipe).map(({ id }) => id);
  return SPACE_AGE_MACHINE_ORDER.find((id) => candidates.includes(id)) ?? candidates[0];
}

function shapeOf({ ingredients, results }: RecipePrototype): string {
  const count = (flows: RecipePrototype['ingredients'], fluid: boolean) => flows.filter(({ isFluid }) => isFluid === fluid).length;
  return `${count(ingredients, false)}s+${count(ingredients, true)}f->${count(results, false)}s+${count(results, true)}f`;
}

export function spaceAgeOptions(beltTier: ProductionIntent['options']['beltTier'] = 'red'): ProductionIntent['options'] {
  return {
    gameVersion: 'space-age', beltTier, furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    preferredMachines: [...SPACE_AGE_MACHINE_ORDER]
  };
}

/**
 * Request options of the end-to-end sweep of a surface: the machines are the profile's typical list for this surface
 * (`spaceAgePreferredMachines`: the biochamber first only on Gleba), not the list of the direct stamp sweep.
 */
export function spaceAgeSurfaceOptions(surfaceId: string, beltTier: ProductionIntent['options']['beltTier'] = 'red'): ProductionIntent['options'] {
  const preferred = (spaceAgePreferredMachines as Readonly<Record<string, readonly string[]>>)[surfaceId];
  return { ...spaceAgeOptions(beltTier), ...(preferred && { preferredMachines: [...preferred] }) };
}

/** Block of one recipe at `ratePerSec` of its first product: input ports on the left, output ports on the right. */
function singleBlock(recipe: RecipePrototype, machineId: string, ratePerSec: number, catalog: IGameDataCatalog, intent: ProductionIntent): BlockSpec {
  const speed = catalog.getEntity(machineId).craftingSpeed ?? 1;
  const craftsPerSec = ratePerSec / Math.max(recipe.results[0]?.amount ?? 1, 1e-6);
  const exactMachineCount = craftsPerSec * recipe.craftTimeSec / Math.max(speed, 1e-6);
  const flow = ({ itemId, isFluid, amount }: RecipePrototype['ingredients'][number]) => ({ itemId, isFluid, ratePerSec: amount * craftsPerSec });
  const node: ProductionNode = {
    id: recipe.id, recipeId: recipe.id, machineId, exactMachineCount, ceilMachineCount: Math.max(1, Math.ceil(exactMachineCount)),
    inputs: recipe.ingredients.map(flow), outputs: recipe.results.map(flow)
  };
  const capacity = catalog.getBeltThroughput(intent.options.beltTier);
  const ports = (flows: ProductionNode['inputs'], prefix: string, side: 'left' | 'right') => flows.map((port, index) => ({
    id: `${prefix}-${index}`, ...port, laneCount: port.isFluid ? 1 : Math.max(1, Math.ceil(port.ratePerSec / capacity)), side
  }));
  return { id: recipe.id, label: recipe.id, nodes: [node], inputs: ports(node.inputs, 'in', 'left'), outputs: ports(node.outputs, 'out', 'right'), tags: [] };
}

export function runStampSweep(recipes: readonly RecipePrototype[], catalog: IGameDataCatalog, ids: readonly string[],
  options: ProductionIntent['options'] = spaceAgeOptions()): StampOutcome[] {
  const registry = createDefaultStampRegistry();
  const validation = createStampValidation();
  const intent: ProductionIntent = { targets: [], options };
  const ctx: BuildContext = { catalog, intent };
  return recipes.map((recipe): StampOutcome => {
    const machine = pickMachine(recipe, catalog);
    const shape = shapeOf(recipe);
    if (!machine) return { recipe: recipe.id, machine: 'NONE', shape, status: 'no-machine' };
    try {
      const { issues } = registry.select(singleBlock(recipe, machine, 1, catalog, intent), ctx, validation);
      const errors = [...new Set(issues.filter(({ severity }) => severity === 'error').map(({ code }) => code))].sort();
      if (errors.length) return { recipe: recipe.id, machine, shape, status: 'validation-failed', reason: errors.join(',') };
      const warnings = [...new Set(issues.filter(({ severity }) => severity === 'warning').map(({ code }) => code))].sort();
      return { recipe: recipe.id, machine, shape, status: warnings.length ? 'warnings' : 'pass', ...(warnings.length && { reason: warnings.join(',') }) };
    } catch (error) {
      const { code, message } = error as { code?: string; message?: string };
      if (code === 'NO_STAMP_SUPPORTS_BLOCK') return { recipe: recipe.id, machine, shape, status: 'no-stamp', reason: shape };
      const reason = normalizeReason(message ?? String(error), ids);
      return { recipe: recipe.id, machine, shape, status: code === 'STAMP_BUILD_FAILED' ? 'build-failed' : 'exception', reason };
    }
  });
}

export async function runEndToEndSweep(items: readonly string[], catalog: IGameDataCatalog, solver: IProductionSolver, ids: readonly string[],
  options: ProductionIntent['options'] = spaceAgeOptions()): Promise<EndToEndOutcome[]> {
  const orchestrator = new EngineOrchestrator({ solver });
  const outcomes: EndToEndOutcome[] = [];
  for (const rate of SPACE_AGE_STAMP_RATES) {
    for (const item of items) {
      try {
        const { trace } = await orchestrator.run({ targets: [{ itemId: item, ratePerSecond: rate }], options }, catalog);
        const warnings = [...new Set(trace.issues.filter(({ severity }) => severity === 'warning').map(({ code }) => code))].sort();
        outcomes.push({ item, rate, status: warnings.length ? 'warnings' : 'built', ...(warnings.length && { reason: warnings.join(',') }) });
      } catch (error) {
        const failure = error as { trace?: { issues?: Array<{ severity: string; code: string }> }; message?: string };
        if (!failure.trace) {
          outcomes.push({ item, rate, status: 'exception', reason: normalizeReason(failure.message ?? String(error), ids) });
          continue;
        }
        const codes = [...new Set((failure.trace.issues ?? []).filter(({ severity }) => severity === 'error').map(({ code }) => code))].sort();
        const unbuildable = codes.length > 0 && codes.every((code) => code === 'NO_BUILDABLE_BLOCKS');
        outcomes.push({ item, rate, status: unbuildable ? 'unbuildable' : 'validation', reason: codes.join(',') || normalizeReason(failure.message ?? '', ids) });
      }
    }
  }
  return outcomes;
}

export interface SurfaceTargets {
  scope: SurfaceScope;
  gathered: readonly string[];
  /** Targets without the gathered items of the surface. */
  targets: string[];
  reachable: string[];
  unreachable: string[];
}

/**
 * Reachable targets of a surface (the `bench:solver:space-age -- --surfaces` gate and the end-to-end sweep by surface):
 * the least fixed point of `SurfaceScope`, where raw materials are the resource patches and pump fluid of the surface and
 * the items gathered on it.
 */
export function surfaceTargets(catalog: IGameDataCatalog, surfaceId: string, items: readonly string[]): SurfaceTargets {
  const surface = catalog.getSurface?.(surfaceId);
  if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
  // What is gathered on a surface (plants, fish, chunks) comes from the data set itself (`gatheredItemIds`): it is a raw
// material of the surface.
  const gathered = surface.gatheredItemIds ?? [];
  const scope = new SurfaceScope(catalog, surface);
  const targets = items.filter((id) => !gathered.includes(id));
  return {
    scope, gathered, targets,
    reachable: targets.filter((id) => scope.isProducible(id)),
    unreachable: targets.filter((id) => !scope.isProducible(id))
  };
}

export interface SurfaceEndToEndOutcome extends EndToEndOutcome {
  /** Machines of the blocks with errors (comma separated, alphabetical); `—` if the refusal has no block. */
  machines?: string;
}

/**
 * End-to-end sweep of one surface: reachable targets × `SPACE_AGE_STAMP_RATES` through `EngineOrchestrator` with
 * `options.surfaceId` and imported gathered items, machines typical for the surface (`spaceAgeSurfaceOptions`), book.
 * For a refusal: error codes and block machines where known.
 * `validatorKernel` are the Rust validators (WASM), as on the site; without it the rules run on TypeScript.
 */
export async function runSurfaceEndToEnd(catalog: IGameDataCatalog, solver: IProductionSolver, ids: readonly string[],
  surfaceId: string, reachable: SurfaceTargets, options: ProductionIntent['options'] = spaceAgeSurfaceOptions(surfaceId),
  validatorKernel?: ValidatorKernelFactory): Promise<SurfaceEndToEndOutcome[]> {
  const orchestrator = new EngineOrchestrator({ solver, ...(validatorKernel && { validatorKernel }) });
  const outcomes: SurfaceEndToEndOutcome[] = [];
  for (const rate of SPACE_AGE_STAMP_RATES) {
    for (const item of reachable.reachable) {
      const intent: ProductionIntent = { targets: [{ itemId: item, ratePerSecond: rate }], options: { ...options, surfaceId } };
      try {
        const { trace } = await orchestrator.run(intent, catalog);
        const warnings = [...new Set(trace.issues.filter(({ severity }) => severity === 'warning').map(({ code }) => code))].sort();
        outcomes.push({ item, rate, status: warnings.length ? 'warnings' : 'built', ...(warnings.length && { reason: warnings.join(',') }) });
      } catch (error) {
        const failure = error as { trace?: PipelineTrace; message?: string };
        if (!failure.trace) {
          outcomes.push({ item, rate, status: 'exception', reason: normalizeReason(failure.message ?? String(error), ids), machines: '—' });
          continue;
        }
        const errors = (failure.trace.issues ?? []).filter(({ severity }) => severity === 'error');
        const codes = [...new Set(errors.map(({ code }) => code))].sort();
        const blocks = new Map((failure.trace.plan?.blocks ?? []).map((block) => [block.id, block]));
        const machines = [...new Set(errors.flatMap(({ blockId }) =>
          (blockId === undefined ? undefined : blocks.get(blockId))?.nodes.map(({ machineId }) => machineId) ?? []))].sort();
        const unbuildable = codes.length > 0 && codes.every((code) => code === 'NO_BUILDABLE_BLOCKS');
        outcomes.push({
          item, rate, status: unbuildable ? 'unbuildable' : 'validation',
          reason: codes.join(',') || normalizeReason(failure.message ?? '', ids), machines: machines.join(',') || '—'
        });
      }
    }
  }
  return outcomes;
}

/** "Status + reason" groups, largest first; ties alphabetical. */
export function groupReasons<T extends { status: string; reason?: string }>(outcomes: readonly T[], label: (outcome: T) => string, keep = 4): Group[] {
  const groups = new Map<string, Group>();
  for (const outcome of outcomes) {
    if (outcome.reason === undefined) continue;
    const key = `${outcome.status}|${outcome.reason}`;
    const group = groups.get(key) ?? { status: outcome.status, reason: outcome.reason, count: 0, examples: [] };
    group.count++;
    if (group.examples.length < keep) group.examples.push(label(outcome));
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || (a.status < b.status ? -1 : a.status > b.status ? 1 : a.reason < b.reason ? -1 : 1));
}

/** Summary by machine: more recipes first, ties alphabetical. */
export function summariseByMachine(outcomes: readonly StampOutcome[]): MachineSummary[] {
  const machines = [...new Set(outcomes.map(({ machine }) => machine))];
  return machines.map((machine) => {
    const own = outcomes.filter((outcome) => outcome.machine === machine);
    const count = (status: StampStatus) => own.filter((outcome) => outcome.status === status).length;
    return {
      machine, total: own.length, pass: count('pass'), warnings: count('warnings'), noStamp: count('no-stamp'),
      buildFailed: count('build-failed'), validationFailed: count('validation-failed'), exception: count('exception') + count('no-machine'),
      reasons: groupReasons(own.filter(({ status }) => status !== 'pass' && status !== 'warnings'), ({ recipe }) => recipe)
    };
  }).sort((a, b) => b.total - a.total || (a.machine < b.machine ? -1 : 1));
}
