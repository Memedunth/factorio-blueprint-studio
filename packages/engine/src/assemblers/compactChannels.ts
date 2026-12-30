import type { CompactCorridor, SearchWindow } from './compactCorridor.js';
import { channelCell } from './compactCorridor.js';
import type { Point } from './compactFloorplan.js';

const cellArea = channelCell * channelCell;

/** What `CellHeap.pop` gives from an empty heap; a mouth outside the grid may start from a negative cell. */
const noCell = -0x80000000;

/** Binary heap of `(score, index)` pairs in ascending order, kept between searches. */
class CellHeap {
  private scores = new Float64Array(256);
  private indices = new Int32Array(256);
  private length = 0;

  clear(): void {
    this.length = 0;
  }

  push(score: number, index: number): void {
    if (this.length === this.scores.length) {
      const scores = new Float64Array(2 * this.length);
      scores.set(this.scores);
      this.scores = scores;
      const indices = new Int32Array(2 * this.length);
      indices.set(this.indices);
      this.indices = indices;
    }
    const { scores, indices } = this;
    let at = this.length++;
    while (at > 0) {
      const up = (at - 1) >> 1;
      if (scores[up]! < score || (scores[up]! === score && indices[up]! <= index)) break;
      scores[at] = scores[up]!;
      indices[at] = indices[up]!;
      at = up;
    }
    scores[at] = score;
    indices[at] = index;
  }

  /** Index of the smallest pair, or `noCell`; its score is in `score`. */
  pop(): number {
    if (!this.length) return noCell;
    const { scores, indices } = this;
    const top = indices[0]!;
    this.score = scores[0]!;
    const length = --this.length;
    const score = scores[length]!;
    const index = indices[length]!;
    let at = 0;
    for (;;) {
      let child = 2 * at + 1;
      if (child >= length) break;
      const right = child + 1;
      if (right < length && (scores[right]! < scores[child]! || (scores[right]! === scores[child]! && indices[right]! < indices[child]!))) child = right;
      if (scores[child]! > score || (scores[child]! === score && indices[child]! > index)) break;
      scores[at] = scores[child]!;
      indices[at] = indices[child]!;
      at = child;
    }
    scores[at] = score;
    indices[at] = index;
    return top;
  }

  score = 0;
}

const heap = new CellHeap();

/** Coarse cells of the cheapest channel from `from` to `to`, goal first; `undefined` when there is none. */
export type Channel = readonly number[];

/**
 * Coarse channel graph over the routing corridors. Each cell costs more the more of it is covered by blocks
 * and by already routed nets, so detailed searches are steered into wide, uncongested channels.
 */
export function channelBetween(corridor: CompactCorridor, from: Point, to: Point): Channel | undefined {
  const { columns, rows, capacity, usage } = corridor;
  const cell = ({ tx, ty }: Point) => Math.floor(ty / channelCell) * columns + Math.floor(tx / channelCell);
  const start = cell(from);
  const goal = cell(to);
  const count = columns * rows;
  const best = new Float64Array(count).fill(Infinity);
  const parent = new Int32Array(count).fill(-1);
  const done = new Uint8Array(count);
  best[start] = 0;
  heap.clear();
  heap.push(0, start);
  for (let index = heap.pop(); index !== noCell; index = heap.pop()) {
    if (done[index]) continue;
    done[index] = 1;
    if (index === goal) break;
    const score = heap.score;
    const x = index % columns;
    const y = (index - x) / columns;
    for (let side = 0; side < 4; side++) {
      let next: number;
      if (side === 0) {
        if (y === 0) continue;
        next = index - columns;
      } else if (side === 1) {
        if (x + 1 >= columns) continue;
        next = index + 1;
      } else if (side === 2) {
        if (y + 1 >= rows || x < 0) continue;
        next = index + columns;
      } else {
        if (x === 0) continue;
        next = index - 1;
      }
      // A cell costs at least one, so a neighbour that is already no dearer than that stays as it is.
      if (best[next]! <= score + 1) continue;
      const free = capacity[next]!;
      const cost = score + (free ? 1 + 3 * (1 - free / cellArea) + 4 * Math.min(1, usage[next]! / free) : 25);
      if (cost < best[next]!) {
        best[next] = cost;
        parent[next] = index;
        heap.push(cost, next);
      }
    }
  }
  if (!done[goal]) return undefined;
  const channel: number[] = [];
  for (let index = goal; index >= 0; index = index === start ? -1 : parent[index]!) channel.push(index);
  return channel;
}

/** Search window of the cells at most `dilation` away from the channel. */
export function windowAround({ columns, rows }: CompactCorridor, channel: Channel, dilation: number): SearchWindow {
  const cells = new Uint8Array(columns * rows);
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const index of channel) {
    const x = index % columns;
    const y = (index - x) / columns;
    const x0 = Math.max(0, x - dilation);
    const y0 = Math.max(0, y - dilation);
    const x1 = Math.min(columns, x + dilation + 1);
    const y1 = Math.min(rows, y + dilation + 1);
    for (let cy = y0; cy < y1; cy++) cells.fill(1, cy * columns + x0, cy * columns + x1);
    left = Math.min(left, x0);
    top = Math.min(top, y0);
    right = Math.max(right, x1);
    bottom = Math.max(bottom, y1);
  }
  return { left: left * channelCell, top: top * channelCell, right: right * channelCell, bottom: bottom * channelCell, cells };
}
