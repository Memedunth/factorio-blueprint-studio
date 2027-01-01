import wasmUrl from 'highs/runtime?url';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * Assembly of the HiGHS planner for the site. The module is imported only dynamically (`runEngine`), so the solver package,
 * the Emscripten wrapper and `highs.wasm` go into separate build files and load on the first request with this planner.
 * `isForBelts` is off for the robot factory: it places no modules or beacons and lets no item out that its machines use.
 * `locateFile` points the loader at the WASM file that Vite puts among the build assets.
 */
export function createHighsSolver(isForBelts = true): HighsProductionSolver {
  // An absolute address from the module's own address: the Emscripten loader does not resolve a path from the site root
  // if the Worker's base is different (e.g. `blob:`).
  const url = new URL(wasmUrl, import.meta.url).href;
  return new HighsProductionSolver({ selectLoadouts: isForBelts, outlets: isForBelts, loader: { locateFile: () => url } });
}
