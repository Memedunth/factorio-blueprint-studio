import wasmUrl from 'highs/runtime?url';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * Assembly of the HiGHS planner for the site. The module is imported only dynamically (`runEngine`), so the solver package,
 * the Emscripten wrapper and `highs.wasm` go into separate build files and load on the first request with this planner.
 * `selectLoadouts` turns off the robot factory: it places no modules or beacons. `locateFile` points the loader at the WASM
 * file that Vite puts among the build assets.
 */
export function createHighsSolver(selectLoadouts = true): HighsProductionSolver {
  // An absolute address from the module's own address: the Emscripten loader does not resolve a path from the site root
  // if the Worker's base is different (e.g. `blob:`).
  const url = new URL(wasmUrl, import.meta.url).href;
  return new HighsProductionSolver({ selectLoadouts, loader: { locateFile: () => url } });
}
