import type { RouteKernelFactory, ValidatorKernelFactory } from '@fbs/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernelHost } from '../../apps/web/src/generation/kernelHost';
import { createEngineRunner, runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationResult } from '../../apps/web/src/generation/types';
import { improvementStep } from '../../apps/web/src/improve/improvementStep';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';
import { createWasmRouteKernel, loadKernelModule } from '../../tools/kernel-wasm/src/index.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/** Builds for Node (`npm run kernel:wasm`, `npm run validators:wasm`); without them the kernel tests are skipped, and `npm test` does not require Rust. */
const wasm = loadKernelModule();
const validators = loadValidatorsModule();
const loadKernels = wasm && validators
  && (async () => ({ routeKernel: createWasmRouteKernel(wasm), validatorKernel: createWasmValidatorKernel(validators) }));
const compact = SCENARIOS.filter(({ intent }) => intent.layoutMode === 'compact-factory');
/** Factories that take a minute or more on TypeScript: skipped by default, enabled with `FBS_BENCH=1`. */
const heavy = new Set(['research1-yellow-compact', 'pu10-red-compact', 'research5-blue-compact', 'labs-rp01-red-compact']);
const bus = SCENARIOS.filter(({ id }) => ['spm60-red-main-bus-dauto', 'web-preset-main-bus-dauto'].includes(id));
const compared = process.env.FBS_BENCH === '1' ? [...compact, ...bus] : [...compact.filter(({ id }) => !heavy.has(id)), ...bus];
const light = compact.find(({ id }) => id === 'ec15-yellow-compact')!;

/** The blueprint string or the reason of refusal: neither may depend on the kernel. */
const outcome = (result: GenerationResult) => result.kind === 'success'
  ? result.artifact.blueprintString
  : { code: result.code, message: result.message, issues: result.trace?.issues };

afterEach(() => vi.restoreAllMocks());

describe('Rust kernels of the site', () => {
  it('covers every compact scenario of the scoreboard', () => {
    expect(compact).toHaveLength(17);
    expect([...heavy].every((id) => compact.some((scenario) => scenario.id === id))).toBe(true);
  });

  const withKernels = loadKernels && createEngineRunner(loadKernels);
  it.skipIf(!withKernels).each(compared)('$id: same bytes with and without the kernels', { timeout: 240_000 }, async ({ intent }) => {
    const warn = vi.spyOn(console, 'warn');
    const expected = await runEngine(intent);
    const actual = await withKernels!(intent);
    expect(outcome(actual)).toEqual(outcome(expected));
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back to TypeScript with one warning when the kernels do not load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi.fn(() => Promise.reject(new Error('404')));
    const runner = createEngineRunner(load);
    expect(load).not.toHaveBeenCalled();
    const expected = outcome(await runEngine(light.intent));
    expect(typeof expected).toBe('string');
    expect(outcome(await runner(light.intent))).toBe(expected);
    expect(outcome(await runner(light.intent))).toBe(expected);
    expect(load).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('repeats the request without the kernels when one crashes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const search = vi.fn((): Int32Array => { throw new Error('unreachable'); });
    const crashing: RouteKernelFactory = () => ({ apply: () => {}, search, dispose: () => {} });
    const runner = createEngineRunner(async () => ({ routeKernel: crashing }));
    const routed = { ...light.intent, options: { ...light.intent.options, snapToGrid: true } };
    const expected = outcome(await runEngine(routed));
    expect(outcome(await runner(routed))).toBe(expected);
    const searches = search.mock.calls.length;
    expect(searches).toBeGreaterThan(0);
    expect(outcome(await runner(routed))).toBe(expected);
    expect(search).toHaveBeenCalledTimes(searches);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('repeats the request without the kernels when the validator kernel crashes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const crash = vi.fn((): never => { throw new Error('unreachable'); });
    const crashing: ValidatorKernelFactory = () => ({ laneFlow: crash, laneFlowTiles: crash, steadyState: crash });
    const runner = createEngineRunner(async () => ({ validatorKernel: crashing }));
    expect(outcome(await runner(light.intent))).toBe(outcome(await runEngine(light.intent)));
    expect(crash).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  describe('improver step', () => {
    const variant = { id: 'plain' };
    const bytes = (result: Awaited<ReturnType<ReturnType<typeof improvementStep>>>) => result.kind === 'candidate'
      ? result.artifact.blueprintString : result;

    it.skipIf(!loadKernels)('gives the same bytes with and without the kernels', { timeout: 120_000 }, async () => {
      const { intent } = compact.find(({ id }) => id === 'military-pack-red-compact')!;
      const plain = bytes(await improvementStep(intent)(variant));
      expect(typeof plain).toBe('string');
      expect(bytes(await improvementStep(intent, 'linear', createKernelHost(loadKernels))(variant))).toEqual(plain);
    });

    it('repeats the step without the kernels when one crashes', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const search = vi.fn((): Int32Array => { throw new Error('unreachable'); });
      const host = createKernelHost(async () => ({ routeKernel: () => ({ apply: () => {}, search, dispose: () => {} }) }));
      const expected = bytes(await improvementStep(light.intent)(variant));
      expect(bytes(await improvementStep(light.intent, 'linear', host)(variant))).toEqual(expected);
      expect(search).toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('searches rows without the kernel after it crashes', { timeout: 120_000 }, async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const rowSearch = vi.fn((): string => { throw new Error('unreachable'); });
      const host = createKernelHost(async () => ({ rowSearchKernel: { rowSearch } }));
      const result = await improvementStep({
        layoutMode: 'compact-factory', targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }],
        options: { ...light.intent.options, suppliedItems: [{ itemId: 'iron-plate' }] }
      }, 'linear', host)({ id: 'rows-search', strategies: ['rows-search'] });
      expect(result.kind).toBe('candidate');
      expect(rowSearch).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
