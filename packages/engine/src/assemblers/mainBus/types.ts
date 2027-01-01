import type { BlockPort } from '@fbs/ir';
import type { PlacedSuperblock } from '../superblocks.js';

/** Shared constants and data model of the Main Bus composer pipeline. */
export const epsilon = 1e-7;
export const maxMegabaseBlocks = 128;
export const maxMegabaseMachineTiles = 150_000;
/** Dedicated bus pole columns: `firstPoleX + k * poleStepX`. */
export const poleStepX = 8;
export const firstPoleX = 4;
/** Factorio 2.0 copper-wire limit per electric pole. */
export const maxPoleConnections = 5;

export const isPoleCol = (x: number): boolean => x >= firstPoleX && (x - firstPoleX) % poleStepX === 0;

export type BusSide = 'N' | 'S';

/**
 * Whether this lane still owes something to the outside after its consumers. The outlet of its maker does not count: it gets
 * what is left, and a consumer that takes more than planned harms no one.
 */
export const isClaimedOutside = ({ finalOutRate, surplusOutRate, outletRank }: BusLane): boolean =>
  finalOutRate + (outletRank === undefined ? surplusOutRate : 0) > epsilon;

/** Tap order of a lane: west -> east, then port id. */
export const tapOrder = (a: ConsumerPortRef, b: ConsumerPortRef): number => a.worldPortX - b.worldPortX || a.port.id.localeCompare(b.port.id);

/**
 * Input slots of a corridor merge: the lanes that end there first, the lane that runs on last, as the lowest-priority input.
 * Lanes that run on only as the outlet of their maker stand between them in their order, and the last of them yields when no
 * other does.
 */
export function mergeSlots<T extends { lane: BusLane; rate: number }>(inputs: readonly T[], consumer: ConsumerPortRef, entry: MergeUnit['entry']): { slots: T[]; donors: number } {
  const ending = inputs.filter(({ lane }) => !isClaimedOutside(lane)
    && lane.taps.every((tap) => tap.consumer === consumer || tapOrder(tap.consumer, consumer) < 0));
  const outlets = ending.filter(({ lane }) => lane.outletRank !== undefined).sort((a, b) => a.lane.outletRank! - b.lane.outletRank!);
  const drained = ending.filter(({ lane }) => lane.outletRank === undefined);
  const donors = inputs.filter((input) => !ending.includes(input));
  // For >=3 drained lanes feeding a balanced entry, put the heaviest drained lane in slot 0 (straight into the final
  // 2-output balancer splitter) so intermediate 1-output staircase splitters never exceed single-lane capacity.
  if (drained.length >= 3 && (entry === 'wide-straight' || entry === 'balancer')) drained.sort((a, b) => b.rate - a.rate);
  return { slots: [...drained, ...outlets, ...donors], donors: donors.length || Math.min(outlets.length, 1) };
}

/** A superblock perimeter port projected onto the bus (producer or consumer). */
export interface SuperblockPortRef {
  placement: PlacedSuperblock;
  port: BlockPort;
  worldPortX: number;
  side: BusSide;
}

export type ProducerPortRef = SuperblockPortRef;
export type ConsumerPortRef = SuperblockPortRef;

export interface LaneTap {
  consumer: ConsumerPortRef;
  rate: number;
  isMergedConsumer: boolean;
}

export interface BusLane {
  id: number;
  itemId: string;
  sourceKind: 'raw' | 'superblock';
  producer?: ProducerPortRef;
  initialRate: number;
  remainingRate: number;
  idealStartX: number;
  /** Assigned consumers on this lane (ordered west -> east before emitting tap events). */
  taps: LaneTap[];
  finalOutRate: number;
  surplusOutRate: number;
  /** The surplus of this lane is the outlet of its own maker (`BoundaryRates.outlets`), and this is its place at a merge. */
  outletRank?: number;
  rawPortId?: string;
  /** Assigned after track packing. */
  trackIndex: number;
  bandIndex: number;
  laneInBand: number;
  busY: number;
  /** Finalized during X-column assignment. */
  xStart: number;
  xEnd: number;
  dives: Array<{ uIn: number; uOut: number }>;
  specialXs: Set<number>;
}

export interface BusEvent {
  id: number;
  kind: 'feed' | 'tap';
  itemId: string;
  lane: BusLane;
  side: BusSide;
  portRef: ProducerPortRef | ConsumerPortRef;
  idealX: number;
  rate: number;
  isLast: boolean;
  isMergedConsumer: boolean;
  /** Corridor merge input column (equals `portRef.worldPortX` for 1-to-1 consumers). */
  midX: number;
  deps: BusEvent[];
  placedX: number;
  xMin: number;
  xMax: number;
  xExit: number;
}

export interface FluidPortRef {
  placement: PlacedSuperblock;
  port: BlockPort;
  side: BusSide;
  worldPortX: number;
}

export interface FluidDropEvent {
  id: number;
  resourceId: string;
  placement: PlacedSuperblock;
  port: BlockPort;
  side: BusSide;
  portWorldX: number;
  direction: 'in' | 'out';
  bandIndex: number;
  slotInBand: 0 | 1;
  fluidY: number;
  placedX: number;
}

export interface BusBand {
  index: number;
  kind: 'belt' | 'fluid';
  localY: number;
  height: number;
}

export interface MergeUnit {
  consumer: ConsumerPortRef;
  side: BusSide;
  inputCount: number;
  /** Leftmost column of the k-column staircase merger `[mergeX .. mergeX + inputCount - 1]`. */
  mergeX: number;
  /** Output column of the merger (always `mergeX`), connecting up/down to `consumer.worldPortX`. */
  portX: number;
  /**
   * Lane-safe entry of the merged belt. Belt items from behind have priority over
   * side-loaded ones (measured in Factorio 2.1.25), so a donor that side-loads behind the drained lanes fills exactly
   * what they leave open, whichever lanes they use and whichever lane the consumer's arms empty first.
   * - `straight`: slots `0 .. k - 2` (the lanes that end here) merge in a staircase that runs straight on into the
   *   output belt, and the donor side-loads onto it at the turn, onto the lane that the consumer's arms empty last. For a
   *   consumer that takes at most one lane: the drained lanes cannot overflow a lane, and the unit keeps the footprint of
   *   a plain staircase (with `donorWest` the donor stands on `mergeX - 1`, otherwise on `mergeX + k - 1`).
   * - `wide-straight`: as `straight` for a consumer that takes more than a lane, but the last splitter of the drained
   *   staircase feeds both lanes of the output belt (as `balancer` does; a lone drained slot gets its own splitter), so
   *   neither lane of the drained lanes overflows; the donor side-loads one row lower, from `mergeX - 2` with
   *   `donorWest`, otherwise from `mergeX + max(k - 1, 2)`.
   * - `balancer`: splitter `0` of a plain staircase feeds both lanes of the output belt (uses column `mergeX - 1`).
   */
  entry?: 'straight' | 'wide-straight' | 'balancer';
  donorWest?: boolean;
}

/** Corridor column of input slot `slot` of a merge unit. */
export function mergeSlotX(unit: MergeUnit, slot: number): number {
  const k = unit.inputCount;
  if (slot < k - 1 || !unit.entry || unit.entry === 'balancer') return unit.mergeX + slot;
  if (unit.entry === 'straight') return unit.donorWest ? unit.mergeX - 1 : unit.mergeX + k - 1;
  return unit.donorWest ? unit.mergeX - 2 : unit.mergeX + Math.max(k - 1, 2);
}

/** Columns `[mergeX + lo .. mergeX + hi]` that a merge unit of `inputCount` slots occupies in its merge strip. */
export function mergeSpan(entry: MergeUnit['entry'], inputCount: number, donorWest: boolean): [number, number] {
  if (entry === 'straight') return donorWest ? [-1, inputCount - 2] : [0, inputCount - 1];
  if (entry === 'wide-straight') return donorWest ? [-2, Math.max(inputCount - 2, 1)] : [-1, Math.max(inputCount - 1, 2)];
  return [entry ? -1 : 0, inputCount - 1];
}

/** Merge strip rows a merge unit needs. */
export function mergeRows(unit: Pick<MergeUnit, 'entry' | 'inputCount'>): number {
  if (unit.entry === 'wide-straight') return Math.max(unit.inputCount, 3) + 1;
  return unit.inputCount + Number(unit.entry === 'balancer');
}

export interface JogConn {
  id: string;
  kind: 'item' | 'fluid';
  resourceId: string;
  topX: number;
  botX: number;
  /** True if item flows downward (North -> South), false if upward (South -> North). */
  flowTopToBot: boolean;
  /** For fluid connections in `busJog`, the vertical pump flow direction if split by a pump bay. */
  fluidDir?: BusSide;
  /**
   * For fluid connections in `busJog`, the number of parallel pumps a pump bay needs on this column:
   * `ceil(port rate / pump fluid capacity)` (1 when absent).
   */
  pumpCount?: number;
  trackIndex: number;
}

/** Item and fluid rates crossing the factory boundary (RAW_INPUT / FINAL_OUTPUT / SURPLUS_OUTPUT). */
export interface BoundaryRates {
  rawItem: Map<string, number>;
  finalItem: Map<string, number>;
  surplusItem: Map<string, number>;
  /** The part of `surplusItem` that has to leave by the lane of its own maker, the first maker first: item, block, rate. */
  outlets?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Blocks that share no raw lane with others (`fillerBlocks`). */
  fillers?: ReadonlySet<string>;
  rawFluid: Map<string, number>;
  finalFluid: Map<string, number>;
  surplusFluid: Map<string, number>;
}
