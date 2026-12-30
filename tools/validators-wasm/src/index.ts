import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { ValidatorKernelFactory, ValidatorKernelOutput } from '@fbs/engine';

interface WasmOutput {
  ints(): Int32Array;
  floats(): Float64Array;
  free(): void;
}

interface WasmLaneFlowOutput extends WasmOutput {
  has_tiles(): boolean;
  tile_ints(): Int32Array;
  tile_floats(): Float64Array;
}

/** One parsed blueprint: the same outputs as the functions of the module on the same input. */
interface WasmSession {
  lane_flow_with_tiles(): WasmLaneFlowOutput;
  lane_flow_tiles(): WasmOutput;
  steady_state(): WasmOutput;
  belt_routing(): WasmOutput;
  warmup(limitSec: number): WasmOutput;
  throughput(): WasmOutput;
  free(): void;
}

export interface WasmValidators {
  /** Older builds do not have it. */
  ValidatorSession?: new (ints: Int32Array, floats: Float64Array) => WasmSession;
  validate_lane_flow(ints: Int32Array, floats: Float64Array): WasmOutput;
  /** Older builds do not have it. */
  validate_lane_flow_with_tiles?(ints: Int32Array, floats: Float64Array): WasmLaneFlowOutput;
  lane_flow_tiles(ints: Int32Array, floats: Float64Array): WasmOutput;
  validate_steady_state(ints: Int32Array, floats: Float64Array): WasmOutput;
  validate_belt_routing(ints: Int32Array, floats: Float64Array): WasmOutput;
  validate_warmup(ints: Int32Array, floats: Float64Array, limitSec: number): WasmOutput;
  validate_throughput(ints: Int32Array, floats: Float64Array): WasmOutput;
}

const directory = new URL('../../validator-parity/.work/pkg/', import.meta.url);
const jsFile = fileURLToPath(new URL('fbs_validators.js', directory));
const wasmFile = fileURLToPath(new URL('fbs_validators_bg.wasm', directory));
const packageFile = fileURLToPath(new URL('package.json', directory));

/** Loading the Node bindings compiles and instantiates the module. */
export function loadValidatorsModule(): WasmValidators | undefined {
  if (!existsSync(jsFile) || !existsSync(wasmFile) || !existsSync(packageFile)) return undefined;
  return createRequire(import.meta.url)(jsFile) as WasmValidators;
}

/** Copies the output out of WASM memory and frees it. */
function take(output: WasmOutput): ValidatorKernelOutput {
  const result = { ints: output.ints(), floats: output.floats() };
  output.free();
  return result;
}

/**
 * Register at the composition root after loading the bindings. The input is parsed once per blueprint and released by
 * `dispose`; a call after it parses the input again. The lane rule keeps the tile flows its simulation gave with an
 * error, so a composer that reads the flows of a rejected blueprint does not simulate it again.
 */
export function createWasmValidatorKernel(wasm: WasmValidators): ValidatorKernelFactory {
  return (ints, floats) => {
    let tiles: ValidatorKernelOutput | undefined;
    let parsed: WasmSession | undefined;
    let disposed = false;
    const session = () => disposed || !wasm.ValidatorSession ? undefined : parsed ??= new wasm.ValidatorSession(ints, floats);
    const laneFlow = (): WasmOutput => {
      const output = session()?.lane_flow_with_tiles() ?? wasm.validate_lane_flow_with_tiles?.(ints, floats);
      if (!output) return wasm.validate_lane_flow(ints, floats);
      if (output.has_tiles()) tiles = { ints: output.tile_ints(), floats: output.tile_floats() };
      return output;
    };
    return {
      laneFlow: () => take(laneFlow()),
      laneFlowTiles: () => tiles ?? take(session()?.lane_flow_tiles() ?? wasm.lane_flow_tiles(ints, floats)),
      steadyState: () => take(session()?.steady_state() ?? wasm.validate_steady_state(ints, floats)),
      beltRouting: () => take(session()?.belt_routing() ?? wasm.validate_belt_routing(ints, floats)),
      warmup: (limitSec) => take(session()?.warmup(limitSec) ?? wasm.validate_warmup(ints, floats, limitSec)),
      throughput: () => take(session()?.throughput() ?? wasm.validate_throughput(ints, floats)),
      dispose: () => {
        disposed = true;
        parsed?.free();
        parsed = undefined;
      }
    };
  };
}
