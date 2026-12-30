import { CompactRoutingError } from '../compactSearch.js';
import type { PlacedSuperblock } from '../superblocks.js';
import type { FluidSlot } from './busTracks.js';
import type { SuperblockPortIndex } from './laneAllocation.js';
import type { MergeUnitPlan } from './mergeUnits.js';
import { epsilon, isPoleCol, mergeSpan } from './types.js';
import type { BusBand, BusEvent, BusLane, BusSide, FluidDropEvent, FluidPortRef } from './types.js';

/**
 * Column intervals `[min, max]` taken in one bus band. `hits(lo, hi)` (does an interval meet `[lo, hi]`) reads a
 * coverage array of the taken columns instead of scanning every interval; the list stays as the exact fallback for
 * columns the array cannot hold (non-integer, negative or huge).
 */
class BandIntervals {
  private readonly list: Array<{ min: number; max: number }> = [];
  private covered = new Uint8Array(256);
  private exact = true;

  add(min: number, max: number): void {
    this.list.push({ min, max });
    if (!this.exact) return;
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max >= 1 << 24) {
      this.exact = false;
      return;
    }
    if (max >= this.covered.length) {
      const grown = new Uint8Array(Math.max(max + 1, 2 * this.covered.length));
      grown.set(this.covered);
      this.covered = grown;
    }
    this.covered.fill(1, min, max + 1);
  }

  hits(lo: number, hi: number): boolean {
    if (!this.exact || !Number.isInteger(lo) || !Number.isInteger(hi)) return this.list.some((iv) => hi >= iv.min && lo <= iv.max);
    for (let x = Math.max(0, lo), last = Math.min(hi, this.covered.length - 1); x <= last; x++) if (this.covered[x]) return true;
    return false;
  }
}

/** Occupancy shared by the bus event and fluid drop column searches. */
interface ColumnState {
  bandIntervals: BandIntervals[];
  /** Occupied inter-band gap tiles, keyed by `gapKey`. */
  gapOccupied: Set<number | string>;
  usedVertCols: Record<BusSide, Set<number>>;
}

/**
 * Key of a gap tile `(x, localY)`: a small integer (a V8 SMI) for integer tiles with `x` in `[-16384, 16384)` and
 * `localY` in `[-16384, 16384)`, else the former `"x,localY"` string; the two kinds never collide.
 */
const gapKey = (x: number, localY: number): number | string =>
  Number.isInteger(x) && Number.isInteger(localY) && x >= -16384 && x < 16384 && localY >= -16384 && localY < 16384
    ? (localY + 16384) * 32768 + x + 16384
    : `${x},${localY}`;

/** Inter-band gap rows a vertical crossing from band `bandIdx` towards `side` passes through. */
function crossedGapYs(bands: readonly BusBand[], bandIdx: number, side: BusSide): number[] {
  const ys: number[] = [];
  if (side === 'N') {
    for (let b = 0; b <= bandIdx; b++) {
      const gTop = bands[b]!.localY - 2;
      ys.push(gTop, gTop + 1);
    }
  } else {
    for (let b = bandIdx; b < bands.length; b++) {
      const gTop = bands[b]!.localY + bands[b]!.height;
      ys.push(gTop, gTop + 1);
    }
  }
  return ys;
}

function searchColumn(targetX: number, fitsAt: (x: number) => boolean): number {
  for (let delta = 0; delta < 2500; delta++) {
    if (fitsAt(targetX + delta)) return targetX + delta;
    if (delta > 0 && fitsAt(targetX - delta)) return targetX - delta;
  }
  return -1;
}

/**
 * Vertical ordering constraints of the corridor bus jog zone. A bus exit may reuse the corridor column of
 * another item event (its port / merge column) when the two conns stack vertically: the conn touching the
 * bus side of that column must take a jog track closer to the bus than the conn touching the wing side.
 * On the South wing the bus is above the zone (exit conn above port conn); on the North wing it is below
 * (port conn above exit conn). Sharing is refused if it would close a cycle of such constraints.
 */
export class JogOrder {
  /** `upper -> lowers`: event ids whose corridor jog track must lie strictly below `upper`. */
  private readonly lowers = new Map<number, Set<number>>();

  /** Pairs `[upperEventId, lowerEventId]` in insertion order (deterministic). */
  readonly pairs: Array<readonly [number, number]> = [];

  canShare(exitEvent: BusEvent, portOwner: BusEvent | undefined): boolean {
    if (!portOwner || portOwner === exitEvent || portOwner.side !== exitEvent.side) return false;
    const [upper, lower] = this.orient(exitEvent, portOwner);
    return !this.reaches(lower.id, upper.id);
  }

  share(exitEvent: BusEvent, portOwner: BusEvent): void {
    const [upper, lower] = this.orient(exitEvent, portOwner);
    const set = this.lowers.get(upper.id) ?? new Set<number>();
    set.add(lower.id);
    this.lowers.set(upper.id, set);
    this.pairs.push([upper.id, lower.id]);
  }

  private orient(exitEvent: BusEvent, portOwner: BusEvent): [BusEvent, BusEvent] {
    return exitEvent.side === 'S' ? [exitEvent, portOwner] : [portOwner, exitEvent];
  }

  private reaches(from: number, to: number): boolean {
    const seen = new Set<number>([from]);
    const stack = [from];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === to) return true;
      for (const next of this.lowers.get(cur) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    return false;
  }
}

/**
 * Pass 1: assigns conflict-free X columns to every bus event in dependency order. A tap occupies
 * `[x - 1, x + 2]` in its band (splitter + exit column), a feed or final direct turn `[x - 1, x + 1]`.
 */
function placeBusEvents(
  busEvents: readonly BusEvent[],
  bands: readonly BusBand[],
  midXs: MergeUnitPlan['midXs'],
  state: ColumnState,
  shareExitColumns: boolean
): JogOrder {
  const { bandIntervals, gapOccupied, usedVertCols } = state;
  // Item events by their corridor column (`midX`) on each side: an exit may share such a column (see `JogOrder`).
  const eventAtMid: Record<BusSide, Map<number, BusEvent>> = { N: new Map(), S: new Map() };
  if (shareExitColumns) for (const ev of busEvents) eventAtMid[ev.side].set(ev.midX, ev);
  const order = new JogOrder();

  // Dependency order: each step places the first ready event (all `deps` placed) by `idealX`, feeds first, then id. The
  // comparator is total, so a heap of the ready events picks the same event the former filter-and-sort of every pending
  // event did. `waiting` counts the distinct unplaced deps of each event (by id, as `placedEvSet` did).
  const before = (a: BusEvent, b: BusEvent) =>
    a.idealX - b.idealX || (a.kind === 'feed' ? 0 : 1) - (b.kind === 'feed' ? 0 : 1) || a.id - b.id;
  const ready: BusEvent[] = [];
  const pushReady = (ev: BusEvent) => {
    let at = ready.push(ev) - 1;
    while (at > 0) {
      const up = (at - 1) >> 1;
      if (before(ready[up]!, ev) <= 0) break;
      ready[at] = ready[up]!;
      at = up;
    }
    ready[at] = ev;
  };
  const popReady = (): BusEvent => {
    const top = ready[0]!;
    const last = ready.pop()!;
    if (ready.length) {
      let at = 0;
      for (;;) {
        const left = 2 * at + 1;
        if (left >= ready.length) break;
        const right = left + 1;
        const child = right < ready.length && before(ready[right]!, ready[left]!) < 0 ? right : left;
        if (before(last, ready[child]!) <= 0) break;
        ready[at] = ready[child]!;
        at = child;
      }
      ready[at] = last;
    }
    return top;
  };
  const waiting = new Map<BusEvent, number>();
  const dependents = new Map<number, BusEvent[]>();
  for (const ev of busEvents) {
    const depIds = new Set(ev.deps.map(({ id }) => id));
    waiting.set(ev, depIds.size);
    for (const id of depIds) {
      const list = dependents.get(id);
      if (list) list.push(ev);
      else dependents.set(id, [ev]);
    }
    if (!depIds.size) pushReady(ev);
  }
  const placedIds = new Set<number>();

  for (let remaining = busEvents.length; remaining > 0; remaining--) {
    if (!ready.length) throw new Error('Cyclic bus event dependency');
    const ev = popReady();

    const b1 = ev.lane.bandIndex;
    const k1 = ev.lane.laneInBand;
    const isDirect = ev.kind === 'feed' || ev.isLast;
    const dxMin = -1;
    const dxMax = isDirect ? 1 : 2;
    const dxExit = isDirect ? 0 : 1;
    const gapTiles: Array<{ dx: number; localY: number }> = [];
    if (ev.kind === 'tap' && !ev.isLast) {
      if (ev.side === 'N' && k1 === 0) {
        const gy = bands[b1]!.localY - 1;
        gapTiles.push({ dx: 0, localY: gy }, { dx: 1, localY: gy });
      } else if (ev.side === 'S' && k1 === bands[b1]!.height - 1) {
        const gy = bands[b1]!.localY + bands[b1]!.height;
        gapTiles.push({ dx: 0, localY: gy }, { dx: 1, localY: gy });
      }
    }

    let minX = 3 - dxMin;
    for (const dep of ev.deps) {
      const extra = dep.lane === ev.lane ? 2 : 3;
      minX = Math.max(minX, dep.xMax + extra - dxMin);
    }

    const usedVert = usedVertCols[ev.side];
    const sideMids = midXs[ev.side];
    const vGapYs = crossedGapYs(bands, b1, ev.side);

    const fitsAt = (x: number): boolean => {
      if (x < minX) return false;
      const xMin = x + dxMin;
      const xMax = x + dxMax;
      if (xMin < 2) return false;
      if (bandIntervals[b1]!.hits(xMin - 1, xMax + 1)) return false;
      for (const gt of gapTiles) {
        const gx = x + gt.dx;
        if (isPoleCol(gx) || gapOccupied.has(gapKey(gx, gt.localY))) return false;
      }
      const xExit = x + dxExit;
      if (isPoleCol(xExit) || usedVert.has(xExit)) return false;
      if (xExit !== ev.midX && sideMids.has(xExit) && !order.canShare(ev, eventAtMid[ev.side].get(xExit))) return false;
      for (const gy of vGapYs) {
        if (gapOccupied.has(gapKey(xExit, gy))) return false;
      }
      return true;
    };

    const chosenX = searchColumn(Math.max(minX, ev.idealX), fitsAt);
    if (chosenX < 0) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Cannot allocate bus column for ${ev.itemId}`);
    const portOwner = chosenX + dxExit !== ev.midX ? eventAtMid[ev.side].get(chosenX + dxExit) : undefined;
    if (portOwner) order.share(ev, portOwner);

    ev.placedX = chosenX;
    ev.xMin = chosenX + dxMin;
    ev.xMax = chosenX + dxMax;
    ev.xExit = chosenX + dxExit;
    bandIntervals[b1]!.add(ev.xMin, ev.xMax);
    for (const gt of gapTiles) gapOccupied.add(gapKey(chosenX + gt.dx, gt.localY));
    usedVert.add(ev.xExit);
    for (const gy of vGapYs) gapOccupied.add(gapKey(ev.xExit, gy));
    if (!placedIds.has(ev.id)) {
      placedIds.add(ev.id);
      for (const dependent of dependents.get(ev.id) ?? []) {
        const left = waiting.get(dependent)! - 1;
        waiting.set(dependent, left);
        if (!left) pushReady(dependent);
      }
    }
  }
  return order;
}

/** Places one vertical fluid drop per fluid port (X-separation >= 2 between different fluids on the same side). */
function placeFluidDrops(
  fluidIds: readonly string[],
  fluidPortsByResource: ReadonlyMap<string, readonly FluidPortRef[]>,
  fluidSlots: ReadonlyMap<string, FluidSlot>,
  bands: readonly BusBand[],
  midXs: MergeUnitPlan['midXs'],
  state: ColumnState
): FluidDropEvent[] {
  const { bandIntervals, gapOccupied, usedVertCols } = state;
  const fluidDropEvents: FluidDropEvent[] = [];
  const fluidDropCols: Record<BusSide, Map<number, string>> = { N: new Map(), S: new Map() };
  let nextDropId = 0;
  const allFluidDropsRaw: Array<FluidPortRef & { resourceId: string }> = [];
  for (const resourceId of fluidIds) {
    for (const entry of fluidPortsByResource.get(resourceId) ?? []) {
      allFluidDropsRaw.push({ resourceId, ...entry });
    }
  }
  allFluidDropsRaw.sort((a, b) => a.worldPortX - b.worldPortX || a.resourceId.localeCompare(b.resourceId) || a.port.id.localeCompare(b.port.id));

  for (const entry of allFluidDropsRaw) {
    const slotInfo = fluidSlots.get(entry.resourceId)!;
    const usedVert = usedVertCols[entry.side];
    const sideMids = midXs[entry.side];
    const sideFluidCols = fluidDropCols[entry.side];
    const vGapYs = crossedGapYs(bands, slotInfo.bandIndex, entry.side);

    const fitsAt = (x: number): boolean => {
      if (x < 3 || isPoleCol(x) || usedVert.has(x)) return false;
      if (x !== entry.worldPortX && sideMids.has(x)) return false;
      const westFluid = sideFluidCols.get(x - 1);
      const eastFluid = sideFluidCols.get(x + 1);
      if ((westFluid !== undefined && westFluid !== entry.resourceId)
        || (eastFluid !== undefined && eastFluid !== entry.resourceId)) return false;
      if (bandIntervals[slotInfo.bandIndex]!.hits(x - 1, x + 1)) return false;
      for (const gy of vGapYs) {
        if (gapOccupied.has(gapKey(x, gy))) return false;
      }
      return true;
    };

    const chosenX = searchColumn(Math.max(3, entry.worldPortX), fitsAt);
    if (chosenX < 0) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Cannot allocate fluid bus column for ${entry.resourceId}`);

    bandIntervals[slotInfo.bandIndex]!.add(chosenX, chosenX);
    usedVert.add(chosenX);
    sideFluidCols.set(chosenX, entry.resourceId);
    for (const gy of vGapYs) gapOccupied.add(gapKey(chosenX, gy));

    fluidDropEvents.push({
      id: nextDropId++,
      resourceId: entry.resourceId,
      placement: entry.placement,
      port: entry.port,
      side: entry.side,
      portWorldX: entry.worldPortX,
      direction: entry.port.direction,
      bandIndex: slotInfo.bandIndex,
      slotInBand: slotInfo.slotInBand,
      fluidY: slotInfo.localY,
      placedX: chosenX
    });
  }
  return fluidDropEvents;
}

export interface ColumnAssignment {
  fluidDropEvents: FluidDropEvent[];
  factoryWidth: number;
  jogOrder: JogOrder;
}

/**
 * Step 5: assigns exact columns to bus events and fluid drops, fixes the factory width and every lane's
 * `[xStart, xEnd]` (lanes without an external tail end at their last consumer).
 */
export function assignBusColumns(
  busLanes: readonly BusLane[],
  busEvents: readonly BusEvent[],
  eventsByLane: ReadonlyMap<number, readonly BusEvent[]>,
  bands: readonly BusBand[],
  fluidIds: readonly string[],
  fluidSlots: ReadonlyMap<string, FluidSlot>,
  index: SuperblockPortIndex,
  mergeUnits: MergeUnitPlan,
  placedSuperblocks: readonly PlacedSuperblock[],
  shareExitColumns = true
): ColumnAssignment {
  const state: ColumnState = {
    bandIntervals: bands.map(() => new BandIntervals()),
    gapOccupied: new Set(),
    usedVertCols: { N: new Set(), S: new Set() }
  };
  const jogOrder = placeBusEvents(busEvents, bands, mergeUnits.midXs, state, shareExitColumns);
  const fluidDropEvents = placeFluidDrops(fluidIds, index.fluidPortsByResource, fluidSlots, bands, mergeUnits.midXs, state);

  const maxMergeRight = Math.max(
    0,
    ...[...mergeUnits.bySide.N, ...mergeUnits.bySide.S].map((u) => u.mergeX + mergeSpan(u.entry, u.inputCount, !!u.donorWest)[1] + 1)
  );
  const maxBlockRight = Math.max(0, ...placedSuperblocks.map((p) => p.tx + p.width));
  const maxEventRight = Math.max(0, ...busEvents.map((e) => e.xMax), ...fluidDropEvents.map((d) => d.placedX));
  const factoryWidth = Math.max(maxBlockRight + 4, maxEventRight + 6, maxMergeRight + 4, 16);

  for (const lane of busLanes) {
    const evs = eventsByLane.get(lane.id) ?? [];
    const feed = evs.find((e) => e.kind === 'feed');
    lane.xStart = lane.sourceKind === 'raw' ? 0 : feed!.placedX;
    if (lane.finalOutRate + lane.surplusOutRate > epsilon) {
      lane.xEnd = factoryWidth - 1;
    } else {
      const lastEv = evs.reduce<BusEvent | undefined>((best, e) => (!best || e.placedX > best.placedX ? e : best), undefined);
      lane.xEnd = lastEv ? lastEv.placedX : lane.xStart;
    }
  }
  return { fluidDropEvents, factoryWidth, jogOrder };
}
