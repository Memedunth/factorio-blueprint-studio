/**
 * The production planner the engine solves the request with. `linear` is the default `LinearProductionSolver` inside the
 * engine. `highs` is `HighsProductionSolver` with joint choice of machine loadouts and recipes: advanced mode only, and the
 * Worker loads the solver package and HiGHS WASM on the first such request.
 */
export type PlannerId = 'linear' | 'highs';

export const planners: readonly PlannerId[] = ['linear', 'highs'];
