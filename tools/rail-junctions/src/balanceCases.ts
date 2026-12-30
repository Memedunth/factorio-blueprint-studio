import type { TrainConsist, TrainStationDemand } from '@fbs/engine';
import type { BalanceCase } from './balance.js';
import { stackSize } from './trainPhysics.js';

const item = (site: string, mode: 'load' | 'unload', resourceId: string, ratePerSecond: number): TrainStationDemand => (
  { site, station: `${resourceId} ${mode} ${site}`, mode, resourceId, kind: 'item', ratePerSecond, stackSize: stackSize(resourceId) });
const fluid = (site: string, mode: 'load' | 'unload', resourceId: string, ratePerSecond: number): TrainStationDemand => (
  { site, station: `${resourceId} ${mode} ${site}`, mode, resourceId, kind: 'fluid', ratePerSecond });
const depot = (site: string) => ({ site, station: `fuel ${site}` });
const TRAINS: readonly TrainConsist[] = [1, 2].map((wagons) => ({ front: 1, wagons, rear: 0 }));

/** Demand sets of the stand that the field can serve; blocks are `column,row` of the field, rows 1 to 3. */
export const BALANCE_CASES: readonly BalanceCase[] = [
  {
    id: 'solid', trains: TRAINS, fuel: 'coal', depots: [depot('1,2'), depot('1,3')],
    demands: [item('0,1', 'load', 'iron-plate', 55), item('2,3', 'unload', 'iron-plate', 55), item('2,1', 'load', 'copper-ore', 58), item('0,3', 'unload', 'copper-ore', 58)]
  },
  {
    id: 'fluid', trains: TRAINS, fuel: 'coal', depots: [depot('1,2'), depot('1,3')],
    demands: [fluid('0,3', 'load', 'crude-oil', 3600), fluid('2,1', 'unload', 'crude-oil', 3600), item('0,1', 'load', 'iron-ore', 55), item('2,3', 'unload', 'iron-ore', 55)]
  },
  {
    id: 'many-to-one', trains: TRAINS, fuel: 'coal', depots: [depot('2,1')],
    demands: [
      item('0,1', 'load', 'iron-ore', 18), item('0,2', 'load', 'iron-ore', 6), item('0,3', 'load', 'iron-ore', 6), item('2,3', 'unload', 'iron-ore', 30)
    ]
  }
];

/**
 * Sets with fewer places than trains. The stand runs them anyway, once as they are and once with train limits set by script.
 * 2026-12-19: the siding runs 4 tiles from the main track and its queues hold one train more, so the solid set with one depot
 * (4 trains, 4 places) and `short-unload` (4 trains at the unloading stop, 4 places) are no longer short; no other layout of
 * `short-unload` was short without an overloaded stop. The fluid set with one depot has 5 trains for 4 places.
 */
export const SHORT_CASES: readonly BalanceCase[] = [
  { ...BALANCE_CASES[1]!, id: 'short-depot', depots: [depot('1,2')] }
];
