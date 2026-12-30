import type { IGameDataCatalog } from '@fbs/ir';
import {
  RAIL_UNITS_PER_TILE, buildJunctionTrack, buildRailBlocks, buildRailLayout, findRailPath, listFarTurns, listSignalSlots,
  railLayoutProblem, railTrafficKernel, searchRailSignals,
  type FarTurn, type JunctionTrack, type JunctionTrackOptions, type RailDriveSide, type RailJunctionKind, type SignalPlace
} from '@fbs/engine';
import { BLOCK_MARGIN_TILES, TRAFFIC_SETS, catalog as vanilla, flowParams, type FlowOptions } from './evaluate.js';
import { loadRailKernel } from './kernel.js';
import { trainTiles, type TrainSpec } from './train.js';

export interface SearchResult {
  readonly signals: readonly SignalPlace[];
  /** Trains per minute per traffic set in the flow model. */
  readonly flows: readonly number[];
  readonly score: number;
  readonly evaluations: number;
  readonly stopped: boolean;
}

export interface SearchOptions extends FlowOptions {
  readonly sets: readonly number[];
  readonly starts: number;
  readonly firstStart?: number;
  readonly searchSeed?: number;
  readonly limit?: number;
  /** Trains per minute (mean over the sets) that a signal has to bring. */
  readonly minGain?: number;
}

/** Traffic sets of the bench that make sense for a kind: a fork or a merge has no track to cross. */
export const setsOf = (kind: RailJunctionKind): readonly number[] => kind === 'fork' || kind === 'merge' ? [0] : [0, 1, 2];

export function prepareLayout(track: JunctionTrack, sets: readonly number[], train: TrainSpec, catalog: IGameDataCatalog = vanilla) {
  const blocks = buildRailBlocks(track.rails, catalog);
  const portById = new Map(track.ports.map((port) => [port.id, port]));
  const entries = track.ports.filter(({ role }) => role === 'in').map(({ id }) => id);
  const exits = track.ports.filter(({ role }) => role === 'out').map(({ id }) => id);
  const routes = track.routes.map(({ from, to, movement }) => {
    const path = findRailPath(blocks, portById.get(from)!, portById.get(to)!);
    if (!path) throw new Error(`No path ${from} -> ${to}`);
    return { entry: entries.indexOf(from), exit: exits.indexOf(to), weights: sets.map((set) => TRAFFIC_SETS[set]![movement]), path };
  });
  const slots = listSignalSlots(blocks, routes.map(({ path }) => path), catalog);
  const trainUnits = trainTiles(train, catalog) * RAIL_UNITS_PER_TILE;
  const words = buildRailLayout(blocks, slots, routes, { entries: entries.length, exits: exits.length }, {
    trainUnits, exitBlockUnits: trainUnits + BLOCK_MARGIN_TILES * RAIL_UNITS_PER_TILE
  }, catalog);
  return { blocks, slots, words };
}

export function searchParams(options: SearchOptions): Int32Array {
  const price = Math.round((options.minGain ?? 0.1) * options.minutes * options.sets.length);
  return Int32Array.from([
    options.searchSeed ?? 1, options.starts, options.firstStart ?? 0, price, options.limit ?? 1_000_000, ...flowParams(options)
  ]);
}

const wasm = loadRailKernel();

/** Runs on the Rust kernel when it is built (`npm run rail:wasm`), otherwise on the TypeScript reference with the same answer. */
export function searchSignals(track: JunctionTrack, options: SearchOptions, catalog: IGameDataCatalog = vanilla): SearchResult {
  const { slots, words } = prepareLayout(track, options.sets, options.train, catalog);
  const params = searchParams(options);
  const answer = wasm && !options.kernel
    ? wasm.searchRailSignals(words, params)
    : searchRailSignals(words, params, options.kernel ?? railTrafficKernel);
  const flows = [...answer.slice(3, 3 + options.sets.length)].map((departed) => departed / options.minutes);
  const chosen = answer.slice(3 + options.sets.length);
  return {
    signals: slots.filter((_, index) => chosen[index]).map(({ tx, ty, direction }) => [tx, ty, direction] as const),
    flows, score: flows.reduce((sum, flow) => sum + flow, 0) / flows.length,
    evaluations: answer[1]!, stopped: answer[2] === 1
  };
}

export interface ShapeBound {
  readonly track: JunctionTrackOptions;
  /** Mean flow when every signal place is taken, even those that exclude each other. */
  readonly bound: number;
}

/**
 * Every combination of far turns for the arms, best first by an optimistic estimate that takes one evaluation each.
 * Rotated copies of a four-way junction count once. `part` of `parts` selects a share for parallel runs.
 */
export function rankShapes(
  kind: RailJunctionKind, drive: RailDriveSide, trackGap: number, train: TrainSpec, part = 0, parts = 1
): ShapeBound[] {
  if (kind !== 'tee' && kind !== 'cross') return part === 0 ? [{ track: { trackGap }, bound: 0 }] : [];
  const shapes = listFarTurns(trackGap);
  const seen = new Set<string>();
  const ranked: ShapeBound[] = [];
  const params = flowParams({ train, minutes: 10, warmupMinutes: 2 });
  const sets = setsOf(kind);
  let number = 0;
  for (let code = 0; code < shapes.length ** 4; code++) {
    const arms = [0, 1, 2, 3].map((arm) => Math.floor(code / shapes.length ** arm) % shapes.length);
    const isFar = (arm: number) => kind === 'cross' || (arm !== 2 && arm !== (drive === 'right' ? 1 : 3));
    // Arms without a far turn have nothing to choose.
    if (arms.some((shape, arm) => shape > 0 && !isFar(arm))) continue;
    if (kind === 'cross') {
      const turns = [0, 1, 2, 3].map((by) => [0, 1, 2, 3].map((arm) => arms[(arm + by) % 4]).join());
      if (turns.some((key) => seen.has(key))) continue;
      seen.add(arms.join());
    }
    if (number++ % parts !== part) continue;
    const track = { trackGap, farTurn: arms.map((shape) => shapes[shape]!) as unknown as readonly [FarTurn, FarTurn, FarTurn, FarTurn] };
    const { slots, words } = prepareLayout(buildJunctionTrack(vanilla, kind, drive, track), sets, train);
    const all = new Uint8Array(slots.length).fill(1);
    let departed = 0;
    sets.forEach((_, set) => {
      const problem = wasm ? wasm.railLayoutProblem(words, all, set) : railLayoutProblem(words, all, set);
      const answer = problem && (wasm ?? railTrafficKernel).simulateFlow(problem, params);
      const routes = problem ? problem[5]! : 0;
      for (let route = 0; route < routes; route++) departed += answer![2 + route]!;
    });
    ranked.push({ track, bound: departed / 10 / sets.length });
  }
  return ranked.sort((a, b) => b.bound - a.bound);
}
