import { createRowFactoryStrategy, rowEntries, rowShapes } from '@fbs/engine';
import type { ILayoutStrategy } from '@fbs/engine';

/**
 * Dense factories from the row library, with the limits of the site's first blueprint
 * (`loadMainRowStrategy().guarded` in `apps/web/src/generation/rowStrategy.ts`; `tests/invariants/cli.test.ts` compares both).
 * The site then also searches for a smaller layout, which this package does not do.
 */
export function recordedRows(): ILayoutStrategy {
  return createRowFactoryStrategy({
    maxMachineExcess: 1.45,
    minStackCopyLoad: 0.65,
    arrangement: { shapes: rowShapes, entries: rowEntries, effort: 0.07, budget: 160_000, maxGrowth: 0, recordedOnly: true }
  });
}
