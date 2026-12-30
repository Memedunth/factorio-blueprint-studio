import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { RouteKernelFactory } from '@fbs/engine';

interface WasmCorridor {
  apply(array: number, indices: Uint32Array, values: Int32Array): void;
  search(ints: Int32Array, floats: Float64Array): Int32Array;
  free(): void;
}

export interface WasmKernel {
  KernelCorridor: new (width: number, height: number, columns: number) => WasmCorridor;
}

const directory = new URL('../../kernel-parity/.work/pkg/', import.meta.url);
const jsFile = fileURLToPath(new URL('fbs_kernel.js', directory));
const wasmFile = fileURLToPath(new URL('fbs_kernel_bg.wasm', directory));
const packageFile = fileURLToPath(new URL('package.json', directory));

/** Loading the Node bindings compiles and instantiates the module. */
export function loadKernelModule(): WasmKernel | undefined {
  if (!existsSync(jsFile) || !existsSync(wasmFile) || !existsSync(packageFile)) return undefined;
  return createRequire(import.meta.url)(jsFile) as WasmKernel;
}

/** Register at the composition root after loading the bindings. Each floorplan owns its corridor. */
export function createWasmRouteKernel(kernel: WasmKernel): RouteKernelFactory {
  return (width, height, columns) => {
    const corridor = new kernel.KernelCorridor(width, height, columns);
    return {
      apply: (array, indices, values) => corridor.apply(array, indices, values),
      search: (ints, floats) => corridor.search(ints, floats),
      dispose: () => corridor.free()
    };
  };
}
