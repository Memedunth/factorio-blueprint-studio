import type { ModuleBuild } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEngineHost } from '../../apps/web/src/generation/engineHost';
import { RemoteModuleBuilds } from '../../apps/web/src/generation/moduleBuilds';
import { ModulePool, modulesAhead, moduleWorkers } from '../../apps/web/src/generation/modulePool';
import type { SiteEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationResult } from '../../apps/web/src/generation/types';
import { WorkerGenerator } from '../../apps/web/src/generation/workerGenerator';
import type { EngineMessage, ModuleAnswer, ModuleResponse, ModuleSign, ModuleTask, ModuleWish } from '../../apps/web/src/generation/workerProtocol';

/** Replication module Workers (`ModulePool`) and their messages; the engine itself is replaced with a stub. */
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const intent = { layoutMode: 'compact-factory', targets: [{ itemId: 'research', ratePerSecond: 5 }], options: {} } as unknown as ProductionIntent;
const tick = () => new Promise((resolve) => setTimeout(resolve));

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  readonly tasks: ModuleTask[] = [];
  postMessage(message: EngineMessage): void {
    if ('module' in message) this.tasks.push(message.module);
  }
  terminate(): void {
    this.terminated = true;
  }
  send(data: ModuleResponse): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  build(): void {
    const { rung, copies } = this.tasks.at(-1)!;
    this.send({ started: copies });
    this.send({ built: { rung, copies, build: `module ${copies}` } });
  }
  crash(): void {
    this.onerror?.({ preventDefault: () => undefined } as ErrorEvent);
  }
}

function poolOf(limit: number, create?: (made: number) => FakeWorker) {
  const workers: FakeWorker[] = [];
  const answers: ModuleAnswer[] = [];
  const signs: ModuleSign[] = [];
  const pool = new ModulePool(() => {
    const worker = create ? create(workers.length) : new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  }, limit, (answer) => answers.push(answer), (sign) => signs.push(sign));
  const wish = (copies: number[], rung = 0) => pool.wish({ rung, intent, planner: 'linear', copies });
  const building = () => workers.filter(({ terminated }) => !terminated).map(({ tasks }) => tasks.at(-1)!.copies);
  return { pool, workers, answers, signs, wish, building };
}

describe('module workers', () => {
  it('are at most three, fewer on small devices, none without a spare thread', () => {
    expect([1, 2, 3, 4, 5, 8, 32, undefined].map((threads) => moduleWorkers(threads))).toEqual([0, 0, 1, 2, 3, 3, 3, 2]);
    expect([0.5, 1, 2, 4, 8, 32].map((memory) => moduleWorkers(16, memory))).toEqual([0, 0, 1, 2, 3, 3]);
  });

  it('build the likeliest modules first and take the next one when free', () => {
    const { workers, answers, wish, building } = poolOf(2);
    wish([3, 2, 4]);
    expect(building()).toEqual([3, 2]);
    expect(workers[0]!.tasks[0]).toEqual({ rung: 0, copies: 3, intent, planner: 'linear' });
    workers[0]!.build();
    expect(answers).toEqual([{ rung: 0, copies: 3, build: 'module 3' }]);
    expect(building()).toEqual([4, 2]);
    // Modules that are being built or are ready are not started a second time.
    wish([2, 4, 3]);
    expect(workers.flatMap(({ tasks }) => tasks.map(({ copies }) => copies))).toEqual([3, 4, 2]);
  });

  it('drop a module nobody needs when its worker is wanted, and rebuild it if it is wanted again', () => {
    const { workers, wish, building } = poolOf(1);
    wish([4]);
    wish([5]);
    expect(workers[0]!.terminated).toBe(true);
    expect(building()).toEqual([5]);
    wish([4]);
    expect(building()).toEqual([4]);
  });

  it('answer without a module after a crash and go on with one worker less', () => {
    const { workers, answers, wish, building } = poolOf(2);
    wish([3, 2, 4]);
    workers[0]!.crash();
    expect(answers).toEqual([{ rung: 0, copies: 3 }]);
    expect(building()).toEqual([2]);
    workers[1]!.crash();
    expect(answers).toEqual([{ rung: 0, copies: 3 }, { rung: 0, copies: 2 }, { rung: 0, copies: 4 }]);
    expect(workers).toHaveLength(2);
    // A late event of a stopped Worker changes nothing.
    workers[0]!.crash();
    wish([3, 5]);
    expect(answers.slice(3)).toEqual([{ rung: 0, copies: 5 }]);
  });

  it('answer without a module when workers cannot start or never load', () => {
    const refusing = poolOf(3, () => { throw new Error('no workers'); });
    refusing.wish([3, 2]);
    expect(refusing.answers).toEqual([{ rung: 0, copies: 3 }, { rung: 0, copies: 2 }]);
    const none = poolOf(0);
    none.wish([3]);
    expect(none.answers).toEqual([{ rung: 0, copies: 3 }]);

    vi.useFakeTimers();
    const silent = poolOf(1);
    silent.wish([3]);
    vi.advanceTimersByTime(60_000);
    expect(silent.answers).toEqual([{ rung: 0, copies: 3 }]);
    expect(silent.workers[0]!.terminated).toBe(true);
    const slow = poolOf(1);
    slow.wish([3]);
    slow.workers[0]!.send({ started: 3 });
    vi.advanceTimersByTime(60_000);
    expect(slow.answers).toEqual([]);
  });

  it('are asked ahead of the ladder only where there are spare threads', () => {
    expect([1, 4, 6, 7, 8, 32, undefined].map(modulesAhead)).toEqual([false, false, false, false, true, true, false]);
  });

  it('answer without a module when its message cannot be read, and pass on the signs of life', () => {
    const { workers, answers, signs, wish } = poolOf(1);
    wish([3, 2]);
    workers[0]!.send({ started: 3 });
    workers[0]!.send({ alive: 3 });
    expect(signs).toEqual([{ rung: 0, copies: 3 }, { rung: 0, copies: 3 }]);
    workers[0]!.onmessageerror!();
    expect(answers).toEqual([{ rung: 0, copies: 3 }, { rung: 0, copies: 2 }]);
    expect(workers[0]!.terminated).toBe(true);
  });

  it('stop at the end of the rung', () => {
    const { pool, workers, wish } = poolOf(3);
    wish([3, 2, 4]);
    pool.wish({ rung: 0, released: true });
    expect(workers.map(({ terminated }) => terminated)).toEqual([true, true, true]);
    wish([3], 1);
    expect(workers[3]!.tasks).toHaveLength(1);
  });
});

describe('waiting for a module', () => {
  const ask = (...copies: number[]) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const wishes: ModuleWish[] = [];
    const modules = new RemoteModuleBuilds();
    modules.post = (wish) => wishes.push(wish);
    const port = modules.port('linear');
    port.expect(intent, copies);
    const taken = new Map<number, ModuleBuild | undefined>();
    const take = (count: number) => void port.take(intent, count).then((build) => taken.set(count, build));
    return { warn, wishes, modules, port, taken, take };
  };
  const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

  it('goes on as long as its worker gives signs of life, however slow it is', async () => {
    const { warn, modules, taken, take } = ask(3);
    modules.alive({ rung: 0, copies: 3 });
    take(3);
    for (let minute = 0; minute < 60; minute++) {
      await pass(50);
      modules.alive({ rung: 0, copies: 3 });
    }
    expect(taken.size).toBe(0);
    modules.receive({ rung: 0, copies: 3, build: 'module 3' });
    await pass(0);
    expect(taken).toEqual(new Map([[3, 'module 3']]));
    await pass(1000);
    expect(warn).not.toHaveBeenCalled();
  });

  it('ends when the worker goes silent; without the kernels it gives no signs and gets more time', async () => {
    const beating = ask(3);
    beating.modules.alive({ rung: 0, copies: 3 });
    beating.modules.alive({ rung: 0, copies: 3 });
    beating.take(3);
    await pass(59);
    expect(beating.taken.size).toBe(0);
    await pass(2);
    expect(beating.taken).toEqual(new Map([[3, undefined]]));
    expect(beating.warn).toHaveBeenCalledTimes(1);

    const quiet = ask(3);
    quiet.modules.alive({ rung: 0, copies: 3 });
    quiet.take(3);
    await pass(179);
    expect(quiet.taken.size).toBe(0);
    await pass(2);
    expect(quiet.taken).toEqual(new Map([[3, undefined]]));
  });

  it('counts the silence from the question: signs that came during the ladder are read later', async () => {
    const { modules, taken, take } = ask(3);
    modules.alive({ rung: 0, copies: 3 });
    modules.alive({ rung: 0, copies: 3 });
    await pass(600);
    take(3);
    await pass(30);
    modules.alive({ rung: 0, copies: 3 });
    await pass(59);
    expect(taken.size).toBe(0);
  });

  it('of the queue lasts while another module is being built', async () => {
    const { modules, taken, take } = ask(3, 2);
    take(2);
    for (let minute = 0; minute < 10; minute++) {
      modules.alive({ rung: 0, copies: 3 });
      await pass(60);
    }
    expect(taken.size).toBe(0);
    await pass(180);
    expect(taken).toEqual(new Map([[2, undefined]]));
  });

  it('is not repeated for every module once all the workers are silent, and starts afresh with the next rung', async () => {
    const { wishes, modules, port, taken, take } = ask(3, 2);
    take(3);
    await pass(181);
    expect(taken).toEqual(new Map([[3, undefined]]));
    port.expect(intent, [2, 4]);
    take(2);
    take(4);
    await pass(0);
    expect(taken).toEqual(new Map([[3, undefined], [2, undefined], [4, undefined]]));
    expect(wishes).toHaveLength(1);
    port.release();
    port.expect(intent, [5]);
    expect(wishes.at(-1)).toMatchObject({ rung: 1, copies: [5] });
    take(5);
    modules.receive({ rung: 1, copies: 5, build: 'module 5' });
    await pass(0);
    expect(taken.get(5)).toBe('module 5');
  });

  it('ends at once when a message could not be read, but keeps the modules that came', async () => {
    const { modules, taken, take } = ask(3, 2);
    modules.receive({ rung: 0, copies: 3, build: 'module 3' });
    take(2);
    modules.lost();
    take(3);
    await pass(0);
    expect(taken).toEqual(new Map([[2, undefined], [3, 'module 3']]));
  });
});

/** A page with Workers in which the real `createEngineHost` runs over the engine `engine`; messages are structured copies. */
function site(engine: (modules: Parameters<Parameters<typeof createEngineHost>[0]['createEngine']>[0], index: number) => SiteEngine, limit = 3) {
  const workers: Array<{ terminated: boolean }> = [];
  const generator = new WorkerGenerator(() => {
    const index = workers.length;
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null, onerror: null, terminated: false,
      postMessage(message: EngineMessage) {
        const data = structuredClone(message);
        setTimeout(() => { if (!worker.terminated) handle(data); });
      },
      terminate() { worker.terminated = true; }
    };
    const handle = createEngineHost({
      createEngine: (modules) => engine(modules, index), kernelsFailed: () => false,
      post: (response) => {
        const data = structuredClone(response);
        setTimeout(() => { if (!worker.terminated) worker.onmessage?.({ data } as MessageEvent); });
      }
    });
    workers.push(worker);
    return worker as unknown as Worker;
  }, () => undefined, () => limit);
  return { generator, workers, running: () => workers.filter(({ terminated }) => !terminated).length };
}

/** An engine that asks for three modules, takes two and reports what it got in a message. */
const asking = (buildModule: SiteEngine['buildModule']) => (modules: Parameters<Parameters<typeof createEngineHost>[0]['createEngine']>[0]): SiteEngine =>
  Object.assign(async (request: ProductionIntent): Promise<GenerationResult> => {
    const port = modules('linear');
    port.expect(request, [3, 2, 4]);
    const taken = [await port.take(request, 3), await port.take(request, 2)];
    port.release();
    return { kind: 'failure', code: 'engine', message: taken.map(String).join(', ') };
  }, { buildModule });

describe('generation with module workers', () => {
  it('hears from a worker that builds a module, no more often than every few seconds', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const sent: unknown[] = [];
    const handle = createEngineHost({
      createEngine: (_, working) => {
        working();
        return Object.assign(async (): Promise<GenerationResult> => ({ kind: 'failure', code: 'engine' }), {
          buildModule: async () => {
            for (now = 1_000; now <= 12_000; now += 1_000) working();
            return 'module 3';
          }
        });
      },
      kernelsFailed: () => false, post: (response) => sent.push(response)
    });
    handle({ module: { rung: 0, copies: 3, intent, planner: 'linear' } });
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    expect(sent).toEqual([{ started: 3 }, { alive: 3 }, { alive: 3 }, { built: { rung: 0, copies: 3, build: 'module 3' } }]);
  });

  it('gives the engine modules built by other workers and stops them with the rung', async () => {
    const { generator, workers, running } = site(asking(async ({ copies, intent: whole }) => `${whole.targets![0]!.itemId} / ${copies}`));
    await expect(generator.generate(intent)).resolves.toMatchObject({ message: 'research / 3, research / 2' });
    expect(workers).toHaveLength(4);
    expect(running()).toBe(1);
    // The second request is a new ladder step: answers of the first do not concern it.
    await expect(generator.generate(intent)).resolves.toMatchObject({ message: 'research / 3, research / 2' });
    expect(running()).toBe(1);
  });

  it('leaves the modules to the engine when their build fails or there are no module workers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failing = site(asking(async () => { throw new Error('kernel crashed'); }));
    await expect(failing.generator.generate(intent)).resolves.toMatchObject({ message: 'undefined, undefined' });
    expect(warn).toHaveBeenCalled();
    const none = site(asking(async () => 'unused'), 0);
    await expect(none.generator.generate(intent)).resolves.toMatchObject({ message: 'undefined, undefined' });
    expect(none.workers).toHaveLength(1);
  });

  it.each(['cancel', 'dispose', 'crash'] as const)('stops every worker on %s', async (how) => {
    const { generator, workers, running } = site(asking(() => new Promise(() => undefined)));
    const controller = new AbortController();
    const outcome = generator.generate(intent, { signal: controller.signal }).catch((error: Error) => error.name);
    while (workers.length < 4) await tick();
    expect(running()).toBe(4);
    if (how === 'cancel') controller.abort();
    else if (how === 'dispose') generator.dispose();
    else (workers[0] as unknown as FakeWorker).onerror!({ preventDefault: () => undefined } as ErrorEvent);
    expect(running()).toBe(0);
    const result = await outcome;
    if (how === 'cancel') expect(result).toBe('AbortError');
    else expect(result).toMatchObject({ code: 'worker-crash' });
  });

  it('runs requests of one worker in turn', async () => {
    let active = 0;
    let most = 0;
    const engine = Object.assign(async (): Promise<GenerationResult> => {
      active += 1;
      most = Math.max(most, active);
      await tick();
      active -= 1;
      return { kind: 'failure', code: 'engine' };
    }, { buildModule: async () => 'unused' });
    const { generator } = site(() => engine);
    await Promise.all([generator.generate(intent), generator.generate(intent), generator.generate(intent)]);
    expect(most).toBe(1);
  });
});
