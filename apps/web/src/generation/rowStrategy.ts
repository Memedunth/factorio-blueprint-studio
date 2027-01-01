import { createRowFactoryStrategy, createRowSearchStrategy, rowEntries, rowLibrary, rowShapes } from '@fbs/engine';
import type { ILayoutStrategy, RowArrangementOptions, RowSearchKernel } from '@fbs/engine';
import type { StandRun } from './types';

/**
 * Allowed machine excess (`installed / requested`) for the main `compact-factory` path.
 * Filters out underloaded stacks with a sharp growth of entities, while letting through target factories and both iron presets.
 */
export const MAIN_PATH_MAX_MACHINE_EXCESS = 1.45;
/** Minimum load of a copy in multi-copy stacks (`copies > 1`), to remove bloat at the `1.01`/`2.02` thresholds. */
export const MAIN_PATH_MIN_STACK_COPY_LOAD = 0.65;

/**
 * Arrangement of the first blueprint among shapes of recorded workshops, no more entities than in the recorded stack. A small
 * factory affords a longer search, and a larger mix for which the work allowance (under a second) is not enough is finished
 * by the improver.
 */
const firstArrangement: RowArrangementOptions = { shapes: rowShapes, entries: rowEntries, effort: 0.07, budget: 160_000, maxGrowth: 0 };
/** Moves of the short search for a request without a record: one to three seconds on the Rust kernel. The limit is a counter, so the blueprint does not depend on computer speed. */
const firstSearchBudget = 300_000;

export interface MainRowStrategies {
  guarded: ILayoutStrategy;
  /** Rows without the `guarded` thresholds, within `maxEntities`: they compete with the legacy composer's blueprint and replace it when it refused. */
  fallback: (maxEntities?: number) => ILayoutStrategy;
  /** A short live search on the Rust kernel: competes with the legacy composer's blueprint when `guarded` missed. */
  search?: (kernel: RowSearchKernel, maxEntities?: number) => ILayoutStrategy;
  /** The stand run of a blueprint string with this SHA-256. */
  standRun?: (sha256: string) => StandRun | undefined;
}

/** Lazy entry point for the row strategy of the site's main path. */
export function loadMainRowStrategy(): MainRowStrategies {
  return {
    guarded: createRowFactoryStrategy({
      maxMachineExcess: MAIN_PATH_MAX_MACHINE_EXCESS,
      minStackCopyLoad: MAIN_PATH_MIN_STACK_COPY_LOAD,
      arrangement: { ...firstArrangement, recordedOnly: true }
    }),
    fallback: (maxEntities) => createRowFactoryStrategy({ arrangement: { ...firstArrangement, ...(maxEntities !== undefined && { maxEntities }) } }),
    search: (searchKernel, maxEntities) => createRowSearchStrategy({
      searchKernel, budget: firstSearchBudget, arrangement: { effort: 0.1, ...(maxEntities === undefined ? { maxGrowth: 0 } : { maxEntities }) }
    }),
    standRun: (sha256) => {
      const stand = rowLibrary.entries.find((entry) => entry.stand?.blueprintSha256 === sha256)?.stand;
      return stand && { itemId: stand.itemId, planned: stand.planned, measured: stand.measured, game: stand.game };
    }
  };
}
