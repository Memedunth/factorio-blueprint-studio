import type { BlockPort } from '@fbs/ir';
import { CompactRoutingError } from '../compactSearch.js';
import { placePipeTunnelChain } from '../superblocks.js';
import type { BusGeometry } from './busEmitter.js';
import type { FluidSlot } from './busTracks.js';
import { fluidDropBusSpan, parallelPumpCount } from './corridorPlan.js';
import type { JogZone } from './corridorPlan.js';
import type { BusEntitySink } from './entitySink.js';
import { epsilon, firstPoleX, isPoleCol, poleStepX } from './types.js';
import type { BoundaryRates, BusSide, FluidDropEvent } from './types.js';

export interface FluidBusResult {
  placedPumps: Array<{ tx: number; ty: number; bandIndex: number }>;
  rawFluidPorts: BlockPort[];
  finalFluidPorts: BlockPort[];
}

/** Vertical pipe-to-ground crossing from a fluid slot to the bus edge facing `side`. */
function emitVerticalPipeCrossing(
  sink: BusEntitySink,
  { bands, busTop, busBottom }: BusGeometry,
  xCol: number,
  bandIdx: number,
  slotInBand: 0 | 1,
  side: BusSide
): void {
  const band = bands[bandIdx]!;
  const bTop = busTop + band.localY;
  const bBot = bTop + band.height - 1;
  const spacerY = bTop + 1;

  if (side === 'N') {
    if (bandIdx === 0) {
      sink.pipeToGround(xCol, slotInBand === 1 ? spacerY : bTop - 1, 'S');
      sink.pipeToGround(xCol, busTop, 'N');
      return;
    }
    if (slotInBand === 1) {
      sink.pipeToGround(xCol, spacerY, 'S');
      sink.pipeToGround(xCol, bTop - 1, 'N');
    } else {
      sink.pipe(xCol, bTop - 1);
    }
    sink.pipeToGround(xCol, bTop - 2, 'S');
    for (let b = bandIdx - 1; b >= 1; b--) {
      const topB = busTop + bands[b]!.localY;
      sink.pipeToGround(xCol, topB - 1, 'N');
      sink.pipeToGround(xCol, topB - 2, 'S');
    }
    sink.pipeToGround(xCol, busTop, 'N');
    return;
  }
  const lastBand = bands.length - 1;
  if (bandIdx === lastBand) {
    sink.pipeToGround(xCol, slotInBand === 0 ? spacerY : bBot + 1, 'N');
    sink.pipeToGround(xCol, busBottom - 1, 'S');
    return;
  }
  if (slotInBand === 0) {
    sink.pipeToGround(xCol, spacerY, 'N');
    sink.pipeToGround(xCol, bBot + 1, 'S');
  } else {
    sink.pipe(xCol, bBot + 1);
  }
  sink.pipeToGround(xCol, bBot + 2, 'N');
  for (let b = bandIdx + 1; b < lastBand; b++) {
    const nextBot = busTop + bands[b]!.localY + bands[b]!.height - 1;
    sink.pipeToGround(xCol, nextBot + 1, 'S');
    sink.pipeToGround(xCol, nextBot + 2, 'N');
  }
  sink.pipeToGround(xCol, busBottom - 1, 'S');
}

export interface FluidBusInputs {
  geometry: BusGeometry;
  fluidIds: readonly string[];
  fluidSlots: ReadonlyMap<string, FluidSlot>;
  fluidDropEvents: readonly FluidDropEvent[];
  rates: BoundaryRates;
  factoryWidth: number;
  /**
   * Bus-side jog zone of each transition corridor. Its vertical pump bays decide which part of a corridor fluid
   * connection (bus column only, horizontal jog, or the whole superblock) joins the bus fluid segment.
   */
  busJogs: Record<BusSide, Pick<JogZone, 'conns' | 'pumpBays' | 'trackRows' | 'height'>>;
  safeFluidSpan: number;
  /**
   * Fluid throughput of one pump (`IGameDataCatalog` pump `fluidCapacity`). A horizontal bus cut carrying more gets
   * a parallel bypass pump on the gap row next to the fluid slot (at most 2 pumps per cut: a cut that would need
   * more is not a legal pump slot). Absent: one pump per cut.
   */
  pumpCapacity?: number;
}

/** Most parallel pumps one horizontal bus cut can hold (the main pump plus one bypass on the adjacent gap row). */
export const maxBusCutPumps = 2;

/**
 * Pass 2C: one pipe row per fluid with pipe-to-ground tunnels between anchors, vertical drops to every fluid
 * port, and automatic horizontal pumps that cut any segment (including attached superblocks) wider than
 * `safeFluidSpan`, so every fluid network stays inside Factorio 2.0's `320×320` limit.
 */
export function emitFluidBus(sink: BusEntitySink, inputs: FluidBusInputs): FluidBusResult {
  const { geometry, fluidIds, fluidSlots, fluidDropEvents, rates, factoryWidth, busJogs, safeFluidSpan, pumpCapacity } = inputs;
  // Every fluid drop column crosses the gap rows of the bus (pipe-to-ground ends are emitted fluid by fluid).
  const allDropXs = new Set(fluidDropEvents.map((d) => d.placedX));
  const isFluidAt = (tx: number, ty: number) => sink.isPipework(tx, ty);
  const placedPumps: FluidBusResult['placedPumps'] = [];
  const rawFluidPorts: BlockPort[] = [];
  const finalFluidPorts: BlockPort[] = [];
  const maxBusPoleX = (() => {
    let last = firstPoleX;
    while (last + poleStepX <= factoryWidth - 2) last += poleStepX;
    return last;
  })();

  for (const resourceId of fluidIds) {
    const slotInfo = fluidSlots.get(resourceId)!;
    const y = geometry.busTop + slotInfo.localY;
    const drops = fluidDropEvents.filter((d) => d.resourceId === resourceId);
    const hasRaw = (rates.rawFluid.get(resourceId) ?? 0) > epsilon;
    const finalRate = (rates.finalFluid.get(resourceId) ?? 0) + (rates.surplusFluid.get(resourceId) ?? 0);
    const hasFinal = finalRate > epsilon;

    const anchorXs = new Set<number>(drops.map((d) => d.placedX));
    if (hasRaw) {
      anchorXs.add(0);
      rawFluidPorts.push({
        id: `RAW_INPUT:${resourceId}:1`,
        side: 'W',
        tx: 0,
        ty: y,
        direction: 'in',
        resourceId,
        kind: 'fluid',
        ratePerSecond: rates.rawFluid.get(resourceId)!,
        capacity: Infinity
      });
    }
    if (hasFinal) {
      anchorXs.add(factoryWidth - 1);
      finalFluidPorts.push({
        id: `FINAL_OUTPUT:${resourceId}:1`,
        side: 'E',
        tx: factoryWidth - 1,
        ty: y,
        direction: 'out',
        resourceId,
        kind: 'fluid',
        ratePerSecond: finalRate,
        capacity: Infinity
      });
    }

    const sortedAnchors = [...anchorXs].sort((a, b) => a - b);
    if (!sortedAnchors.length) continue;

    const sourceXs: number[] = [];
    const sinkXs: number[] = [];
    if (hasRaw) sourceXs.push(0);
    if (hasFinal) sinkXs.push(factoryWidth - 1);
    for (const d of drops) {
      if (d.direction === 'out') sourceXs.push(d.placedX);
      else sinkXs.push(d.placedX);
    }
    const minSourceX = sourceXs.length ? Math.min(...sourceXs) : -Infinity;
    const maxSourceX = sourceXs.length ? Math.max(...sourceXs) : -Infinity;
    const minSinkX = sinkXs.length ? Math.min(...sinkXs) : Infinity;
    const maxSinkX = sinkXs.length ? Math.max(...sinkXs) : Infinity;

    // Exact horizontal bounding-box extent contributed by each bus anchor: attached superblocks that no vertical pump
    // bay cuts off, and the horizontal corridor jog whenever the bay sits on the superblock side of that jog.
    const anchorInfos = sortedAnchors.map((ax) => {
      let spanLeft = ax;
      let spanRight = ax + 1;
      for (const d of drops) {
        if (d.placedX !== ax) continue;
        const span = fluidDropBusSpan(d, d.side, busJogs[d.side]);
        spanLeft = Math.min(spanLeft, span.left);
        spanRight = Math.max(spanRight, span.right);
      }
      if (spanRight - spanLeft > safeFluidSpan) {
        // One anchor alone cannot be split by horizontal bus pumps: fail loudly instead of emitting an oversized segment.
        throw new CompactRoutingError(
          'COMPACT_ROUTING_UNREACHABLE',
          `Fluid ${resourceId} at bus column ${ax} spans ${spanRight - spanLeft} tiles (> ${safeFluidSpan}) without a vertical pump bay`
        );
      }
      return { x: ax, spanLeft, spanRight };
    });

    // Signed boundary flows along the fluid row: sources `+rate`, sinks `-rate`.
    const flows: Array<{ x: number; rate: number }> = [];
    if (hasRaw) flows.push({ x: 0, rate: rates.rawFluid.get(resourceId)! });
    if (hasFinal) flows.push({ x: factoryWidth - 1, rate: -finalRate });
    for (const d of drops) flows.push({ x: d.placedX, rate: d.direction === 'out' ? d.port.ratePerSecond : -d.port.ratePerSecond });
    /** Fluid/s a pump at `cand..cand+1` facing `dir` carries: the net demand on its downstream side. */
    const cutFlow = (cand: number, dir: 'E' | 'W'): number =>
      -flows.reduce((sum, f) => sum + ((dir === 'E' ? f.x > cand + 1 : f.x < cand) ? f.rate : 0), 0);
    // A bypass pump sits on the gap row on the far side of the slot from the band spacer.
    const bypassY = slotInfo.slotInBand === 0 ? y - 1 : y + 1;
    const farY = slotInfo.slotInBand === 0 ? y - 2 : y + 2;
    /**
     * Bypass row `cand - 1 .. cand + 2` (pipe, 2-tile pump, pipe) is free, clear of pole columns (so a riser pole
     * of the bus backbone powers it, `firstPoleX + k * poleStepX + 2 <= cand <= ... + 5`) and of every fluid drop
     * column, and no other fluid entity touches its pipes.
     */
    const bypassFits = (cand: number): boolean => {
      for (let c = cand - 1; c <= cand + 2; c++) {
        if (isPoleCol(c) || allDropXs.has(c) || sink.at(c, bypassY)) return false;
      }
      return !isFluidAt(cand - 2, bypassY) && !isFluidAt(cand + 3, bypassY)
        && !isFluidAt(cand - 1, farY) && !isFluidAt(cand + 2, farY);
    };

    const legalPumpDirAt = (cand: number): 'E' | 'W' | undefined => {
      const canE = cand > maxSourceX || cand + 1 < minSinkX;
      const canW = cand + 1 < minSourceX || cand > maxSinkX;
      if (canE) return 'E';
      if (canW) return 'W';
      return undefined;
    };

    type PumpPlacement = { x: number; dir: 'E' | 'W'; count: number };
    const pumpPlacements: PumpPlacement[] = [];
    const findLegalPumpSlot = (lo: number, hi: number, idealX: number): PumpPlacement | undefined => {
      const validAt = (cand: number): PumpPlacement | undefined => {
        if (cand <= lo || cand + 1 >= hi) return undefined;
        if (cand > maxBusPoleX + 3) return undefined;
        if (anchorXs.has(cand) || anchorXs.has(cand + 1)) return undefined;
        if (pumpPlacements.some((p) => cand <= p.x + 2 && p.x <= cand + 2)) return undefined;
        const dir = legalPumpDirAt(cand);
        if (!dir) return undefined;
        const count = parallelPumpCount(cutFlow(cand, dir), pumpCapacity);
        if (count > maxBusCutPumps || (count > 1 && !bypassFits(cand))) return undefined;
        // Bypasses are emitted only after planning, so `bypassFits` cannot see planned ones: two bypass rows
        // `x - 1 .. x + 2` must not share a tile (`|cand - p.x| >= 4`). A single-pump cut puts nothing on the
        // bypass row, and the main-row clearance above already keeps its pump off a neighbouring bypass pipe.
        if (count > 1 && pumpPlacements.some((p) => p.count > 1 && cand <= p.x + 3 && p.x <= cand + 3)) return undefined;
        return { x: cand, dir, count };
      };
      const clampedIdeal = Math.max(lo + 1, Math.min(hi - 2, idealX));
      const maxDelta = Math.max(clampedIdeal - lo, hi - clampedIdeal);
      // Prefer slots cleanly separated from anchors and near a bus pole column.
      for (let delta = 0; delta <= Math.min(maxDelta, 48); delta++) {
        for (const cand of delta === 0 ? [clampedIdeal] : [clampedIdeal - delta, clampedIdeal + delta]) {
          if (anchorXs.has(cand - 1) || anchorXs.has(cand + 2)) continue;
          const slot = validAt(cand);
          if (!slot) continue;
          const nearestPole = firstPoleX + Math.round((cand - firstPoleX) / poleStepX) * poleStepX;
          if (Math.abs(cand - nearestPole) <= 2) return slot;
        }
      }
      for (let delta = 0; delta <= maxDelta; delta++) {
        for (const cand of delta === 0 ? [clampedIdeal] : [clampedIdeal - delta, clampedIdeal + delta]) {
          const slot = validAt(cand);
          if (slot) return slot;
        }
      }
      return undefined;
    };

    // General horizontal span protection: split ANY continuous segment whose width (including attached blocks) > safeFluidSpan.
    let segStartIdx = 0;
    let curLeft = anchorInfos[0]!.spanLeft;
    let curRight = anchorInfos[0]!.spanRight;
    let prevAnchorX = anchorInfos[0]!.x;

    for (let i = 1; i < anchorInfos.length; i++) {
      const info = anchorInfos[i]!;
      let guard = 0;
      while (Math.max(curRight, info.spanRight) - Math.min(curLeft, info.spanLeft) > safeFluidSpan && guard++ < 64) {
        const maxPumpHi = Math.min(info.x, curLeft + safeFluidSpan - 1);
        const ideal = Math.min(maxPumpHi - 2, curLeft + safeFluidSpan - 4);
        // Empty interval `[prevAnchorX, maxPumpHi]` (a 2-tile pump needs one free tile on each side): only backtracking can help.
        const direct = maxPumpHi - prevAnchorX >= 3 ? findLegalPumpSlot(prevAnchorX, maxPumpHi, ideal) : undefined;
        if (direct) {
          pumpPlacements.push(direct);
          curLeft = direct.x + 1;
          curRight = direct.x + 2;
          prevAnchorX = direct.x + 2;
          segStartIdx = i;
          continue;
        }
        // Backtrack to the rightmost earlier interval in the current segment with a legal horizontal pump slot.
        let backtracked = false;
        for (let k = i - 1; k >= segStartIdx; k--) {
          const loX = anchorInfos[k]!.x;
          const hiX = Math.min(anchorInfos[k + 1]!.x, curLeft + safeFluidSpan - 1);
          const slot = findLegalPumpSlot(loX, hiX, Math.floor((loX + hiX) / 2));
          if (!slot) continue;
          pumpPlacements.push(slot);
          curLeft = slot.x + 1;
          curRight = slot.x + 2;
          for (let m = k + 1; m < i; m++) {
            curLeft = Math.min(curLeft, anchorInfos[m]!.spanLeft);
            curRight = Math.max(curRight, anchorInfos[m]!.spanRight);
          }
          segStartIdx = k + 1;
          backtracked = true;
          break;
        }
        if (!backtracked) break;
      }
      if (Math.max(curRight, info.spanRight) - Math.min(curLeft, info.spanLeft) > safeFluidSpan) {
        throw new CompactRoutingError(
          'COMPACT_ROUTING_UNREACHABLE',
          `No legal bus pump slot keeps fluid ${resourceId} within ${safeFluidSpan} tiles before column ${info.x}`
        );
      }
      curLeft = Math.min(curLeft, info.spanLeft);
      curRight = Math.max(curRight, info.spanRight);
      prevAnchorX = info.x;
    }

    const pumpXs = new Set<number>();
    for (const p of pumpPlacements) {
      sink.pump(p.x, y, p.dir);
      pumpXs.add(p.x);
      pumpXs.add(p.x + 1);
      placedPumps.push({ tx: p.x, ty: y, bandIndex: slotInfo.bandIndex });
      anchorXs.add(p.x - 1);
      anchorXs.add(p.x + 2);
      if (p.count > 1) {
        // Parallel bypass: pipe, pump, pipe on the gap row, joined to the slot anchors on both sides of the main pump.
        sink.pipe(p.x - 1, bypassY);
        sink.pump(p.x, bypassY, p.dir);
        sink.pipe(p.x + 2, bypassY);
        placedPumps.push({ tx: p.x, ty: bypassY, bandIndex: slotInfo.bandIndex });
      }
    }

    const allPipeAnchors = [...anchorXs].filter((ax) => !pumpXs.has(ax)).sort((a, b) => a - b);
    for (const ax of allPipeAnchors) sink.pipe(ax, y);

    for (let i = 0; i < allPipeAnchors.length - 1; i++) {
      const a = allPipeAnchors[i]!;
      const b = allPipeAnchors[i + 1]!;
      if (pumpXs.has(a + 1)) continue;
      const gap = b - a - 1;
      if (gap <= 0) continue;
      if (gap >= 3) {
        placePipeTunnelChain(sink.put, a + 1, y, b - 1, y, sink.pipeRange, sink.pipeToGroundId);
      } else {
        for (let px = a + 1; px < b; px++) sink.pipe(px, y);
      }
    }

    for (const drop of drops) {
      emitVerticalPipeCrossing(sink, geometry, drop.placedX, drop.bandIndex, drop.slotInBand, drop.side);
    }
  }
  return { placedPumps, rawFluidPorts, finalFluidPorts };
}
