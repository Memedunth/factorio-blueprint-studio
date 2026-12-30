import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { graphStop, stalls } from './coproductStop.js';
import { drainedPlan } from './drainedPlan.js';

type Solve = (intent: ProductionIntent) => Promise<ProductionGraphIR>;

/** A factory that its own side fluid would stop: a blueprint from such a graph is not given to the player. */
export const stops = (graph: ProductionGraphIR): boolean => stalls(graph) || !!graphStop(graph);

/** The engine solver, but a plan under which refining would stall is replaced by one where cracking processes the surplus. Other plans are the same. */
export const steadySolve = (solve: Solve, catalog: IGameDataCatalog): Solve => async (intent) => {
  const graph = await solve(intent);
  return stops(graph) ? drainedPlan(intent, catalog, graph) ?? graph : graph;
};
