import type { IGameDataCatalog, ProductionIntent, RecipePrototype } from '@fbs/ir';
import { runIntent } from './bench.js';
import { OPTION_SETS } from './scenarios.js';

/**
 * Catalog sweep: every product of the catalog recipes as a target of a modular book. By default 0.1 and 1/s for the
 * `yellow` and `red` sets; `--sweep-full` adds 10/s with a deterministic safeguard on the plan size at 1/s.
 */
export type SweepStatus = 'built' | 'warnings' | 'unbuildable' | 'validation' | 'exception' | 'skipped';

export interface SweepCell {
  item: string;
  status: SweepStatus;
  /** Normalised reason (for `validation`, `exception`, `skipped`) or warning codes. */
  reason?: string;
  /** Machines in the plan: needed for the 10/s safeguard. */
  machines?: number;
}

export interface SweepRun {
  optionSet: 'yellow' | 'red';
  rate: number;
  cells: SweepCell[];
}

export interface SweepSummary {
  optionSet: 'yellow' | 'red';
  rate: number;
  items: number;
  /** Built, including those with only warnings. */
  built: number;
  warnings: number;
  unbuildable: number;
  validation: number;
  exception: number;
  skipped: number;
  reasons: Array<{ status: SweepStatus; reason: string; count: number; examples: string[] }>;
}

export const SWEEP_SETS = ['yellow', 'red'] as const;
export const SWEEP_RATES = [0.1, 1] as const;
export const SWEEP_FULL_RATE = 10;
/** 10/s safeguard: if the plan at 1/s has more machines, the item at 10/s is skipped as too large. */
export const SWEEP_FULL_MACHINE_LIMIT = 200;

/** All products of catalog recipes (items and fluids), alphabetically. */
export function catalogItems(recipes: readonly RecipePrototype[]): string[] {
  return [...new Set(recipes.flatMap(({ results }) => results.map(({ itemId }) => itemId)))].sort();
}

/** Identifiers that reason normalisation replaces, from longest to shortest. */
export function knownIds(catalog: IGameDataCatalog & { listRecipes(): RecipePrototype[]; listEntities?(): Array<{ id: string }> }): string[] {
  const recipes = catalog.listRecipes();
  const ids = new Set<string>([
    ...recipes.map(({ id }) => id),
    ...recipes.flatMap(({ results, ingredients }) => [...results, ...ingredients].map(({ itemId }) => itemId)),
    ...(catalog.listEntities?.() ?? []).map(({ id }) => id)
  ]);
  return [...ids].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * Normalises a reason text: catalog IDs -> `<id>`, port IDs -> `<port>`, numbers -> `#`. This way refusals of the same
 * nature on different items fall into one group.
 */
export function normalizeReason(message: string, ids: readonly string[]): string {
  let text = message.split('\n')[0]!;
  for (const id of ids) {
    if (!text.includes(id)) continue;
    text = text.replace(new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'), '<id>');
  }
  text = text.replace(/\d+(?:[.,]\d+)?(?:e[-+]?\d+)?/gi, '#')
    // Block port ID: `<item>-in-#--#` or `<item>-out-#`.
    .replace(/[\w-]+-(?:in|out)-#(?:-+#)*/g, '<port>')
    .replace(/(<id>[-\w]*)+/g, '<id>').replace(/\s+/g, ' ').trim();
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

function intentFor(item: string, rate: number, optionSet: 'yellow' | 'red'): ProductionIntent {
  return { targets: [{ itemId: item, ratePerSecond: rate }], options: OPTION_SETS[optionSet] };
}

async function sweepCell(item: string, rate: number, optionSet: 'yellow' | 'red', catalog: IGameDataCatalog, ids: readonly string[]): Promise<SweepCell> {
  const outcome = await runIntent(intentFor(item, rate, optionSet), catalog);
  if (!outcome.ok) {
    return {
      item, status: outcome.kind, reason: normalizeReason(outcome.message, ids),
      ...(outcome.plan && { machines: machinesOf(outcome.plan) })
    };
  }
  const warnings = [...new Set(outcome.trace.issues.filter(({ severity }) => severity === 'warning').map(({ code }) => code))].sort();
  return {
    item, status: warnings.length ? 'warnings' : 'built', machines: machinesOf(outcome.trace.plan),
    ...(warnings.length && { reason: warnings.join(', ') })
  };
}

function machinesOf(plan: { blocks: ReadonlyArray<{ nodes: ReadonlyArray<{ ceilMachineCount: number }> }> }): number {
  return plan.blocks.reduce((sum, { nodes }) => sum + nodes.reduce((n, { ceilMachineCount }) => n + ceilMachineCount, 0), 0);
}

export interface SweepOptions {
  items: readonly string[];
  full?: boolean;
  /** Option sets and rates; `SWEEP_SETS` and `SWEEP_RATES` by default (+10/s with `full`). */
  sets?: ReadonlyArray<'yellow' | 'red'>;
  rates?: readonly number[];
  /** Threshold of the 10/s safeguard, `SWEEP_FULL_MACHINE_LIMIT` by default. */
  machineLimit?: number;
  onProgress?: (done: number, total: number, label: string) => void;
}

/** Catalog sweep in book mode. The run order and the result are deterministic. */
export async function sweepCatalog(
  catalog: IGameDataCatalog & { listRecipes(): RecipePrototype[]; listEntities?(): Array<{ id: string }> }, options: SweepOptions
): Promise<SweepRun[]> {
  const ids = knownIds(catalog);
  const rates = options.rates ?? (options.full ? [...SWEEP_RATES, SWEEP_FULL_RATE] : [...SWEEP_RATES]);
  const sets = options.sets ?? SWEEP_SETS;
  const limit = options.machineLimit ?? SWEEP_FULL_MACHINE_LIMIT;
  const runs: SweepRun[] = [];
  const total = sets.length * rates.length * options.items.length;
  let done = 0;
  for (const optionSet of sets) {
    for (const rate of rates) {
      const perOne = rate === SWEEP_FULL_RATE ? runs.find((run) => run.optionSet === optionSet && run.rate === 1) : undefined;
      const cells: SweepCell[] = [];
      for (const item of options.items) {
        const reference = perOne?.cells.find((cell) => cell.item === item);
        if (reference?.machines !== undefined && reference.machines > limit) {
          cells.push({ item, status: 'skipped', reason: `skipped: plan too large (more than ${limit} machines at 1/s)` });
        } else {
          cells.push(await sweepCell(item, rate, optionSet, catalog, ids));
        }
        options.onProgress?.(++done, total, `${optionSet} ${rate}/s ${item}`);
      }
      runs.push({ optionSet, rate, cells });
    }
  }
  return runs;
}

export function summarizeSweep(run: SweepRun): SweepSummary {
  const count = (status: SweepStatus) => run.cells.filter((cell) => cell.status === status).length;
  const groups = new Map<string, { status: SweepStatus; reason: string; count: number; examples: string[] }>();
  for (const cell of run.cells) {
    if (cell.status === 'built' || !cell.reason) continue;
    const key = `${cell.status}\u0000${cell.reason}`;
    const group = groups.get(key) ?? { status: cell.status, reason: cell.reason, count: 0, examples: [] };
    group.count++;
    if (group.examples.length < 4) group.examples.push(cell.item);
    groups.set(key, group);
  }
  const order: SweepStatus[] = ['exception', 'validation', 'unbuildable', 'skipped', 'warnings'];
  return {
    optionSet: run.optionSet, rate: run.rate, items: run.cells.length,
    built: count('built') + count('warnings'), warnings: count('warnings'), unbuildable: count('unbuildable'),
    validation: count('validation'), exception: count('exception'), skipped: count('skipped'),
    reasons: [...groups.values()].sort((a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status) || b.count - a.count || a.reason.localeCompare(b.reason))
  };
}
