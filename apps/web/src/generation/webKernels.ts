import type { ValidatorKernelOutput } from '@fbs/engine';
import type { EngineKernels } from './kernelHost';

/** `wasm-bindgen --target web` wrapper of the `crates/kernel` kernel: the default export loads and starts the WASM. */
interface RouteModule {
  default(): Promise<unknown>;
  KernelCorridor: new (width: number, height: number, columns: number) => {
    apply(array: number, indices: Uint32Array, values: Int32Array): void;
    search(ints: Int32Array, floats: Float64Array): Int32Array;
    free(): void;
  };
}

interface WasmOutput {
  ints(): Int32Array;
  floats(): Float64Array;
  free(): void;
}

/** Output of the lane rule: on an error, also the per-tile flows of the same simulation. */
interface WasmLaneFlowOutput extends WasmOutput {
  has_tiles(): boolean;
  tile_ints(): Int32Array;
  tile_floats(): Float64Array;
}

/** One parsed blueprint: the same outputs as the module's functions on the same input. */
interface ValidatorSession {
  lane_flow_with_tiles(): WasmLaneFlowOutput;
  lane_flow_tiles(): WasmOutput;
  steady_state(): WasmOutput;
  belt_routing(): WasmOutput;
  warmup(limitSec: number): WasmOutput;
  throughput(): WasmOutput;
  free(): void;
}

/** The same kind of wrapper for `crates/validators`. */
interface ValidatorsModule {
  default(): Promise<unknown>;
  ValidatorSession: new (ints: Int32Array, floats: Float64Array) => ValidatorSession;
  validate_lane_flow_with_tiles(ints: Int32Array, floats: Float64Array): WasmLaneFlowOutput;
  lane_flow_tiles(ints: Int32Array, floats: Float64Array): WasmOutput;
  validate_steady_state(ints: Int32Array, floats: Float64Array): WasmOutput;
  validate_belt_routing(ints: Int32Array, floats: Float64Array): WasmOutput;
  validate_warmup(ints: Int32Array, floats: Float64Array, limitSec: number): WasmOutput;
  validate_throughput(ints: Int32Array, floats: Float64Array): WasmOutput;
}

/** The same kind of wrapper for `crates/rows`; the site does not take the channel solver. */
interface RowsModule {
  default(): Promise<unknown>;
  rowSearch(problem: string, options: string): string;
}

// `import.meta.glob` rather than a plain import: `npm run kernel:web` builds the modules, they are not in git, and without
// them the list is simply empty — type checking, tests and `npm run dev` work without Rust.
const routeBuilds = import.meta.glob<RouteModule>('../../wasm/fbs_kernel.js');
const validatorBuilds = import.meta.glob<ValidatorsModule>('../../wasm/fbs_validators.js');
const rowsBuilds = import.meta.glob<RowsModule>('../../wasm/fbs_rows.js');

async function start<Module extends { default(): Promise<unknown> }>(builds: Record<string, () => Promise<Module>>): Promise<Module> {
  const load = Object.values(builds)[0];
  if (!load) throw new Error('the WASM modules are not built, run "npm run kernel:web"');
  const module = await load();
  await module.default();
  return module;
}

/** Copies the output from WASM memory and frees it. */
function take(output: WasmOutput): ValidatorKernelOutput {
  const result = { ints: output.ints(), floats: output.floats() };
  output.free();
  return result;
}

/**
 * Loads the Rust kernels for a Worker: route search of the compact composer and the lane, belt, warm-up
 * and throughput rules.
 * Wrappers and WASM are separate build files, the Worker asks for them on the first request. Blueprint bytes are the same as without kernels.
 */
export async function loadWebKernels(): Promise<EngineKernels> {
  const [{ KernelCorridor }, validators] = await Promise.all([start(routeBuilds), start(validatorBuilds)]);
  return {
    routeKernel: (width, height, columns) => {
      const corridor = new KernelCorridor(width, height, columns);
      return {
        apply: (array, indices, values) => corridor.apply(array, indices, values),
        search: (ints, floats) => corridor.search(ints, floats),
        dispose: () => corridor.free()
      };
    },
    // The input is parsed once per blueprint, `dispose` frees it; a call after that parses the input again. The composer reads
    // the per-tile flows of a rejected candidate after the lane rule: the same simulation gives them.
    validatorKernel: (ints, floats) => {
      let tiles: ValidatorKernelOutput | undefined;
      let parsed: ValidatorSession | undefined;
      let disposed = false;
      const session = () => disposed ? undefined : parsed ??= new validators.ValidatorSession(ints, floats);
      return {
        laneFlow: () => {
          const output = session()?.lane_flow_with_tiles() ?? validators.validate_lane_flow_with_tiles(ints, floats);
          if (output.has_tiles()) tiles = { ints: output.tile_ints(), floats: output.tile_floats() };
          return take(output);
        },
        laneFlowTiles: () => tiles ?? take(session()?.lane_flow_tiles() ?? validators.lane_flow_tiles(ints, floats)),
        steadyState: () => take(session()?.steady_state() ?? validators.validate_steady_state(ints, floats)),
        beltRouting: () => take(session()?.belt_routing() ?? validators.validate_belt_routing(ints, floats)),
        warmup: (limitSec: number) => take(session()?.warmup(limitSec) ?? validators.validate_warmup(ints, floats, limitSec)),
        throughput: () => take(session()?.throughput() ?? validators.validate_throughput(ints, floats)),
        dispose: () => {
          disposed = true;
          parsed?.free();
          parsed = undefined;
        }
      };
    }
  };
}

/** Workshop search only (`crates/rows`): the generation Worker asks for it with the first request outside the row library. */
export async function loadRowSearchKernel(): Promise<EngineKernels> {
  const rows = await start(rowsBuilds);
  return { rowSearchKernel: { rowSearch: (problem, options) => rows.rowSearch(problem, options) } };
}

/** The improver's kernels: workshop search in addition to the common ones. Without it the strategy searches in TypeScript. */
export async function loadImproverKernels(): Promise<EngineKernels> {
  const [kernels, rows] = await Promise.all([loadWebKernels(), loadRowSearchKernel().catch((error: unknown) => {
    console.warn('The Rust row search is unavailable, rows are searched by the TypeScript code:', error);
    return undefined;
  })]);
  return { ...kernels, ...rows };
}
