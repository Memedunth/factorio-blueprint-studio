import type { EngineMessage, ModuleAnswer, ModuleResponse, ModuleSign, ModuleTask, ModuleWish } from './workerProtocol';

/**
 * The maximum number of module Workers at once: the replication search rarely asks for more than three modules, and each
 * Worker can take up to 1 GB.
 */
const MAX_MODULE_WORKERS = 3;

/** Two threads are left to the page and the generation Worker, which composes workshops at this time. */
const RESERVED_THREADS = 2;

/** Gigabytes of device memory per module Worker: the rest is taken by the page, the generation Worker and other programs. */
const MEMORY_GB_PER_WORKER = 2;

/** With fewer threads modules wait for the replication rung. */
const AHEAD_THREADS = 8;

/** A Worker that has not started its module in this time will not load: the generation Worker builds the module. */
const START_LIMIT_MS = 10_000;

/**
 * How many Workers to give modules by `navigator.hardwareConcurrency` and `navigator.deviceMemory` (GB, Chromium only);
 * 0 means the generation Worker builds the modules itself one by one.
 */
export function moduleWorkers(hardwareConcurrency: number | undefined, deviceMemoryGb?: number): number {
  const byMemory = deviceMemoryGb ? Math.floor(deviceMemoryGb / MEMORY_GB_PER_WORKER) : MAX_MODULE_WORKERS;
  return Math.max(0, Math.min(MAX_MODULE_WORKERS, byMemory, (hardwareConcurrency || 4) - RESERVED_THREADS));
}

/**
 * Whether to build modules already during the workshop ladder, when it is unknown whether replication will be reached. A
 * request that is composed from workshops throws this work away, so it must run on truly free threads.
 */
export function modulesAhead(hardwareConcurrency: number | undefined): boolean {
  return (hardwareConcurrency || 4) >= AHEAD_THREADS;
}

/**
 * Workers that build the replication modules of one request in parallel. They live on the page, not in the generation
 * Worker: during the ladder it is busy with synchronous work and could not start a nested Worker, while the page is free and
 * stops them all together. They appear with the first wish and disappear at the end of the rung (`close`) so as not to hold
 * memory.
 *
 * A failure always yields an answer without a module, so the engine does not wait for it in vain. After a failure there is
 * one Worker fewer: the most likely cause is memory.
 */
export class ModulePool {
  private readonly workers = new Map<Worker, { task?: ModuleTask; timer?: ReturnType<typeof setTimeout> }>();
  private queue: ModuleTask[] = [];
  private wanted: ReadonlySet<number> = new Set();
  /** Modules of this rung that are already being built or have an answer. */
  private readonly taken = new Set<number>();
  private rung: number | undefined;

  /**
   * `limit` is the maximum number of Workers, `answer` passes a module or a refusal to the generation Worker, `alive`
   * passes a sign that a module is being built: if a Worker vanishes without an event, the engine will not wait for it forever.
   */
  constructor(
    private readonly createWorker: () => Worker, private limit: number, private readonly answer: (answer: ModuleAnswer) => void,
    private readonly alive?: (sign: ModuleSign) => void
  ) {}

  /** A new wish replaces the previous one: modules not yet started that are not in it are dropped. */
  wish(wish: ModuleWish): void {
    if ('released' in wish || wish.rung !== this.rung) this.close();
    if ('released' in wish) return;
    const { copies, ...request } = wish;
    this.rung = request.rung;
    this.wanted = new Set(copies);
    this.queue = copies.filter((count) => !this.taken.has(count)).map((count) => ({ ...request, copies: count }));
    this.assign();
  }

  /** Stops all Workers; modules being built are lost. */
  close(): void {
    for (const worker of [...this.workers.keys()]) this.retire(worker);
    this.queue = [];
    this.taken.clear();
    this.rung = undefined;
  }

  private assign(): void {
    while (this.queue.length) {
      const worker = this.free();
      if (!worker) break;
      this.start(worker, this.queue.shift()!);
    }
    // Nobody is left to build: the engine does everything itself.
    if (!this.workers.size) for (const task of this.queue.splice(0)) this.refuse(task);
  }

  /** A free Worker, new or taken from a module that is no longer needed. */
  private free(): Worker | undefined {
    for (const [worker, { task }] of this.workers) if (!task) return worker;
    if (this.workers.size >= this.limit) {
      const stale = [...this.workers].find(([, { task }]) => !this.wanted.has(task!.copies));
      if (!stale) return undefined;
      this.taken.delete(stale[1].task!.copies);
      this.retire(stale[0]);
    }
    try {
      return this.hire();
    } catch {
      this.limit = this.workers.size;
      return undefined;
    }
  }

  private hire(): Worker {
    const worker = this.createWorker();
    this.workers.set(worker, {});
    worker.onmessage = ({ data }: MessageEvent<ModuleResponse>) => {
      const state = this.workers.get(worker);
      if (!state?.task) return;
      clearTimeout(state.timer);
      if (!('built' in data)) {
        const { rung, copies } = state.task;
        this.alive?.({ rung, copies });
        return;
      }
      this.workers.set(worker, {});
      this.answer(data.built);
      this.assign();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.lose(worker);
    };
    // An answer the page could not read will not come a second time.
    worker.onmessageerror = () => this.lose(worker);
    return worker;
  }

  private start(worker: Worker, task: ModuleTask): void {
    this.taken.add(task.copies);
    this.workers.set(worker, { task, timer: setTimeout(() => this.lose(worker), START_LIMIT_MS) });
    worker.postMessage({ module: task } satisfies EngineMessage);
  }

  /** The Worker crashed or failed to load. */
  private lose(worker: Worker): void {
    const state = this.workers.get(worker);
    if (!state) return;
    this.retire(worker);
    this.limit -= 1;
    if (state.task) this.refuse(state.task);
    this.assign();
  }

  private refuse({ rung, copies }: ModuleTask): void {
    this.taken.add(copies);
    this.answer({ rung, copies });
  }

  private retire(worker: Worker): void {
    clearTimeout(this.workers.get(worker)?.timer);
    this.workers.delete(worker);
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
}
