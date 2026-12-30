import type { EntityPrototype, IGameDataCatalog } from '@fbs/ir';
import { stackInserterPrototype } from './beltStacks.js';

export function beltTransferRate(prototype: EntityPrototype): number {
  return prototype.beltItemsPerSecond ?? 0;
}

/** Effective belt transfer rate capped by an item's stack size relative to a single-item fast inserter. */
export function effectiveBeltTransferRate(prototype: EntityPrototype, catalog: IGameDataCatalog, itemStackSize?: number): number {
  const base = beltTransferRate(prototype);
  if (itemStackSize === undefined || itemStackSize <= 0) return base;
  const fastBelt = beltTransferRate(catalog.getEntity('fast-inserter'));
  return fastBelt > 0 ? Math.min(base, itemStackSize * fastBelt) : base;
}

/** Effective direct (chest/machine-to-machine) transfer rate capped by an item's stack size relative to a fast inserter. */
export function effectiveDirectTransferRate(prototype: EntityPrototype, catalog: IGameDataCatalog, itemStackSize?: number): number {
  const base = prototype.directItemsPerSecond ?? beltTransferRate(prototype);
  if (itemStackSize === undefined || itemStackSize <= 0) return base;
  const fast = catalog.getEntity('fast-inserter');
  const fastDirect = fast.directItemsPerSecond ?? beltTransferRate(fast);
  return fastDirect > 0 ? Math.min(base, itemStackSize * fastDirect) : base;
}

export interface InserterItemLoad {
  readonly rate: number;
  readonly stackSize?: number;
}

function harmonicTransferRate(loads: readonly InserterItemLoad[], rateOf: (stackSize?: number) => number): number {
  let total = 0;
  let time = 0;
  for (const { rate, stackSize } of loads) {
    if (rate <= 0) continue;
    const cap = rateOf(stackSize);
    if (cap <= 0) return 0;
    total += rate;
    time += rate / cap;
  }
  return time > 0 ? total / time : rateOf(undefined);
}

/**
 * Rate-weighted effective belt transfer rate for an arm moving a known mix of items (e.g. a crusher outputting
 * mostly high-stack ore alongside a small catalyst chunk fraction).
 */
export function effectiveMixBeltRate(prototype: EntityPrototype, catalog: IGameDataCatalog,
  loads: readonly InserterItemLoad[]): number {
  return harmonicTransferRate(loads, (stackSize) => effectiveBeltTransferRate(prototype, catalog, stackSize));
}

/** Rate-weighted effective direct transfer rate for an arm moving a known mix of items. */
export function effectiveMixDirectRate(prototype: EntityPrototype, catalog: IGameDataCatalog,
  loads: readonly InserterItemLoad[]): number {
  return harmonicTransferRate(loads, (stackSize) => effectiveDirectTransferRate(prototype, catalog, stackSize));
}

/** Rate-weighted effective busy-lane drop rate for an arm moving a known mix of items. */
export function effectiveMixBusyLaneRate(prototype: EntityPrototype, catalog: IGameDataCatalog,
  loads: readonly InserterItemLoad[]): number {
  return harmonicTransferRate(loads, (stackSize) => busyLaneTransferRate(prototype, catalog, stackSize));
}

/**
 * An arm that drops onto a lane which already carries more than `busyLaneShare` of its capacity waits for a gap on
 * every swing: it completes about `busyLaneSwingRate` swings per second whatever its own speed. Measured in Factorio
 * 2.1.25 with single-item hands and bulk hands of 4:
 * - red belt, fast inserters behind beaconed furnaces: 1.65 items/s each while the lane is at 55 %, 1.10 behind six
 *   furnaces (lane at 66–81 %, the same at any of those densities);
 * - yellow belt, fast inserters of chemical plants: 2.0 items/s while the lane is at 53 %, 1.0 at 80 %;
 * - fast inserters at 0.625/s and long-handed ones at 0.83/s fill a lane to 94–100 %;
 * - bulk inserters keep 3.8 items/s on a red lane at 89 %, 1.65/s at 99 % and 4.6/s on a blue lane at 61 %.
 * The catalog has no items-per-swing yet, so an arm that carries several items is recognised by its chest-to-chest
 * rate: `busyLaneArmShare` of it is the same swing rate for an arm that turns like the fast inserter.
 */
export const busyLaneShare = 0.63;
export const busyLaneSwingRate = 1;
export const busyLaneArmShare = 0.44;

/** Items per second an arm can drop onto a belt lane that is busy upstream of it. */
export function busyLaneTransferRate(prototype: EntityPrototype, catalog?: IGameDataCatalog, itemStackSize?: number): number {
  const hasCap = catalog && itemStackSize !== undefined && itemStackSize > 0;
  const beltCap = hasCap ? effectiveBeltTransferRate(prototype, catalog, itemStackSize) : beltTransferRate(prototype);
  const directCap = hasCap ? effectiveDirectTransferRate(prototype, catalog, itemStackSize) : (prototype.directItemsPerSecond ?? 0);
  return Math.min(beltCap, Math.max(busyLaneSwingRate, busyLaneArmShare * directCap));
}

/**
 * Seconds per item that a stack inserter spends turning; on top of them it waits for the lane to carry each stack of its
 * hand away. Measured in Factorio 2.1.28 (2026-12-22, bulk capacity bonus 3): 45 biochambers with one arm each put
 * 19.2 items/s onto an empty yellow lane that carries 30/s in stacks of 4, where the catalog's rate (a red belt, bonus 11)
 * promised 30; two arms each delivered the planned 29.6/s.
 */
const stackSwingSecPerItem = 1 / 19.2 - 1 / 30;

/** Items per second one stack inserter can put onto a lane that carries `laneRate` stacked items per second. */
export function stackedLaneDropRate(rate: number, laneRate: number): number {
  return Math.min(rate, 1 / (1 / laneRate + stackSwingSecPerItem));
}

/** Allow time for a shared arm to switch which ingredient it takes. */
export const mixedInserterEfficiency = 0.9;

/** Belt rate of the arm that moves mixed items: a full hand holds one kind, so a mixed stream moves item by item. */
export function mixedArmRate(catalog: IGameDataCatalog): number {
  return beltTransferRate(catalog.getEntity('fast-inserter')) * mixedInserterEfficiency;
}

function armCount(capacity: number, rate: number, prototypeId: string): number {
  if (capacity <= 0) throw new Error(`Missing belt transfer rate for ${prototypeId}`);
  return Math.max(1, Math.ceil(rate / capacity - 1e-9));
}

export function inserterCount(prototype: EntityPrototype, rate: number, catalog?: IGameDataCatalog, itemStackSize?: number): number {
  const capacity = catalog ? effectiveBeltTransferRate(prototype, catalog, itemStackSize) : beltTransferRate(prototype);
  return armCount(capacity, rate, prototype.id);
}

export function shortInserters(catalog: IGameDataCatalog, rate: number, slots: number, preferBulk = false, allowStack = false,
  itemStackSize?: number, itemLoads?: readonly InserterItemLoad[]) {
  const beltRateOf = (proto: EntityPrototype) =>
    itemLoads?.length ? effectiveMixBeltRate(proto, catalog, itemLoads) : effectiveBeltTransferRate(proto, catalog, itemStackSize);
  const countOf = (proto: EntityPrototype) => armCount(beltRateOf(proto), rate, proto.id);
  const fast = catalog.getEntity('fast-inserter');
  const fastRate = beltRateOf(fast);
  const fastCount = countOf(fast);
  const bulk = catalog.getEntity('bulk-inserter');
  const bulkRate = beltRateOf(bulk);
  let prototype = bulkRate > fastRate && (fastCount > slots || (preferBulk && fastCount > 1)) ? bulk : fast;
  if (allowStack) {
    const stack = stackInserterPrototype(catalog);
    if (stack && beltRateOf(stack) > beltRateOf(prototype) && countOf(prototype) > slots) {
      prototype = stack;
    }
  }
  return { prototype, count: countOf(prototype) };
}

/**
 * Output arms of one machine in a bank whose machines share one output lane of `laneRate` items/s. Once the lane is
 * busy, a single-item arm near its rate limit cannot find gaps (see `busyLaneShare`): the bank then uses arms that keep
 * their share on a busy lane. With `requireStack`, every dropper is the stack inserter so the output belt actually stacks.
 */
export function laneOutputInserters(catalog: IGameDataCatalog, rate: number, slots: number, laneLoad: number, laneRate: number,
  preferBulk = true, allowStack = false, requireStack = false, itemStackSize?: number, itemLoads?: readonly InserterItemLoad[]) {
  const beltRateOf = (proto: EntityPrototype) =>
    itemLoads?.length ? effectiveMixBeltRate(proto, catalog, itemLoads) : effectiveBeltTransferRate(proto, catalog, itemStackSize);
  const busyRateOf = (proto: EntityPrototype) =>
    itemLoads?.length ? effectiveMixBusyLaneRate(proto, catalog, itemLoads) : busyLaneTransferRate(proto, catalog, itemStackSize);
  if (requireStack) {
    const stack = stackInserterPrototype(catalog);
    const stackRate = stack ? stackedLaneDropRate(beltRateOf(stack), laneRate) : 0;
    if (stack && stackRate > 0) {
      const busy = laneLoad - rate / armCount(stackRate, rate, stack.id) > busyLaneShare * laneRate + 1e-9;
      const cap = busy ? Math.min(stackRate, busyRateOf(stack)) : stackRate;
      return { prototype: stack, count: Math.max(1, Math.ceil(rate / cap - 1e-9)) };
    }
  }
  const arms = shortInserters(catalog, rate, slots, preferBulk, allowStack, itemStackSize, itemLoads);
  // The last arm of the bank sees everything but its own share upstream.
  const busy = laneLoad - rate / arms.count > busyLaneShare * laneRate + 1e-9;
  const armsBusyRate = busyRateOf(arms.prototype);
  if (!busy || rate / arms.count <= armsBusyRate + 1e-9) return arms;
  const bulk = catalog.getEntity('bulk-inserter');
  let chosen = busyRateOf(bulk) > armsBusyRate ? bulk : arms.prototype;
  let chosenCount = Math.max(1, Math.ceil(rate / busyRateOf(chosen) - 1e-9));
  if (allowStack && chosenCount > slots) {
    const stack = stackInserterPrototype(catalog);
    const stackBusyRate = stack ? busyRateOf(stack) : 0;
    if (stack && beltRateOf(stack) > 0 && stackBusyRate > busyRateOf(chosen)) {
      chosen = stack;
      chosenCount = Math.max(1, Math.ceil(rate / stackBusyRate - 1e-9));
    }
  }
  return { prototype: chosen, count: chosenCount };
}

/**
 * An arm: an entity of the layout role `inserter`. Modules under the literal-ID guard (`tests/invariants/no-literal-ids.test.ts`)
 * ask here, because the role's name is also the ID of the base game's slowest arm.
 */
export function isInserter(prototype: EntityPrototype): boolean {
  return prototype.category === 'inserter';
}

export function inserterReach(prototypeId: string): number {
  return prototypeId === 'long-handed-inserter' ? 2 : 1;
}
