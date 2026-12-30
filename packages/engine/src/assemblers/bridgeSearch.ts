import type { EntityPrototype } from '@fbs/ir';

export interface PoleNode {
  id: number;
  prototypeId: string;
  tx: number;
  ty: number;
  width: number;
  height: number;
  reach: number;
  degree: number;
}

/** Squared distance between pole centres in doubled tile units (keeps half-tile centres integral). */
export function poleSquaredDist(a: PoleNode, b: PoleNode): number {
  return (2 * (a.tx - b.tx) + a.width - b.width) ** 2 + (2 * (a.ty - b.ty) + a.height - b.height) ** 2;
}

export function poleInReach(a: PoleNode, b: PoleNode): boolean {
  return poleSquaredDist(a, b) <= (2 * Math.min(a.reach, b.reach)) ** 2;
}

/** A chain of new poles from `start` to wire reach of `end`; the new poles have no ID yet. */
export interface Bridge {
  start: PoleNode;
  chain: PoleNode[];
  end: PoleNode;
}

export interface BridgeSearch {
  /**
   * The shortest chain of new poles from a source to wire reach of a sink, or `undefined`. `spend` counts the positions a
   * search without a limit takes from its queue up to the found one, and may throw to stop the search.
   */
  find(sources: readonly PoleNode[], sinks: readonly PoleNode[], spend?: (positions: number) => void): Bridge | undefined;
  /** Blocks the tiles of a pole that has been placed. */
  mark(pole: PoleNode): void;
}

/** Whether a chain that has `depth` new poles and now stands at `pole`, out of reach of the sinks, must exceed the limit. */
type BridgeLimit = (pole: Pick<PoleNode, 'tx' | 'ty' | 'width' | 'height' | 'reach'>, depth: number) => boolean;

/** Limits tried by `findBridge`: new poles beyond the fewest an unobstructed chain needs; the last search has no limit. */
const bridgeSlacks: ReadonlyArray<number | undefined> = [0, 1, 2, 4, 8, undefined];
/** Side of a cell of `bridgeBound`, tiles. */
const boundCell = 4;

/**
 * Lower bound on the new poles of a chain: the wire from a pole of reach `r` to a new one is at most `min(r, R)` long, the
 * wires between new poles at most `R` (the longest reach of a bridge pole) and the last one at most `min(R, S)` (`S`: the
 * longest reach of a sink), so `m ≥ 1` more poles cover at most `min(r, R) + (m - 1)·R + min(R, S)` between pole centres.
 * Distances to the sinks are taken once per `boundCell`-wide cell of positions, from the nearest point of the cell.
 */
function bridgeBound(sources: readonly PoleNode[], sinks: readonly PoleNode[], width: number, height: number,
  bridgeReaches: readonly number[]): (slack: number | undefined) => BridgeLimit | undefined {
  const longest = Math.max(...bridgeReaches);
  const last = Math.min(longest, sinks.reduce((max, { reach }) => Math.max(max, reach), 0));
  /**
   * New poles needed after a pole of this reach to cover a squared distance in doubled units. At least one: the caller
   * asks only about poles that reach no sink themselves.
   */
  const needed = (reach: number, squared: number): number =>
    Math.max(1, Math.ceil((Math.sqrt(squared) / 2 - 1e-6 - Math.min(reach, longest) - last) / longest) + 1);
  const usable = longest > 0 && Number.isFinite(longest) && sinks.length > 0;
  const fromSource = usable ? sinks.map((sink) =>
    sources.reduce((min, source) => Math.min(min, needed(source.reach, poleSquaredDist(source, sink))), Infinity)) : [];
  const fewest = fromSource.reduce((min, count) => Math.min(min, count), Infinity);
  return (slack) => {
    if (slack === undefined || !usable) return undefined;
    const limit = fewest + slack;
    // A sink too far from every source is too far from every position of a chain within the limit as well.
    const near = sinks.filter((_, index) => fromSource[index]! <= limit);
    const columns = Math.ceil(width / boundCell) + 1;
    const rows = Math.ceil(height / boundCell) + 1;
    /** Per kind of pole: poles needed from each cell; zero is a cell not asked about yet. */
    const cells = new Map<number, Uint16Array>();
    const fromCell = (cx: number, cy: number, pole: Parameters<BridgeLimit>[0]): number => {
      const left = 2 * cx * boundCell + pole.width;
      const top = 2 * cy * boundCell + pole.height;
      const span = 2 * (boundCell - 1);
      let min = Infinity;
      for (const sink of near) {
        const x = 2 * sink.tx + sink.width;
        const y = 2 * sink.ty + sink.height;
        const dx = Math.max(left - x, 0, x - left - span);
        const dy = Math.max(top - y, 0, y - top - span);
        min = Math.min(min, dx * dx + dy * dy);
      }
      return needed(pole.reach, min);
    };
    return (pole, depth) => {
      const cx = Math.floor(pole.tx / boundCell);
      const cy = Math.floor(pole.ty / boundCell);
      if (cx < 0 || cy < 0 || cx >= columns || cy >= rows) return false;
      const kind = (pole.width * 64 + pole.height) * 4096 + pole.reach;
      let counts = cells.get(kind);
      if (!counts) cells.set(kind, counts = new Uint16Array(columns * rows));
      const at = cy * columns + cx;
      if (!counts[at]) counts[at] = Math.min(0xffff, fromCell(cx, cy, pole));
      return depth + counts[at]! > limit;
    };
  };
}

/**
 * Bridges between electric networks over the free tiles of a factory, shared by the main bus and the compact factory.
 * `blockedTiles` gives one byte per tile, not zero where no pole may stand; it is asked once, at the first search, and the
 * array then belongs to the search. `longestReach`: of the poles that will be sources or sinks. `inLineFirst`: from every
 * pole of a chain, the positions in line with it (half a tile off at most) are tried before the others of the same prototype.
 */
export function createBridgeSearch(width: number, height: number, bridgeProtos: readonly EntityPrototype[],
  blockedTiles: () => Uint8Array, longestReach: number, inLineFirst = false): BridgeSearch {
  const passes = inLineFirst ? [true, false] : [false];
  /**
   * Free top-left tiles of each bridge prototype (no blocked tile under its footprint, inside the factory), one bit per
   * tile (`rowWords` 32-bit words per row, bit `tx & 31`). Built on the first search and kept up to date as bridge poles
   * are placed (`markBridge`): tiles are only ever blocked, never freed, so this is the same grid every search used to
   * rebuild.
   */
  const rowWords = (width + 31) >>> 5;
  /**
   * Number of set bits of a grid by block of `2^blockShift` rows and one word (32 columns), so a search skips a
   * pole whose whole reach window is already visited or blocked without reading it row by row. Kept exact: every bit
   * cleared from a grid is a set one, and its block count drops by one with it.
   */
  const blockShift = 3;
  const blockRows = (height >>> blockShift) + 1;
  let free: Array<{ bits: Int32Array; counts: Int32Array }> | undefined;
  const freeBits = () => free ??= (() => {
    // Blocked tiles one bit per tile, then per prototype: a top-left tile is free when no row of the footprint has a
    // blocked tile in its columns (`tx … tx + w - 1`), and the footprint fits inside the factory.
    const blocked = blockedTiles();
    const blockedBits = new Int32Array(rowWords * height);
    for (let ty = 0; ty < height; ty++) {
      for (let tx = 0; tx < width; tx++) {
        if (blocked[ty * width + tx]) blockedBits[ty * rowWords + (tx >>> 5)]! |= 1 << (tx & 31);
      }
    }
    return bridgeProtos.map(({ baseWidth: w, baseHeight: h }) => {
      const bits = new Int32Array(rowWords * height);
      const counts = new Int32Array(rowWords * blockRows);
      const lastTx = width - w;
      const rowAcc = new Int32Array(rowWords + 1);
      for (let ty = 0; ty + h <= height; ty++) {
        rowAcc.fill(0);
        for (let dy = 0; dy < h; dy++) {
          for (let wi = 0; wi < rowWords; wi++) rowAcc[wi]! |= blockedBits[(ty + dy) * rowWords + wi]!;
        }
        for (let wi = 0; wi * 32 <= lastTx; wi++) {
          let taken = rowAcc[wi]!;
          for (let dx = 1; dx < w; dx++) taken |= (rowAcc[wi]! >>> dx) | (rowAcc[wi + 1]! << (32 - dx));
          let word = ~taken;
          if (lastTx - wi * 32 < 31) word &= -1 >>> (31 - (lastTx - wi * 32));
          if (!word) continue;
          bits[ty * rowWords + wi] = word;
          let count = word - ((word >>> 1) & 0x55555555);
          count = (count & 0x33333333) + ((count >>> 2) & 0x33333333);
          counts[(ty >>> blockShift) * rowWords + wi]! += Math.imul((count + (count >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
        }
      }
      return { bits, counts };
    });
  })();
  const markBridge = (pole: PoleNode) => {
    if (!free) freeBits();
    bridgeProtos.forEach(({ baseWidth: w, baseHeight: h }, pIdx) => {
      const { bits, counts } = free![pIdx]!;
      for (let ty = Math.max(0, pole.ty - h + 1); ty < Math.min(height, pole.ty + pole.height); ty++) {
        for (let tx = Math.max(0, pole.tx - w + 1); tx < Math.min(width, pole.tx + pole.width); tx++) {
          const word = ty * rowWords + (tx >>> 5);
          const bit = 1 << (tx & 31);
          if (!(bits[word]! & bit)) continue;
          bits[word]! &= ~bit;
          counts[(ty >>> blockShift) * rowWords + (tx >>> 5)]!--;
        }
      }
    });
  };

  /**
   * Top-left tiles of a bridge prototype in wire reach of a pole, as row spans `(dy, dxFrom, dxTo)` (interleaved) relative
   * to the pole, in the row-major order of the former `(2r + 1)²` window scan around it (`r = ceil(min(reach)) + 1`).
   * Depends only on the pole's size and reach and the prototype, so it is computed once per pole kind: `kindOf` numbers
   * the kinds (size and reach), and `spansFor(kind, pIdx)` reads the cache by number.
   */
  const kinds = new Map<string, number>();
  const kindPoles: PoleNode[] = [];
  const kindOf = (pole: Pick<PoleNode, 'width' | 'height' | 'reach'>): number => {
    const key = `${pole.width}:${pole.height}:${pole.reach}`;
    let kind = kinds.get(key);
    if (kind === undefined) {
      kind = kindPoles.length;
      kinds.set(key, kind);
      kindPoles.push({ id: 0, prototypeId: '', tx: 0, ty: 0, width: pole.width, height: pole.height, reach: pole.reach, degree: 0 });
    }
    return kind;
  };
  const bridgeKinds = bridgeProtos.map((proto) => kindOf({ width: proto.baseWidth, height: proto.baseHeight, reach: proto.wireReach ?? 0 }));
  const reachSpans: Array<Int32Array | undefined> = [];
  /** Per slot of `reachSpans`: the window's bounding box `(dyMin, dyMax, dxMin, dxMax)`. */
  const reachBoxes: Array<Int32Array | undefined> = [];
  const spansFor = (kind: number, pIdx: number): Int32Array => {
    const slot = kind * bridgeProtos.length + pIdx;
    let spans = reachSpans[slot];
    if (!spans) {
      const proto = bridgeProtos[pIdx]!;
      const origin = kindPoles[kind]!;
      const reach = proto.wireReach ?? 0;
      const radius = Math.ceil(Math.min(reach, origin.reach)) + 1;
      const probe: PoleNode = { id: 0, prototypeId: proto.id, tx: 0, ty: 0, width: proto.baseWidth, height: proto.baseHeight, reach, degree: 0 };
      const list: number[] = [];
      for (let dy = -radius; dy <= radius; dy++) {
        let from: number | undefined;
        for (let dx = -radius; dx <= radius + 1; dx++) {
          probe.tx = dx;
          probe.ty = dy;
          const inReach = dx <= radius && poleInReach(origin, probe);
          if (inReach && from === undefined) from = dx;
          if (!inReach && from !== undefined) {
            list.push(dy, from, dx - 1);
            from = undefined;
          }
        }
      }
      spans = Int32Array.from(list);
      reachSpans[slot] = spans;
      const box = Int32Array.of(spans[0] ?? 0, spans[spans.length - 3] ?? -1, 0x7fffffff, -0x80000000);
      for (let s = 0; s < spans.length; s += 3) {
        box[2] = Math.min(box[2]!, spans[s + 1]!);
        box[3] = Math.max(box[3]!, spans[s + 2]!);
      }
      reachBoxes[slot] = box;
    }
    return spans;
  };

  // Spatial buckets of the sink poles: a bridge state only tests sinks in its 3×3 neighbourhood of cells, which hold
  // every sink in wire reach (cell size > the longest reach + pole size). The lowest sink index among them is the
  // same pole the former linear `sinks.find(...)` returned, so results stay identical.
  const cellSize = Math.ceil(Math.max(longestReach, ...bridgeProtos.map((p) => p.wireReach ?? 0))) + 3;
  const firstSinkInReach = (sinks: readonly PoleNode[]) => {
    // Cells of the factory (plus a border ring) in a flat array; a sink outside that range goes to `outside`, which every
    // query also scans, so the lowest sink index in reach is found either way.
    const cols = Math.ceil(width / cellSize) + 2;
    const rows = Math.ceil(height / cellSize) + 2;
    const cells: Array<number[] | undefined> = new Array(cols * rows);
    const outside: number[] = [];
    sinks.forEach((sink, index) => {
      const cx = Math.floor(sink.tx / cellSize) + 1;
      const cy = Math.floor(sink.ty / cellSize) + 1;
      if (cx < 0 || cy < 0 || cx >= cols || cy >= rows) outside.push(index);
      else (cells[cy * cols + cx] ??= []).push(index);
    });
    return (pole: PoleNode): PoleNode | undefined => {
      const cx = Math.floor(pole.tx / cellSize) + 1;
      const cy = Math.floor(pole.ty / cellSize) + 1;
      let best = -1;
      for (let dy = -1; dy <= 1; dy++) {
        const y = cy + dy;
        if (y < 0 || y >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const x = cx + dx;
          if (x < 0 || x >= cols) continue;
          const cell = cells[y * cols + x];
          if (!cell) continue;
          for (const index of cell) {
            if ((best < 0 || index < best) && poleInReach(sinks[index]!, pole)) best = index;
          }
        }
      }
      for (const index of outside) {
        if ((best < 0 || index < best) && poleInReach(sinks[index]!, pole)) best = index;
      }
      return best < 0 ? undefined : sinks[best];
    };
  };

  /**
   * Breadth-first search for the shortest chain of new poles from a source pole to wire reach of a sink pole.
   * A state is tested against the sinks when it is generated rather than when it is dequeued: generation and
   * dequeue orders coincide, so the first hit is the same chain, but the rest of the BFS layer is not expanded.
   * Positions are tried in the order of the former window scan (`spansFor`, ascending bits of each row), skipping
   * those already visited or blocked word by word (`open`: free and not yet visited), so the chain is the same.
   * States live in flat arrays (position, prototype, kind, prior state; the first `sources.length` are the sources):
   * a generated position costs no object until the chain is found. Returns the source, the new poles from it on, and
   * the sink reached.
   *
   * The search is tried first with a limit on the chain (`bridgeBound`): a position from which even an unobstructed chain
   * is too long for the limit is marked visited, but not expanded. Every position that such a position would have claimed
   * is at least as hopeless, so the others keep their order and their prior state, and a chain found within any limit is
   * the one the unlimited search finds. A failed search is repeated with a longer limit, the last time without one.
   */
  const findBridge: BridgeSearch['find'] = (sources, sinks, spend) => {
    if (!sources.length) return undefined;
    const sinkNear = firstSinkInReach(sinks);
    if (spend) return searchBridge(sources, sinkNear, undefined, spend) as Bridge | undefined;
    const bound = bridgeBound(sources, sinks, width, height, bridgeProtos.map((proto) => proto.wireReach ?? 0));
    for (const slack of bridgeSlacks) {
      const found = searchBridge(sources, sinkNear, bound(slack));
      if (found !== 'limited') return found;
    }
    throw new Error('unreachable: the last bridge search has no limit');
  };

  const searchBridge = (sources: readonly PoleNode[], sinkNear: ReturnType<typeof firstSinkInReach>,
    hopeless: BridgeLimit | undefined, spend?: (positions: number) => void): Bridge | 'limited' | undefined => {
    let limited = false;
    const probes = bridgeProtos.map((proto): PoleNode => ({
      id: 0, prototypeId: proto.id, tx: 0, ty: 0, width: proto.baseWidth, height: proto.baseHeight, reach: proto.wireReach ?? 0, degree: 0
    }));
    const stateTx: number[] = sources.map((pole) => pole.tx);
    const stateTy: number[] = sources.map((pole) => pole.ty);
    const stateKind: number[] = sources.map(kindOf);
    /** Bridge prototype index of a new pole; -1 for a source. */
    const stateProto: number[] = sources.map(() => -1);
    const statePrior: number[] = sources.map(() => -1);
    /** New poles of the chain up to and including the state. */
    const stateDepth: number[] = sources.map(() => 0);
    const open = freeBits().map(({ bits }) => bits.slice());
    const openCounts = freeBits().map(({ counts }) => counts.slice());
    let head = 0;
    while (head < stateTx.length) {
      const state = head++;
      spend?.(1);
      const poleTx = stateTx[state]!;
      const poleTy = stateTy[state]!;
      const kind = stateKind[state]!;
      const depth = stateDepth[state]!;
      if (!depth && hopeless?.(sources[state]!, 0)) {
        limited = true;
        continue;
      }
      for (let pIdx = 0; pIdx < bridgeProtos.length; pIdx++) {
        const probe = probes[pIdx]!;
        const bits = open[pIdx]!;
        const counts = openCounts[pIdx]!;
        const w = probe.width;
        const h = probe.height;
        const maxY = height - h;
        const maxX = width - w;
        const spans = spansFor(kind, pIdx);
        // Nothing to try when every block under the window's bounding box has no open tile left.
        const box = reachBoxes[kind * bridgeProtos.length + pIdx]!;
        const yLo = Math.max(0, poleTy + box[0]!);
        const yHi = Math.min(maxY, poleTy + box[1]!);
        const wLo = Math.max(0, poleTx + box[2]!) >>> 5;
        const xHi = Math.min(maxX, poleTx + box[3]!);
        if (yLo > yHi || xHi < 0) continue;
        let any = false;
        for (let by = yLo >>> blockShift; by <= yHi >>> blockShift && !any; by++) {
          for (let wi = wLo; wi <= xHi >>> 5; wi++) {
            if (counts[by * rowWords + wi]) { any = true; break; }
          }
        }
        if (!any) continue;
        const from = kindPoles[kind]!;
        for (const inLine of passes) {
          // The same test by block row: rows of a block row with no open tile under the box are skipped.
          let blockRow = -1;
          let blockOpen = false;
          for (let s = 0; s < spans.length; s += 3) {
            const ty = poleTy + spans[s]!;
            if (ty < 0 || ty > maxY) continue;
            if (ty >>> blockShift !== blockRow) {
              blockRow = ty >>> blockShift;
              blockOpen = false;
              for (let wi = wLo; wi <= xHi >>> 5; wi++) {
                if (counts[blockRow * rowWords + wi]) { blockOpen = true; break; }
              }
            }
            if (!blockOpen) continue;
            const x0 = Math.max(0, poleTx + spans[s + 1]!);
            const x1 = Math.min(maxX, poleTx + spans[s + 2]!);
            if (x0 > x1) continue;
            const row = ty * rowWords;
            const lastWord = x1 >>> 5;
            for (let wi = x0 >>> 5; wi <= lastWord; wi++) {
              let word = bits[row + wi]!;
              if (wi === x0 >>> 5) word &= -1 << (x0 & 31);
              if (wi === lastWord) word &= -1 >>> (31 - (x1 & 31));
              while (word) {
                const bit = 31 - Math.clz32(word & -word);
                word &= word - 1;
                const tx = (wi << 5) | bit;
                if (inLine && Math.abs(2 * (tx - poleTx) + w - from.width) > 1 && Math.abs(2 * (ty - poleTy) + h - from.height) > 1) continue;
                // The new poles of the chain so far (not its source) must not overlap this one.
                let overlaps = false;
                for (let prior = state; statePrior[prior]! >= 0; prior = statePrior[prior]!) {
                  const other = probes[stateProto[prior]!]!;
                  const otherTx = stateTx[prior]!;
                  const otherTy = stateTy[prior]!;
                  if (tx < otherTx + other.width && otherTx < tx + w && ty < otherTy + other.height && otherTy < ty + h) {
                    overlaps = true;
                    break;
                  }
                }
                if (overlaps) continue;
                bits[row + wi]! &= ~(1 << bit);
                counts[(ty >>> blockShift) * rowWords + wi]!--;
                probe.tx = tx;
                probe.ty = ty;
                const end = sinkNear(probe);
                if (end) {
                  // The found position comes after every one still in the queue.
                  spend?.(stateTx.length - head + 1);
                  const chain: PoleNode[] = [{ ...probe }];
                  let prior = state;
                  for (; statePrior[prior]! >= 0; prior = statePrior[prior]!) {
                    chain.push({ ...probes[stateProto[prior]!]!, tx: stateTx[prior]!, ty: stateTy[prior]! });
                  }
                  return { start: sources[prior]!, chain: chain.reverse(), end };
                }
                if (hopeless?.(probe, depth + 1)) {
                  limited = true;
                  continue;
                }
                stateTx.push(tx);
                stateTy.push(ty);
                stateDepth.push(depth + 1);
                stateKind.push(bridgeKinds[pIdx]!);
                stateProto.push(pIdx);
                statePrior.push(state);
              }
            }
          }
        }
      }
    }
    return limited ? 'limited' : undefined;
  };


  return { find: findBridge, mark: markBridge };
}
