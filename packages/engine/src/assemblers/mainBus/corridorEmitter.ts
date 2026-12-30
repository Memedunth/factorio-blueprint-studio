import type { CardinalDir } from '@fbs/ir';
import { CompactRoutingError } from '../compactSearch.js';
import { placePipeTunnelChain } from '../superblocks.js';
import { pumpBaysInside } from './corridorPlan.js';
import type { JogZone, SideCorridorPlan } from './corridorPlan.js';
import type { BusEntitySink } from './entitySink.js';
import { mergeSlotX } from './types.js';
import type { JogConn } from './types.js';

type PumpBay = JogZone['pumpBays'][number];

/** Column a connection occupies in the rows of `bay` (every connection spans the whole jog zone). */
function columnAtBay(conn: JogConn, bay: PumpBay): number {
  return (conn.trackIndex >= 0 && conn.trackIndex <= bay.afterTrack) ? conn.botX : conn.topX;
}

/** Whether `bay` cuts the vertical run of fluid connection `conn` (the emitter places a pump there). */
function bayCutsConn(zone: JogZone, conn: JogConn, bay: PumpBay): boolean {
  if (!conn.fluidDir) return false;
  const last = zone.height - 1;
  if (conn.trackIndex < 0) return pumpBaysInside(zone, 0, last).includes(bay);
  const tr = zone.trackRows[conn.trackIndex]!;
  return pumpBaysInside(zone, 0, tr - 1).includes(bay) || pumpBaysInside(zone, tr + 1, last).includes(bay);
}

/**
 * Parallel pump columns of every high-flow fluid connection (`pumpCount = k > 1`) at every vertical pump bay:
 * `k` adjacent columns including the connection's own, tried right of it first, then left, then straddling.
 * The extra columns must be free of every other connection in the bay rows, and no column of one manifold is
 * orthogonally adjacent to a column of another manifold, whatever their fluids: the 4-way manifold pipes at
 * `bay.localY - 1` and `bay.localY + 2` would merge (different fluids mix; the same fluid closes a loop through
 * opposing pumps or joins two superblock segments). Keyed by bay row, then connection id.
 */
export function planBayManifolds(zone: JogZone, factoryWidth: number): Map<number, Map<string, number[]>> {
  const manifolds = new Map<number, Map<string, number[]>>();
  for (const bay of zone.pumpBays) {
    const occupied = new Set(zone.conns.map((conn) => columnAtBay(conn, bay)));
    /** Manifold column -> owning connection id (only columns of already planned manifolds of this bay). */
    const manifoldOwner = new Map<number, string>();
    const byConn = new Map<string, number[]>();
    for (const conn of zone.conns) {
      const k = conn.pumpCount ?? 1;
      if (conn.kind !== 'fluid' || k <= 1 || !bayCutsConn(zone, conn, bay)) continue;
      const x = columnAtBay(conn, bay);
      const shifts = [0, k - 1, ...Array.from({ length: Math.max(0, k - 2) }, (_, i) => i + 1)];
      const fits = (cols: number[]) => cols.every((c) =>
        c >= 1 && c < factoryWidth - 1
        && (c === x || !occupied.has(c))
        && !manifoldOwner.has(c - 1) && !manifoldOwner.has(c + 1));
      const cols = shifts.map((s) => Array.from({ length: k }, (_, i) => x - s + i)).find(fits);
      if (!cols) {
        throw new CompactRoutingError(
          'COMPACT_ROUTING_UNREACHABLE',
          `No room for ${k} parallel ${conn.resourceId} pumps at corridor column ${x}`
        );
      }
      // Registered only after all `k` adjacent columns are chosen: columns of one manifold stay adjacent to each other.
      for (const c of cols) {
        occupied.add(c);
        manifoldOwner.set(c, conn.id);
      }
      byConn.set(conn.id, cols);
    }
    manifolds.set(bay.localY, byConn);
  }
  return manifolds;
}

/** Power pole columns of a vertical pump bay: one pole within 3 tiles of every fluid column, never on one. */
function planBayPoleColumns(
  zone: JogZone,
  factoryWidth: number,
  manifolds: ReadonlyMap<number, ReadonlyMap<string, number[]>>
): Map<number, Set<number>> {
  const bayPoleCols = new Map<number, Set<number>>();
  for (const bay of zone.pumpBays) {
    const fluidCols = new Set<number>();
    for (const conn of zone.conns) {
      if (conn.kind !== 'fluid') continue;
      fluidCols.add(columnAtBay(conn, bay));
    }
    for (const cols of manifolds.get(bay.localY)?.values() ?? []) for (const c of cols) fluidCols.add(c);
    const poleCols = new Set<number>();
    const coveredBy: number[] = [];
    for (const px of [...fluidCols].sort((a, b) => a - b)) {
      if (coveredBy.some((cx) => Math.abs(cx - px) <= 3)) continue;
      let chosen = -1;
      for (const delta of [1, -1, 2, -2, 3, -3]) {
        const cand = px + delta;
        if (cand >= 1 && cand < factoryWidth - 1 && !fluidCols.has(cand)) {
          chosen = cand;
          break;
        }
      }
      if (chosen < 0) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Cannot place pole for vertical fluid pump at x=${px}`);
      poleCols.add(chosen);
      coveredBy.push(chosen);
    }
    bayPoleCols.set(bay.localY, poleCols);
  }
  return bayPoleCols;
}

/** Emits one jog zone: vertical runs (underground under occupied tracks / pump bays) plus horizontal track jogs. */
function emitJogZone(sink: BusEntitySink, zone: JogZone, baseY: number, factoryWidth: number): void {
  if (zone.height === 0) return;
  const { conns, corrTracks, trackCount, height, trackRows, gapPairs, pumpBays } = zone;
  const { pipeRange } = sink;
  const isTrackOccupiedAt = (t: number, x: number): boolean => corrTracks[t]!.some((iv) => x >= iv.min && x <= iv.max);
  const manifolds = planBayManifolds(zone, factoryWidth);
  const bayPoleCols = planBayPoleColumns(zone, factoryWidth, manifolds);
  const placedBayPoles = new Set<string>();

  const emitVertBeltSpan = (x: number, fromRow: number, toRow: number, dir: 'N' | 'S') => {
    const down = dir === 'S';
    if (down ? fromRow > toRow : fromRow < toRow) return;
    const covered = new Set<number>();
    for (let t = 0; t < trackCount; t++) {
      const tr = trackRows[t]!;
      const inside = down ? tr > fromRow && tr < toRow : tr < fromRow && tr > toRow;
      if (!inside || !isTrackOccupiedAt(t, x)) continue;
      sink.ugBelt(x, baseY + (down ? tr - 1 : tr + 1), dir, 'input');
      sink.ugBelt(x, baseY + (down ? tr + 1 : tr - 1), dir, 'output');
      covered.add(tr - 1);
      covered.add(tr);
      covered.add(tr + 1);
    }
    for (const bay of pumpBays) {
      const inside = down
        ? bay.localY >= fromRow && bay.localY + 3 <= toRow
        : bay.localY >= toRow && bay.localY + 3 <= fromRow;
      if (!inside || !bayPoleCols.get(bay.localY)?.has(x)) continue;
      sink.ugBelt(x, baseY + bay.localY + (down ? 0 : 2), dir, 'input');
      sink.pole(x, baseY + bay.localY + 1);
      sink.ugBelt(x, baseY + bay.localY + (down ? 2 : 0), dir, 'output');
      placedBayPoles.add(`${x},${bay.localY}`);
      covered.add(bay.localY);
      covered.add(bay.localY + 1);
      covered.add(bay.localY + 2);
    }
    const [lo, hi] = down ? [fromRow, toRow] : [toRow, fromRow];
    for (let r = lo; r <= hi; r++) {
      if (!covered.has(r)) sink.belt(x, baseY + r, dir);
    }
  };

  const emitPipeSegment = (x: number, topRow: number, botRow: number) => {
    if (topRow === botRow) {
      sink.pipe(x, baseY + topRow);
      return;
    }
    let cur = topRow;
    while (botRow - cur > pipeRange) {
      let bestGap = -1;
      for (const gUpper of gapPairs) {
        if (gUpper > cur && gUpper - cur <= pipeRange && gUpper + 1 <= botRow) bestGap = gUpper;
      }
      if (bestGap < 0) throw new Error(`Cannot place corridor pipe span at x=${x} from ${cur} to ${botRow}`);
      sink.pipeToGround(x, baseY + cur, 'N');
      sink.pipeToGround(x, baseY + bestGap, 'S');
      cur = bestGap + 1;
    }
    sink.pipeToGround(x, baseY + cur, 'N');
    sink.pipeToGround(x, baseY + botRow, 'S');
  };

  const emitVertPipeSpan = (x: number, topRow: number, botRow: number, connId: string, fluidDir?: 'N' | 'S') => {
    const innerBays = fluidDir ? pumpBaysInside(zone, topRow, botRow) : [];
    let segTop = topRow;
    for (const bay of innerBays) {
      const parallel = manifolds.get(bay.localY)?.get(connId);
      if (parallel) {
        // `k` parallel pumps between two manifold rows: the run ends one row higher (a bay always follows a 2-row gap)
        // and a plain pipe replaces the lower isolating pipe-to-ground pair.
        emitPipeSegment(x, segTop, bay.localY - 2);
        for (const c of parallel) {
          sink.pipe(c, baseY + bay.localY - 1);
          sink.pump(c, baseY + bay.localY, fluidDir!);
          sink.pipe(c, baseY + bay.localY + 2);
        }
        sink.pipe(x, baseY + bay.localY + 3);
        segTop = bay.localY + 4;
        continue;
      }
      emitPipeSegment(x, segTop, bay.localY - 1);
      sink.pump(x, baseY + bay.localY, fluidDir!);
      sink.pipeToGround(x, baseY + bay.localY + 2, 'N');
      sink.pipeToGround(x, baseY + bay.localY + 3, 'S');
      segTop = bay.localY + 4;
    }
    emitPipeSegment(x, segTop, botRow);
  };

  for (const conn of conns) {
    if (conn.trackIndex < 0) {
      if (conn.kind === 'item') {
        const dir: CardinalDir = conn.flowTopToBot ? 'S' : 'N';
        emitVertBeltSpan(conn.topX, dir === 'S' ? 0 : height - 1, dir === 'S' ? height - 1 : 0, dir);
      } else {
        emitVertPipeSpan(conn.topX, 0, height - 1, conn.id, conn.fluidDir);
      }
      continue;
    }

    const tr = trackRows[conn.trackIndex]!;
    const ty = baseY + tr;
    if (conn.kind === 'item') {
      if (conn.flowTopToBot) {
        emitVertBeltSpan(conn.topX, 0, tr - 1, 'S');
        const dx = Math.sign(conn.botX - conn.topX);
        const hDir: CardinalDir = dx > 0 ? 'E' : 'W';
        for (let x = conn.topX; x !== conn.botX; x += dx) sink.belt(x, ty, hDir);
        sink.belt(conn.botX, ty, 'S');
        emitVertBeltSpan(conn.botX, tr + 1, height - 1, 'S');
      } else {
        emitVertBeltSpan(conn.botX, height - 1, tr + 1, 'N');
        const dx = Math.sign(conn.topX - conn.botX);
        const hDir: CardinalDir = dx > 0 ? 'E' : 'W';
        for (let x = conn.botX; x !== conn.topX; x += dx) sink.belt(x, ty, hDir);
        sink.belt(conn.topX, ty, 'N');
        emitVertBeltSpan(conn.topX, tr - 1, 0, 'N');
      }
    } else {
      emitVertPipeSpan(conn.topX, 0, tr - 1, conn.id, conn.fluidDir);
      emitVertPipeSpan(conn.botX, tr + 1, height - 1, conn.id, conn.fluidDir);
      const xMin = Math.min(conn.topX, conn.botX);
      const xMax = Math.max(conn.topX, conn.botX);
      sink.pipe(xMin, ty);
      sink.pipe(xMax, ty);
      if (xMax - xMin >= 4) {
        placePipeTunnelChain(sink.put, xMin + 1, ty, xMax - 1, ty, pipeRange, sink.pipeToGroundId);
      } else {
        for (let x = xMin + 1; x < xMax; x++) sink.pipe(x, ty);
      }
    }
  }

  // Remaining vertical pump bay power poles that sit on empty (non-belt) columns.
  for (const bay of pumpBays) {
    for (const poleX of bayPoleCols.get(bay.localY) ?? []) {
      if (!placedBayPoles.has(`${poleX},${bay.localY}`)) sink.pole(poleX, baseY + bay.localY + 1);
    }
  }
}

/**
 * Emits one transition corridor. Order from top to bottom — North: portJog, mergeStrip, busJog;
 * South: busJog, mergeStrip, portJog. Merge strips hold straight pass-throughs and `k -> 1` staircase mergers
 * (every splitter carries `<= consumer.rate <= beltCap`). Splitter `j` of a staircase joins input slot `j` with the
 * already merged slots `j + 1 .. k - 1`; its input priority is slot `j` (west: `left` heading N, `right` heading S),
 * so the lanes that end here (slots `0 .. k - 2`) are drained before the shared donor in slot `k - 1`.
 * Units with a lane-safe `entry` (see `MergeUnit`) side-load the donor behind the drained lanes or balance the lanes.
 */
export function emitSideCorridor(sink: BusEntitySink, plan: SideCorridorPlan, corrTopY: number, factoryWidth: number): void {
  const { side, units, mergeStripHeight, straightThroughMerge, busJog, portJog } = plan;
  const portJogY = side === 'N' ? corrTopY : corrTopY + busJog.height + mergeStripHeight;
  const mergeY = side === 'N' ? corrTopY + portJog.height : corrTopY + busJog.height;
  const busJogY = side === 'N' ? corrTopY + portJog.height + mergeStripHeight : corrTopY;

  emitJogZone(sink, portJog, portJogY, factoryWidth);
  emitJogZone(sink, busJog, busJogY, factoryWidth);
  if (mergeStripHeight === 0) return;

  for (const st of straightThroughMerge) {
    if (st.kind === 'item') {
      const dir: CardinalDir = st.flowTopToBot ? 'S' : 'N';
      for (let r = 0; r < mergeStripHeight; r++) sink.belt(st.x, mergeY + r, dir);
    } else if (mergeStripHeight === 1) {
      sink.pipe(st.x, mergeY);
    } else {
      placePipeTunnelChain(sink.put, st.x, mergeY, st.x, mergeY + mergeStripHeight - 1, sink.pipeRange, sink.pipeToGroundId);
    }
  }

  // Depth 0 is the strip row where the inputs enter from the bus; the merged belt leaves at the deepest row.
  const row = (depth: number) => side === 'N' ? mergeY + mergeStripHeight - 1 - depth : mergeY + depth;
  const flow: CardinalDir = side;
  const westFirst = side === 'N' ? 'left' : 'right';
  /** Staircase of `count` slots on `x0 .. x0 + count - 1`: splitter `j` at depth `count - 2 - j`, output on `x0`. */
  const staircase = (x0: number, count: number) => {
    for (let j = 0; j < count - 1; j++) {
      const depth = count - 2 - j;
      sink.splitter(x0 + j, row(depth), flow, undefined, westFirst);
      for (let c = 0; c < j; c++) sink.belt(x0 + c, row(depth), flow);
    }
  };
  /**
   * Splitter outputs at depth `depth` on `x0` and `x0 + 1` feed both sides of the output belt one row lower: the half on
   * `x0` bends west around the output column, the other bends back.
   */
  const balance = (x0: number, depth: number) => {
    sink.belt(x0, row(depth), 'W');
    sink.belt(x0 - 1, row(depth), flow);
    sink.belt(x0 - 1, row(depth + 1), 'E');
    sink.belt(x0 + 1, row(depth), flow);
    sink.belt(x0 + 1, row(depth + 1), 'W');
  };
  for (const unit of units) {
    const k = unit.inputCount;
    const mx = unit.mergeX;
    if (unit.entry === 'straight') {
      // The drained slots run straight on into the output belt, and the donor side-loads onto it at the turn row.
      const turn = k - 2;
      const donorX = mergeSlotX(unit, k - 1);
      staircase(mx, k - 1);
      for (let depth = 0; depth <= turn; depth++) sink.belt(donorX, row(depth), flow);
      for (let x = donorX; x !== mx; x += unit.donorWest ? 1 : -1) sink.belt(x, row(turn + 1), unit.donorWest ? 'E' : 'W');
      for (let depth = turn; depth < mergeStripHeight; depth++) sink.belt(mx, row(depth), flow);
      continue;
    }
    if (unit.entry === 'wide-straight') {
      // The drained slots merge and their last splitter (at `first`) feeds both lanes of the output belt; one row below
      // that belt the donor side-loads onto it behind the drained items.
      const drained = k - 1;
      const first = Math.max(drained - 2, 0);
      if (drained >= 2) staircase(mx, drained);
      else sink.splitter(mx, row(0), flow);
      balance(mx, first + 1);
      const donorX = mergeSlotX(unit, k - 1);
      const donorRow = first + 3;
      for (let depth = 0; depth < donorRow; depth++) sink.belt(donorX, row(depth), flow);
      for (let x = donorX; x !== mx; x += unit.donorWest ? 1 : -1) sink.belt(x, row(donorRow), unit.donorWest ? 'E' : 'W');
      for (let depth = first + 2; depth < mergeStripHeight; depth++) sink.belt(mx, row(depth), flow);
      continue;
    }
    staircase(mx, k);
    if (unit.entry === 'balancer') balance(mx, k - 1);
    for (let depth = unit.entry === 'balancer' ? k : k - 1; depth < mergeStripHeight; depth++) sink.belt(mx, row(depth), flow);
  }
}
