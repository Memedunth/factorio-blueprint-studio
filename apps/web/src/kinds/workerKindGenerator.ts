import { abortError } from '../generation/types';
import type { FactoryKindId, KindResult } from './contract';
import { executorFailure, KIND_WORKER_CRASH, KIND_WORKER_START } from './generation';
import type { KindGenerateOptions, KindGenerator } from './generation';
import type { KindWorkerRequest, KindWorkerResponse } from './kindsProtocol';

/**
 * Kind generation in its own Web Worker (`kinds.worker.ts`), separate from the belt `engine.worker.ts`. The Worker lives
 * between requests; kind engines are synchronous, so cancellation stops the Worker and the next request creates a new one —
 * like `WorkerGenerator`.
 */
export class WorkerKindGenerator implements KindGenerator {
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, { settle: (result: KindResult) => void; onProgress?: (fraction: number) => void }>();

  constructor(private readonly createWorker: () => Worker) {}

  generate(kind: FactoryKindId, request: unknown, { signal, onProgress }: KindGenerateOptions = {}): Promise<KindResult> {
    if (signal?.aborted) return Promise.reject(abortError());
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch {
      return Promise.resolve(executorFailure(KIND_WORKER_START));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        this.reset();
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        settle: (result) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(result);
        },
        ...(onProgress && { onProgress })
      });
      worker.postMessage({ id, kind, request } satisfies KindWorkerRequest);
    });
  }

  dispose(): void {
    this.reset();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.onmessage = ({ data }: MessageEvent<KindWorkerResponse>) => {
      const entry = this.pending.get(data.id);
      if ('progress' in data) {
        entry?.onProgress?.(data.progress);
        return;
      }
      this.pending.delete(data.id);
      entry?.settle(data.result);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      // An error of an already stopped Worker that the browser had queued does not concern the new request.
      if (this.worker === worker) this.reset();
    };
    // The answer came but could not be read, so the request would wait for it forever.
    worker.onmessageerror = () => {
      if (this.worker === worker) this.reset();
    };
    this.worker = worker;
    return worker;
  }

  /** Stops the Worker; requests still waiting for it finish with a Worker failure. */
  private reset(): void {
    this.worker?.terminate();
    this.worker = null;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const { settle } of waiting) settle(executorFailure(KIND_WORKER_CRASH));
  }
}
