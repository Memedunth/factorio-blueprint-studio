import { bottom, bounds, height, layoutKey, right, width } from './compactFloorplan.js';
import type { Placed, Planner, Unit } from './compactFloorplan.js';

/**
 * Probe: what block placement alone could win before any routing. Pure and deterministic:
 * no clock, no randomness, ties broken by unit id. Not used by the composer.
 *
 * - `compactLayout` — longest-path compaction along x, then y, with the channel widths of the layout's tier: a block
 *   moves west (north) until it meets a block it shares rows (columns) with, as `Planner.separated` requires. It closes
 *   the packing holes the greedy `pack` leaves; `tightenFloorplan` only removes strips empty along the whole plan.
 * - `measureLayout` — footprint with perimeter margins, wire cost and the critical chains: the blocks whose widths and
 *   channels add up to the footprint's width (height).
 * - `searchLayouts` — first-improvement local search over the placement order and the quarter turn of every block
 *   (moves in a fixed order: turn, swap, move), each candidate placed by `Planner.placeSequence` and compacted, cost
 *   the compacted area with margins, then wire. Bounded by checked positions (`nodes`), not by time.
 */

type Axis = 'x' | 'y';

const start = (p: Placed, axis: Axis) => axis === 'x' ? p.tx : p.ty;
const size = (p: Placed, axis: Axis) => axis === 'x' ? width(p) : height(p);
const end = (p: Placed, axis: Axis) => axis === 'x' ? right(p) : bottom(p);
const byId = (a: Placed, b: Placed) => a.unit.id < b.unit.id ? -1 : a.unit.id > b.unit.id ? 1 : 0;

/** Whether `a` and `b` keep the channel of their tier between them across `axis` (so they may share lines along it). */
function apartAcross(planner: Planner, a: Placed, b: Placed, axis: Axis): boolean {
  if (axis === 'x') return b.ty >= bottom(a) + planner.clearY(a, b) || a.ty >= bottom(b) + planner.clearY(b, a);
  return b.tx >= right(a) + planner.clearX(a, b) || a.tx >= right(b) + planner.clearX(b, a);
}

const clear = (planner: Planner, a: Placed, b: Placed, axis: Axis) => axis === 'x' ? planner.clearX(a, b) : planner.clearY(a, b);

/** Ray penalty of `p` against every other block of `layout` (a block in front of another's perimeter port, or of its own). */
function raysOf(planner: Planner, layout: readonly Placed[], index: number, p: Placed): number {
  let cost = 0;
  for (const [k, other] of layout.entries()) if (k !== index) cost += planner.rays(p, other);
  return cost;
}

function compactAxis(planner: Planner, layout: readonly Placed[], axis: Axis): Placed[] {
  const order = layout.map((_, index) => index)
    .sort((i, j) => start(layout[i]!, axis) - start(layout[j]!, axis) || byId(layout[i]!, layout[j]!));
  const result = layout.map((p) => ({ ...p }));
  const done: number[] = [];
  const at = (p: Placed, value: number): Placed => axis === 'x' ? { ...p, tx: value } : { ...p, ty: value };
  for (const b of order) {
    let position = 0;
    for (const a of done) {
      // Constrained only by the blocks it is not already kept apart from across the axis (in the current layout).
      if (apartAcross(planner, result[a]!, result[b]!, axis)) continue;
      position = Math.max(position, end(result[a]!, axis) + clear(planner, result[a]!, result[b]!, axis));
    }
    // Never move in front of a perimeter port more than where it stood: the first position from the lower bound
    // towards the old one that blocks no more ports than the old one does now.
    const old = start(result[b]!, axis);
    const allowed = raysOf(planner, result, b, result[b]!);
    while (position < old && raysOf(planner, result, b, at(result[b]!, position)) > allowed) position++;
    result[b] = at(result[b]!, position);
    done.push(b);
  }
  return result;
}

/** Longest-path compaction along x, then y; the result starts at (0, 0) and stays separated. */
export function compactLayout(planner: Planner, layout: readonly Placed[]): Placed[] {
  const box = bounds(layout);
  const shifted = layout.map((p) => ({ ...p, tx: p.tx - box.left, ty: p.ty - box.top }));
  return compactAxis(planner, compactAxis(planner, shifted, 'x'), 'y');
}

export interface LayoutMeasure {
  width: number;
  height: number;
  area: number;
  wire: number;
  /** Ray penalty: blocks standing in front of perimeter ports (as in `Planner.total`). */
  rays: number;
  /** Footprint lengths of the blocks between the margins (without margins) and of the longest chain along each axis. */
  box: { width: number; height: number };
  chain: { width: number; height: number };
  /** Unit ids of the critical chains, west to east and north to south. */
  chainX: string[];
  chainY: string[];
  margins: { N: number; E: number; S: number; W: number };
}

function chainOf(planner: Planner, layout: readonly Placed[], axis: Axis): { length: number; ids: string[] } {
  const order = layout.map((_, index) => index)
    .sort((i, j) => start(layout[i]!, axis) - start(layout[j]!, axis) || byId(layout[i]!, layout[j]!));
  const dist = new Map<number, number>();
  const prev = new Map<number, number>();
  for (const [k, b] of order.entries()) {
    let best = 0;
    for (const a of order.slice(0, k)) {
      const pa = layout[a]!;
      const pb = layout[b]!;
      if (apartAcross(planner, pa, pb, axis) || end(pa, axis) > start(pb, axis)) continue;
      const value = dist.get(a)! + size(pa, axis) + clear(planner, pa, pb, axis);
      if (value > best) {
        best = value;
        prev.set(b, a);
      }
    }
    dist.set(b, best);
  }
  let last = order[0]!;
  for (const b of order) if (dist.get(b)! + size(layout[b]!, axis) > dist.get(last)! + size(layout[last]!, axis)) last = b;
  const ids: string[] = [];
  for (let at: number | undefined = last; at !== undefined; at = prev.get(at)) ids.unshift(layout[at]!.unit.id);
  return { length: dist.get(last)! + size(layout[last]!, axis), ids };
}

/** What the search ranks by: footprint with margins, wire and rays (the critical chains are measured only for the best). */
type SearchMeasure = Omit<LayoutMeasure, 'chain' | 'chainX' | 'chainY'>;

function measureCost(planner: Planner, layout: readonly Placed[]): SearchMeasure {
  const box = bounds(layout);
  const margins = planner.margins(layout);
  const w = box.right - box.left + margins.W + margins.E;
  const h = box.bottom - box.top + margins.N + margins.S;
  let rays = 0;
  for (let index = 0; index < layout.length; index++) {
    for (let other = index + 1; other < layout.length; other++) rays += planner.rays(layout[index]!, layout[other]!);
  }
  return { width: w, height: h, area: w * h, wire: planner.wireTotal(layout), rays, margins,
    box: { width: box.right - box.left, height: box.bottom - box.top } };
}

function withChains(planner: Planner, layout: readonly Placed[], measure: SearchMeasure): LayoutMeasure {
  const x = chainOf(planner, layout, 'x');
  const y = chainOf(planner, layout, 'y');
  return { ...measure, chain: { width: x.length, height: y.length }, chainX: x.ids, chainY: y.ids };
}

export function measureLayout(planner: Planner, layout: readonly Placed[]): LayoutMeasure {
  return withChains(planner, layout, measureCost(planner, layout));
}

export interface SearchOutcome {
  /** Distinct compacted layouts, best first (area, then wire, then key). */
  best: Array<{ placed: Placed[]; measure: LayoutMeasure }>;
  evaluations: number;
  improvements: number;
  nodes: number;
}

interface Genome { order: Unit[]; turns: number[] }

/**
 * Local search from each start layout (its placement order and turns), the node budget split evenly between the
 * starts. Keeps the `keep` best distinct compacted layouts seen.
 */
export function searchLayouts(planner: Planner, starts: ReadonlyArray<readonly Placed[]>, nodeBudget: number, keep = 4): SearchOutcome {
  const counter = { nodes: 0 };
  let evaluations = 0;
  let improvements = 0;
  const seen = new Map<string, { placed: Placed[]; measure: SearchMeasure }>();
  // Rays above the limit (the fewest any compacted start has) count first: a smaller layout must not block more ports.
  let limit = Infinity;
  const better = (a: SearchMeasure, b: SearchMeasure) =>
    Math.max(0, a.rays - limit) - Math.max(0, b.rays - limit) || a.area - b.area || a.wire - b.wire;
  const evaluate = ({ order, turns }: Genome) => {
    evaluations++;
    const placed = compactLayout(planner, planner.placeSequence(order, turns, counter));
    const measure = measureCost(planner, placed);
    const key = layoutKey(placed);
    if (!seen.has(key)) seen.set(key, { placed, measure });
    return measure;
  };
  // The compacted starts are candidates too, so the search never reports worse than plain compaction.
  for (const layout of starts) {
    const placed = compactLayout(planner, layout);
    const measure = measureCost(planner, placed);
    limit = Math.min(limit, measure.rays);
    const key = layoutKey(placed);
    if (!seen.has(key)) seen.set(key, { placed, measure });
  }
  const share = Math.floor(nodeBudget / Math.max(1, starts.length));
  for (const [index, layout] of starts.entries()) {
    const limit = Math.min(nodeBudget, share * (index + 1));
    let current: Genome = { order: layout.map(({ unit }) => unit), turns: layout.map(({ turn }) => turn) };
    let cost = evaluate(current);
    const n = current.order.length;
    search: while (counter.nodes < limit) {
      const moves: Genome[] = [];
      for (let i = 0; i < n; i++) for (let t = 0; t < current.order[i]!.variants.length; t++) {
        if (t !== current.turns[i]) moves.push({ order: current.order, turns: current.turns.map((turn, k) => k === i ? t : turn) });
      }
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const order = [...current.order];
        const turns = [...current.turns];
        [order[i], order[j]] = [order[j]!, order[i]!];
        [turns[i], turns[j]] = [turns[j]!, turns[i]!];
        moves.push({ order, turns });
      }
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        if (j === i || j === i + 1) continue;
        const order = [...current.order];
        const turns = [...current.turns];
        const [unit] = order.splice(i, 1);
        const [turn] = turns.splice(i, 1);
        const at = j > i ? j - 1 : j;
        order.splice(at, 0, unit!);
        turns.splice(at, 0, turn!);
        moves.push({ order, turns });
      }
      for (const move of moves) {
        if (counter.nodes >= limit) break search;
        const measure = evaluate(move);
        if (better(measure, cost) < 0) {
          current = move;
          cost = measure;
          improvements++;
          continue search;
        }
      }
      break;
    }
  }
  const best = [...seen.entries()]
    .sort(([ka, a], [kb, b]) => better(a.measure, b.measure) || (ka < kb ? -1 : ka > kb ? 1 : 0))
    .slice(0, keep).map(({ 1: { placed, measure } }) => ({ placed, measure: withChains(planner, placed, measure) }));
  return { best, evaluations, improvements, nodes: counter.nodes };
}

/** Variant (c.1, b'): the existing `Planner.improve` repeated until it stops paying, then compaction. */
export function improveLayout(planner: Planner, layout: readonly Placed[], rounds = 20): Placed[] {
  let current = [...layout];
  let cost = planner.total(current);
  for (let round = 0; round < rounds; round++) {
    const next = planner.improve(current);
    const nextCost = planner.total(next);
    if (nextCost >= cost) break;
    current = next;
    cost = nextCost;
  }
  return compactLayout(planner, current);
}
