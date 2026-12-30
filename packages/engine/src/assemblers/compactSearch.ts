import type { CardinalDir } from '@fbs/ir';
import { directionStep } from '../grid/fluidGeometry.js';
import type { Point } from './compactFloorplan.js';

export const directions = ['N', 'E', 'S', 'W'] as const;
export const dirIndex: Record<CardinalDir, number> = { N: 0, E: 1, S: 2, W: 3 };
export const stepX = [0, 1, 0, -1] as const;
export const stepY = [-1, 0, 1, 0] as const;
export const move = ({ tx, ty }: Point, dir: CardinalDir, length = 1): Point => ({
  tx: tx + directionStep[dir][0] * length, ty: ty + directionStep[dir][1] * length
});
export const distance = (a: Point, b: Point) => Math.abs(a.tx - b.tx) + Math.abs(a.ty - b.ty);
export const sameTile = (a: Point, b: Point) => a.tx === b.tx && a.ty === b.ty;
export const directionTo = (a: Point, b: Point): CardinalDir =>
  a.tx === b.tx ? (a.ty < b.ty ? 'S' : 'N') : (a.tx < b.tx ? 'E' : 'W');

export class CompactRoutingError extends Error {
  /** Raised while preparing junctions and mouths, before any route was searched. */
  prepare = false;
  /** Floorplan tiles where the failure happened (ports, mouths of the net that found no path); may be empty. */
  points: ReadonlyArray<{ tx: number; ty: number }> = [];
  constructor(readonly code: 'COMPACT_ROUTING_BUDGET' | 'COMPACT_ROUTING_UNREACHABLE', message: string) {
    super(`${message}. Switch to the modular book to export this plan.`);
  }
}

export class SearchBudget {
  private used = 0;
  constructor(private remaining: number, private readonly total?: SearchBudget) {}
  get exhausted(): boolean {
    return this.remaining < 0;
  }
  get spent(): number {
    return this.used;
  }
  /** A search must stay within both its local limit and all enclosing budgets. */
  get allowance(): number {
    return this.total ? Math.min(this.remaining, this.total.allowance) : this.remaining;
  }

  spend(amount = 1): void {
    this.remaining -= amount;
    this.used += amount;
    this.total?.spend(amount);
    if (this.exhausted) throw new CompactRoutingError('COMPACT_ROUTING_BUDGET', 'Compact factory routing exhausted its search budget');
  }
}

/** Tunnel role of a tile on a candidate path: 0 surface, 1 underground entry, 2 underground exit. */
export const Tunnel = { None: 0, Entry: 1, Exit: 2 } as const;
export type Tunnel = typeof Tunnel[keyof typeof Tunnel];

export interface SearchRules {
  readonly width: number;
  readonly height: number;
  readonly maxSpan: number;
  /** Heuristic inflation; 1 keeps A* optimal, larger values trade length for speed. */
  readonly weight: number;
  /** Fixed cost of an underground pair on top of its length. */
  readonly tunnel: number;
  /** Cost per covered tile on a tunnel, separate from the cost of constructing its two endpoints. */
  readonly tunnelStep?: number;
  readonly bend?: number;
  available(tile: number): boolean;
  surface(tile: number, incoming: number, outgoing: number, tunnel: Tunnel, previous: number): boolean;
  span(from: number, to: number, dir: number): boolean;
  /** Extra cost of stepping onto a tile, used for bundling and relaxed rip-up searches. */
  cost?(tile: number): number;
}

export interface SearchEnd { tile: number; dir: number }
export interface SearchResult { tiles: number[]; start: number; goal: number }

/** Reusable typed-array state for the A* search over directional tile states. */
export class SearchArena {
  private size = 0;
  private generation = 0;
  stamp = new Uint32Array(0);
  cost = new Float64Array(0);
  parent = new Int32Array(0);
  origin = new Int32Array(0);
  private heapState: number[] = [];
  private heapScore: number[] = [];
  private heapCost: number[] = [];

  reset(states: number): void {
    if (states > this.size) {
      this.size = states;
      this.stamp = new Uint32Array(states);
      this.cost = new Float64Array(states);
      this.parent = new Int32Array(states);
      this.origin = new Int32Array(states);
      this.generation = 0;
    }
    this.generation++;
    if (this.generation === 0xffffffff) {
      this.stamp.fill(0);
      this.generation = 1;
    }
    this.heapState.length = 0;
    this.heapScore.length = 0;
    this.heapCost.length = 0;
  }

  seen(state: number): boolean {
    return this.stamp[state] === this.generation;
  }

  mark(state: number, cost: number, parent: number, origin: number): void {
    this.stamp[state] = this.generation;
    this.cost[state] = cost;
    this.parent[state] = parent;
    this.origin[state] = origin;
  }

  /** Lower score first, deeper states first on ties, so plateaus resolve without a broad sweep. */
  private before(a: number, b: number): boolean {
    const { heapScore: score, heapCost: cost } = this;
    return score[a]! < score[b]! || (score[a] === score[b] && cost[a]! > cost[b]!);
  }

  private swap(a: number, b: number): void {
    const { heapState: state, heapScore: score, heapCost: cost } = this;
    [state[a], state[b]] = [state[b]!, state[a]!];
    [score[a], score[b]] = [score[b]!, score[a]!];
    [cost[a], cost[b]] = [cost[b]!, cost[a]!];
  }

  push(state: number, score: number, cost: number): void {
    let index = this.heapState.length;
    this.heapState.push(state);
    this.heapScore.push(score);
    this.heapCost.push(cost);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.before(index, parent)) break;
      this.swap(index, parent);
      index = parent;
    }
  }

  pop(): { state: number; cost: number } | undefined {
    const length = this.heapState.length;
    if (!length) return undefined;
    const state = this.heapState[0]!;
    const cost = this.heapCost[0]!;
    this.swap(0, length - 1);
    this.heapState.pop();
    this.heapScore.pop();
    this.heapCost.pop();
    let index = 0;
    for (;;) {
      const left = 2 * index + 1;
      if (left >= length - 1) break;
      let child = left;
      if (left + 1 < length - 1 && this.before(left + 1, left)) child = left + 1;
      if (!this.before(child, index)) break;
      this.swap(child, index);
      index = child;
    }
    return { state, cost };
  }
}

const opposite = (dir: number) => (dir + 2) & 3;

/**
 * Integer Manhattan A* with directional states (tile × arrival × exit flag) and straight underground jumps.
 * Returns `undefined` when no route exists inside the rules or when `limit` expansions were spent.
 */
export function findRoute(
  starts: readonly SearchEnd[], goals: readonly SearchEnd[], rules: SearchRules, budget: SearchBudget,
  arena: SearchArena, limit = Infinity
): SearchResult | undefined {
  if (!goals.length || !starts.length) return undefined;
  const { width, height, maxSpan, weight, tunnel } = rules;
  arena.reset(width * height * 8);
  const goalX = goals.map(({ tile }) => tile % width);
  const goalY = goals.map(({ tile }) => Math.floor(tile / width));
  const estimate = (tile: number) => {
    const x = tile % width;
    const y = (tile - x) / width;
    let best = Infinity;
    for (let index = 0; index < goalX.length; index++) {
      const value = Math.abs(x - goalX[index]!) + Math.abs(y - goalY[index]!);
      if (value < best) best = value;
    }
    return best;
  };
  const goalIndices = new Map<number, number[]>();
  goals.forEach(({ tile }, index) => {
    const indices = goalIndices.get(tile) ?? [];
    indices.push(index);
    goalIndices.set(tile, indices);
  });
  const admit = (tile: number, dir: number, exit: number, cost: number, parent: number, origin: number) => {
    const state = tile * 8 + dir * 2 + exit;
    if (arena.seen(state) && arena.cost[state]! <= cost) return;
    arena.mark(state, cost, parent, origin);
    arena.push(state, cost + weight * estimate(tile), cost);
  };
  starts.forEach(({ tile, dir }, origin) => {
    if (rules.available(tile)) admit(tile, dir, 0, 0, -1, origin);
  });
  let expansions = 0;
  for (let entry = arena.pop(); entry; entry = arena.pop()) {
    const { state, cost } = entry;
    if (arena.cost[state] !== cost) continue;
    budget.spend();
    if (++expansions > limit) return undefined;
    const tile = state >> 3;
    const arrival = (state >> 1) & 3;
    const exit = state & 1;
    const parentState = arena.parent[state]!;
    const previous = parentState < 0 ? -1 : parentState >> 3;
    const origin = arena.origin[state]!;
    const candidates = goalIndices.get(tile);
    const goal = candidates?.find((index) => {
      const { dir } = goals[index]!;
      return (!exit || dir === arrival) && rules.surface(tile, arrival, dir, exit ? Tunnel.Exit : Tunnel.None, previous);
    });
    if (goal !== undefined) {
      const tiles: number[] = [];
      for (let step = state; step >= 0; step = arena.parent[step]!) tiles.push(step >> 3);
      return { tiles: tiles.reverse(), start: origin, goal };
    }
    const x = tile % width;
    const y = (tile - x) / width;
    const startTile = starts[origin]!.tile;
    for (let dir = 0; dir < 4; dir++) {
      if (dir === opposite(arrival) || (exit && dir !== arrival)) continue;
      const nx = x + stepX[dir]!;
      const ny = y + stepY[dir]!;
      if (!rules.surface(tile, arrival, dir, exit ? Tunnel.Exit : Tunnel.None, previous)) {
        // A tunnel entrance exposes only its rear face and may fit where a surface pipe cannot.
        if (dir !== arrival || exit) continue;
      } else if (nx >= 0 && ny >= 0 && nx < width && ny < height) {
        const next = ny * width + nx;
        if (next !== startTile && rules.available(next)) {
          const step = cost + 1 + (dir === arrival ? 0 : rules.bend ?? 0.15) + (rules.cost?.(next) ?? 0);
          admit(next, dir, 0, step, state, origin);
        }
      }
      if (exit || dir !== arrival || !rules.surface(tile, arrival, dir, Tunnel.Entry, previous)) continue;
      for (let length = 2; length <= maxSpan; length++) {
        const ex = x + stepX[dir]! * length;
        const ey = y + stepY[dir]! * length;
        if (ex < 0 || ey < 0 || ex >= width || ey >= height) break;
        const end = ey * width + ex;
        // A tunnel exit keeps its direction: on a goal tile that needs another one it could only loop back onto itself.
        if (goalIndices.get(end)?.every((index) => goals[index]!.dir !== dir)) continue;
        if (!rules.span(tile, end, dir) || !rules.surface(end, dir, dir, Tunnel.Exit, tile)) continue;
        admit(end, dir, 1, cost + length * (rules.tunnelStep ?? 1) + tunnel + (rules.cost?.(end) ?? 0), state, origin);
      }
    }
  }
  return undefined;
}
