import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/**
 * Loads a `wasm-bindgen --target nodejs` build from a `.work/pkg` folder. Without the build it returns `undefined` and the
 * caller stays on TypeScript. With `FBS_REQUIRE_WASM=1` a missing build is an error: tests skip themselves without one,
 * and the CI job that exists to run them must not pass that way.
 */
export function loadNodePackage<Module>(directory: URL, name: string, script: string): Module | undefined {
  const files = [`${name}.js`, `${name}_bg.wasm`, 'package.json'].map((file) => fileURLToPath(new URL(file, directory)));
  if (files.every((file) => existsSync(file))) return createRequire(import.meta.url)(files[0]!) as Module;
  if (process.env.FBS_REQUIRE_WASM === '1') throw new Error(`No WASM build of ${name}: run npm run ${script}`);
  return undefined;
}
