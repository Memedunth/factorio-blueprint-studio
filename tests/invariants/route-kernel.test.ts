import { expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import type { RouteKernelFactory } from '@fbs/engine';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';
import { createWasmRouteKernel, loadKernelModule } from '../../tools/kernel-wasm/src/index.js';

const wasm = loadKernelModule();

it.skipIf(!wasm)('uses the injected WASM in the compact composer and releases every corridor', { timeout: 60_000 }, async () => {
  const { intent } = SCENARIOS.find(({ id }) => id === 'chemical-pack-red-compact')!;
  const catalog = new VanillaCatalog();
  const baseline = await new EngineOrchestrator().run(intent, catalog);
  const factory = createWasmRouteKernel(wasm!);
  let opened = 0;
  let closed = 0;
  let searches = 0;
  const routeKernel: RouteKernelFactory = (width, height, columns) => {
    const session = factory(width, height, columns)!;
    opened++;
    return {
      ...session,
      search(ints, floats) {
        searches++;
        return session.search!(ints, floats);
      },
      dispose() {
        closed++;
        session.dispose();
      }
    };
  };
  const actual = await new EngineOrchestrator({ routeKernel }).run(intent, catalog);
  expect(searches).toBeGreaterThan(0);
  expect(closed).toBe(opened);
  expect(actual.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  expect(actual.artifact.blueprintString).toBe(baseline.artifact.blueprintString);
});
