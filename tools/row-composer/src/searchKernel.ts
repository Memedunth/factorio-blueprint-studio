import type { IGameDataCatalog } from '@fbs/ir';
import type { Selection } from '../../../packages/engine/src/rows/jointRouter.js';
import type { RowProblem } from '../../../packages/engine/src/rows/model.js';
import type { Placement, UndergroundReach } from '../../../packages/engine/src/rows/route.js';
import { searchRowsOnKernel } from '../../../packages/engine/src/rows/searchKernel.js';
import type { RowSearchKernel } from '../../../packages/engine/src/rows/searchKernel.js';
import { loadRowsKernel } from './channelKernel.js';
import { POLISH_STEPS } from './joint.js';
import type { JointResult } from './joint.js';
import type { SearchOptions } from './place.js';

/** Search from the `npm run rows:wasm` build; without it (or with an old one without search) — `undefined`. */
export function loadSearchKernel(): RowSearchKernel | undefined {
  const kernel = loadRowsKernel<Partial<RowSearchKernel>>();
  return kernel?.rowSearch && { rowSearch: kernel.rowSearch };
}

/**
 * `searchJoint` on the Rust kernel: the same signature and the same answer for the same seed. Two differences: the kernel
 * does not ask `stop` inside the search, and instead of `defects` counts `poleDefects` (poles and the blueprint itself,
 * without the validator and the `reserves` field), so the result still has to be checked by the validator, as after
 * `searchJoint`.
 */
export function kernelSearchJoint(kernel: RowSearchKernel, catalog: IGameDataCatalog) {
  return (problem: RowProblem, reach: UndergroundReach, options: SearchOptions, from?: { placement: Placement; selection: Selection }): JointResult => {
    const { defects, stop: _stop, polish = POLISH_STEPS, ...rest } = options;
    return searchRowsOnKernel(kernel, problem, reach, catalog, { ...rest, ...(defects && { polish }) }, from);
  };
}
