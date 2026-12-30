import type { BlueprintMetrics } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent } from '@fbs/ir';
import { catalog } from '../catalog/gameCatalog';
import { rememberMetrics, wholeDrawing } from '../reports/drawingMetrics';
import { ModulePool, moduleWorkers } from './modulePool';
import { abortError } from './types';
import type { BlueprintGenerator, GenerateOptions, GenerationProgress, GenerationResult } from './types';
import type { EngineMessage, WarmupRequest, WarmupResponse, WorkerRequest, WorkerResponse } from './workerProtocol';

/** The longest wait for idle time: warm-up itself does not run on the main thread, so a busy page does not postpone it for long. */
const IDLE_TIMEOUT_MS = 2000;

/** Runs work when the browser is idle; without `requestIdleCallback` (Safari), a little later. */
const whenIdle = (callback: () => void): void => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => callback(), { timeout: IDLE_TIMEOUT_MS });
  else setTimeout(callback, 200);
};

/** After such a blueprint the Worker would hold hundreds of megabytes that the page and the improver need: the next request takes a new one. */
const HUGE_ENTITIES = 50_000;

const isHuge = (result: GenerationResult): boolean => result.kind === 'success'
  && result.artifact.blocks.reduce((sum, { spatial }) => sum + spatial.entities.length, 0) > HUGE_ENTITIES;

/** Number of module Workers for this device. */
const deviceModuleWorkers = (): number => typeof navigator === 'undefined' ? 0
  : moduleWorkers(navigator.hardwareConcurrency, (navigator as Navigator & { deviceMemory?: number }).deviceMemory);

/** Metrics from the Worker concern a single base-game factory: it does not send them for the rest. */
function keepMetrics(artifact: ExportArtifact, metrics: BlueprintMetrics | undefined): void {
  const drawing = metrics && wholeDrawing(artifact);
  if (drawing) rememberMetrics(drawing, catalog, metrics);
}

/**
 * Generation in a Web Worker. The Worker lives between requests, so the catalog and engine are initialised once.
 * The engine is synchronous, so cancellation stops the Worker, and the next request creates a new one.
 *
 * Warm-up (`warmUp`) runs in a spare Worker, so a real request never waits for it: a request arriving during warm-up is
 * executed by an ordinary Worker and the spare one is stopped. A warmed spare becomes the ordinary one.
 *
 * Several more identical Workers build the replication modules of a large factory in parallel (`ModulePool`): they appear
 * when the generation Worker asks for them and disappear with the request, however it ends.
 */
export class WorkerGenerator implements BlueprintGenerator {
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, {
    settle: (result: GenerationResult) => void;
    /** A single factory request: it warms the Worker itself with the same code as the warm-up. */
    factory: boolean;
    onProgress?: (progress: GenerationProgress) => void;
    onPreliminary?: (artifact: ExportArtifact) => void;
  }>();
  /** Warm-up happens once per page lifetime: `wanted` — waiting for idle time, `over` — done, failed or no longer needed. */
  private warmup: 'none' | 'wanted' | 'running' | 'over' = 'none';
  private spare: Worker | null = null;
  private modules: ModulePool | null = null;

  constructor(
    private readonly createWorker: () => Worker, private readonly idle: (callback: () => void) => void = whenIdle,
    private readonly moduleWorkerLimit: () => number = deviceModuleWorkers
  ) {}

  generate(intent: ProductionIntent, { signal, onProgress, onPreliminary, planner }: GenerateOptions = {}): Promise<GenerationResult> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.warmup === 'running') this.endWarmup();
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch {
      return Promise.resolve({ kind: 'failure', code: 'worker-start' });
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        this.reset();
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { settle: (result) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      }, factory: intent.layoutMode === 'compact-factory' || intent.layoutMode === 'main-bus', ...(onProgress && { onProgress }), ...(onPreliminary && { onPreliminary }) });
      const request: WorkerRequest = { id, intent, ...(planner && planner !== 'linear' && { planner }) };
      worker.postMessage(request);
    });
  }

  /** Warms the Worker up once, when the browser is idle and there are no requests. A warm-up failure changes nothing. */
  warmUp(): void {
    if (this.warmup !== 'none') return;
    this.warmup = 'wanted';
    this.scheduleWarmup();
  }

  dispose(): void {
    this.endWarmup();
    this.reset();
  }

  private scheduleWarmup(): void {
    if (this.warmup === 'wanted' && !this.pending.size) this.idle(() => this.startWarmup());
  }

  private startWarmup(): void {
    // A request may have arrived while we waited for idle time: warm-up returns to the queue when it completes.
    if (this.warmup !== 'wanted' || this.pending.size) return;
    this.warmup = 'running';
    try {
      const spare = this.createWorker();
      this.spare = spare;
      spare.onmessage = ({ data }: MessageEvent<WarmupResponse>) => {
        if (this.spare !== spare) return;
        if (!data.warmed) {
          this.endWarmup();
          return;
        }
        this.spare = null;
        this.warmup = 'over';
        this.worker?.terminate();
        this.adopt(spare);
      };
      spare.onerror = (event) => {
        event.preventDefault();
        this.endWarmup();
      };
      spare.onmessageerror = () => {
        if (this.spare === spare) this.endWarmup();
      };
      spare.postMessage({ warmup: true } satisfies WarmupRequest);
    } catch {
      this.endWarmup();
    }
  }

  private endWarmup(): void {
    this.warmup = 'over';
    this.spare?.terminate();
    this.spare = null;
  }

  private ensureWorker(): Worker {
    return this.worker ?? this.adopt(this.createWorker());
  }

  private adopt(worker: Worker): Worker {
    worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
      const entry = this.pending.get(data.id);
      if ('progress' in data) {
        entry?.onProgress?.(data.progress);
        return;
      }
      if ('preliminary' in data) {
        keepMetrics(data.preliminary, data.metrics);
        entry?.onPreliminary?.(data.preliminary);
        return;
      }
      if ('modules' in data) {
        if (!entry) return;
        this.modules ??= new ModulePool(this.createWorker, this.moduleWorkerLimit(),
          (answer) => worker.postMessage({ answer } satisfies EngineMessage), (alive) => worker.postMessage({ alive } satisfies EngineMessage));
        this.modules.wish(data.modules);
        return;
      }
      if (data.result.kind === 'success') keepMetrics(data.result.artifact, data.metrics);
      this.closeModules();
      this.pending.delete(data.id);
      if (entry?.factory) this.endWarmup();
      if (this.worker === worker && !this.pending.size && isHuge(data.result)) {
        this.worker = null;
        worker.terminate();
      }
      entry?.settle(data.result);
      this.scheduleWarmup();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      // An error of an already stopped Worker that the browser had queued does not concern the new request.
      if (this.worker === worker) this.reset();
    };
    // A result the page could not read (most often out of memory) will not come a second time.
    worker.onmessageerror = () => {
      if (this.worker === worker) this.reset();
    };
    this.worker = worker;
    return worker;
  }

  private closeModules(): void {
    this.modules?.close();
    this.modules = null;
  }

  /** Stops the Worker; requests still waiting for it finish with a Worker failure. */
  private reset(): void {
    this.closeModules();
    this.worker?.terminate();
    this.worker = null;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const { settle } of waiting) settle({ kind: 'failure', code: 'worker-crash' });
    this.scheduleWarmup();
  }
}
