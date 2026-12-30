import type { ProductionIntent } from '@fbs/ir';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEngineRunner, runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationResult } from '../../apps/web/src/generation/types';
import { warmUp, warmupIntents } from '../../apps/web/src/generation/warmup';
import { isWarmupPage } from '../../apps/web/src/generation/warmupPage';
import { WorkerGenerator } from '../../apps/web/src/generation/workerGenerator';
import type { WarmupRequest, WarmupResponse, WorkerRequest, WorkerResponse } from '../../apps/web/src/generation/workerProtocol';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios';

afterEach(() => vi.restoreAllMocks());

const book = SCENARIOS.find(({ id }) => id === 'iron30-yellow-book')!.intent;
const factory = SCENARIOS.find(({ id }) => id === 'ec15-yellow-compact')!.intent;
const done: GenerationResult = { kind: 'failure', code: 'engine' };

class FakeWorker {
  onmessage: ((event: MessageEvent<WorkerResponse | WarmupResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;
  readonly requests: Array<WorkerRequest | WarmupRequest> = [];
  postMessage(request: WorkerRequest | WarmupRequest): void {
    this.requests.push(request);
  }
  terminate(): void {
    this.terminated = true;
  }
  send(data: WorkerResponse | WarmupResponse): void {
    this.onmessage?.({ data } as MessageEvent<WorkerResponse | WarmupResponse>);
  }
  finish(): void {
    this.send({ id: (this.requests.at(-1) as WorkerRequest).id, result: done });
  }
  get warming(): boolean {
    return this.requests.some((request) => 'warmup' in request);
  }
}

/** A generator with fake Workers; `idle()` means the browser became idle. */
function site() {
  const workers: FakeWorker[] = [];
  const waiting: Array<() => void> = [];
  const generator = new WorkerGenerator(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  }, (callback) => waiting.push(callback));
  const idle = () => {
    for (const callback of waiting.splice(0)) callback();
  };
  return { generator, workers, idle };
}

describe('engine warm-up', () => {
  it('waits for the first request of the page, warms a spare worker once and switches to it', async () => {
    const { generator, workers, idle } = site();
    const first = generator.generate(book);
    generator.warmUp();
    idle();
    expect(workers).toHaveLength(1);
    workers[0]!.finish();
    await expect(first).resolves.toBe(done);
    expect(workers).toHaveLength(1);
    idle();
    expect(workers[1]!.requests).toEqual([{ warmup: true }]);
    expect(workers[0]!.terminated).toBe(false);
    workers[1]!.send({ warmed: true });
    expect(workers[0]!.terminated).toBe(true);

    const second = generator.generate(factory);
    expect(workers[1]!.requests.at(-1)).toMatchObject({ intent: factory });
    workers[1]!.finish();
    await expect(second).resolves.toBe(done);
    generator.warmUp();
    idle();
    expect(workers).toHaveLength(2);
  });

  it('never makes a real request wait: it goes to the usual worker and ends the warm-up', async () => {
    const { generator, workers, idle } = site();
    const first = generator.generate(book);
    workers[0]!.finish();
    await first;
    generator.warmUp();
    idle();
    const late = workers[1]!.onmessage!;
    const second = generator.generate(book);
    expect(workers[1]!.terminated).toBe(true);
    expect(workers[0]!.requests).toHaveLength(2);
    late({ data: { warmed: true } } as MessageEvent<WarmupResponse>);
    expect(workers[0]!.terminated).toBe(false);
    workers[0]!.finish();
    await expect(second).resolves.toBe(done);
    idle();
    expect(workers).toHaveLength(2);
  });

  it('steps aside when a request arrives before the browser is idle', async () => {
    const { generator, workers, idle } = site();
    generator.warmUp();
    const request = generator.generate(book);
    idle();
    expect(workers).toHaveLength(1);
    workers[0]!.finish();
    await request;
    idle();
    expect(workers[1]!.warming).toBe(true);
  });

  it('is not needed after a whole factory, but is after a cancelled one', async () => {
    const warm = site();
    const request = warm.generator.generate(factory);
    warm.generator.warmUp();
    warm.workers[0]!.finish();
    await request;
    warm.idle();
    expect(warm.workers).toHaveLength(1);

    const cold = site();
    const controller = new AbortController();
    const cancelled = cold.generator.generate(factory, { signal: controller.signal });
    cold.generator.warmUp();
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    cold.idle();
    expect(cold.workers[1]!.warming).toBe(true);
  });

  it('does not break generation when it fails', async () => {
    const { generator, workers, idle } = site();
    generator.warmUp();
    idle();
    workers[0]!.onerror!({ preventDefault: () => {} } as ErrorEvent);
    expect(workers[0]!.terminated).toBe(true);
    const request = generator.generate(factory);
    workers[1]!.finish();
    await expect(request).resolves.toBe(done);

    const refusing = new WorkerGenerator(() => { throw new Error('no workers'); }, (callback) => callback());
    expect(() => refusing.warmUp()).not.toThrow();
    await expect(refusing.generate(book)).resolves.toEqual({ kind: 'failure', code: 'worker-start' });
  });

  it('keeps the usual worker when the spare one is left without the kernels', async () => {
    const { generator, workers, idle } = site();
    const first = generator.generate(book);
    workers[0]!.finish();
    await first;
    generator.warmUp();
    idle();
    workers[1]!.send({ warmed: false });
    expect(workers.map(({ terminated }) => terminated)).toEqual([false, true]);
    const second = generator.generate(book);
    workers[0]!.finish();
    await expect(second).resolves.toBe(done);
    expect(workers).toHaveLength(2);
  });

  it.each([true, false])('tells from the worker whether the kernels loaded: %s', { timeout: 60_000 }, async (loaded) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.resetModules();
    vi.doMock('../../apps/web/src/generation/webKernels', () => ({
      loadWebKernels: () => loaded ? Promise.resolve({}) : Promise.reject(new Error('404')),
      loadRowSearchKernel: () => Promise.resolve({})
    }));
    const posted = new Promise((resolve) => {
      vi.stubGlobal('self', {
        addEventListener: (_type: string, listen: (event: unknown) => void) => listen({ data: { warmup: true } }), postMessage: resolve
      });
    });
    try {
      await import('../../apps/web/src/generation/engine.worker');
      expect(await posted).toEqual({ warmed: loaded });
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock('../../apps/web/src/generation/webKernels');
      vi.resetModules();
    }
  });

  it('ignores an error of a worker that a cancelled request has already stopped', async () => {
    const { generator, workers } = site();
    const controller = new AbortController();
    const cancelled = generator.generate(factory, { signal: controller.signal });
    const late = workers[0]!.onerror!;
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    const next = generator.generate(factory);
    late({ preventDefault: () => {} } as ErrorEvent);
    expect(workers[1]!.terminated).toBe(false);
    workers[1]!.finish();
    await expect(next).resolves.toBe(done);
  });

  it('stops with the generator', () => {
    const { generator, workers, idle } = site();
    generator.warmUp();
    idle();
    generator.dispose();
    expect(workers[0]!.terminated).toBe(true);
  });

  it('runs on the generator page only', () => {
    expect(isWarmupPage('')).toBe(true);
    expect(isWarmupPage('?lang=uk')).toBe(true);
    expect(isWarmupPage(`?r=${'A'.repeat(22)}`)).toBe(false);
  });

  it('builds real blueprints, loads the kernels once and changes no bytes of the next request', { timeout: 60_000 }, async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const results: Array<[ProductionIntent, GenerationResult]> = [];
    const load = vi.fn(() => Promise.reject(new Error('404')));
    const runner = createEngineRunner(load);
    await warmUp(async (...args) => {
      const result = await runner(...args);
      results.push([args[0], result]);
      return result;
    });
    expect(results.map(([intent]) => intent)).toEqual(warmupIntents);
    expect(results.every(([, { kind }]) => kind === 'success')).toBe(true);
    const bytes = (result: GenerationResult) => result.kind === 'success' && result.artifact.blueprintString;
    expect(bytes(await runner(factory))).toBe(bytes(await runEngine(factory)));
    expect(load).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('never loads rowStrategy during warmUp while still warming legacy compact, main-bus, and kernel loading', { timeout: 60_000 }, async () => {
    const loadKernels = vi.fn(async () => ({}));
    const loadRowStrategy = vi.fn(async () => {
      throw new Error('rowStrategy should not be imported during warmUp');
    });
    const results: GenerationResult[] = [];
    const runner = createEngineRunner(loadKernels, loadRowStrategy);
    await warmUp(async (...args) => {
      const result = await runner(...args);
      results.push(result);
      return result;
    });
    expect(loadRowStrategy).not.toHaveBeenCalled();
    expect(loadKernels).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(warmupIntents.length);
    for (const result of results) {
      expect(result.kind).toBe('success');
      if (result.kind === 'success') {
        expect(Object.values(result.trace.selectedStamps).some(({ stampId }) => stampId === 'layout:rows')).toBe(false);
      }
    }
  });
});
