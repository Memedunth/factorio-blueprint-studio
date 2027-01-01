import type { FactoryPlanIR } from '@fbs/ir';
import { fillerBlocks, isCoproductOutlet } from '../coproductOutletLinks.js';
import type { PlacedSuperblock } from '../superblocks.js';
import { epsilon, isClaimedOutside, tapOrder } from './types.js';
import type {
  BoundaryRates, BusLane, ConsumerPortRef, FluidPortRef, ProducerPortRef
} from './types.js';

/** All superblock perimeter ports, grouped by resource and by bus side. */
export interface SuperblockPortIndex {
  producersByItem: Map<string, ProducerPortRef[]>;
  consumersByItem: Map<string, ConsumerPortRef[]>;
  fluidPortsByResource: Map<string, FluidPortRef[]>;
  portXsN: Set<number>;
  portXsS: Set<number>;
}

export function indexSuperblockPorts(placedSuperblocks: readonly PlacedSuperblock[]): SuperblockPortIndex {
  const producersByItem = new Map<string, ProducerPortRef[]>();
  const consumersByItem = new Map<string, ConsumerPortRef[]>();
  const fluidPortsByResource = new Map<string, FluidPortRef[]>();
  const portXsN = new Set<number>();
  const portXsS = new Set<number>();
  for (const p of placedSuperblocks) {
    for (const port of p.variant.spatial.ports ?? []) {
      const worldPortX = p.tx + port.tx;
      if (p.side === 'N') portXsN.add(worldPortX);
      else portXsS.add(worldPortX);
      const target = port.kind === 'fluid'
        ? fluidPortsByResource
        : port.direction === 'out' ? producersByItem : consumersByItem;
      const list = target.get(port.resourceId) ?? [];
      list.push({ placement: p, port, worldPortX, side: p.side });
      target.set(port.resourceId, list);
    }
  }
  return { producersByItem, consumersByItem, fluidPortsByResource, portXsN, portXsS };
}

export function collectBoundaryRates(plan: FactoryPlanIR): BoundaryRates {
  const outlets = new Map<string, Map<string, number>>();
  const rates: BoundaryRates = {
    rawItem: new Map(), finalItem: new Map(), surplusItem: new Map(), outlets, fillers: fillerBlocks(plan),
    rawFluid: new Map(), finalFluid: new Map(), surplusFluid: new Map()
  };
  const specById = new Map(plan.blocks.map((spec) => [spec.id, spec]));
  const add = (map: Map<string, number>, itemId: string, rate: number) => map.set(itemId, (map.get(itemId) ?? 0) + rate);
  for (const link of plan.links) {
    if (link.fromBlockId === 'RAW_INPUT') {
      add(link.isFluid ? rates.rawFluid : rates.rawItem, link.itemId, link.ratePerSec);
    } else if (link.toBlockId === 'FINAL_OUTPUT') {
      if (specById.get(link.fromBlockId)?.outputs.length === 0) continue;
      add(link.isFluid ? rates.finalFluid : rates.finalItem, link.itemId, link.ratePerSec);
    } else if (link.toBlockId === 'SURPLUS_OUTPUT') {
      add(link.isFluid ? rates.surplusFluid : rates.surplusItem, link.itemId, link.ratePerSec);
      if (isCoproductOutlet(plan, link)) {
        const own = outlets.get(link.itemId) ?? new Map<string, number>();
        outlets.set(link.itemId, own);
        add(own, link.fromBlockId, link.ratePerSec);
      }
    }
  }
  return rates;
}

/** Rates of `outlets` by producer port: a block with several ports shares its own among them. */
function outletPorts(producers: readonly ProducerPortRef[], outlets: ReadonlyMap<string, number>): Map<ProducerPortRef, { rate: number; rank: number }> {
  const shares = new Map<ProducerPortRef, { rate: number; rank: number }>();
  [...outlets].forEach(([blockId, rate], rank) => {
    const own = producers.filter(({ placement }) => placement.superblock.blockIds.includes(blockId));
    const total = own.reduce((sum, { port }) => sum + port.ratePerSecond, 0);
    for (const producer of own) shares.set(producer, { rate: rate * producer.port.ratePerSecond / total, rank });
  });
  return shares;
}

/**
 * Items a tap's branch holds before it backs up to its splitter, and the longest start-up we accept for it. A tap
 * splitter gives the branch priority, so every consumer further down the lane gets nothing until the branch is full.
 * Measured in Factorio 2.1.25 (`vulcanus-metallurgic-bus-0.1`, planned feed): the 46-tile calcite branch of the
 * `molten-iron-from-lava` foundry held 368 calcite; at 0.038 calcite/s it took ~10 000 s to fill, the
 * `molten-copper-from-lava` foundry behind it waited all that time and the pack came out at 0.092 of 0.100/s in a
 * measurement that started after the 7 200 s warm-up limit (0.100/s once the branch was full).
 */
const TAP_BRANCH_ITEMS = 400;
const TAP_FILL_SECONDS = 1_800;
/**
 * A raw lane below this rate that would feed several consumers is split into one lane (and one port) per consumer:
 * each lane ends in its consumer's direct turn and needs no buffer to fill, the way players give a trickle item such as
 * calcite its own line instead of tapping it off a shared belt.
 */
export const SLOW_SHARED_LANE_RATE = TAP_BRANCH_ITEMS / TAP_FILL_SECONDS;

/**
 * Sizes `RAW_INPUT` bus lanes using First-Fit Decreasing bin-packing of consumer demands so raw inputs
 * never require multi-lane merges (matching `compactFlows.ts`). Slow shared lanes are split per consumer
 * (`SLOW_SHARED_LANE_RATE`).
 */
export function sizeRawLanes(totalRate: number, consumerRates: readonly number[], beltCap: number): number[] {
  if (consumerRates.length > 0) {
    const sorted = [...consumerRates].sort((a, b) => b - a);
    const bins: number[][] = [];
    for (const rate of sorted) {
      const bin = bins.find((entries) => entries.reduce((s, v) => s + v, 0) + rate <= beltCap + epsilon);
      if (bin) bin.push(rate);
      else bins.push([rate]);
    }
    // A slow lane that feeds several consumers gives each consumer a lane of its own (`SLOW_SHARED_LANE_RATE`).
    const sizes = bins.flatMap((entries) => {
      const rate = entries.reduce((s, v) => s + v, 0);
      return entries.length > 1 && rate < SLOW_SHARED_LANE_RATE ? entries : [rate];
    });
    const binTotal = sizes.reduce((s, v) => s + v, 0);
    if (Math.abs(binTotal - totalRate) <= 1e-4) return sizes;
  }
  const lanes: number[] = [];
  let rem = totalRate;
  while (rem > epsilon) {
    const take = Math.min(beltCap, rem);
    lanes.push(take);
    rem -= take;
  }
  return lanes;
}

export interface LaneAllocation {
  busLanes: BusLane[];
  /** Consumers fed by several bus lanes (corridor staircase merge inputs). */
  mergeInputsByConsumer: Map<ConsumerPortRef, Array<{ lane: BusLane; rate: number }>>;
}

/**
 * An independent copy of a lane allocation, as a fresh `allocateBusLanes` call returns it. Lanes are still in
 * their allocation state (no track, band or column yet); later steps mutate lanes and sort their taps, so each planned
 * layout needs its own lanes and tap lists.
 */
export function cloneLaneAllocation({ busLanes, mergeInputsByConsumer }: LaneAllocation): LaneAllocation {
  const lanes = new Map<BusLane, BusLane>();
  for (const lane of busLanes) {
    lanes.set(lane, { ...lane, taps: lane.taps.map((tap) => ({ ...tap })), dives: [...lane.dives], specialXs: new Set(lane.specialXs) });
  }
  const merges = new Map<ConsumerPortRef, Array<{ lane: BusLane; rate: number }>>();
  for (const [consumer, inputs] of mergeInputsByConsumer) {
    merges.set(consumer, inputs.map(({ lane, rate }) => ({ lane: lanes.get(lane)!, rate })));
  }
  return { busLanes: [...lanes.values()], mergeInputsByConsumer: merges };
}

function newLane(id: number, itemId: string, rate: number, source: { rawPortId: string } | { producer: ProducerPortRef }): BusLane {
  const producer = 'producer' in source ? source.producer : undefined;
  const startX = producer?.worldPortX ?? 0;
  return {
    id,
    itemId,
    sourceKind: producer ? 'superblock' : 'raw',
    ...(producer && { producer }),
    initialRate: rate,
    remainingRate: rate,
    idealStartX: startX,
    taps: [],
    finalOutRate: 0,
    surplusOutRate: 0,
    ...('rawPortId' in source && { rawPortId: source.rawPortId }),
    trackIndex: -1,
    bandIndex: -1,
    laneInBand: -1,
    busY: -1,
    xStart: startX,
    xEnd: startX,
    dives: [],
    specialXs: new Set()
  };
}

/** Raw items first (by descending rate), then intermediates ordered by their westmost producer port. */
function orderBusItems(index: SuperblockPortIndex, rates: BoundaryRates): string[] {
  const { rawItem } = rates;
  return [...new Set([
    ...rawItem.keys(),
    ...index.producersByItem.keys(),
    ...index.consumersByItem.keys(),
    ...rates.finalItem.keys(),
    ...rates.surplusItem.keys()
  ])].sort((a, b) => {
    const aRaw = rawItem.has(a) ? 0 : 1;
    const bRaw = rawItem.has(b) ? 0 : 1;
    if (aRaw !== bRaw) return aRaw - bRaw;
    if (aRaw === 0) {
      const diff = (rawItem.get(b) ?? 0) - (rawItem.get(a) ?? 0);
      if (Math.abs(diff) > epsilon) return diff;
    }
    const aMinX = Math.min(...(index.producersByItem.get(a)?.map((p) => p.worldPortX) ?? [0]));
    const bMinX = Math.min(...(index.producersByItem.get(b)?.map((p) => p.worldPortX) ?? [0]));
    return aMinX - bMinX || a.localeCompare(b);
  });
}

/**
 * Consumer → bus lane matching of one item.
 * - `'best-fit'`: offline Best-Fit Decreasing 1-to-1 matching (largest consumers first), the original behaviour.
 * - `'locality'`: the boundary demand first reserves the lanes of the eastmost producers up to the east edge, then
 *   consumers east -> west join a lane that already reaches further east (zero extra bus length).
 * Consumers no single lane can feed become corridor merges that must keep the Factorio 2.0 splitter-physics
 * invariant (starvation-free with input priority on the drained lanes): `k - 1` inputs are lanes drained to zero whose
 * last tap is this consumer (`isLast`: no later tap, no boundary tail) and at most one shared donor lane tops up the
 * rest. When the matching above leaves a merge that breaks it (residues on several lanes that continue east), the item
 * is re-allocated strictly west -> east, which keeps the invariant by construction.
 */
export type LaneMatching = 'best-fit' | 'locality';

/** Swap partner choice of the merge repair: eastmost partner first, or least lane extension. */
type RepairPreference = 'east' | 'short';

/**
 * Merge-invariant repair of the packed matching: `'auto'` keeps the cheapest (least bus length + merge inputs) of
 * swap repairs (eastmost / least extension partner), plain east re-packing and strict west -> east matching per item;
 * `'east'` and `'none'` force the eastmost swap repair or plain east re-packing (the planner tries them on its best
 * candidates, since the per-item cost only approximates the footprint).
 */
export type MergeRepair = 'auto' | 'east' | 'none';

const tail = (lane: BusLane) => lane.finalOutRate + lane.surplusOutRate > epsilon;
const byRemaining = (lanes: BusLane[]) => lanes.sort((a, b) => a.remainingRate - b.remainingRate || a.id - b.id);

interface ItemDemand {
  lanes: BusLane[];
  consumers: ConsumerPortRef[];
  finalRate: number;
  surplusRate: number;
}

type ItemMerges = Map<ConsumerPortRef, Array<{ lane: BusLane; rate: number }>>;

/** Assigns the boundary demand to `lanes` in order; returns what is left unassigned. */
function reserveBoundary(lanes: readonly BusLane[], finalRem: number, surplusRem: number): { finalRem: number; surplusRem: number; opened: BusLane[] } {
  const opened: BusLane[] = [];
  for (const lane of lanes) {
    if (finalRem + surplusRem <= epsilon) break;
    const takeFinal = Math.min(lane.remainingRate, finalRem);
    const takeSurplus = Math.min(lane.remainingRate - takeFinal, surplusRem);
    if (takeFinal + takeSurplus <= epsilon) continue;
    lane.finalOutRate += takeFinal;
    lane.surplusOutRate += takeSurplus;
    lane.remainingRate = Math.max(0, lane.remainingRate - takeFinal - takeSurplus);
    finalRem = Math.max(0, finalRem - takeFinal);
    surplusRem = Math.max(0, surplusRem - takeSurplus);
    opened.push(lane);
  }
  return { finalRem, surplusRem, opened };
}

/** Boundary demand after every consumer, preferring clean lanes without merged consumers. */
function reserveBoundaryLast(lanes: readonly BusLane[], finalRem: number, surplusRem: number): void {
  if (finalRem + surplusRem <= epsilon) return;
  reserveBoundary([...lanes].sort((a, b) =>
    Number(a.taps.some((t) => t.isMergedConsumer)) - Number(b.taps.some((t) => t.isMergedConsumer)) || a.id - b.id), finalRem, surplusRem);
}

function tapOne(lane: BusLane, cons: ConsumerPortRef, need: number): void {
  lane.taps.push({ consumer: cons, rate: need, isMergedConsumer: false });
  lane.remainingRate = Math.max(0, lane.remainingRate - need);
}

/** Records a merge (or a single tap when one lane sufficed). */
function commitMerge(merges: ItemMerges, cons: ConsumerPortRef, inputs: Array<{ lane: BusLane; rate: number }>): void {
  const merged = inputs.length >= 2;
  for (const { lane, rate } of inputs) lane.taps.push({ consumer: cons, rate, isMergedConsumer: merged });
  if (merged) merges.set(cons, inputs);
}

/** Matching (BFD or east -> west locality), merges topped up from the largest consumable lanes. */
/** Returns true when the packed matching fed every consumer from a single lane (nothing to repair). */
function allocatePacked(demand: ItemDemand, matching: LaneMatching, merges: ItemMerges, prefer: RepairPreference | 'none'): boolean {
  const { lanes, consumers } = demand;
  let { finalRate: finalRem, surplusRate: surplusRem } = demand;
  const split: ConsumerPortRef[] = [];
  if (matching === 'locality') {
    const reserved = reserveBoundary([...lanes].sort((a, b) =>
      b.idealStartX - a.idealStartX || b.remainingRate - a.remainingRate || a.id - b.id), finalRem, surplusRem);
    ({ finalRem, surplusRem } = reserved);
    const openFar = new Set(reserved.opened);
    const eastFirst = [...consumers].sort(
      (a, b) => b.worldPortX - a.worldPortX || b.port.ratePerSecond - a.port.ratePerSecond || a.port.id.localeCompare(b.port.id)
    );
    const pick = (fitting: BusLane[]) => fitting.sort((a, b) =>
      a.remainingRate - b.remainingRate || b.idealStartX - a.idealStartX || a.id - b.id)[0];
    for (const cons of eastFirst) {
      const need = cons.port.ratePerSecond;
      const fitting = lanes.filter((lane) => lane.idealStartX <= cons.worldPortX && lane.remainingRate + epsilon >= need);
      const lane = pick(fitting.filter((l) => openFar.has(l) || l.taps.length > 0)) ?? pick(fitting);
      if (lane) tapOne(lane, cons, need);
      else split.push(cons);
    }
  } else {
    const bfdOrder = [...consumers].sort(
      (a, b) => b.port.ratePerSecond - a.port.ratePerSecond || a.worldPortX - b.worldPortX || a.port.id.localeCompare(b.port.id)
    );
    for (const cons of bfdOrder) {
      const need = cons.port.ratePerSecond;
      let best: BusLane | undefined;
      for (const lane of lanes) {
        if (lane.idealStartX > cons.worldPortX || lane.remainingRate + epsilon < need) continue;
        if (!best || lane.remainingRate < best.remainingRate - epsilon) best = lane;
      }
      if (best) tapOne(best, cons, need);
      else split.push(cons);
    }
  }
  for (const cons of split.sort(tapOrder)) commitMerge(merges, cons, drainInputs(lanes, cons));
  if (prefer !== 'none') repairMerges(lanes, merges, prefer);
  for (let guard = 0; guard < 2 * consumers.length && !keepsMergeInvariant(merges); guard++) {
    const broken = [...merges].filter(([c, ins]) => !keepsMergeInvariant(new Map([[c, ins]]))).map(([c]) => c).sort(tapOrder)[0]!;
    rematchEast(lanes, merges, broken);
    if (prefer !== 'none') repairMerges(lanes, merges, prefer);
  }
  rematchSuffix(lanes, consumers, matching, merges);
  reserveBoundaryLast(lanes, finalRem, surplusRem);
  return split.length === 0;
}

/**
 * Strict west -> east matching of `consumers` on the current lane state: a consumer takes one fitting lane (locality:
 * lanes reaching the boundary, then lanes already tapped, then best fit; best-fit: least remaining), else drains the
 * largest lanes without a boundary tail to zero until one donor lane covers the rest. Drained lanes never get a later
 * tap, so every merge keeps the invariant as long as no lane has a tap east of the first consumer.
 */
function matchWestToEast(lanes: readonly BusLane[], consumers: readonly ConsumerPortRef[], matching: LaneMatching, merges: ItemMerges): void {
  const bestFit = (candidates: BusLane[]) => byRemaining(candidates)[0];
  const pickSingle = (fitting: BusLane[]) => matching === 'locality'
    ? bestFit(fitting.filter(tail)) ?? bestFit(fitting.filter((lane) => lane.taps.length > 0)) ?? bestFit(fitting)
    : bestFit(fitting);
  for (const cons of [...consumers].sort(tapOrder)) {
    const need = cons.port.ratePerSecond;
    const eligible = lanes.filter((lane) => lane.idealStartX <= cons.worldPortX && lane.remainingRate > epsilon);
    const single = pickSingle(eligible.filter((lane) => lane.remainingRate + epsilon >= need));
    if (single) {
      tapOne(single, cons, need);
      continue;
    }
    const inputs: Array<{ lane: BusLane; rate: number }> = [];
    let residual = need;
    while (residual > epsilon) {
      const open = eligible.filter((lane) => !inputs.some((input) => input.lane === lane) && lane.remainingRate > epsilon);
      const donor = bestFit(open.filter((lane) => lane.remainingRate + epsilon >= residual));
      const drained = [...open].filter((lane) => !isClaimedOutside(lane))
        .sort((a, b) => b.remainingRate - a.remainingRate || a.id - b.id)[0]
        ?? [...open].sort((a, b) => b.remainingRate - a.remainingRate || a.id - b.id)[0];
      const lane = donor ?? drained;
      if (!lane) break;
      const rate = Math.min(residual, lane.remainingRate);
      inputs.push({ lane, rate });
      lane.remainingRate = donor ? Math.max(0, lane.remainingRate - rate) : 0;
      residual = Math.max(0, residual - rate);
    }
    commitMerge(merges, cons, inputs);
  }
}

/** Whole-item strict west -> east matching (boundary demand as in {@link allocatePacked}). */
function allocateWestToEast(demand: ItemDemand, matching: LaneMatching, merges: ItemMerges): void {
  const { lanes, consumers } = demand;
  let { finalRate: finalRem, surplusRate: surplusRem } = demand;
  if (matching === 'locality') {
    ({ finalRem, surplusRem } = reserveBoundary([...lanes].sort((a, b) =>
      b.idealStartX - a.idealStartX || b.remainingRate - a.remainingRate || a.id - b.id), finalRem, surplusRem));
  }
  matchWestToEast(lanes, consumers, matching, merges);
  reserveBoundaryLast(lanes, finalRem, surplusRem);
}

/**
 * Repair of a merge whose inputs include several lanes that continue east: the lanes that already end at the merged
 * consumer stay its drained inputs, one donor lane tops it up, and only the consumers east of it that rode the
 * through lanes are re-packed (Best-Fit Decreasing, then drain merges). Lanes ending at the merge keep their length.
 */
function rematchEast(lanes: readonly BusLane[], merges: ItemMerges, cons: ConsumerPortRef): void {
  const inputs = merges.get(cons)!;
  const through = new Set(inputs.map(({ lane }) => lane)
    .filter((lane) => isClaimedOutside(lane) || lane.taps.some((tap) => tapOrder(tap.consumer, cons) > 0)));
  for (const { lane } of inputs) removeTap(lane, cons);
  merges.delete(cons);
  const moved: ConsumerPortRef[] = [];
  for (const lane of through) {
    for (const tap of lane.taps.filter((t) => tapOrder(t.consumer, cons) > 0)) {
      const other = tap.consumer;
      const otherInputs = merges.get(other);
      if (otherInputs) {
        for (const { lane: input } of otherInputs) removeTap(input, other);
        merges.delete(other);
      } else {
        removeTap(lane, other);
      }
      moved.push(other);
    }
  }
  // The merged consumer: lanes that end here first (largest first), then one best-fit donor.
  const next: Array<{ lane: BusLane; rate: number }> = [];
  let residual = cons.port.ratePerSecond;
  const ending = inputs.map(({ lane }) => lane).filter((lane) => !through.has(lane))
    .sort((a, b) => b.remainingRate - a.remainingRate || a.id - b.id);
  while (residual > epsilon) {
    const open = lanes.filter((lane) => lane.idealStartX <= cons.worldPortX && lane.remainingRate > epsilon
      && !next.some((input) => input.lane === lane));
    const donor = byRemaining(open.filter((lane) => lane.remainingRate + epsilon >= residual))[0];
    const end = ending.find((lane) => !next.some((input) => input.lane === lane) && lane.remainingRate > epsilon
      && lane.remainingRate <= residual + epsilon);
    const lane = end ?? donor ?? open.filter((l) => !isClaimedOutside(l) && l.taps.every((tap) => tapOrder(tap.consumer, cons) < 0))
      .sort((a, b) => b.remainingRate - a.remainingRate || a.id - b.id)[0] ?? open[0];
    if (!lane) break;
    const rate = Math.min(residual, lane.remainingRate);
    next.push({ lane, rate });
    lane.remainingRate = Math.max(0, lane.remainingRate - rate);
    residual = Math.max(0, residual - rate);
  }
  commitMerge(merges, cons, next);
  // Re-pack the moved eastern consumers.
  const split: ConsumerPortRef[] = [];
  for (const other of [...new Set(moved)].sort((a, b) =>
    b.port.ratePerSecond - a.port.ratePerSecond || a.worldPortX - b.worldPortX || a.port.id.localeCompare(b.port.id))) {
    const need = other.port.ratePerSecond;
    const best = byRemaining(lanes.filter((lane) => lane.idealStartX <= other.worldPortX && lane.remainingRate + epsilon >= need))[0];
    if (best) tapOne(best, other, need);
    else split.push(other);
  }
  for (const other of split.sort(tapOrder)) commitMerge(merges, other, drainInputs(lanes, other));
}

/**
 * Last-resort repair: keeps the packed taps west of the westmost merge that still breaks the invariant and re-matches
 * that consumer and everything east of it strictly west -> east.
 */
function rematchSuffix(lanes: readonly BusLane[], consumers: readonly ConsumerPortRef[], matching: LaneMatching, merges: ItemMerges): void {
  const broken = [...merges].filter(([c, ins]) => !keepsMergeInvariant(new Map([[c, ins]]))).map(([c]) => c).sort(tapOrder)[0];
  if (!broken) return;
  const suffix = consumers.filter((cons) => tapOrder(cons, broken) >= 0);
  const moved = new Set(suffix);
  for (const lane of lanes) {
    for (const tap of lane.taps.filter((t) => moved.has(t.consumer))) removeTap(lane, tap.consumer);
  }
  for (const cons of suffix) merges.delete(cons);
  matchWestToEast(lanes, suffix, matching, merges);
}


/**
 * Inputs of a merged consumer: the largest lanes that can end here (every tap west of it, no boundary tail) are
 * drained to zero until one donor lane covers the rest.
 */
function drainInputs(lanes: readonly BusLane[], cons: ConsumerPortRef): Array<{ lane: BusLane; rate: number }> {
  const inputs: Array<{ lane: BusLane; rate: number }> = [];
  let residual = cons.port.ratePerSecond;
  while (residual > epsilon) {
    const open = lanes.filter((lane) => lane.idealStartX <= cons.worldPortX && lane.remainingRate > epsilon
      && !inputs.some((input) => input.lane === lane));
    if (!open.length) break;
    const donor = byRemaining(open.filter((lane) => lane.remainingRate + epsilon >= residual))[0];
    const drained = open.filter((lane) => !isClaimedOutside(lane) && lane.remainingRate <= residual + epsilon
      && lane.taps.every((tap) => tapOrder(tap.consumer, cons) < 0))
      .sort((a, b) => b.remainingRate - a.remainingRate || a.id - b.id)[0];
    const lane = donor ?? drained ?? [...open].sort((a, b) => b.remainingRate - a.remainingRate || a.id - b.id)[0]!;
    const rate = Math.min(residual, lane.remainingRate);
    inputs.push({ lane, rate });
    lane.remainingRate = Math.max(0, lane.remainingRate - rate);
    residual = Math.max(0, residual - rate);
  }
  return inputs;
}

/** East end of a lane's run: its last tap (a boundary tail always runs to the east edge). */
function laneEnd(lane: BusLane): number {
  if (tail(lane)) return Number.MAX_SAFE_INTEGER;
  return lane.taps.reduce((end, { consumer }) => Math.max(end, consumer.worldPortX), lane.idealStartX);
}

function removeTap(lane: BusLane, cons: ConsumerPortRef): void {
  const at = lane.taps.findIndex((tap) => tap.consumer === cons);
  lane.remainingRate += lane.taps[at]!.rate;
  lane.taps.splice(at, 1);
}

/**
 * Local repair of merges that break the invariant (residues left on several lanes that continue east), keeping the
 * packed geometry otherwise. For the offending merged consumer, a single-lane consumer `other` whose lane then has room
 * for it gives up its lane, eastmost first, and either (1) moves whole to another lane with room (the merge
 * disappears) or (2) becomes the merged consumer instead (it tends to sit where the lanes end anyway).
 */
function repairMerges(lanes: readonly BusLane[], merges: ItemMerges, prefer: RepairPreference): void {
  for (let guard = 0; guard < 4 * lanes.length + 8; guard++) {
    const broken = [...merges].find(([c, ins]) => !keepsMergeInvariant(new Map([[c, ins]])));
    if (!broken) return;
    const [cons, inputs] = broken;
    for (const { lane } of inputs) removeTap(lane, cons);
    merges.delete(cons);
    const need = cons.port.ratePerSecond;
    const endsBefore = lanes.map(laneEnd);
    const swaps = lanes.flatMap((lane) => lane.taps
      .filter((tap) => !tap.isMergedConsumer && tap.consumer !== cons && tap.rate + lane.remainingRate + epsilon >= need
        && lane.idealStartX <= cons.worldPortX)
      .map((tap) => ({ lane, other: tap.consumer })))
      .sort((a, b) => b.other.worldPortX - a.other.worldPortX || a.other.port.id.localeCompare(b.other.port.id) || a.lane.id - b.lane.id);
    let moveTarget: BusLane | undefined;
    const undoSwap = (lane: BusLane, other: ConsumerPortRef, mode: 'move' | 'merge') => {
      if (mode === 'move') {
        removeTap(moveTarget!, other);
      } else {
        for (const l of lanes) if (l.taps.some((t) => t.consumer === other)) removeTap(l, other);
        merges.delete(other);
      }
      removeTap(lane, cons);
      tapOne(lane, other, other.port.ratePerSecond);
    };
    const trySwap = (lane: BusLane, other: ConsumerPortRef, mode: 'move' | 'merge'): boolean => {
      removeTap(lane, other);
      tapOne(lane, cons, need);
      const otherNeed = other.port.ratePerSecond;
      if (mode === 'move') {
        const target = byRemaining(lanes.filter((m) => m !== lane && m.idealStartX <= other.worldPortX
          && m.remainingRate + epsilon >= otherNeed))[0];
        if (target) {
          tapOne(target, other, otherNeed);
          moveTarget = target;
          if (keepsMergeInvariant(merges)) return true;
          removeTap(target, other);
        }
      } else {
        const otherInputs = drainInputs(lanes, other);
        commitMerge(merges, other, otherInputs);
        const covered = otherInputs.reduce((sum, { rate }) => sum + rate, 0) + epsilon >= otherNeed;
        if (covered && keepsMergeInvariant(merges)) return true;
        merges.delete(other);
        for (const { lane: input } of otherInputs) removeTap(input, other);
      }
      removeTap(lane, cons);
      tapOne(lane, other, otherNeed);
      return false;
    };
    // Cheapest valid trial: least total lane extension east (bus tiles), a plain move before a new merge, then
    // the eastmost partner (stable order of `swaps`).
    let best: { lane: BusLane; other: ConsumerPortRef; mode: 'move' | 'merge'; cost: number } | undefined;
    for (const mode of ['move', 'merge'] as const) {
      for (const { lane, other } of swaps) {
        if (!trySwap(lane, other, mode)) continue;
        const cost = lanes.reduce((sum, l, i) => sum + Math.max(0, laneEnd(l) - endsBefore[i]!), 0);
        undoSwap(lane, other, mode);
        if (!best || (prefer === 'short' && cost < best.cost - epsilon)) best = { lane, other, mode, cost };
      }
    }
    if (best) trySwap(best.lane, best.other, best.mode);
    const repaired = !!best;
    if (!repaired) {
      commitMerge(merges, cons, drainInputs(lanes, cons));
      return;
    }
  }
}

/** True when every merge has at most one input lane that continues past the consumer (later tap or boundary tail, but not the outlet of its own maker). */
function keepsMergeInvariant(merges: ItemMerges): boolean {
  for (const [cons, inputs] of merges) {
    const through = inputs.filter(({ lane }) => isClaimedOutside(lane) || lane.taps.some((tap) => tapOrder(tap.consumer, cons) > 0));
    if (through.length > 1) return false;
  }
  return true;
}

interface LaneSnapshot { taps: BusLane['taps']; remainingRate: number; finalOutRate: number; surplusOutRate: number }

function snapshotLane(lane: BusLane): LaneSnapshot {
  return { taps: [...lane.taps], remainingRate: lane.remainingRate, finalOutRate: lane.finalOutRate, surplusOutRate: lane.surplusOutRate };
}

function restoreLane(lane: BusLane, snapshot: LaneSnapshot): void {
  lane.taps = [...snapshot.taps];
  lane.remainingRate = snapshot.remainingRate;
  lane.finalOutRate = snapshot.finalOutRate;
  lane.surplusOutRate = snapshot.surplusOutRate;
}

/** Bus tiles of every lane up to its last tap (tails run to the east edge anyway) plus a corridor cost per merge input. */
const mergeInputCost = 8;
function allocationCost(lanes: readonly BusLane[], merges: ItemMerges): number {
  let cost = 0;
  for (const lane of lanes) {
    if (tail(lane)) continue;
    cost += lane.taps.reduce((end, { consumer }) => Math.max(end, consumer.worldPortX), lane.idealStartX) - lane.idealStartX;
  }
  for (const inputs of merges.values()) cost += mergeInputCost * inputs.length;
  return cost;
}

/**
 * Raw lanes are sized freely, so a merge of raw lanes folds into one of them when a belt carries the consumer's whole
 * rate there. A merge splitter applies its input priority to each belt lane on its own: through it a
 * consumer takes far more from a lane that runs on to other consumers than its planned top-up, and the consumers at
 * the end of that lane starve (46 copper furnaces without coal in `5 processing-unit/s` on yellow belts, Factorio 2.1.25).
 */
function foldRawMerges(merges: ItemMerges, beltCap: number): void {
  for (const [cons, inputs] of [...merges]) {
    if (inputs.some(({ lane }) => lane.sourceKind !== 'raw')) continue;
    const total = inputs.reduce((sum, { rate }) => sum + rate, 0);
    const target = inputs.filter(({ lane, rate }) => lane.initialRate - rate + total <= beltCap + epsilon)
      .sort((a, b) => b.rate - a.rate || a.lane.id - b.lane.id)[0];
    if (!target) continue;
    for (const { lane, rate } of inputs) {
      const tap = lane.taps.find((entry) => entry.consumer === cons)!;
      if (lane === target.lane) {
        lane.initialRate += total - rate;
        tap.rate = total;
        tap.isMergedConsumer = false;
      } else {
        lane.initialRate -= rate;
        lane.taps.splice(lane.taps.indexOf(tap), 1);
      }
    }
    merges.delete(cons);
  }
}

function resetLane(lane: BusLane, outletRate: number): void {
  lane.taps = [];
  lane.remainingRate = lane.initialRate - outletRate;
  lane.finalOutRate = 0;
  lane.surplusOutRate = outletRate;
}

export function allocateBusLanes(
  index: SuperblockPortIndex,
  rates: BoundaryRates,
  beltCap: number,
  matching: LaneMatching = 'best-fit',
  repair: MergeRepair = 'auto'
): LaneAllocation {
  const busLanes: BusLane[] = [];
  const mergeInputsByConsumer = new Map<ConsumerPortRef, Array<{ lane: BusLane; rate: number }>>();
  let nextLaneId = 0;

  for (const itemId of orderBusItems(index, rates)) {
    const rawTotal = rates.rawItem.get(itemId) ?? 0;
    const producers = [...(index.producersByItem.get(itemId) ?? [])]
      .sort((a, b) => a.worldPortX - b.worldPortX || a.port.id.localeCompare(b.port.id));
    const consumers = [...(index.consumersByItem.get(itemId) ?? [])].sort(tapOrder);

    const lanes: BusLane[] = [];
    if (rawTotal > epsilon) {
      const needs = (isFiller: boolean) => (producers.length === 0 ? consumers : []).filter(({ placement }) =>
        isFiller === (rates.fillers?.size ? placement.superblock.blockIds.some((id) => rates.fillers!.has(id)) : false)).map(({ port }) => port.ratePerSecond);
      const fillers = needs(true);
      const rawSizes = [...sizeRawLanes(rawTotal - fillers.reduce((sum, rate) => sum + rate, 0), needs(false), beltCap), ...fillers];
      for (const [idx, rate] of rawSizes.entries()) {
        lanes.push(newLane(nextLaneId++, itemId, rate, { rawPortId: `RAW_INPUT:${itemId}:${idx + 1}` }));
      }
    }
    const outlets = outletPorts(producers, rates.outlets?.get(itemId) ?? new Map<string, number>());
    for (const producer of producers) {
      const outlet = outlets.get(producer);
      lanes.push({ ...newLane(nextLaneId++, itemId, producer.port.ratePerSecond, { producer }), ...(outlet && { outletRank: outlet.rank }) });
    }
    const outletRate = ({ producer }: BusLane) => (producer && outlets.get(producer)?.rate) ?? 0;
    busLanes.push(...lanes);
    if (!lanes.length) continue;

    const demand: ItemDemand = {
      lanes, consumers, finalRate: rates.finalItem.get(itemId) ?? 0,
      surplusRate: Math.max(0, (rates.surplusItem.get(itemId) ?? 0) - lanes.reduce((sum, lane) => sum + outletRate(lane), 0))
    };
    // Invariant-keeping allocations; in `'auto'` mode the one with the least bus length (+ merge inputs) wins.
    const strategies: Array<(merges: ItemMerges) => boolean | void> = [
      ...(repair !== 'none' ? [(m: ItemMerges) => allocatePacked(demand, matching, m, 'east')] : []),
      ...(repair === 'auto' ? [(m: ItemMerges) => allocatePacked(demand, matching, m, 'short')] : []),
      ...(repair !== 'east' ? [(m: ItemMerges) => allocatePacked(demand, matching, m, 'none')] : []),
      ...(repair === 'auto' ? [(m: ItemMerges) => allocateWestToEast(demand, matching, m)] : [])
    ];
    let best: { cost: number; snapshot: LaneSnapshot[]; merges: ItemMerges } | undefined;
    for (const strategy of strategies) {
      for (const lane of lanes) resetLane(lane, outletRate(lane));
      const trial: ItemMerges = new Map();
      const unsplit = strategy(trial) === true;
      if (!keepsMergeInvariant(trial)) continue;
      const cost = allocationCost(lanes, trial);
      if (!best || cost < best.cost - epsilon) best = { cost, snapshot: lanes.map(snapshotLane), merges: trial };
      if (unsplit) break;
    }
    let merges: ItemMerges;
    if (best) {
      lanes.forEach((lane, i) => restoreLane(lane, best!.snapshot[i]!));
      merges = best.merges;
    } else {
      for (const lane of lanes) resetLane(lane, outletRate(lane));
      merges = new Map();
      allocateWestToEast(demand, matching, merges);
    }
    if (producers.length === 0) foldRawMerges(merges, beltCap);
    for (const [cons, inputs] of merges) mergeInputsByConsumer.set(cons, inputs);
  }
  return { busLanes, mergeInputsByConsumer };
}
