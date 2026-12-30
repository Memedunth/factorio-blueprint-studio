/**
 * Pole placement as a separate covering subproblem. The stack, inserters and beacons are already fixed: the fewest poles
 * with one period are needed which, repeated in every period, power all entities of a strip of three periods without
 * help from outside and form a single wire network. The subproblem is not a branch of the cell search: it has its own
 * node counter and limit, and its answers are cached.
 *
 * The search is exact: iterative deepening on the number of poles, at each step the entity powered by the fewest
 * candidates (ties broken by lower index), the branches are those candidates by increasing index, pruning by the lower
 * bound "unpowered / largest coverage of one candidate". The first set found is the smallest and always the same.
 */
export interface PoweredBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PoleProblem {
  /** Powered entities of a strip of `periods` periods. */
  powered: readonly PoweredBox[];
  /** Candidates of one period (repeated in each). */
  candidates: ReadonlyArray<{ x: number; y: number }>;
  periodWidth: number;
  periods: number;
  pole: { width: number; supplyRadius: number; wireReach: number };
  maxPoles: number;
  nodeLimit: number;
}

export interface PoleAnswer {
  poles?: Array<{ x: number; y: number }>;
  nodes: number;
  /** The node limit is exhausted: the answer "none" is not proven. */
  truncated: boolean;
}

export function solvePoles(problem: PoleProblem): PoleAnswer {
  const { powered, candidates, periodWidth: W, periods, pole } = problem;
  const radius = 2 * pole.supplyRadius;
  const ps = pole.width;
  const covers = (px: number, py: number, e: PoweredBox) => {
    const cx = 2 * px + ps, cy = 2 * py + ps;
    return 2 * e.x < cx + radius && 2 * (e.x + e.w) > cx - radius && 2 * e.y < cy + radius && 2 * (e.y + e.h) > cy - radius;
  };
  const masks = candidates.map((candidate) => powered.map((entity) => {
    for (let period = 0; period < periods; period++) if (covers(period * W + candidate.x, candidate.y, entity)) return true;
    return false;
  }));
  const coveringFor = powered.map((_, index) => masks.flatMap((mask, c) => (mask[index] ? [c] : [])));
  if (coveringFor.some((list) => list.length === 0)) return { nodes: 0, truncated: false };
  const widest = Math.max(...masks.map((mask) => mask.filter(Boolean).length));
  const reach = 2 * pole.wireReach;
  const count = new Array<number>(powered.length).fill(0);
  const chosen: number[] = [];
  let nodes = 0;
  let truncated = false;

  const search = (size: number): number[] | undefined => {
    if (++nodes > problem.nodeLimit) {
      truncated = true;
      return undefined;
    }
    let pick = -1;
    let uncovered = 0;
    for (let index = 0; index < powered.length; index++) {
      if (count[index]! > 0) continue;
      uncovered++;
      if (pick < 0 || coveringFor[index]!.length < coveringFor[pick]!.length) pick = index;
    }
    if (pick < 0) {
      const combo = [...chosen].sort((a, b) => a - b);
      const points = Array.from({ length: periods }, (_, period) => combo.map((c) => ({
        x: 2 * (period * W + candidates[c]!.x) + ps, y: 2 * candidates[c]!.y + ps
      }))).flat();
      return connected(points, reach) ? combo : undefined;
    }
    if (chosen.length + Math.ceil(uncovered / widest) > size) return undefined;
    for (const c of coveringFor[pick]!) {
      if (chosen.includes(c)) continue;
      chosen.push(c);
      masks[c]!.forEach((hit, index) => { if (hit) count[index]!++; });
      const found = search(size);
      masks[c]!.forEach((hit, index) => { if (hit) count[index]!--; });
      chosen.pop();
      if (found || truncated) return found;
    }
    return undefined;
  };
  for (let size = 1; size <= problem.maxPoles; size++) {
    const found = search(size);
    if (found) return { poles: found.map((c) => candidates[c]!), nodes, truncated: false };
    if (truncated) break;
  }
  return { nodes, truncated };
}

export function connected(points: ReadonlyArray<{ x: number; y: number }>, reach: number): boolean {
  if (points.length === 0) return false;
  const seen = new Set<number>([0]);
  const queue = [0];
  while (queue.length) {
    const a = queue.shift()!;
    for (let b = 0; b < points.length; b++) {
      if (seen.has(b)) continue;
      const pa = points[a]!, pb = points[b]!;
      if ((pa.x - pb.x) ** 2 + (pa.y - pb.y) ** 2 <= reach ** 2) {
        seen.add(b);
        queue.push(b);
      }
    }
  }
  return seen.size === points.length;
}
