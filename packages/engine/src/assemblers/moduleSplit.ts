import type { IGameDataCatalog, IProductionSolver, ProductionIntent } from '@fbs/ir';
import { LinearProductionSolver } from '../solvers/linearProductionSolver.js';
import { moduleIntent } from './compactReplication.js';

/** Whole machines of a factory split into `copies` identical modules (module split by machine rounding). */
export interface ModuleSplitRow {
  copies: number;
  /** Whole machines of one module: the `ceilMachineCount` of every node of the module plan, summed. */
  moduleMachines: number;
  /** Whole machines of the factory: `moduleMachines × copies`. */
  machines: number;
  /** Whole machines of the factory by machine prototype (`machineId` of the plan nodes), in id order. */
  byMachine: Readonly<Record<string, number>>;
  /** Exact machines of the factory (`exactMachineCount × copies`), the floor every split rounds up from. */
  exactMachines: number;
  /** Machines above the smallest factory among the listed splits. */
  excess: number;
  /** Whether a replication search should skip the split: its excess is above the allowed one. */
  skip: boolean;
}

export interface ModuleSplitOptions {
  solver?: IProductionSolver;
  /** Excess allowed before a split is skipped, as a share of the smallest factory's machines (0: only the smallest). */
  tolerance?: number;
}

/**
 * The machines of every split of a factory into `copies` identical modules, before any spatial search: each module is
 * the plan of `moduleIntent(intent, k)` from the production solver, whose nodes round their machines up, so a split
 * whose rates divide unevenly builds machines the whole factory does not need (`processing-unit` 2/s, no modules: a
 * third of the plan rounds every node up again). Machines, recipes and speeds come only from the solver and the
 * catalog. `catalog` is the one the factory is built with (after the player's constraints). Rows keep the order of
 * `copies`; a split whose module plan is empty has 0 machines and is skipped.
 */
export async function moduleSplitMachines(intent: ProductionIntent, copies: readonly number[], catalog: IGameDataCatalog,
  { solver = new LinearProductionSolver(), tolerance = 0 }: ModuleSplitOptions = {}): Promise<ModuleSplitRow[]> {
  const rows: Array<Omit<ModuleSplitRow, 'excess' | 'skip'>> = [];
  for (const k of copies) {
    if (!Number.isInteger(k) || k < 1) throw new Error(`A module split needs a whole number of copies, got ${k}`);
    const graph = await solver.solve(moduleIntent(intent, k), catalog);
    const moduleMachines = graph.nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0);
    const exact = graph.nodes.reduce((sum, { exactMachineCount }) => sum + exactMachineCount, 0);
    const byMachine = new Map<string, number>();
    for (const { machineId, ceilMachineCount } of graph.nodes) byMachine.set(machineId, (byMachine.get(machineId) ?? 0) + ceilMachineCount * k);
    rows.push({ copies: k, moduleMachines, machines: moduleMachines * k, exactMachines: Number((exact * k).toPrecision(12)),
      byMachine: Object.fromEntries([...byMachine].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) });
  }
  const built = rows.filter(({ machines }) => machines > 0);
  const least = built.length ? Math.min(...built.map(({ machines }) => machines)) : 0;
  const allowed = least * tolerance + 1e-9;
  return rows.map((row) => ({ ...row, excess: row.machines - least, skip: row.machines === 0 || row.machines - least > allowed }));
}
