import { VanillaCatalog } from '@fbs/data';
import {
  RAIL_UNITS_PER_TILE, buildRailBlocks, buildRailTrafficProblem, placeJunctionSignals, railTrafficKernel,
  type JunctionTrack, type RailMovement, type RailTrafficKernel, type SignalPlace
} from '@fbs/engine';
import { motionTable, trainTiles, type TrainSpec } from './train.js';

export const catalog = new VanillaCatalog();

/**
 * Shares of the movements at every entry, the traffic sets of the community test bench (Testbenchcontrols, FAQ):
 * 1 — even, 2 — 45 % straight, 45 % across the opposite track, 10 % near turns, 3 — 90 % across, 5 % each other.
 */
export const TRAFFIC_SETS: ReadonlyArray<Readonly<Record<RailMovement, number>>> = [
  { straight: 1, near: 1, far: 1 },
  { straight: 45, near: 10, far: 45 },
  { straight: 5, near: 5, far: 90 }
];

/** Free track behind a train in the queue and behind an exit, as on the in-game stand. */
export const BLOCK_MARGIN_TILES = 2;

export interface FlowOptions {
  readonly train: TrainSpec;
  readonly minutes: number;
  readonly warmupMinutes?: number;
  readonly seed?: number;
  readonly kernel?: RailTrafficKernel;
}

export function flowParams({ train, minutes, warmupMinutes = 5, seed = 1 }: FlowOptions): Int32Array {
  const { table, topSpeed } = motionTable(train, catalog);
  const queue = (trainTiles(train, catalog) + BLOCK_MARGIN_TILES) * RAIL_UNITS_PER_TILE;
  return Int32Array.from([seed, warmupMinutes * 3600, minutes * 3600, queue, topSpeed, table.length, ...table]);
}

/** Traffic problem of a track with its signals, through the rail graph (not through the flat layout). */
export function trafficProblem(track: JunctionTrack, signals: readonly SignalPlace[], train: TrainSpec, set: number) {
  const blocks = buildRailBlocks([...track.rails, ...placeJunctionSignals(track, signals, catalog)], catalog);
  const trainUnits = trainTiles(train, catalog) * RAIL_UNITS_PER_TILE;
  const routes = track.routes.map(({ from, to, movement }) => ({ from, to, weight: TRAFFIC_SETS[set]![movement] }));
  return {
    blocks,
    ...buildRailTrafficProblem(blocks, track.ports, routes, {
      trainUnits, exitBlockUnits: trainUnits + BLOCK_MARGIN_TILES * RAIL_UNITS_PER_TILE
    })
  };
}

/** Trains per minute of every traffic set in the flow model, or `undefined` when the signals leave a route without protection. */
export function estimateFlow(
  track: JunctionTrack, signals: readonly SignalPlace[], sets: readonly number[], options: FlowOptions
): number[] | undefined {
  const kernel = options.kernel ?? railTrafficKernel;
  const params = flowParams(options);
  const result: number[] = [];
  for (const set of sets) {
    const { problem } = trafficProblem(track, signals, options.train, set);
    if (!problem) return undefined;
    const answer = kernel.simulateFlow(problem.words, params);
    if (answer[0] !== 0) return undefined;
    result.push(answer.slice(2, 2 + problem.routes.length).reduce((sum, count) => sum + count, 0) / options.minutes);
  }
  return result;
}
