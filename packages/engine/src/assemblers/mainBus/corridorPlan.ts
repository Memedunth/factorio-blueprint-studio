import type { PlacedSuperblock } from '../superblocks.js';
import { epsilon, mergeRows } from './types.js';
import type { BusEvent, BusSide, FluidDropEvent, JogConn, MergeUnit } from './types.js';

/**
 * A transition-corridor jog zone: connections whose two ends sit in different columns get a horizontal
 * track (rows `trackRows`, separated by 2-row gaps for underground crossings); optional vertical pump bays
 * split long fluid columns below the Factorio 2.0 `320×320` fluid segment limit.
 */
export interface JogZone {
  conns: JogConn[];
  corrTracks: Array<Array<{ min: number; max: number; conn: JogConn }>>;
  trackCount: number;
  height: number;
  trackRows: number[];
  gapPairs: number[];
  pumpBays: Array<{ afterTrack: number; localY: number }>;
}

/**
 * Vertical pump bays a fluid column emitted over rows `[topRow, botRow]` of `zone` passes through (the pump and its
 * two isolating pipe-to-ground ends must fit strictly inside the span). Shared by the corridor emitter and the
 * bus fluid-span accounting so both always agree on where a column is cut.
 */
export function pumpBaysInside(zone: Pick<JogZone, 'pumpBays'>, topRow: number, botRow: number): JogZone['pumpBays'] {
  return zone.pumpBays.filter((bay) => bay.localY > topRow && bay.localY + 3 < botRow);
}

/** Horizontal tile interval `[left, right)` of one fluid network piece. */
export interface FluidSpan { left: number; right: number }

/**
 * Horizontal extent that a corridor fluid connection adds to the bus fluid segment at its bus column `placedX`:
 * - a pump bay on the bus side of the column (between the bus and the horizontal jog) cuts everything above it,
 *   so only the bus column itself counts;
 * - a pump bay only on the superblock side cuts the superblock off, but the horizontal jog row (between the bus
 *   column and the port column) still belongs to the bus segment;
 * - no pump bay on this connection keeps the whole superblock (and its jog) coupled to the bus segment.
 * `side` is the wing of the corridor: the bus is below a North corridor's bus jog zone and above a South one.
 */
export function fluidDropBusSpan(
  drop: Pick<FluidDropEvent, 'id' | 'placedX' | 'portWorldX' | 'placement'>,
  side: BusSide,
  zone: Pick<JogZone, 'conns' | 'pumpBays' | 'trackRows' | 'height'>
): FluidSpan {
  const busColumn: FluidSpan = { left: drop.placedX, right: drop.placedX + 1 };
  const jog: FluidSpan = {
    left: Math.min(drop.placedX, drop.portWorldX),
    right: Math.max(drop.placedX, drop.portWorldX) + 1
  };
  const coupled: FluidSpan = {
    left: Math.min(jog.left, drop.placement.tx),
    right: Math.max(jog.right, drop.placement.tx + drop.placement.width)
  };
  const conn = zone.conns.find(({ id }) => id === `fl:${drop.id}`);
  if (!zone.pumpBays.length || !conn?.fluidDir) return coupled;
  const last = zone.height - 1;
  if (conn.trackIndex < 0) return pumpBaysInside(zone, 0, last).length ? busColumn : coupled;
  const row = zone.trackRows[conn.trackIndex]!;
  const [busRows, farRows] = side === 'N'
    ? [[row + 1, last], [0, row - 1]] as const
    : [[0, row - 1], [row + 1, last]] as const;
  if (pumpBaysInside(zone, busRows[0], busRows[1]).length) return busColumn;
  return pumpBaysInside(zone, farRows[0], farRows[1]).length ? jog : coupled;
}

/**
 * Left-edge track assignment. `above` lists `[upperConnId, lowerConnId]` pairs sharing one column
 * (see `JogOrder`): the lower conn is placed on a strictly later track than the upper one.
 */
export function planJogZone(
  conns: JogConn[],
  allowZeroHeight = false,
  splitAfterTracks: readonly number[] = [],
  above: ReadonlyArray<readonly [string, string]> = []
): JogZone {
  const jogs = conns
    .filter((c) => c.topX !== c.botX)
    .map((c) => ({ conn: c, min: Math.min(c.topX, c.botX), max: Math.max(c.topX, c.botX) }))
    .sort((a, b) => a.min - b.min || (a.max - a.min) - (b.max - b.min) || a.conn.id.localeCompare(b.conn.id));

  for (const c of conns) c.trackIndex = -1;
  const byId = new Map(jogs.map((jog) => [jog.conn.id, jog]));
  const uppers = new Map<(typeof jogs)[number], Array<(typeof jogs)[number]>>();
  for (const [upperId, lowerId] of above) {
    const upper = byId.get(upperId);
    const lower = byId.get(lowerId);
    if (!upper || !lower) continue;
    uppers.set(lower, [...(uppers.get(lower) ?? []), upper]);
  }
  const corrTracks: JogZone['corrTracks'] = [];
  let pending = jogs;
  while (pending.length) {
    const deferred: typeof jogs = [];
    for (const jog of pending) {
      const constraints = uppers.get(jog) ?? [];
      if (constraints.some(({ conn }) => conn.trackIndex < 0)) {
        deferred.push(jog);
        continue;
      }
      const minTrack = Math.max(0, ...constraints.map(({ conn }) => conn.trackIndex + 1));
      let placedTrack = corrTracks.findIndex((list, t) =>
        t >= minTrack && list.every((iv) => jog.max + 2 <= iv.min || jog.min >= iv.max + 2));
      if (placedTrack < 0) {
        placedTrack = Math.max(corrTracks.length, minTrack);
        while (corrTracks.length <= placedTrack) corrTracks.push([]);
      }
      corrTracks[placedTrack]!.push(jog);
      jog.conn.trackIndex = placedTrack;
    }
    if (deferred.length === pending.length) throw new Error('Cyclic corridor jog ordering');
    pending = deferred;
  }
  const trackCount = corrTracks.length;
  const hasFluids = conns.some((c) => c.kind === 'fluid');
  const trackRows: number[] = [];
  const gapPairs: number[] = [];
  const pumpBays: JogZone['pumpBays'] = [];

  if (trackCount === 0 && splitAfterTracks.length === 0) {
    // Keep height >= 2 whenever fluids cross so emitVertPipeSpan always uses isolated pipe-to-ground pairs.
    const height = allowZeroHeight ? 0 : (hasFluids ? 2 : 1);
    if (height === 2) gapPairs.push(0);
    return { conns, corrTracks, trackCount, height, trackRows, gapPairs, pumpBays };
  }

  const splitSet = new Set(splitAfterTracks);
  let row = 0;
  gapPairs.push(row);
  row += 2;
  const addPumpBay = (afterTrack: number) => {
    pumpBays.push({ afterTrack, localY: row });
    row += 4;
    gapPairs.push(row);
    row += 2;
  };
  if (splitSet.has(-1)) addPumpBay(-1);
  for (let t = 0; t < trackCount; t++) {
    trackRows.push(row);
    row += 1;
    gapPairs.push(row);
    row += 2;
    if (splitSet.has(t)) addPumpBay(t);
  }
  return { conns, corrTracks, trackCount, height: row, trackRows, gapPairs, pumpBays };
}

export interface StraightPassThrough { x: number; kind: 'item' | 'fluid'; flowTopToBot: boolean }

/** North corridor (top -> bottom): portJog, mergeStrip, busJog. South corridor: busJog, mergeStrip, portJog. */
export interface SideCorridorPlan {
  side: BusSide;
  units: MergeUnit[];
  mergeStripHeight: number;
  straightThroughMerge: StraightPassThrough[];
  busJog: JogZone;
  portJog: JogZone;
  height: number;
}

export interface CorridorInputs {
  placedSuperblocks: readonly PlacedSuperblock[];
  busEvents: readonly BusEvent[];
  fluidDropEvents: readonly FluidDropEvent[];
  mergeUnitsBySide: Record<BusSide, MergeUnit[]>;
  /** `[upperEventId, lowerEventId]` pairs of bus events sharing one corridor column. */
  jogAbove: ReadonlyArray<readonly [number, number]>;
  /**
   * Fluid throughput of one pump (`IGameDataCatalog` pump `fluidCapacity`). A corridor fluid column whose port rate
   * exceeds it gets `ceil(rate / pumpCapacity)` parallel pumps in every vertical pump bay. Absent: one pump per bay.
   */
  pumpCapacity?: number;
}

/** Number of parallel pumps that carry `rate` fluid/s through one cut (`>= 1`). */
export function parallelPumpCount(rate: number, pumpCapacity: number | undefined): number {
  if (!pumpCapacity || !Number.isFinite(pumpCapacity) || pumpCapacity <= 0) return 1;
  return Math.max(1, Math.ceil((rate - epsilon) / pumpCapacity));
}

export function buildSideCorridorPlan(side: BusSide, inputs: CorridorInputs, splitAfterTracks: readonly number[] = []): SideCorridorPlan {
  const { placedSuperblocks, busEvents, fluidDropEvents } = inputs;
  const units = inputs.mergeUnitsBySide[side];
  const mergeStripHeight = units.length ? Math.max(...units.map(mergeRows)) : 0;
  const isMerged = (p: PlacedSuperblock, port: NonNullable<PlacedSuperblock['variant']['spatial']['ports']>[number]) =>
    units.some((u) => u.consumer.placement === p && u.consumer.port === port);

  // Bus-side jog zone connects busColX <-> midX (for N: top=midX, bot=busColX; for S: top=busColX, bot=midX).
  const busConns: JogConn[] = [];
  for (const ev of busEvents) {
    if (ev.side !== side) continue;
    busConns.push({
      id: `ev:${ev.id}`,
      kind: 'item',
      resourceId: ev.itemId,
      topX: side === 'N' ? ev.midX : ev.xExit,
      botX: side === 'N' ? ev.xExit : ev.midX,
      flowTopToBot: side === 'N' ? ev.kind === 'feed' : ev.kind === 'tap',
      trackIndex: -1
    });
  }
  for (const drop of fluidDropEvents) {
    if (drop.side !== side) continue;
    const fluidDir: BusSide = side === 'S'
      ? (drop.direction === 'in' ? 'S' : 'N')
      : (drop.direction === 'in' ? 'N' : 'S');
    busConns.push({
      id: `fl:${drop.id}`,
      kind: 'fluid',
      resourceId: drop.resourceId,
      topX: side === 'N' ? drop.portWorldX : drop.placedX,
      botX: side === 'N' ? drop.placedX : drop.portWorldX,
      flowTopToBot: false,
      fluidDir,
      pumpCount: parallelPumpCount(drop.port.ratePerSecond, inputs.pumpCapacity),
      trackIndex: -1
    });
  }
  const above = inputs.jogAbove.map(([upper, lower]) => [`ev:${upper}`, `ev:${lower}`] as const);
  const busJog = planJogZone(busConns, false, splitAfterTracks, above);

  // Port-side jog zone (only non-zero if any MergeUnit has mergeX !== portX).
  const portConns: JogConn[] = [];
  if (units.some((u) => u.mergeX !== u.portX)) {
    for (const u of units) {
      portConns.push({
        id: `mu:${u.consumer.placement.superblock.id}:${u.consumer.port.id}`,
        kind: 'item',
        resourceId: u.consumer.port.resourceId,
        topX: side === 'N' ? u.portX : u.mergeX,
        botX: side === 'N' ? u.mergeX : u.portX,
        flowTopToBot: side === 'S',
        trackIndex: -1
      });
    }
    // All non-merged ports pass straight vertically through portJog.
    for (const p of placedSuperblocks) {
      if (p.side !== side) continue;
      for (const port of p.variant.spatial.ports ?? []) {
        if (isMerged(p, port)) continue;
        const px = p.tx + port.tx;
        portConns.push({
          id: `st:${p.superblock.id}:${port.id}`,
          kind: port.kind,
          resourceId: port.resourceId,
          topX: px,
          botX: px,
          flowTopToBot: side === 'N' ? port.direction === 'out' : port.direction === 'in',
          trackIndex: -1
        });
      }
    }
  }
  const portJog = planJogZone(portConns, true);

  // Straight pass-throughs for the Merge Strip (all non-merged ports on this side).
  const straightThroughMerge: StraightPassThrough[] = [];
  if (mergeStripHeight > 0) {
    for (const p of placedSuperblocks) {
      if (p.side !== side) continue;
      for (const port of p.variant.spatial.ports ?? []) {
        if (isMerged(p, port)) continue;
        straightThroughMerge.push({
          x: p.tx + port.tx,
          kind: port.kind,
          flowTopToBot: side === 'N' ? port.direction === 'out' : port.direction === 'in'
        });
      }
    }
  }

  return {
    side,
    units,
    mergeStripHeight,
    straightThroughMerge,
    busJog,
    portJog,
    height: portJog.height + mergeStripHeight + busJog.height
  };
}

export interface FluidSpanLimits {
  /** Largest allowed horizontal / combined vertical extent of one fluid segment (tiles). */
  safeFluidSpan: number;
  /** Largest allowed vertical corridor fluid segment between two pump bays (tiles). */
  maxVertFluidSeg: number;
}

export function fluidSpanLimits(fluidSegmentLimit: number | undefined): FluidSpanLimits {
  const fluidLimit = fluidSegmentLimit ?? 320;
  return { safeFluidSpan: Math.max(80, fluidLimit - 60), maxVertFluidSeg: Math.max(120, fluidLimit - 90) };
}

/** Rows (in the bus jog zone) after which a vertical pump bay keeps every corridor fluid column `<= 320`. */
function computeVerticalPumpSplits(
  side: BusSide,
  corr: SideCorridorPlan,
  drops: readonly FluidDropEvent[],
  forceSplit: boolean,
  totalBusHeight: number,
  { safeFluidSpan, maxVertFluidSeg }: FluidSpanLimits
): number[] {
  if (!drops.length) return [];
  const maxBlockH = Math.max(...drops.map((d) => d.placement.height));
  const topMargin = side === 'S'
    ? totalBusHeight - Math.min(...drops.map((d) => d.fluidY))
    : maxBlockH + corr.portJog.height + corr.mergeStripHeight;
  const botMargin = side === 'S'
    ? corr.mergeStripHeight + corr.portJog.height + maxBlockH
    : Math.max(...drops.map((d) => d.fluidY)) + 1;
  const rawTotal = topMargin + corr.busJog.height + botMargin;
  if (rawTotal <= safeFluidSpan && !forceSplit) return [];

  const T = corr.busJog.trackCount;
  const splits: number[] = [];
  let segStart = -topMargin;
  let curRow = 2;

  if (topMargin > maxVertFluidSeg - 10) {
    splits.push(-1);
    segStart = curRow + 1;
    curRow += 6;
  }
  for (let t = 0; t < T; t++) {
    const afterRow = curRow + 3;
    const nextCheck = t === T - 1 ? afterRow + botMargin : afterRow + 3;
    if (nextCheck - segStart > maxVertFluidSeg) {
      splits.push(t);
      segStart = afterRow + 1;
      curRow = afterRow + 6;
    } else {
      curRow = afterRow;
    }
  }
  if (!splits.length) {
    splits.push(side === 'S' ? -1 : T - 1);
  }
  return splits;
}

/**
 * Plans both transition corridors and inserts vertical pump bays wherever a fluid column (or a wide fluid
 * cluster around un-splittable sources) would exceed the `320×320` segment limit.
 */
export function planCorridors(
  inputs: CorridorInputs,
  fluidIds: readonly string[],
  rawFluidRates: ReadonlyMap<string, number>,
  totalBusHeight: number,
  limits: FluidSpanLimits
): Record<BusSide, SideCorridorPlan> {
  const { fluidDropEvents } = inputs;
  const { safeFluidSpan } = limits;
  let northCorr = buildSideCorridorPlan('N', inputs);
  let southCorr = buildSideCorridorPlan('S', inputs);

  let forceVertSplitN = false;
  let forceVertSplitS = false;
  for (const resourceId of fluidIds) {
    const drops = fluidDropEvents.filter((d) => d.resourceId === resourceId);
    const nDrops = drops.filter((d) => d.side === 'N');
    const sDrops = drops.filter((d) => d.side === 'S');
    if (nDrops.length > 0 && sDrops.length > 0) {
      const nMaxH = Math.max(...nDrops.map((d) => d.placement.height));
      const sMaxH = Math.max(...sDrops.map((d) => d.placement.height));
      const combinedVert = nMaxH + northCorr.height + totalBusHeight + southCorr.height + sMaxH;
      if (combinedVert > safeFluidSpan) {
        forceVertSplitN = true;
        forceVertSplitS = true;
      }
    }
    // A single superblock at least as wide as `safeFluidSpan` can never share the bus segment (no horizontal bus
    // pump fits inside its own interval): decouple its side vertically. The span includes the horizontal corridor
    // jog to the bus column `placedX`, which may lie outside the superblock footprint.
    for (const d of drops) {
      const jogSpan = Math.max(d.placedX + 1, d.placement.tx + d.placement.width) - Math.min(d.placedX, d.placement.tx);
      if (Math.max(jogSpan, d.placement.width + 1) < safeFluidSpan) continue;
      if (d.side === 'N') forceVertSplitN = true;
      else forceVertSplitS = true;
    }
    // If wide superblocks around un-splittable fluid sources alone span > safeFluidSpan horizontally, decouple them vertically.
    const sourceXs: number[] = [];
    if ((rawFluidRates.get(resourceId) ?? 0) > epsilon) sourceXs.push(0);
    for (const d of drops) if (d.direction === 'out') sourceXs.push(d.placedX);
    if (sourceXs.length > 0 && drops.length > 0) {
      const minSrc = Math.min(...sourceXs);
      const maxSrc = Math.max(...sourceXs);
      const coreDrops = drops.filter((d) => d.placedX >= minSrc && d.placedX <= maxSrc);
      if (coreDrops.length > 0) {
        const coreLeft = Math.min(minSrc, ...coreDrops.map((d) => d.placement.tx));
        const coreRight = Math.max(maxSrc + 1, ...coreDrops.map((d) => d.placement.tx + d.placement.width));
        if (coreRight - coreLeft > safeFluidSpan) {
          if (coreDrops.some((d) => d.side === 'N')) forceVertSplitN = true;
          if (coreDrops.some((d) => d.side === 'S')) forceVertSplitS = true;
        }
      }
    }
  }

  const northSplits = computeVerticalPumpSplits('N', northCorr, fluidDropEvents.filter((d) => d.side === 'N'), forceVertSplitN, totalBusHeight, limits);
  const southSplits = computeVerticalPumpSplits('S', southCorr, fluidDropEvents.filter((d) => d.side === 'S'), forceVertSplitS, totalBusHeight, limits);
  if (northSplits.length > 0) northCorr = buildSideCorridorPlan('N', inputs, northSplits);
  if (southSplits.length > 0) southCorr = buildSideCorridorPlan('S', inputs, southSplits);
  return { N: northCorr, S: southCorr };
}
