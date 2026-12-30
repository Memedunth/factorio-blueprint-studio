import { plainExp, plainRoot } from '../plainMath.js';
import { RowRouter } from '../route.js';
import type { Placement, Routing, UndergroundReach } from '../route.js';
import type { RowProblem } from '../model.js';

export interface SearchOptions {
  /** Annealing moves for one row count (by groups; another third by single machines). */
  steps: number;
  minRows: number;
  maxRows: number;
  /** Initial order of machine rows (`M`) and beacon rows (`B`) for a problem with `RowProblem.beaconRows`; replaces `minRows` and `maxRows`. */
  pattern?: string;
  seed: number;
  /** The most identical machines in a row the search moves together. */
  group?: number;
  /** Cost of an extra channel segment in tracks (`joint.ts` only). */
  dropped?: number;
  /** How many times more than a consumer takes must flow past it (`StoredPlacement.passing`, `joint.ts` only). */
  passing?: number;
  /**
   * How many flaws a solvable layout has when really built: consumers without a pole or validator errors; 0 means the
   * blueprint is ready. `joint.ts` only. The answer must depend only on the arguments, otherwise the same seed gives
   * another blueprint.
   */
  defects?: (placement: Placement, routing: Routing) => number;
  /**
   * Cost of a path flaw, tracks (`FLAW_TRACKS`), and the largest gap a move leaves before a machine (2). `joint.ts` only.
   * A workshop with many pipes (`flying-robot-frame`) converges with 25 and 4 together with `dropped` 25.
   */
  flaw?: number;
  gap?: number;
  /**
   * Maximum repair rounds of an unsolvable layout (up to 20, a third of `steps` each); without the field or 0, no repair.
   * `joint.ts` only.
   */
  repair?: number;
  /**
   * Width of the stack the workshop goes into, with or without the trunk margin: the area is counted at least at this
   * width, so the search lays the workshop wider and lower. Without the field, the workshop's own area. `joint.ts` only.
   */
  span?: number;
  /** Moves of the polishing that counts flaws (`defects`); without the field, `POLISH_STEPS`. `joint.ts` only. */
  polish?: number;
  /**
   * Only together with a ready layout (`from`): a new annealing around it before polishing, start temperature a share of
   * its cost. After it the last layout goes on, not the best: the best would mostly be the given one again.
   */
  heat?: number;
  /** Time limit: `true` stops annealing and the search returns the best found. The placement is stored as data. */
  stop?: () => boolean;
}

export interface SearchResult {
  placement: Placement;
  routing: Routing;
  channelProblems: number;
  evaluated: number;
  abandoned: number;
}

/** Generator with an explicit seed: the same request gives the same layout. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Share of moves in which nets start from the paths of the current placement. */
const keepChoices = 0.8;

/** Search state: rows of unit groups; a group is consecutive machines of one recipe. */
export interface State {
  rows: number[][];
  groups: readonly (readonly number[])[];
  flipped: boolean[];
  swapped: boolean[];
  padLeft: number;
  padRight: number;
  gaps?: readonly number[];
  /** Numbers of the beacon rows: these rows are empty (`Placement.beaconRows`). */
  beaconRows?: readonly number[];
}

export const copyState = (state: State): State => ({ ...state, rows: state.rows.map((row) => [...row]), flipped: [...state.flipped], swapped: [...state.swapped] });
export const expand = ({ rows, groups, flipped, swapped, padLeft, padRight, gaps, beaconRows }: State): Placement => ({
  rows: rows.map((row) => row.flatMap((id) => groups[id]!)), flipped, swapped, padLeft, padRight, ...(gaps && { gaps }), ...(beaconRows && { beaconRows })
});
/** Whether a machine row was left without any machine. */
export const hollow = ({ rows, beaconRows }: State): boolean => rows.some((row, index) => !row.length && !beaconRows?.includes(index));

/** State with beacon rows at the `B` positions: machine rows are filled in turn. */
export function patternState(problem: RowProblem, pattern: string, size: number): State {
  if (!/^[MB]*M[MB]*$/.test(pattern)) throw new Error(`Row pattern ${pattern}: expected M and B`);
  const start = startState(problem, pattern.replaceAll('B', '').length, size);
  const lines = [...start.rows];
  return {
    ...start, rows: [...pattern].map((kind) => (kind === 'B' ? [] : lines.shift()!)), padLeft: 2, padRight: 2,
    beaconRows: [...pattern].flatMap((kind, row) => (kind === 'B' ? [row] : []))
  };
}

function groupUnits(problem: RowProblem, size: number): number[][] {
  const groups: number[][] = [];
  const byKind = new Map<string, number[]>();
  for (const { id, machines } of problem.units) {
    const key = machines.map((machine) => problem.machines[machine]!.kind).map(({ id: kind, solids }) => `${kind}/${solids.map(({ net }) => net).join(',')}`).join('+');
    byKind.set(key, [...(byKind.get(key) ?? []), id]);
  }
  for (const units of byKind.values()) {
    // A direct insertion pair needs near tracks on both sides of the row: two in succession block each other's supply.
    const parts = problem.units[units[0]!]!.direct ? units.length : Math.ceil(units.length / size);
    for (let part = 0; part < parts; part++) {
      groups.push(units.slice(Math.round(part * units.length / parts), Math.round((part + 1) * units.length / parts)));
    }
  }
  return groups;
}

/** Search start: groups of identical machines in a run, rows of roughly equal width, every other row reversed. */
export function startState(problem: RowProblem, rows: number, size: number): State {
  const groups = groupUnits(problem, size);
  const widths = groups.map((units) => units.reduce((sum, unit) => sum + problem.units[unit]!.width, 0));
  const total = widths.reduce((sum, width) => sum + width, 0);
  const lines: number[][] = Array.from({ length: rows }, () => []);
  let passed = 0;
  widths.forEach((width, id) => {
    lines[Math.min(rows - 1, Math.floor((passed + width / 2) / total * rows))]!.push(id);
    passed += width;
  });
  lines.forEach((line, row) => {
    if (row % 2) line.reverse();
  });
  return { rows: lines, groups, flipped: problem.machines.map(() => false), swapped: problem.units.map(() => false), padLeft: 1, padRight: 1 };
}

/** A random placement move: swap, move, row reversal, margins, group rotation or pair mirroring. */
export function placementMoves(problem: RowProblem, random: () => number): (state: State) => void {
  const pick = (size: number) => Math.floor(random() * size);
  const tall = problem.units.some(({ height }) => height > 3);
  const turnable = problem.units.filter(({ machines }) => tall
    || machines.some((id) => problem.machines[id]!.kind.rotatable && problem.machines[id]!.kind.fluids.length));
  const directs = problem.units.filter(({ direct }) => direct).map(({ id }) => id);
  return (state: State) => {
    const { rows } = state;
    const lines = [...rows.keys()].filter((row) => !state.beaconRows?.includes(row));
    const line = () => lines[pick(lines.length)]!;
    const spot = () => {
      const row = line();
      return { row, index: pick(Math.max(1, rows[row]!.length)) };
    };
    const roll = random();
    if (roll < 0.36) {
      const a = spot();
      const b = spot();
      const [x, y] = [rows[a.row]![a.index], rows[b.row]![b.index]];
      if (x === undefined || y === undefined) return;
      rows[a.row]![a.index] = y;
      rows[b.row]![b.index] = x;
    } else if (roll < 0.72) {
      const a = spot();
      const [id] = rows[a.row]!.splice(a.index, 1);
      if (id === undefined) return;
      const row = random() < 0.4 ? a.row : line();
      rows[row]!.splice(pick(rows[row]!.length + 1), 0, id);
    } else if (roll < 0.78) {
      const a = spot();
      const block = rows[a.row]!.splice(a.index, 2 + pick(3));
      const row = line();
      if (random() < 0.5) block.reverse();
      rows[row]!.splice(pick(rows[row]!.length + 1), 0, ...block);
    } else if (roll < 0.81) {
      rows[line()]!.reverse();
    } else if (roll < 0.85) {
      const [a, b] = [line(), line()];
      [rows[a], rows[b]] = [rows[b]!, rows[a]!];
    } else if (roll < 0.89) {
      // The outer machine of beacon rows needs beacons past the row end.
      const pads = state.beaconRows ? 7 : 4;
      if (random() < 0.5) state.padLeft = pick(pads);
      else state.padRight = pick(pads);
    } else if (roll < 0.97 && turnable.length) {
      const { machines } = turnable[pick(turnable.length)]!;
      const [first] = machines;
      // The whole group rotates together so that identical ports stay on one face.
      const group = state.groups.find((units) => units.some((unit) => problem.units[unit]!.machines.includes(first!)))!;
      for (const unit of group) for (const id of problem.units[unit]!.machines) state.flipped[id] = !state.flipped[id];
    } else if (directs.length) {
      const id = directs[pick(directs.length)]!;
      state.swapped[id] = !state.swapped[id];
    }
  };
}

/**
 * Row and machine order by annealing with an explicit seed. The cost is the real area after exact channel solving, not an
 * estimate; belt length only separates equal areas. First groups of identical machines move, then single machines.
 */
export function searchPlacement(problem: RowProblem, reach: UndergroundReach, options: SearchOptions): SearchResult {
  const router = new RowRouter(problem, reach);
  const random = seededRandom(options.seed);
  const mutate = placementMoves(problem, random);
  let evaluated = 0;
  let best: { state: State; routing: Routing } | undefined;
  const better = (routing: Routing, than: Routing) => (routing.feasible !== than.feasible ? routing.feasible : routing.cost < than.cost - 1e-9);

  const anneal = (start: State, steps: number, heat: number): { state: State; routing: Routing } => {
    let current = start;
    let routing = router.route(expand(current));
    let local = { state: copyState(current), routing };
    let hot = heat * routing.cost;
    const cooling = plainRoot(0.004, steps);
    for (let step = 0; step < steps && !options.stop?.(); step++, hot *= cooling) {
      const next = copyState(current);
      mutate(next);
      if (next.rows.some((row) => !row.length)) continue;
      // Now and then paths are chosen anew: otherwise the search would stay within the old choice.
      const hints = random() < keepChoices ? new Map(routing.nets.map(({ net, choice }) => [net, choice])) : undefined;
      const trial = router.route(expand(next), 0, Math.max(routing.draft!, routing.cost) + 2 * hot, hints);
      evaluated++;
      if (trial.cost > routing.cost && random() >= plainExp((routing.cost - trial.cost) / hot)) continue;
      current = next;
      routing = trial;
      if (better(routing, local.routing)) local = { state: copyState(current), routing };
    }
    const refined = router.route(expand(local.state), 3);
    return better(refined, local.routing) ? { state: local.state, routing: refined } : local;
  };

  for (let rows = options.minRows; rows <= options.maxRows; rows++) {
    const start = startState(problem, rows, options.group ?? 4);
    const { groups } = start;
    let found = anneal(start, options.steps, 0.1);
    if (groups.length < problem.units.length) {
      const single: State = { ...copyState(found.state), rows: expand(found.state).rows, groups: problem.units.map(({ id }) => [id]) };
      const tuned = anneal(single, Math.ceil(options.steps / 3), 0.02);
      if (better(tuned.routing, found.routing)) found = tuned;
    }
    if (!best || better(found.routing, best.routing)) best = found;
  }
  return { placement: expand(best!.state), routing: best!.routing, channelProblems: router.solved, evaluated, abandoned: router.abandoned };
}
