/**
 * The exact channel problem between two machine rows.
 *
 * A channel is a strip of `T` horizontal tracks: track 1 is next to the upper row (across the inserter row), `T` next
 * to the lower one. Tracks 0 and `T + 1` are the inserter rows themselves. A segment is a horizontal piece of a net
 * with known ends; only its track is unknown. Constraints:
 * - horizontal: two segments do not share a tile, the end of a dead-end belt does not run into another belt;
 * - vertical: a crossing from track `t` downwards takes one tile of the neighbouring track (underground entrance or
 *   exit), then goes under the rest while the underground length allows; two crossings in one column do not intersect;
 * - ports: an inserter takes from track 1 (regular) or 2 (long-handed) of its row, and all inserters on a face have
 *   enough columns;
 * - pipes of different fluids do not touch with open tiles.
 *
 * The search goes from the lower bound of `T` upwards with full backtracking, so the first `T` found is minimal for
 * these segments.
 */
export interface ArmPin {
  machine: number;
  side: 'top' | 'bottom';
  near: number;
  far: number;
  free: number;
}

export interface Stub {
  x: number;
  side: 'top' | 'bottom';
  /** Largest depth: how many foreign tracks lie between the segment's track and the row. */
  maxDepth: number;
  /** A machine fluid port right next to the row: on track 1 an open pipe in the inserter row connects it. */
  pin?: boolean;
}

export interface Segment {
  net: number;
  fluid: boolean;
  /** Outer columns. */
  a: number;
  b: number;
  /** The tile past a dead-end belt that the belt faces. */
  leak?: number;
  /** Pipes: branch columns (ascending); between them the pipe runs underground. */
  joints?: number[];
  /** Pipes: the edge the pipe runs to from the outer branch in underground pairs, with no open end (`pipeTail`). */
  tail?: number;
  arms: ArmPin[];
  /** Belts: columns of the machines with inserters of this net. Between them the belt may dive under a foreign crossing. */
  keep?: Array<[number, number]>;
  /** Maximum distance between the entrance and exit of an underground belt. */
  reach?: number;
  stubs: Stub[];
}

/** A net moving to another track of the same channel: column and the indices of the two segments. */
export interface Link {
  x: number;
  from: number;
  to: number;
}

export interface ChannelSolution {
  tracks: number;
  track: number[];
}

/** Tiles of the horizontal run of a pipe: open pipes and underground pairs between branches. */
export function pipeRun(joints: readonly number[], reach: number): Array<{ x: number; mouth?: 'E' | 'W' }> {
  const tiles: Array<{ x: number; mouth?: 'E' | 'W' }> = [];
  joints.forEach((x, index) => {
    tiles.push({ x });
    const next = joints[index + 1];
    if (next === undefined) return;
    let from = x + 1;
    while (next - from > 1) {
      const to = Math.min(next - 1, from + reach);
      tiles.push({ x: from, mouth: 'W' }, { x: to, mouth: 'E' });
      from = to + 1;
    }
    if (from < next) tiles.push({ x: from });
  });
  return tiles;
}

/**
 * A pipe run from the open tile `joint` (excluded) to `end` inclusive: underground pairs, so there are no open sides
 * between them or at the edge. Only a run one tile long is an open pipe.
 */
export function pipeTail(joint: number, end: number, reach: number): Array<{ x: number; mouth?: 'E' | 'W' }> {
  const step = Math.sign(end - joint);
  const length = Math.abs(end - joint);
  if (length === 1) return [{ x: end }];
  const [near, far] = step > 0 ? ['W', 'E'] as const : ['E', 'W'] as const;
  const tiles: Array<{ x: number; mouth?: 'E' | 'W' }> = [];
  for (let at = 1; at <= length;) {
    let to = Math.min(length, at + reach);
    if (length - to === 1) to--;
    tiles.push({ x: joint + step * at, mouth: near }, { x: joint + step * to, mouth: far });
    at = to + 1;
  }
  return tiles;
}

/** All tiles of a pipe run: between branches and to the edge `tail`. */
export function pipeTiles({ joints = [], tail }: Pick<Segment, 'joints' | 'tail'>, reach: number): Array<{ x: number; mouth?: 'E' | 'W' }> {
  const run = pipeRun(joints, reach);
  if (tail === undefined) return run;
  const joint = tail < joints[0]! ? joints[0]! : joints.at(-1)!;
  return tail === joint ? run : [...run, ...pipeTail(joint, tail, reach)];
}

/** Places where the belt may go underground: entrance, exit (ascending column); between them the track is free for foreign crossings. */
export function beltHops({ a, b, keep = [], reach = 0 }: Pick<Segment, 'a' | 'b' | 'keep' | 'reach'>): Array<[number, number]> {
  const hops: Array<[number, number]> = [];
  let from = a + 1;
  const gap = (end: number) => {
    while (end - from >= 2) {
      const to = Math.min(end, from + reach);
      if (to - from < 2) break;
      hops.push([from, to]);
      from = to + 1;
    }
  };
  for (const [lo, hi] of [...keep].sort((x, y) => x[0] - y[0])) {
    gap(Math.min(lo, b) - 1);
    from = Math.max(from, hi + 1);
  }
  gap(b - 1);
  return hops;
}

/**
 * The underground pipe pair distance the Rust kernel is built with (`crates/rows/src/channel.rs`, `PIPE_REACH`) and the
 * records in `tools/row-composer/parity/` are made with. The composer passes the `pipe-to-ground` distance from the
 * catalog to the solver; this one is only for a solver without a catalog (tests, replaying records).
 */
export const KERNEL_PIPE_REACH = 10;

interface Tile {
  track: number;
  lo: number;
  hi: number;
  open: boolean;
  /** A crossing tile: a foreign belt may pass under it. */
  stub?: boolean;
}

interface Shape {
  hops: Array<[number, number]>;
  /** Tiles by track; an empty track is `undefined`. */
  byTrack: Array<Tile[] | undefined>;
  open: Tile[];
  /** Vertical spans in a column: `[x, from, to]`. */
  spans: Array<[number, number, number]>;
  leak?: [number, number];
  track: number;
}

function shapeOf(segment: Segment, track: number, tracks: number, pipeReach: number): Shape | undefined {
  const tiles: Tile[] = [];
  const spans: Shape['spans'] = [];
  if (segment.fluid) {
    for (const { x, mouth } of pipeTiles(segment, pipeReach)) tiles.push({ track, lo: x, hi: x, open: !mouth });
  } else {
    tiles.push({ track, lo: segment.a, hi: segment.b, open: false });
  }
  for (const pin of segment.arms) {
    const depth = pin.side === 'top' ? track - 1 : tracks - track;
    if (depth > 1 || (depth ? pin.far : pin.near) > pin.free) return undefined;
  }
  for (const { x, side, maxDepth, pin } of segment.stubs) {
    const depth = side === 'top' ? track - 1 : tracks - track;
    if (depth > maxDepth) return undefined;
    const edge = side === 'top' ? 0 : tracks + 1;
    const next = side === 'top' ? track - 1 : track + 1;
    // A port on the neighbouring track is connected by one pipe; a deeper one by an underground pair with a mouth at the machine.
    tiles.push({ track: next, lo: x, hi: x, open: !!pin && depth === 0, stub: true });
    if (pin && depth > 0) tiles.push({ track: edge, lo: x, hi: x, open: false });
    spans.push(side === 'top' ? [x, edge, next] : [x, next, edge]);
  }
  const byTrack = Array.from<Tile[] | undefined>({ length: tracks + 2 });
  for (const tile of tiles) (byTrack[tile.track] ??= []).push(tile);
  return { byTrack, open: tiles.filter(({ open }) => open), spans, track, hops: segment.fluid ? [] : beltHops(segment), ...(segment.leak !== undefined && { leak: [track, segment.leak] as [number, number] }) };
}

function hits(shape: Shape, track: number, x: number): boolean {
  return !!shape.byTrack[track]?.some((tile) => tile.lo <= x && x <= tile.hi);
}

/** Whether a belt passes under the tile of a foreign crossing. */
const under = (hops: Shape['hops'], tile: Tile) => !!tile.stub && hops.some(([from, to]) => from < tile.lo && tile.lo < to);

function clash(a: Segment, sa: Shape, b: Segment, sb: Shape): boolean {
  // Underground pairs of different pipes on one track do not interleave: a mouth connects to the nearest opposing one.
  if (a.fluid && b.fluid && sa.track === sb.track && a.a <= b.b && b.a <= a.b) return true;
  // The hottest search loop: a shared tile is possible only on the same track, contact only between open pipes.
  for (let track = 0; track < sa.byTrack.length; track++) {
    const own = sa.byTrack[track];
    const others = sb.byTrack[track];
    if (!own || !others) continue;
    for (const p of own) for (const q of others) {
      if (p.lo <= q.hi && q.lo <= p.hi && !(p.lo < p.hi && under(sa.hops, q)) && !(q.lo < q.hi && under(sb.hops, p))) return true;
    }
  }
  if (a.net !== b.net) for (const p of sa.open) for (const q of sb.open) {
    const gap = p.track - q.track;
    if (gap <= 1 && gap >= -1 && Math.abs(gap) + Math.abs(p.lo - q.lo) === 1) return true;
  }
  if (a.fluid === b.fluid) {
    for (const [x, from, to] of sa.spans) for (const [y, start, end] of sb.spans) {
      if (x === y && from <= end && start <= to) return true;
    }
  }
  if (sa.leak && !b.fluid && hits(sb, ...sa.leak)) return true;
  return !!sb.leak && !a.fluid && hits(sa, ...sb.leak);
}

/** Inserters of two nets on one machine face share its columns. */
function armsFit(a: Segment, ta: number, b: Segment, tb: number, tracks: number): boolean {
  const count = (pin: ArmPin, track: number) => ((pin.side === 'top' ? track === 1 : track === tracks) ? pin.near : pin.far);
  return a.arms.every((p) => b.arms.every((q) => p.machine !== q.machine || p.side !== q.side
    || count(p, ta) + count(q, tb) <= p.free));
}

/** The most segments covering one column. */
function deepestOverlap(segments: readonly Segment[]): number {
  const starts = segments.map(({ a }) => a).sort((x, y) => x - y);
  const ends = segments.map(({ b }) => b).sort((x, y) => x - y);
  let best = 0;
  let ended = 0;
  starts.forEach((start, index) => {
    while (ends[ended]! < start) ended++;
    best = Math.max(best, index + 1 - ended);
  });
  return best;
}

function lowerBound(segments: readonly Segment[]): number {
  return Math.max(segments.length ? 1 : 0, deepestOverlap(segments.filter(({ fluid }) => !fluid)));
}

/** Outer columns of a segment including its crossings, branches and the tile past the dead end. */
function extentOf({ a, b, leak = a, joints = [], stubs }: Segment): [number, number] {
  let [lo, hi] = [Math.min(a, leak), Math.max(b, leak)];
  for (const x of joints) [lo, hi] = [Math.min(lo, x), Math.max(hi, x)];
  for (const { x } of stubs) [lo, hi] = [Math.min(lo, x), Math.max(hi, x)];
  return [lo, hi];
}

/**
 * Independent parts of a channel (segment numbers ascending): they share no column or neighbouring column and no
 * machine, so any tracks are compatible. A separate full search in each part gives the same tracks as a joint one: it
 * picks a segment by domain size and number, and a domain depends only on its own part. The trunk of a stack of many
 * workshop groups splits into as many parts.
 */
function independentParts(segments: readonly Segment[]): number[][] {
  const root = segments.map((_, index) => index);
  const find = (index: number): number => {
    let top = index;
    while (root[top] !== top) top = root[top] = root[root[top]!]!;
    return top;
  };
  const extents = segments.map((segment, index) => {
    const [lo, hi] = extentOf(segment);
    return { index, lo, hi };
  }).sort((p, q) => p.lo - q.lo || p.index - q.index);
  extents.reduce((last, next) => {
    // Open pipes also act on the neighbouring column.
    if (next.lo > last.hi + 1) return next;
    root[find(next.index)] = find(last.index);
    return next.hi > last.hi ? next : last;
  });
  const machines = new Map<number, number>();
  segments.forEach(({ arms }, index) => {
    for (const { machine } of arms) {
      const known = machines.get(machine);
      if (known === undefined) machines.set(machine, index);
      else root[find(index)] = find(known);
    }
  });
  const parts = new Map<number, number[]>();
  segments.forEach((_, index) => {
    const part = parts.get(find(index));
    if (part) part.push(index);
    else parts.set(find(index), [index]);
  });
  return [...parts.values()];
}

/**
 * Whether the ports have room with any number of tracks: only two tracks are reachable from a row, so one column takes
 * at most two nets with inserters on the same side, and of two nets on a machine face one takes a regular and the other
 * a long-handed inserter.
 */
function facesPossible(segments: readonly Segment[]): boolean {
  for (const side of ['top', 'bottom'] as const) {
    const own = segments.filter(({ arms }) => arms.some((pin) => pin.side === side));
    if (deepestOverlap(own) > 2) return false;
    const faces = new Map<number, ArmPin[]>();
    for (const { arms } of own) for (const pin of arms) if (pin.side === side) faces.set(pin.machine, [...(faces.get(pin.machine) ?? []), pin]);
    for (const [p, q] of faces.values()) {
      if (p && !q && Math.min(p.near, p.far) > p.free) return false;
      if (p && q && Math.min(p.near + q.far, p.far + q.near) > p.free) return false;
    }
  }
  return true;
}

export class ChannelLimitError extends Error {}

const bits = (mask: number) => {
  let count = 0;
  for (let rest = mask; rest; rest &= rest - 1) count++;
  return count;
};

/** Pair key multiplier; the pool holds at most `poolSize` segments so that the search does not eat up memory. */
const poolLimit = 1 << 20;
export const poolSize = 12_000;
const maxPairs = 1 << 17;
/** Largest `T` for which compatibility is cached; also the pair's slot in the shared array. */
const pairStride = 12;
/** The "row already computed" bit above the track bits. */
const knownRow = 1 << 15;

/**
 * The key the solver numbers segments by. The Rust kernel (`tools/row-composer/src/channelKernel.ts`) numbers by the
 * same key, so both solvers give segments the same numbers. The key omits `near`, `far`, `reach` and the right edge of
 * `keep`: a segment with the same key takes the data of the first one.
 */
export function segmentKey(segment: Segment): string {
  return `${segment.net}${segment.fluid ? 'f' : 'b'}${segment.a},${segment.b},${segment.leak ?? ''}/${segment.joints?.join('.') ?? ''}/${
    segment.arms.map((arm) => `${arm.machine}${arm.side[0]}${arm.free}`).join(',')}/${segment.keep?.map(([lo]) => lo).join('.') ?? ''}/${segment.stubs.map((stub) =>
    `${stub.x}${stub.side[0]}${stub.maxDepth}${stub.pin ?? ''}`).join(',')}${segment.tail === undefined ? '' : `/${segment.tail}`}`;
}

/** What the row composer takes from a solver: `ChannelSolver` below or the Rust kernel (`tools/row-composer/src/channelKernel.ts`). */
export interface ChannelBackend {
  /** The pool is full: the owner replaces the solver with a new one. */
  readonly full: boolean;
  intern(segment: Segment): number;
  solve(ids: readonly number[], links: readonly Link[], maxTracks: number, nodeLimit?: number): ChannelSolution | undefined;
  /** Frees kernel memory; the TypeScript solver holds no separate memory. */
  dispose?(): void;
}

/** Creates a solver; `pipeReach` is the underground pipe pair distance from the catalog (default `KERNEL_PIPE_REACH`). */
export type ChannelBackendFactory = (pipeReach?: number) => ChannelBackend;

let backend: ChannelBackendFactory = (pipeReach) => new ChannelSolver(pipeReach);

/** Which solver `RowRouter` and the top factory level create; without an argument, TypeScript again. */
export function useChannelBackend(create?: ChannelBackendFactory): void {
  backend = create ?? ((pipeReach) => new ChannelSolver(pipeReach));
}

export function newChannelSolver(pipeReach?: number): ChannelBackend {
  return backend(pipeReach);
}

/**
 * Synchronous work on the given solver: afterwards (also after an exception) the previous one is back. Without `create`,
 * the current one. This way the engine's row strategy uses the solver it was given without changing it for the rest of
 * the process.
 */
export function withChannelBackend<T>(create: ChannelBackendFactory | undefined, run: () => T): T {
  if (!create) return run();
  const previous = backend;
  backend = create;
  try {
    return run();
  } finally {
    backend = previous;
  }
}

/**
 * A solver with shared memory: the placement search meets the same segments and segment pairs over and over, so their
 * tiles and track compatibility are computed once. The cache does not affect the answer.
 */
export class ChannelSolver implements ChannelBackend {
  private readonly ids = new Map<string, number>();
  private readonly pool: Segment[] = [];
  private readonly extents: Array<[number, number]> = [];
  private readonly shapes: Array<Array<Array<Shape | undefined> | undefined>> = [];
  /** Pair key → its row in `masks`: one array instead of hundreds of thousands of small ones. */
  private readonly pairs = new Map<number, number>();
  private masks = new Uint16Array(1 << 12);

  constructor(private readonly pipeReach = KERNEL_PIPE_REACH) {}

  get full(): boolean {
    return this.pool.length >= poolSize;
  }

  intern(segment: Segment): number {
    const key = segmentKey(segment);
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.pool.length;
      this.ids.set(key, id);
      this.pool.push(segment);
      this.shapes.push([]);
      this.extents.push(extentOf(segment));
    }
    return id;
  }

  private shapesOf(id: number, tracks: number): Array<Shape | undefined> {
    return this.shapes[id]![tracks] ??= Array.from({ length: tracks }, (_, index) => shapeOf(this.pool[id]!, index + 1, tracks, this.pipeReach));
  }

  /** Tracks of segment `b` compatible with `a` on track `t` (from zero), as a bit mask. */
  private support(a: number, b: number, tracks: number, t: number): number {
    const key = (a * poolLimit + b) * 16 + tracks;
    let at = this.pairs.get(key);
    if (at === undefined) {
      if (this.pairs.size >= maxPairs) this.pairs.clear();
      at = this.pairs.size * pairStride;
      if (at + pairStride > this.masks.length) {
        const wider = new Uint16Array(2 * this.masks.length);
        wider.set(this.masks);
        this.masks = wider;
      }
      this.masks.fill(0, at, at + pairStride);
      this.pairs.set(key, at);
    }
    // A pair row is computed only when segment `a` actually tries track `t`.
    let mask = this.masks[at + t]!;
    if (!mask) {
      mask = knownRow;
      const [p, q] = [this.pool[a]!, this.pool[b]!];
      const shape = this.shapesOf(a, tracks)[t];
      const others = this.shapesOf(b, tracks);
      const [near, far] = [this.extents[a]!, this.extents[b]!];
      // Open pipes also act on the neighbouring column; further away segments do not see each other.
      const apart = near[1] + 1 < far[0] || far[1] + 1 < near[0];
      if (shape) for (let j = 0; j < tracks; j++) {
        if (others[j] && (apart || !clash(p, shape, q, others[j]!)) && armsFit(p, t + 1, q, j + 1, tracks)) mask |= 1 << j;
      }
      this.masks[at + t] = mask;
    }
    return mask & ~knownRow;
  }

  /**
   * The minimum number of tracks and the track of each segment; `undefined` if even `maxTracks` is too few. The search
   * is exhaustive; `nodeLimit` only cuts off the placement search (then `ChannelLimitError`, not a false "no solution").
   */
  solve(ids: readonly number[], links: readonly Link[], maxTracks: number, nodeLimit = Infinity): ChannelSolution | undefined {
    if (!ids.length) return { tracks: 0, track: [] };
    if (maxTracks > pairStride) throw new Error(`At most ${pairStride} tracks are supported`);
    const segments = ids.map((id) => this.pool[id]!);
    if (!facesPossible(segments)) return undefined;
    const budget = { left: nodeLimit };
    // Crossings and the node limit are shared by the whole channel.
    const parts = links.length || nodeLimit !== Infinity ? [] : independentParts(segments);
    for (let tracks = lowerBound(segments); tracks <= maxTracks; tracks++) {
      const track = parts.length > 1 ? this.assignParts(ids, parts, tracks, budget) : this.assign(ids, links, tracks, budget);
      if (track) return { tracks, track };
    }
    return undefined;
  }

  /**
   * Like `solve` without crossings, but every track count has its own node limit: a long proof that they are too few
   * does not eat up the search with a wider channel. So there may be more tracks than the minimum, and `undefined` does
   * not mean that there is no solution.
   */
  solveEach(ids: readonly number[], maxTracks: number, nodeLimit: number): ChannelSolution | undefined {
    if (!ids.length) return { tracks: 0, track: [] };
    const segments = ids.map((id) => this.pool[id]!);
    if (!facesPossible(segments)) return undefined;
    for (let tracks = lowerBound(segments); tracks <= Math.min(maxTracks, pairStride); tracks++) {
      try {
        const track = this.assign(ids, [], tracks, { left: nodeLimit });
        if (track) return { tracks, track };
      } catch (error) {
        if (!(error instanceof ChannelLimitError)) throw error;
      }
    }
    return undefined;
  }

  private assignParts(ids: readonly number[], parts: ReadonlyArray<readonly number[]>, tracks: number, budget: { left: number }): number[] | undefined {
    const track = new Array<number>(ids.length).fill(0);
    for (const part of parts) {
      const own = this.assign(part.map((index) => ids[index]!), [], tracks, budget);
      if (!own) return undefined;
      part.forEach((index, at) => { track[index] = own[at]!; });
    }
    return track;
  }

  /** Tracks for exactly `tracks`: backtracking search, domains are bit masks narrowed after every step. */
  private assign(ids: readonly number[], links: readonly Link[], tracks: number, budget: { left: number }): number[] | undefined {
    const size = ids.length;
    const shapes = ids.map((id) => this.shapesOf(id, tracks));
    const domains = shapes.map((row) => row.reduce((mask, shape, index) => (shape ? mask | (1 << index) : mask), 0));
    if (domains.some((domain) => !domain)) return undefined;
    const chosen = new Array<number>(size).fill(0);
    // Crossings between channel tracks: the tiles next to both ends depend on two tracks, so they are checked separately.
    const linksFit = (): boolean => {
      const spans: Array<[number, number, number]> = [];
      for (const { from, to, x } of links) {
        const [s, e] = [chosen[from]!, chosen[to]!];
        if (!s || !e) continue;
        if (Math.abs(s - e) > 8) return false;
        if (Math.abs(s - e) < 2) continue;
        const step = Math.sign(e - s);
        const span: [number, number] = [Math.min(s, e) + 1, Math.max(s, e) - 1];
        if (spans.some(([y, lo, hi]) => y === x && lo <= span[1] && span[0] <= hi)) return false;
        spans.push([x, ...span]);
        for (let index = 0; index < size; index++) {
          const at = chosen[index]!;
          if (!at) continue;
          const shape = shapes[index]![at - 1]!;
          if (hits(shape, s + step, x) || hits(shape, e - step, x)) return false;
          if (shape.leak && shape.leak[1] === x && (shape.leak[0] === s + step || shape.leak[0] === e - step)) return false;
          if (!this.pool[ids[index]!]!.fluid && shape.spans.some(([y, lo, hi]) => y === x && lo <= span[1] && span[0] <= hi)) return false;
        }
      }
      return true;
    };
    const search = (current: readonly number[], left: number): boolean => {
      if (!left) return true;
      if (--budget.left < 0) throw new ChannelLimitError();
      let index = -1;
      let fewest = Infinity;
      for (let candidate = 0; candidate < size; candidate++) {
        if (chosen[candidate]) continue;
        const count = bits(current[candidate]!);
        if (count < fewest) [index, fewest] = [candidate, count];
      }
      for (let t = 0; t < tracks; t++) {
        if (!(current[index]! & (1 << t))) continue;
        chosen[index] = t + 1;
        const next = [...current];
        let alive = !links.length || linksFit();
        for (let other = 0; other < size && alive; other++) {
          if (chosen[other]) continue;
          next[other] = next[other]! & this.support(ids[index]!, ids[other]!, tracks, t);
          alive = next[other] !== 0;
        }
        if (alive && search(next, left - 1)) return true;
        chosen[index] = 0;
      }
      return false;
    };
    return search(domains, size) ? chosen : undefined;
  }
}

/** One channel problem without a node limit. */
export function solveChannel(segments: readonly Segment[], links: readonly Link[] = [], maxTracks = 12): ChannelSolution | undefined {
  const solver = new ChannelSolver();
  return solver.solve(segments.map((segment) => solver.intern(segment)), links, maxTracks);
}
