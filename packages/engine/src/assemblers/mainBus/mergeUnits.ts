import type { IGameDataCatalog } from '@fbs/ir';
import { laneFromSide } from '../../grid/laneNetwork.js';
import type { LaneIndex } from '../../grid/laneNetwork.js';
import { portNearLane } from '../../grid/portLanes.js';
import { CompactRoutingError } from '../compactSearch.js';
import type { PlacedSuperblock } from '../superblocks.js';
import type { SuperblockPortIndex } from './laneAllocation.js';
import { mergeSpan } from './types.js';
import type { BusLane, BusSide, ConsumerPortRef, MergeUnit } from './types.js';

export interface MergeUnitPlan {
  bySide: Record<BusSide, MergeUnit[]>;
  byConsumer: Map<ConsumerPortRef, MergeUnit>;
  /** Columns entering the bus side of the merge strip (bus columns must never collide with them vertically). */
  midXs: Record<BusSide, Set<number>>;
  /** Whether `level` (on the units of `only`, when given) gives some unit another entry than this plan. */
  changesAt(level: LaneSafeMerges, only?: ReadonlySet<string>): boolean;
  /** Planned rate of each input slot of a unit (the lanes that end here first) and how many of them run on. */
  slotPlan(consumer: ConsumerPortRef): { rates: readonly number[]; donors: number };
}

/** Stable key of a merged consumer across the plans of one set of placed superblocks. */
export const mergeKey = (consumer: ConsumerPortRef): string => `${consumer.side}:${consumer.worldPortX}:${consumer.port.id}`;

/**
 * Lane-safe merge entries, tried in order when lane validation rejects a layout: Factorio splits and
 * blocks belt lanes independently and applies splitter priorities lane by lane, so a plain staircase can put more on
 * one lane than it carries and take more from a donor lane than planned.
 * - `undefined`: plain staircases;
 * - `'wide'`: a `balancer` entry where the consumer takes more than one lane carries;
 * - `'all'`: the entry that keeps every lane exact whatever the lanes of the inputs carry — a plain staircase
 *   where the donor brings at least a lane (the consumer cannot fill up on the donor alone, so it empties the drained
 *   lanes on both sides), a `straight` or `wide-straight` entry where it brings less, and a `balancer` where a merge
 *   without a donor takes more than a lane or where half the drained lanes and the donor do not fit one lane. The composer gives these first only to the units that misbehave in the lane
 *   simulation (`BusLayout.laneSafeTwin`).
 */
export type LaneSafeMerges = undefined | 'wide' | 'all';
export const laneSafeLevels: readonly LaneSafeMerges[] = [undefined, 'wide', 'all'];

/**
 * Entry of a unit whose slots carry `rates` (lanes that end here first, the donor last; `donors` of them continue
 * past the consumer) at `level`.
 */
function mergeEntry(
  rates: readonly number[], donors: number, consumerRate: number, beltCap: number, level: LaneSafeMerges, near: () => LaneIndex | undefined
): MergeUnit['entry'] {
  const half = beltCap / 2 + 1e-9;
  if (level === undefined) return undefined;
  if (level === 'wide') return consumerRate > half ? 'balancer' : undefined;
  if (donors === 0) return consumerRate > half ? 'balancer' : undefined;
  if (donors > 1) return 'balancer';
  const donor = rates.at(-1)!;
  if (donor >= half - 2e-9) return undefined;
  // A wide consumer whose balanced drained lanes leave the donor too little room on one lane gets both lanes evenly.
  const drained = rates.slice(0, -1).reduce((sum, rate) => sum + rate, 0);
  if (consumerRate > half && drained / 2 + donor > half) return 'balancer';
  // A consumer whose arms do not empty one lane first (arms on both sides, or a port belt that side-loads inside the
  // block, which draws both of its lanes alike) gets balanced drained lanes as well.
  return consumerRate > half || near() === undefined ? 'wide-straight' : 'straight';
}

/** Allocates a corridor staircase `MergeUnit` for every consumer receiving from >= 2 bus lanes, with entries of `level`. */
export function allocateMergeUnits(
  placedSuperblocks: readonly PlacedSuperblock[],
  mergeInputsByConsumer: ReadonlyMap<ConsumerPortRef, ReadonlyArray<{ lane: BusLane; rate: number }>>,
  { portXsN, portXsS }: SuperblockPortIndex,
  beltCap: number,
  catalog: IGameDataCatalog,
  level: LaneSafeMerges = undefined,
  only?: ReadonlySet<string>
): MergeUnitPlan {
  const nearOf = (consumer: ConsumerPortRef) => () => portNearLane(consumer.placement.variant.spatial, consumer.port, catalog);
  const levelOf = (consumer: ConsumerPortRef, at: LaneSafeMerges, among: ReadonlySet<string> | undefined) =>
    among && !among.has(mergeKey(consumer)) ? undefined : at;
  const bySide: Record<BusSide, MergeUnit[]> = { N: [], S: [] };
  const byConsumer = new Map<ConsumerPortRef, MergeUnit>();
  const occupied: Record<BusSide, Set<number>> = { N: new Set(), S: new Set() };
  const slotRates = new Map<ConsumerPortRef, number[]>();
  const slotDonors = new Map<ConsumerPortRef, number>();

  // Reserve all 1-to-1 port columns (they pass straight vertically through the merge strip).
  const mergedConsumers = [...mergeInputsByConsumer.keys()];
  for (const p of placedSuperblocks) {
    for (const port of p.variant.spatial.ports ?? []) {
      if (mergedConsumers.some((c) => c.placement === p && c.port === port)) continue;
      occupied[p.side].add(p.tx + port.tx);
    }
  }

  const allMergedConsumers = [...mergeInputsByConsumer.entries()]
    .filter(([, list]) => list.length >= 2)
    .sort(([a], [b]) => a.worldPortX - b.worldPortX || a.port.id.localeCompare(b.port.id));

  for (const [cons, inputs] of allMergedConsumers) {
    const k = inputs.length;
    const side = cons.side;
    // Slots as in `createBusEvents`: the lanes that end at this consumer first, the lane that runs on last.
    const ends = ({ lane }: { lane: BusLane }) => lane.finalOutRate + lane.surplusOutRate <= 1e-9
      && [...lane.taps].sort((a, b) => a.consumer.worldPortX - b.consumer.worldPortX || a.consumer.port.id.localeCompare(b.consumer.port.id))
        .at(-1)?.consumer === cons;
    const drainedInputs = inputs.filter(ends);
    const donorInputs = inputs.filter((input) => !ends(input));
    const entry = mergeEntry(
      [...drainedInputs, ...donorInputs].map(({ rate }) => rate),
      donorInputs.length,
      cons.port.ratePerSecond,
      beltCap,
      levelOf(cons, level, only),
      nearOf(cons)
    );
    // For >=3 drained lanes feeding a balanced entry, put the heaviest drained lane in slot 0 (straight into the final
    // 2-output balancer splitter) so intermediate 1-output staircase splitters never exceed single-lane capacity.
    const orderedDrained = drainedInputs.length >= 3 && (entry === 'wide-straight' || entry === 'balancer')
      ? [...drainedInputs].sort((a, b) => b.rate - a.rate)
      : drainedInputs;
    const slots = [...orderedDrained, ...donorInputs];
    slotRates.set(cons, slots.map(({ rate }) => rate));
    slotDonors.set(cons, donorInputs.length);
    // The donor side-loads onto the lane that the consumer's arms empty last: from the west when that is the lane a
    // belt arriving from the west lands on.
    const near = entry === 'straight' || entry === 'wide-straight' ? nearOf(cons)() : undefined;
    const donorWest = near !== undefined && laneFromSide('E', side) !== near;
    const [lo, hi] = mergeSpan(entry, k, donorWest);
    const sideOccupied = occupied[side];
    const sidePorts = side === 'N' ? portXsN : portXsS;
    // Find the free columns [mx + lo .. mx + hi] near cons.worldPortX.
    // `mx === cons.worldPortX` is allowed (avoids an upper jog), otherwise no column of the unit may collide with other
    // side ports; the slot columns right of `mx` may (their ports pass the strip in the jog zones).
    let chosenX = -1;
    for (let delta = 0; delta < 2000; delta++) {
      for (const cand of [cons.worldPortX + delta, cons.worldPortX - delta]) {
        if (cand + lo < 2) continue;
        let ok = true;
        for (let j = lo; ok && j <= hi; j++) {
          const col = cand + j;
          if (sideOccupied.has(col) || (j <= 0 && col !== cons.worldPortX && sidePorts.has(col))) ok = false;
        }
        if (ok) { chosenX = cand; break; }
      }
      if (chosenX >= 0) break;
    }
    if (chosenX < 0) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Cannot place ${k}-way merge for ${cons.port.resourceId}`);
    for (let j = lo; j <= hi; j++) sideOccupied.add(chosenX + j);
    const unit: MergeUnit = {
      consumer: cons, side, inputCount: k, mergeX: chosenX, portX: cons.worldPortX, ...(entry && { entry }), ...(donorWest && { donorWest })
    };
    byConsumer.set(cons, unit);
    bySide[side].push(unit);
  }

  // Snapshot all columns entering the merge strip after allocation.
  const changesAt = (other: LaneSafeMerges, among?: ReadonlySet<string>) => [...byConsumer].some(([cons, unit]) =>
    mergeEntry(slotRates.get(cons)!, slotDonors.get(cons)!, cons.port.ratePerSecond, beltCap, levelOf(cons, other, among), nearOf(cons)) !== unit.entry);
  const slotPlan = (cons: ConsumerPortRef) => ({ rates: slotRates.get(cons) ?? [], donors: slotDonors.get(cons) ?? 0 });
  return { bySide, byConsumer, midXs: { N: new Set(occupied.N), S: new Set(occupied.S) }, changesAt, slotPlan };
}
