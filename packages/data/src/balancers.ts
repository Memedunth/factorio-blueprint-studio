import type { BeltTier, BlockPort, CardinalDir, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import found from './generated/balancerDesigns.json';
import generated from './generated/balancers.json';

/** Port of a layout: the tile and the side the belt comes into or leaves it from (0 - N, 1 - E, 2 - S, 3 - W). */
export type BalancerPort = readonly number[];

/** How a design of the repository was found (`tools/foundry/foundry/balancers.py`). */
export interface BalancerProvenance {
  /** Version of the search model. */
  model: string;
  solver: string;
  /** Splitters of the graph that was laid on tiles. */
  splitters: number;
  /** `optimal`: this graph has no smaller box (see `areaBound`); otherwise the bound is as far as the proof goes. */
  status: 'optimal' | 'feasible';
  /** No box with a smaller area, at most two columns wider than the belts, holds this graph under the rules of the search. */
  areaBound: number;
}

/**
 * N → M balancer, 1…9 belts. The flow goes from south to north; corner layouts have inputs or outputs on the side. The
 * layout does not depend on belt colour: an entity is numbers, and the catalog gives the prototypes of the chosen tier
 * (`balancerLayout`).
 */
export interface BalancerDesign {
  id: string;
  inputs: number;
  outputs: number;
  /**
   * Full throughput with any set of occupied inputs and outputs. Otherwise it is guaranteed when all inputs are full and all
   * outputs are open, while a lone input may be slowed by the layout (in `7-2` by half); it always divides evenly.
   */
  throughputUnlimited: boolean;
  /** While all inputs are full they are drawn equally, for every set of open outputs. */
  evenInputs?: boolean;
  /** With all inputs full one of them stands still for some set of open outputs: a loop takes its place. */
  stopsInput?: boolean;
  /** The smallest part of the possible flow that passes, over all sets of full inputs with every output open, rounded down. */
  worstOpen?: number;
  /** The same over all sets of full inputs and open outputs. */
  worstAny?: number;
  /** Only in designs that the search has found. */
  found?: BalancerProvenance;
  /** Also evens out the left and right lanes of each belt. */
  laneBalancer: boolean;
  /** The slowest tier whose underground belts reach all the distances of the layout. */
  minTier: string;
  width: number;
  height: number;
  in: readonly BalancerPort[];
  out: readonly BalancerPort[];
  /**
   * `[kind, tx, ty, direction, …]`. Kind 0 - belt; 1 - underground, then 0 - entrance, 1 - exit; 2 - splitter, then, if
   * needed, input priority, output priority (1 - left, 2 - right) and 1 if the priority output is closed by a filter.
   */
  entities: readonly (readonly number[])[];
}

/** The two oldest designs have no such numbers in their file: both pass everything, and both empty their inputs evenly. */
const withPromises = (oldest: readonly BalancerDesign[], others: readonly BalancerDesign[]): readonly BalancerDesign[] =>
  [...oldest.map((design) => ({ ...design, evenInputs: true, worstOpen: 1, worstAny: 1 })), ...others];

/**
 * The two oldest designs, and after them the ones that the search has found. `tests/invariants/balancer-proofs.test.ts` proves
 * every promise. The mark keeps the designs out of bundles that do not use them.
 */
export const balancers: readonly BalancerDesign[] = /* @__PURE__ */ withPromises(generated, found as BalancerDesign[]);

const dirs: readonly CardinalDir[] = ['N', 'E', 'S', 'W'];
const sides = [undefined, 'left', 'right'] as const;
const tiers: readonly BeltTier[] = ['yellow', 'red', 'blue', 'turbo'];
/** An item that never appears on a belt: a filter for it closes a splitter output. */
const blockingItemId = 'deconstruction-planner';

/** Whether the underground belts of this tier reach all the distances of the layout. */
export function balancerSupportsTier(design: BalancerDesign, tier: BeltTier): boolean {
  return tiers.indexOf(tier) >= tiers.indexOf(design.minTier as BeltTier);
}

/**
 * A balancer layout on belts of the chosen tier with ports for `resourceId`. The port plan has all inputs full: each
 * output gets an equal share, in total no more than the smaller of the two sides.
 */
export function balancerLayout(design: BalancerDesign, tier: BeltTier, catalog: IGameDataCatalog, resourceId: string): SpatialBlueprintIR {
  if (!balancerSupportsTier(design, tier)) throw new Error(`Balancer ${design.id} needs underground belts of tier ${design.minTier}`);
  const prototypes = [catalog.getBeltEntityId(tier), catalog.getUndergroundBeltEntityId(tier), catalog.getSplitterEntityId(tier)];
  const entities = design.entities.map(([kind, tx, ty, dir, first, second, blocked], index): PlacedEntity => {
    const inputPriority = kind === 2 ? sides[first ?? 0] : undefined;
    const outputPriority = kind === 2 ? sides[second ?? 0] : undefined;
    return {
      id: index + 1, prototypeId: prototypes[kind!]!, tx: tx!, ty: ty!, dir: dirs[dir!]!,
      ...(kind === 1 && { undergroundType: first ? 'output' as const : 'input' as const }),
      ...(inputPriority && { splitterInputPriority: inputPriority }),
      ...(outputPriority && { splitterOutputPriority: outputPriority }),
      ...(blocked && { splitterFilterItemId: blockingItemId })
    };
  });
  const capacity = catalog.getBeltThroughput(tier);
  const total = capacity * Math.min(design.inputs, design.outputs);
  const ports = (direction: BlockPort['direction'], list: readonly BalancerPort[]) => list.map(([tx, ty, side], index): BlockPort => ({
    id: `${direction}-${index + 1}`, side: dirs[side!]!, tx: tx!, ty: ty!, direction, resourceId, kind: 'item',
    ratePerSecond: total / list.length, capacity
  }));
  return {
    id: `balancer-${design.id}-${tier}`, label: `Balancer ${design.inputs} to ${design.outputs}, ${tier} belts`, width: design.width, height: design.height,
    entities, inputs: [], outputs: [], ports: [...ports('in', design.in), ...ports('out', design.out)]
  };
}
