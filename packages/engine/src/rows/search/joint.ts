import { ABSENT_TRACKS, DROPPED_TRACKS, FLAW_TRACKS, JointRouter } from '../jointRouter.js';
import type { Leg, Selection } from '../jointRouter.js';
import type { RowProblem } from '../model.js';
import type { Placement, Routing, UndergroundReach } from '../route.js';
import { plainLog, plainRoot } from '../plainMath.js';
import { copyState, expand, hollow, patternState, placementMoves, seededRandom, startState } from './place.js';
import type { SearchOptions, SearchResult, State } from './place.js';

/**
 * Joint annealing of placement and paths. The router (`JointRouter`) and the replay of recorded paths live in the engine
 * (`packages/engine/src/rows/jointRouter.ts`); here there is only the seeded search.
 */

export interface JointResult extends SearchResult {
  selection: Selection;
}

/** Polishing a solvable layout: moves (unless `SearchOptions.polish` says otherwise), cost of one flaw in tiles, start temperature. */
export const POLISH_STEPS = 10_000;
const defectCost = 80;
const polishHeat = 40;
/** Repair: start temperature of a round (share of cost) and by how much all flaws get more expensive each round. */
const repairHeat = 0.2;
const repairPrice = 1.5;
/** Share of placement moves that change the empty columns before a machine. */
const gapMoves = 0.2;
/** Share of moves that change a path, not the placement. */
const pathMoves = 0.8;

/** Share of placement moves that move, add or remove a beacon row. */
const bandMoves = 0.08;

/** A beacon row move; machine rows stay in the same order. Returns the new number of every machine row. */
export function moveBands(state: State, random: () => number): Map<number, number> | undefined {
  const pick = (size: number) => Math.floor(random() * size);
  const bands = state.rows.map((_, row) => state.beaconRows!.includes(row));
  const kinds: Array<number | undefined> = bands.map((band, row) => (band ? undefined : row));
  const own = bands.flatMap((band, row) => (band ? [row] : []));
  const roll = random();
  if (roll < 0.6 && own.length) {
    const at = own[pick(own.length)]!;
    kinds.splice(at, 1);
    kinds.splice(Math.max(0, Math.min(kinds.length, at + (random() < 0.5 ? 1 : -1))), 0, undefined);
  } else if (roll < 0.8 && own.length > 1) kinds.splice(own[pick(own.length)]!, 1);
  else kinds.splice(pick(kinds.length + 1), 0, undefined);
  if (kinds.some((kind, row) => kind === undefined && row && kinds[row - 1] === undefined)) return undefined;
  state.rows = kinds.map((kind) => (kind === undefined ? [] : state.rows[kind]!));
  state.beaconRows = kinds.flatMap((kind, row) => (kind === undefined ? [row] : []));
  return new Map(kinds.flatMap((kind, row) => (kind === undefined ? [] : [[kind, row] as const])));
}

/** Paths after `moveBands`: every port stays on its face; a pass whose ports ended up in different channels is split. */
export function renumber(joint: JointRouter, before: Placement, { belts, pipes }: Selection, moved: ReadonlyMap<number, number>, rows: number): Selection {
  const { units } = joint.problem;
  const rowOf = new Map(before.rows.flatMap((ids, row) => ids.flatMap((id) => units[id]!.machines.map((machine) => [machine, row] as const))));
  return {
    belts: belts.map((legs, net) => legs?.flatMap((leg) => {
      const parts = new Map<number, Leg>();
      for (const pin of leg.pins) {
        const row = rowOf.get(joint.router.pinsByNet[net]!.solids[pin]!.machine)!;
        const channel = moved.get(row)! + leg.channel - row;
        const part = parts.get(channel) ?? { ...leg, channel, pins: [] };
        part.pins.push(pin);
        parts.set(channel, part);
      }
      return [...parts.values()];
    })),
    pipes: pipes.map((pipe) => {
      if (!pipe) return pipe;
      const shifts = new Array<number>(rows).fill(0);
      pipe.shifts.forEach((shift, row) => { if (moved.has(row)) shifts[moved.get(row)!] = shift; });
      return { ...pipe, shifts };
    })
  };
}

/** Annealing of the placement together with paths; the same seed gives the same blueprint. */
export function searchJoint(problem: RowProblem, reach: UndergroundReach, options: SearchOptions,
  /** A ready placement with paths: instead of search, annealing around it (`heat`) and polishing. */
  from?: { placement: Placement; selection: Selection }): JointResult {
  const { dropped = DROPPED_TRACKS, flaw = FLAW_TRACKS } = options;
  /** All unsolvability costs multiplied by `times`. */
  const priced = (times: number) => new JointRouter(problem, reach, Math.floor(dropped * times), options.passing, Math.floor(flaw * times),
    Math.floor(ABSENT_TRACKS * times), options.span);
  const usual = priced(1);
  let joint = usual;
  const routers = [usual];
  if (options.heat && !from) throw new Error('heat needs a layout to start from');
  const random = seededRandom(options.seed);
  const polishSteps = options.polish ?? POLISH_STEPS;
  const move = placementMoves(problem, random);
  const mutate = (state: State) => {
    if (random() >= gapMoves) return move(state);
    const gaps = problem.units.map(({ id }) => state.gaps?.[id] ?? 0);
    gaps[Math.floor(random() * gaps.length)] = random() < 0.5 ? 0 : 1 + Math.floor(random() * (options.gap ?? 2));
    state.gaps = gaps;
  };
  /** A neighbouring placement with paths carried over; `undefined` if the move failed. */
  const neighbour = ({ state: old, selection }: Pick<Found, 'state' | 'selection'>): Pick<Found, 'state' | 'selection'> | undefined => {
    const state = copyState(old);
    let chosen = selection;
    if (state.beaconRows && random() < bandMoves) {
      const moved = moveBands(state, random);
      if (!moved) return undefined;
      chosen = renumber(joint, expand(old), selection, moved, state.rows.length);
    } else mutate(state);
    if (hollow(state)) return undefined;
    return { state, selection: joint.carry(chosen, expand(state), random) };
  };
  let evaluated = 0;
  interface Found { state: State; selection: Selection; routing: Routing }
  const better = (a: Routing, b: Routing) => (a.feasible !== b.feasible ? a.feasible : a.cost < b.cost - 1e-9);

  const anneal = (start: State, selection: Selection, steps: number, heat: number, last = false): Found => {
    let current: Found = { state: start, selection, routing: joint.evaluate(expand(start), selection) };
    let local = current;
    let hot = heat * current.routing.cost;
    const cooling = plainRoot(0.004, steps);
    for (let step = 0; step < steps && !options.stop?.(); step++, hot *= cooling) {
      let { state, selection: chosen } = current;
      if (random() < pathMoves) {
        const varied = joint.vary(expand(state), chosen, current.routing, random);
        if (!varied) continue;
        chosen = varied;
      } else {
        const next = neighbour(current);
        if (!next) continue;
        ({ state, selection: chosen } = next);
      }
      // The acceptance threshold is known before scoring, so a hopeless layout is rejected on the first channels.
      const routing = joint.evaluate(expand(state), chosen, current.routing.cost - hot * plainLog(random()));
      evaluated++;
      if (!routing) continue;
      current = { state, selection: chosen, routing };
      if (better(routing, local.routing)) local = current;
    }
    return last ? current : local;
  };

  /**
   * A solvable layout is not yet a blueprint: poles may have no free tile next to some inserters. A short annealing around
   * it counts the flaws of real construction (`defects`) in the cost and looks for the smallest area without flaws.
   */
  const polish = (start: Found, defects: NonNullable<SearchOptions['defects']>): Found => {
    let current = { ...start, flaws: defects(expand(start.state), start.routing) };
    let local = current;
    let hot = polishHeat;
    const cooling = plainRoot(0.02, polishSteps);
    for (let step = 0; step < polishSteps && !options.stop?.(); step++, hot *= cooling) {
      let { state, selection: chosen } = current;
      if (random() < pathMoves) chosen = joint.vary(expand(state), chosen, current.routing, random) ?? chosen;
      else {
        const next = neighbour(current);
        if (!next) continue;
        ({ state, selection: chosen } = next);
      }
      const limit = current.routing.cost + defectCost * current.flaws - hot * plainLog(random());
      const routing = joint.evaluate(expand(state), chosen, limit);
      evaluated++;
      if (!routing?.feasible) continue;
      const flaws = defects(expand(state), routing);
      if (routing.cost + defectCost * flaws > limit) continue;
      current = { state, selection: chosen, routing, flaws };
      if (flaws < local.flaws || (flaws === local.flaws && routing.cost < local.routing.cost - 1e-9)) local = current;
    }
    return local;
  };

  const single = (found: Found): Found => ({ ...found, state: { ...found.state, rows: expand(found.state).rows, groups: problem.units.map(({ id }) => [id]) } });
  /**
   * A failed search mostly ends with a dense layout lacking room for one segment, and at a constant cost stays in it: the
   * penalty pays off by height. Every round reheats the layout and makes all flaws more expensive.
   */
  const repair = (found: Found): Found => {
    let times = 1;
    for (let round = 0; round < (options.repair ?? 0) && !found.routing.feasible; round++) {
      times *= repairPrice;
      routers.push(joint = priced(times));
      found = anneal(single(found).state, found.selection, Math.ceil(options.steps / 3), repairHeat);
    }
    joint = usual;
    // The cost is compared with other row counts, so an unsolvable layout has the ordinary one again.
    return found.routing.feasible ? found : { ...found, routing: joint.evaluate(expand(found.state), found.selection) };
  };

  let best: Found | undefined;
  if (from) {
    const state: State = { ...from.placement, groups: problem.units.map(({ id }) => [id]) };
    best = { state, selection: from.selection, routing: joint.evaluate(from.placement, from.selection) };
    if (options.heat) best = repair(anneal(best.state, best.selection, options.steps, options.heat, true));
    if (options.defects && best.routing.feasible) best = polish(best, options.defects);
  } else for (let rows = options.minRows; rows <= (options.pattern ? options.minRows : options.maxRows); rows++) {
    const start = options.pattern ? patternState(problem, options.pattern, options.group ?? 4) : startState(problem, rows, options.group ?? 4);
    let found = anneal(start, joint.initial(expand(start)), options.steps, 0.1);
    if (start.groups.length < problem.units.length) {
      const tuned = anneal(single(found).state, found.selection, Math.ceil(options.steps / 3), 0.02);
      if (better(tuned.routing, found.routing)) found = tuned;
    }
    if (options.repair) found = repair(found);
    if (options.defects && found.routing.feasible) found = polish(single(found), options.defects);
    if (!best || better(found.routing, best.routing)) best = found;
  }
  return {
    placement: expand(best!.state), selection: best!.selection, routing: best!.routing,
    channelProblems: routers.reduce((sum, { router }) => sum + router.solved, 0), evaluated,
    abandoned: routers.reduce((sum, { router }) => sum + router.abandoned, 0)
  };
}
