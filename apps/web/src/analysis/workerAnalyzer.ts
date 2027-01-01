import type { FloorBound } from '@fbs/engine';
import type { FactoryPlanIR, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { abortError } from '../generation/types';
import type { AnalysisRequest, AnalysisResponse, AnalysisTask } from './analysisProtocol';
import type { AnalysisOptions, BlueprintAnalyzer, LaneLoadsResult } from './types';

interface Pending {
  /** The answer has the type of the request with the same `id`: the method that sent the request knows it. */
  resolve(result: unknown): void;
  reject(error: unknown): void;
}

/**
 * Blueprint analysis in a separate Web Worker, so that counting the lanes of a megabase and the area lower bound (seconds)
 * does not block the interface or occupy the generation Worker. Cancelling the last request stops the Worker.
 */
export class WorkerAnalyzer implements BlueprintAnalyzer {
  private worker: Worker | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly createWorker: () => Worker) {}

  laneLoads(blueprint: SpatialBlueprintIR, options?: AnalysisOptions): Promise<LaneLoadsResult> {
    return this.request<LaneLoadsResult>({ kind: 'lanes', blueprint }, options);
  }

  freshness(blueprint: SpatialBlueprintIR, options?: AnalysisOptions): Promise<readonly ValidationIssue[]> {
    return this.request<readonly ValidationIssue[]>({ kind: 'freshness', blueprint }, options);
  }

  areaFloor(plan: FactoryPlanIR, options?: AnalysisOptions): Promise<FloorBound> {
    return this.request<FloorBound>({ kind: 'floor', plan }, options);
  }

  dispose(): void {
    this.reset();
  }

  private request<T>(task: AnalysisTask, { signal, gameData }: AnalysisOptions = {}): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError());
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        if (!this.pending.size) this.reset();
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (result) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(result as T);
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        }
      });
      const request: AnalysisRequest = { id, ...(gameData && gameData !== 'base' && { gameData }), ...task };
      worker.postMessage(request);
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.onmessage = ({ data }: MessageEvent<AnalysisResponse>) => {
      const settle = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (!settle) return;
      if (data.ok) settle.resolve(data.result);
      else settle.reject(new Error(data.message));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      // An error of an already stopped Worker that the browser had queued does not concern the new request.
      if (this.worker === worker) this.reset();
    };
    this.worker = worker;
    return worker;
  }

  /** Stops the Worker; requests still waiting finish with an error. */
  private reset(): void {
    this.worker?.terminate();
    this.worker = null;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const { reject } of waiting) reject(new Error('Analysis worker stopped'));
  }
}
