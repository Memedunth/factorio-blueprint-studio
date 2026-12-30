import type { IGameDataCatalog } from '@fbs/ir';
import type { Selection } from '../jointRouter.js';
import type { RowProblem } from '../model.js';
import type { Placement, Routing, UndergroundReach } from '../route.js';
import { searchRowsOnKernel } from '../searchKernel.js';
import type { RowSearchKernel } from '../searchKernel.js';
import { searchJoint } from './joint.js';

/** One search run: this many rows, this seed, this many moves. There is no clock: the move count is fixed. */
export interface RowSearchRun {
  rows: number;
  seed: number;
  steps: number;
  /** The most identical machines in a row the search moves together. */
  group: number;
  /** Stack width: a narrower workshop saves no area, so lower height is better than smaller width. An implementation may ignore it. */
  span?: number;
  /** Cost of an extra channel segment, tracks (`SearchOptions.dropped`). */
  dropped?: number;
  /** Repair rounds of an unsolvable layout, each a third of `steps` (`SearchOptions.repair`). */
  repair?: number;
  /** Order of machine and beacon rows (`SearchOptions.pattern`): instead of `rows`, only for a problem with beacon rows. */
  pattern?: string;
  /** Start temperature of annealing around a ready layout, share of its cost; only together with `from`. */
  heat?: number;
  /** Layout to start from: with `heat` annealing goes around it, without it is only scored. */
  from?: Pick<RowSearchFound, 'placement' | 'selection'>;
  /** Share of flow past a consumer (`StoredPlacement.passing`). */
  passing?: number;
}

/** Polishing of a solvable layout that lacked room for poles: `defects` counts consumers without a pole (`poleDefects`). */
export interface RowPolishRun {
  seed: number;
  steps: number;
  defects: (placement: Placement, routing: Routing) => number;
}

export interface RowSearchFound {
  placement: Placement;
  selection: Selection;
  routing: Routing;
}

/** Run answer: how many states were scored (the budget pays for them) and the solvable layout, if found. */
export interface RowSearchOutcome {
  evaluated: number;
  found?: RowSearchFound;
}

/**
 * Placement search of one workshop. The answer depends only on the arguments. The default implementation is annealing in
 * TypeScript (`joint.ts`); another one (for example, the WASM kernel) can be passed to the strategy as an option. Poles
 * and the validator are the caller's job (`workshopSearch.ts`).
 */
export interface RowSearcher {
  search(problem: RowProblem, reach: UndergroundReach, run: RowSearchRun): RowSearchOutcome;
  /** Without the method TypeScript polishes. */
  polish?(problem: RowProblem, reach: UndergroundReach, run: RowPolishRun, from: Pick<RowSearchFound, 'placement' | 'selection'>): RowSearchOutcome;
}

const outcome = ({ placement, selection, routing, evaluated }: RowSearchFound & { evaluated: number }): RowSearchOutcome =>
  ({ evaluated, ...(routing.feasible && { found: { placement, selection, routing } }) });

export const jointSearcher: RowSearcher = {
  search(problem, reach, { rows, from, ...run }) {
    return outcome(searchJoint(problem, reach, { ...run, minRows: rows, maxRows: rows }, from));
  },
  polish(problem, reach, { seed, steps, defects }, from) {
    return outcome(searchJoint(problem, reach, { steps: 1, minRows: 1, maxRows: 1, seed, defects, polish: steps }, from));
  }
};

/**
 * The same search on the Rust kernel (`crates/rows`), tens of times faster: answers match `jointSearcher` bit for bit, so
 * the blueprint is the same. The kernel cannot be stopped inside a call: there should not be many moves per call.
 */
export function kernelSearcher(kernel: RowSearchKernel, catalog: IGameDataCatalog): RowSearcher {
  return {
    search(problem, reach, { rows, from, ...run }) {
      return outcome(searchRowsOnKernel(kernel, problem, reach, catalog, { ...run, minRows: rows, maxRows: rows }, from));
    },
    polish(problem, reach, { seed, steps }, from) {
      return outcome(searchRowsOnKernel(kernel, problem, reach, catalog, { steps: 1, minRows: 1, maxRows: 1, seed, polish: steps }, from));
    }
  };
}
