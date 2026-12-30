import type { ProductionIntent } from '@fbs/ir';
import { verifiedRows } from '../../../../packages/engine/src/rows/library/verifiedRows.js';
import { OPTION_SETS } from '../../../engine-bench/src/scenarios.js';
import { scenarioById } from '../problem.js';

/**
 * `verifiedRows` records from one stand campaign run: the run id and intent are restored from the shape and rates, so
 * the engine file does not store them.
 */

/** Campaign run id: shape, load, rates in target order. */
export function campaignRunId(label: string, load: string, rates: readonly number[]): string {
  const shape = label.replace(/^rows /, '').replace(/[^\w.-]+/g, '_');
  return `${shape}${/ x\d+$/.test(label) ? '' : '_x1'}-${load}-${rates.join('-')}`;
}

export interface VerifiedRun { id: string; label: string; packed: boolean; sha256: string; targets: Array<[itemId: string, rate: number]> }

export const verifiedRuns: readonly VerifiedRun[] = verifiedRows.flatMap(({ label, packed = false, sha256, items, runs }) =>
  runs.map(([load, ...rates]) => ({ id: campaignRunId(label, load, rates), label, packed, sha256, targets: items.map((item, index): [string, number] => [item, rates[index]!]) })));

/** Run intent: one product — with the parameters of the scenario the workshop was recorded from (as in the matrix), a mix — the default red set. */
export function intentOfRun({ label, targets }: Pick<VerifiedRun, 'label' | 'targets'>): ProductionIntent {
  const entry = label.replace(/^rows /, '').split(/ |--/)[0];
  let options: ProductionIntent['options'] | undefined = targets.length > 1 ? OPTION_SETS.red : undefined;
  if (!options && entry) {
    try {
      options = scenarioById(entry).intent.options;
    } catch {
      options = undefined;
    }
  }
  if (!options) throw new Error(`No scenario behind the row shape ${label}`);
  return { layoutMode: 'compact-factory', targets: targets.map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), options };
}
