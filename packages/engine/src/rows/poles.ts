import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { PoleError } from './emitErrors.js';

/**
 * Poles of a row factory in time proportional to its length: every step looks only at nearby tiles. The selection rules
 * are the same as in a direct exhaustive search (`tests/invariants/row-pole-scaling.test.ts` keeps it as the reference).
 */

export interface Pole {
  x: number;
  y: number;
}

/** Points by grid squares: a rectangle query sees only the neighbouring squares. */
class PointGrid {
  private readonly cells = new Map<number, number[]>();

  constructor(private readonly points: readonly Pole[], private readonly cell: number) {
    points.forEach((_, index) => this.add(index));
  }

  private key(cx: number, cy: number): number {
    return cy * 2 ** 21 + cx;
  }

  add(index: number): void {
    const { x, y } = this.points[index]!;
    const key = this.key(Math.floor(x / this.cell), Math.floor(y / this.cell));
    const list = this.cells.get(key);
    if (list) list.push(index);
    else this.cells.set(key, [index]);
  }

  /** Whether `test` accepts at least one point in the squares touched by the rectangle: the caller checks the exact condition. */
  some(left: number, top: number, right: number, bottom: number, test: (index: number) => boolean): boolean {
    for (let cy = Math.floor(top / this.cell); cy <= Math.floor(bottom / this.cell); cy++) {
      for (let cx = Math.floor(left / this.cell); cx <= Math.floor(right / this.cell); cx++) {
        const list = this.cells.get(this.key(cx, cy));
        if (list?.some(test)) return true;
      }
    }
    return false;
  }

  /** Points within `reach` of point `from`, including itself. */
  eachWithin(from: number, reach: number, visit: (index: number, square: number) => void): void {
    const { x, y } = this.points[from]!;
    this.some(x - reach, y - reach, x + reach, y + reach, (index) => {
      const square = (this.points[index]!.x - x) ** 2 + (this.points[index]!.y - y) ** 2;
      if (square <= reach ** 2) visit(index, square);
      return false;
    });
  }
}

/** Free tiles, numbered in rows from left to right. */
class FreeTiles {
  readonly count: number;
  /** Tile → free tile number or −1. */
  private readonly indexOf: Int32Array;
  /** Free tile number → tile. */
  private readonly tileOf: Int32Array;
  /** Half width of the wire circle in the row at distance `dy`. */
  private readonly spans: number[];

  constructor(tiles: ReadonlyMap<number, unknown>, private readonly width: number, private readonly height: number, reach: number) {
    const taken = new Uint8Array(width * height);
    for (const tile of tiles.keys()) taken[tile] = 1;
    this.indexOf = new Int32Array(width * height).fill(-1);
    let count = 0;
    for (let tile = 0; tile < taken.length; tile++) if (!taken[tile]) this.indexOf[tile] = count++;
    this.count = count;
    this.tileOf = new Int32Array(count);
    this.indexOf.forEach((index, tile) => { if (index >= 0) this.tileOf[index] = tile; });
    const step = Math.floor(reach);
    this.spans = Array.from({ length: step + 1 }, (_, dy) => {
      let span = step;
      while (span * span + dy * dy > reach ** 2) span--;
      return span;
    });
  }

  pole(index: number): Pole {
    const tile = this.tileOf[index]!;
    return { x: tile % this.width, y: Math.floor(tile / this.width) };
  }

  /** Number of free tile (x, y) or −1; the tile must lie inside the blueprint. */
  at(x: number, y: number): number {
    return this.indexOf[y * this.width + x]!;
  }

  /** Free tiles within wire reach of (cx, cy), by ascending number. */
  eachNear(cx: number, cy: number, visit: (index: number) => void): void {
    const step = this.spans.length - 1;
    for (let y = Math.max(0, cy - step); y <= Math.min(this.height - 1, cy + step); y++) {
      const span = this.spans[Math.abs(y - cy)]!;
      const last = y * this.width + Math.min(this.width - 1, cx + span);
      for (let tile = y * this.width + Math.max(0, cx - span); tile <= last; tile++) {
        const index = this.indexOf[tile]!;
        if (index >= 0) visit(index);
      }
    }
  }

  eachNearTile(index: number, visit: (index: number) => void): void {
    const tile = this.tileOf[index]!;
    this.eachNear(tile % this.width, Math.floor(tile / this.width), visit);
  }
}

/** Min-priority queue (binary heap). */
class MinQueue {
  private readonly items: number[] = [];

  push(value: number): void {
    const { items } = this;
    let at = items.length;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (items[parent]! <= value) break;
      items[at] = items[parent]!;
      at = parent;
    }
    items[at] = value;
  }

  pop(): number | undefined {
    const { items } = this;
    const first = items[0];
    const last = items.pop();
    if (last === undefined || !items.length) return first;
    let at = 0;
    for (;;) {
      let child = 2 * at + 1;
      if (child >= items.length) break;
      if (child + 1 < items.length && items[child + 1]! < items[child]!) child++;
      if (items[child]! >= last) break;
      items[at] = items[child]!;
      at = child;
    }
    items[at] = last;
    return first;
  }
}

interface Consumer {
  tx: number;
  ty: number;
  width: number;
  height: number;
}

/**
 * Poles go into free tiles: greedy coverage of consumers, then connecting poles along the shortest chain. The layout does
 * not reserve places for them; if there are not enough free tiles, it is a blueprint error, not a silent omission.
 */
export function placePoles(entities: ReadonlyArray<Omit<PlacedEntity, 'id'>>, tiles: ReadonlyMap<number, unknown>, width: number, height: number,
  catalog: IGameDataCatalog, poleId: string, existing: readonly Pole[] = []): Pole[] {
  const { powerSupplyRadius, wireReach } = catalog.getEntity(poleId);
  const radius = powerSupplyRadius!;
  const reach = wireReach!;
  const poles: Pole[] = [...existing];
  const grid = new PointGrid(poles, Math.floor(reach) + 1);
  const covers = ({ x, y }: Pole, item: Consumer) => item.tx < x + 0.5 + radius && item.tx + item.width > x + 0.5 - radius
    && item.ty < y + 0.5 + radius && item.ty + item.height > y + 0.5 - radius;
  const covered = (item: Consumer) => grid.some(item.tx - radius - 1, item.ty - radius - 1, item.tx + item.width + radius, item.ty + item.height + radius,
    (index) => covers(poles[index]!, item));
  const powered = new Map<string, boolean>();
  const open: Consumer[] = [];
  for (const { prototypeId, tx, ty, dir } of entities) {
    let electric = powered.get(prototypeId);
    if (electric === undefined) powered.set(prototypeId, electric = (catalog.getEntity(prototypeId).electricPowerKW ?? 0) > 0);
    if (!electric) continue;
    const item = { tx, ty, ...getEntityFootprint(catalog.getEntity(prototypeId), dir) };
    if (!covered(item)) open.push(item);
  }
  let free: FreeTiles | undefined;
  const freeTiles = () => free ??= new FreeTiles(tiles, width, height, reach);
  if (open.length) {
    coverConsumers(open, poles, freeTiles(), (item, visit) => {
      for (let y = Math.max(0, Math.floor(item.ty - radius - 1)); y <= Math.min(height - 1, Math.ceil(item.ty + item.height + radius)); y++) {
        for (let x = Math.max(0, Math.floor(item.tx - radius - 1)); x <= Math.min(width - 1, Math.ceil(item.tx + item.width + radius)); x++) {
          const index = freeTiles().at(x, y);
          if (index >= 0 && covers({ x, y }, item)) visit(index);
        }
      }
    });
    for (let index = existing.length; index < poles.length; index++) grid.add(index);
  }
  joinPoles(poles, grid, reach, freeTiles);
  return poles;
}

/**
 * Greedy coverage: each time the pole with the most still uncovered consumers, on a tie the one whose wire reaches an
 * existing pole, then the first by tile number. Scores are maintained incrementally only for tiles near consumers.
 */
function coverConsumers(open: readonly Consumer[], poles: Pole[], free: FreeTiles, eachCover: (item: Consumer, visit: (index: number) => void) => void): void {
  /** Consumer → tiles it is visible from, and the reverse. */
  const seenFrom = open.map((item) => {
    const list: number[] = [];
    eachCover(item, (index) => list.push(index));
    return list;
  });
  const sees = new Map<number, number[]>();
  seenFrom.forEach((list, item) => {
    for (const index of list) {
      const known = sees.get(index);
      if (known) known.push(item);
      else sees.set(index, [item]);
    }
  });
  const gain = new Map([...sees].map(([index, items]): [number, number] => [index, items.length]));
  const touching = new Set<number>();
  const touch = ({ x, y }: Pole, changed?: (index: number) => void) => free.eachNear(x, y, (index) => {
    if (!sees.has(index) || touching.has(index)) return;
    touching.add(index);
    changed?.(index);
  });
  for (const pole of poles) touch(pole);
  const value = (index: number) => (gain.get(index) ? 2 * gain.get(index)! + Number(touching.has(index)) : 0);
  // Queue key: higher score first, then lower number. Stale keys are filtered out when popped.
  let top = 0;
  for (const count of gain.values()) top = Math.max(top, 2 * count + 1);
  const queue = new MinQueue();
  const offer = (index: number) => { if (gain.get(index)) queue.push((top - value(index)) * free.count + index); };
  for (const index of sees.keys()) offer(index);
  const left = new Set(open.keys());
  while (left.size) {
    let best = -1;
    for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
      const index = key % free.count;
      if (value(index) !== top - Math.floor(key / free.count)) continue;
      best = index;
      break;
    }
    if (best < 0) throw new PoleError(`${left.size} consumers have no free tile for a pole`, left.size);
    const pole = free.pole(best);
    poles.push(pole);
    const changed = new Set<number>();
    for (const item of sees.get(best)!) {
      if (!left.delete(item)) continue;
      for (const index of seenFrom[item]!) {
        gain.set(index, gain.get(index)! - 1);
        changed.add(index);
      }
    }
    touch(pole, (index) => changed.add(index));
    for (const index of changed) offer(index);
  }
}

/**
 * Connection: while the network is disconnected, a chain through free tiles is added from the first part (with pole 0) to
 * the nearest other one. Among the shortest chains the first by tile numbers is taken, counting from the first part: it
 * is the one a wave search finds, where a wave is a queue by predecessor number and tile.
 *
 * The part only grows, so distances to it only decrease: the search does not restart every time, and the `depth` of each
 * tile is corrected near new poles. Distances are kept up to `horizon`, the farthest wave already needed.
 */
function joinPoles(poles: Pole[], grid: PointGrid, reach: number, freeTiles: () => FreeTiles): void {
  const joined = new Set<number>();
  /** Poles that joined the first part together with `start`. */
  const absorb = (start: number): number[] => {
    if (joined.has(start)) return [];
    joined.add(start);
    const added = [start];
    for (const index of added) {
      grid.eachWithin(index, reach, (other) => {
        if (joined.has(other)) return;
        joined.add(other);
        added.push(other);
      });
    }
    return added;
  };
  if (!poles.length) throw new PoleError('Power poles cannot be joined', 1);
  let fresh = absorb(0);
  if (joined.size === poles.length) return;

  const free = freeTiles();
  /** How many poles outside the first part reach the tile. */
  const goals = new Int32Array(free.count);
  poles.forEach(({ x, y }, index) => { if (!joined.has(index)) free.eachNear(x, y, (tile) => { goals[tile]!++; }); });
  const unseen = 0x7fffffff;
  /** Tile wave: 0 is next to the first part. */
  const depth = new Int32Array(free.count).fill(unseen);
  /** Wave → target tiles that once had it; stale ones are filtered out when read. */
  const reached: number[][] = [[]];
  let horizon = 0;
  /** Tiles of wave `horizon` not yet expanded; also with stale ones. */
  let frontier: number[] = [];
  const lower = (tile: number, value: number, wave: number[]) => {
    if (depth[tile]! <= value) return;
    depth[tile] = value;
    wave.push(tile);
    if (goals[tile]) reached[value]!.push(tile);
  };
  const expand = (wave: readonly number[], from: number): number[] => {
    const next: number[] = [];
    for (const tile of wave) if (depth[tile] === from) free.eachNearTile(tile, (other) => lower(other, from + 1, next));
    return next;
  };
  const extend = (added: readonly number[]) => {
    let wave: number[] = [];
    for (const index of added) free.eachNear(poles[index]!.x, poles[index]!.y, (tile) => lower(tile, 0, wave));
    for (let level = 0; level < horizon; level++) wave = expand(wave, level);
    for (const tile of wave) frontier.push(tile);
  };
  /** Targets of the nearest wave that has any; waves are computed further until targets are found. */
  const nearest = (): { level: number; found: number[] } => {
    for (let level = 0; ; level++) {
      if (level > horizon) {
        reached.push([]);
        frontier = expand(frontier, horizon);
        horizon++;
        if (!frontier.length) throw new PoleError('Power poles cannot be joined', 1);
      }
      const found = reached[level]!.filter((tile) => depth[tile] === level && goals[tile]);
      reached[level] = found;
      if (found.length) return { level, found };
    }
  };

  for (;;) {
    extend(fresh);
    const { level, found } = nearest();
    // Back from the targets: tiles of every wave with the fewest steps left to a target; then forward, each time the first by number.
    const layers: Array<ReadonlySet<number>> = [new Set(found)];
    for (let at = level - 1; at >= 0; at--) {
      const layer = new Set<number>();
      for (const tile of layers[0]!) free.eachNearTile(tile, (other) => { if (depth[other] === at) layer.add(other); });
      layers.unshift(layer);
    }
    const chain: number[] = [];
    for (const layer of layers) {
      let first = -1;
      if (!chain.length) for (const tile of layer) first = first < 0 ? tile : Math.min(first, tile);
      else free.eachNearTile(chain.at(-1)!, (tile) => { if (first < 0 && layer.has(tile)) first = tile; });
      chain.push(first);
    }
    const base = poles.length;
    // The chain is appended from the target to the first part.
    for (const tile of chain.reverse()) {
      poles.push(free.pole(tile));
      grid.add(poles.length - 1);
    }
    fresh = [];
    for (let index = base; index < poles.length; index++) for (const added of absorb(index)) {
      fresh.push(added);
      if (added < base) free.eachNear(poles[added]!.x, poles[added]!.y, (tile) => { goals[tile]!--; });
    }
    if (joined.size === poles.length) return;
  }
}

/** Spanning tree of copper wires by increasing length: at most five wires per pole. */
export function wirePoles(poles: readonly Pole[], catalog: IGameDataCatalog, poleId: string): Array<[number, number]> {
  const reach = catalog.getEntity(poleId).wireReach!;
  const root = poles.map((_, index) => index);
  const find = (index: number): number => {
    let top = index;
    while (root[top] !== top) top = root[top] = root[root[top]!]!;
    return top;
  };
  const degree = poles.map(() => 0);
  const edges: Array<{ i: number; j: number; d: number }> = [];
  const grid = new PointGrid(poles, Math.floor(reach) + 1);
  poles.forEach((_, i) => grid.eachWithin(i, reach, (j, d) => { if (j > i) edges.push({ i, j, d }); }));
  edges.sort((a, b) => a.d - b.d || a.i - b.i || a.j - b.j);
  const wires: Array<[number, number]> = [];
  for (const { i, j } of edges) {
    const [a, b] = [find(i), find(j)];
    if (a === b || degree[i]! >= 5 || degree[j]! >= 5) continue;
    root[a] = b;
    degree[i]!++;
    degree[j]!++;
    wires.push([i, j]);
  }
  return wires;
}
