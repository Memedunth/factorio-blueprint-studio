import type { ModuleBuild, ModuleBuilds } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it, vi } from 'vitest';
import { createEngineRunner } from '../../apps/web/src/generation/runEngine';
import type { GenerationResult } from '../../apps/web/src/generation/types';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';
import { createWasmRouteKernel, loadKernelModule } from '../../tools/kernel-wasm/src/index.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/**
 * The replication module port from the site to the engine: real requests that reach the ladder step. On TypeScript they
 * take a minute, so without kernel builds (`npm run kernel:wasm`, `npm run validators:wasm`) the tests are skipped.
 */
const wasm = loadKernelModule();
const validators = loadValidatorsModule();
const loadKernels = wasm && validators
  && (async () => ({ routeKernel: createWasmRouteKernel(wasm), validatorKernel: createWasmValidatorKernel(validators) }));
const request = (itemId: string, ratePerSecond: number, preset: 'yellow' | 'blue'): ProductionIntent =>
  ({ layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: OPTION_SETS[preset] });
/** Above `moduleBookLimit`: modules are requested even before the ladder. */
const large = request('speed-module-3', 0.1, 'yellow');
/** The ladder step for `large` starts from this module. */
const firstCount = 3;
const small = request('research', 1, 'blue');
const timeout = 240_000;

function success(result: GenerationResult) {
  if (result.kind !== 'success') throw new Error(result.code);
  return { blueprintString: result.artifact.blueprintString, issues: result.trace.issues };
}

/** A port that records the engine's calls. */
function recorded(take: ModuleBuilds['take']) {
  const calls: Array<{ call: 'expect' | 'take'; copies: readonly number[] } | { call: 'release' }> = [];
  const asked: ProductionIntent[] = [];
  const planners: string[] = [];
  return {
    calls, asked, planners,
    modules: (planner: string): ModuleBuilds => {
      planners.push(planner);
      return {
        expect: (intent, copies) => {
          asked.push(intent);
          calls.push({ call: 'expect', copies: [...copies] });
        },
        take: async (intent, copies) => {
          calls.push({ call: 'take', copies: [copies] });
          return take(intent, copies);
        },
        release: () => void calls.push({ call: 'release' })
      };
    }
  };
}

describe.skipIf(!loadKernels)('the module port of the site engine', () => {
  it('gives the factory of the engine alone out of modules built by other engines', { timeout }, async () => {
    const helper = createEngineRunner(loadKernels!);
    const built: Array<[number, ModuleBuild]> = [];
    const port = recorded(async (intent, copies) => {
      const build = structuredClone(await helper.buildModule(structuredClone({ intent, copies, planner: 'linear' as const })));
      built.push([copies, build]);
      return build;
    });
    const working = vi.fn();
    const result = success(await createEngineRunner(loadKernels!, undefined, port.modules, { onKernelCall: working })(small));
    expect(result).toEqual(success(await createEngineRunner(loadKernels!)(small)));
    expect(new Set(port.planners)).toEqual(new Set(['linear']));
    expect(port.asked.length).toBeGreaterThan(0);
    for (const intent of port.asked) expect(intent).toEqual(small);
    expect(built.length).toBeGreaterThan(0);
    expect(built.some(([, build]) => typeof build !== 'string')).toBe(true);
    // Each module is taken only after it was asked for, and the step is closed once.
    port.calls.forEach((entry, index) => {
      if (entry.call !== 'take') return;
      expect(port.calls.slice(0, index).some((earlier) => earlier.call === 'expect' && earlier.copies.includes(entry.copies[0]!))).toBe(true);
    });
    expect(port.calls.filter(({ call }) => call === 'release')).toHaveLength(1);
    expect(port.calls.at(-1)).toEqual({ call: 'release' });
    expect(working).toHaveBeenCalled();
  });

  it.each([true, false])('asks for modules before the ladder only when there are spare threads (%s)', { timeout }, async (modulesAhead) => {
    const port = recorded(async () => 'COMPACT_ROUTING_BUDGET');
    let first: number | undefined;
    const run = createEngineRunner(loadKernels!, undefined, port.modules, { modulesAhead });
    await run(large, ({ stage, step }) => {
      // A workshop step means the ladder is already running.
      if (stage === 'compose' && step === 'workshops') first ??= port.calls.length;
    });
    expect(first).toBe(modulesAhead ? 1 : 0);
    const [wish] = port.calls as [{ call: 'expect'; copies: readonly number[] }];
    expect(wish.call).toBe('expect');
    const taken = port.calls.flatMap((entry) => entry.call === 'take' ? entry.copies : []);
    if (modulesAhead) {
      expect(wish.copies[0]).toBe(firstCount);
      expect(taken[0]).toBe(firstCount);
    } else {
      // The engine builds the first module itself: waiting for a new Worker takes longer.
      expect(wish.copies).not.toContain(firstCount);
      expect(taken).not.toContain(firstCount);
    }
  });
});
