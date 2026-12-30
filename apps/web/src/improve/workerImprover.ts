import { ImprovementQueue } from '@fbs/engine';
import type { BlueprintScore, ImprovementTask } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { improvementProgress, improverVariants } from './improvementLoop';
import type { ImproverRequest, ImproverResponse } from './improverProtocol';
import type { BlueprintImprover, Improvement, ImprovementOutcome, ImproveOptions } from './types';

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Improver in several Web Workers. The shared variant queue, time limit and best found are here, on the main thread; a Worker
 * takes one variant, returns the result and asks for the next. Each improvement gets new Workers: an engine step is
 * synchronous, so the time limit, stopping and a new request stop them all at once, and late answers are discarded.
 *
 * A crashed Worker costs only its variant (it counts as checked): a new one takes its place, the rest go on.
 * A Worker that could not even load is not replaced; improvement has failed when none are left.
 */
export class WorkerImprover implements BlueprintImprover {
  private readonly active = new Set<() => void>();

  /** `workers` is the maximum number of Workers for improving a blueprint with this score (`improverWorkers` on the site). */
  constructor(private readonly createWorker: () => Worker, private readonly workers: number | ((baseline: BlueprintScore) => number) = 1) {}

  improve(intent: ProductionIntent, baseline: BlueprintScore, options: ImproveOptions): Promise<ImprovementOutcome> {
    const { planner, budgetMs, seed, limits, signal, onProgress, onImprovement } = options;
    return new Promise((resolve) => {
      const queue = new ImprovementQueue(improverVariants(intent, seed), baseline);
      const started = performance.now();
      const alive = new Set<Worker>();
      let best: Improvement | undefined;
      /** Whether at least one variant finished without an exception: if none, improvement failed. */
      let answered = false;
      let failure: string | undefined;
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined = undefined;

      const retire = (worker: Worker) => {
        alive.delete(worker);
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      };
      const finish = (reason: ImprovementOutcome['reason']) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        this.active.delete(stop);
        const { tried, total } = queue;
        for (const worker of [...alive]) retire(worker);
        resolve({
          reason, tried, total, seed, ...(best && { best }), ...(reason === 'failed' && failure !== undefined && { message: failure })
        });
      };
      const stop = () => finish('stopped');
      // A listener may stop the improvement right from its call: after that no events, tasks or new Workers.
      const report = (variant?: string) => {
        if (!finished) onProgress?.(improvementProgress(queue, baseline, performance.now() - started, budgetMs, variant));
      };
      /** End if everything is checked or nobody is left to work. */
      const settle = () => {
        if (queue.done) finish(answered || queue.total === 0 ? 'exhausted' : 'failed');
        else if (!alive.size) finish('failed');
      };

      const launch = () => {
        if (finished) return;
        let worker: Worker;
        try {
          worker = this.createWorker();
        } catch (error) {
          failure = messageOf(error);
          return;
        }
        alive.add(worker);
        let ready = false;
        let task: ImprovementTask | undefined;
        const next = () => {
          if (finished) return;
          task = queue.take();
          if (!task) {
            // No more variants: memory is freed while the rest finish theirs.
            retire(worker);
            return;
          }
          worker.postMessage({ intent, ...(planner && planner !== 'linear' && { planner }), task, leftMs: budgetMs - (performance.now() - started), ...(limits && { limits }) } satisfies ImproverRequest);
          report(task.variant.id);
        };
        worker.onmessage = ({ data }: MessageEvent<ImproverResponse>) => {
          if (finished) return;
          if ('ready' in data) {
            ready = true;
          } else {
            // An answer not to this Worker's current task is stale.
            if (data.order !== task?.order) return;
            if ('partial' in data) {
              if (!queue.offer(data.order, data.partial.score)) return;
              best = data.partial;
              onImprovement?.(best);
              report(task.variant.id);
              return;
            }
            if (data.error === undefined) answered = true;
            else failure = data.error;
            if (queue.complete(data.order, data.improvement?.score)) {
              best = data.improvement!;
              onImprovement?.(best);
            }
            report();
          }
          next();
          settle();
        };
        worker.onerror = (event) => {
          event.preventDefault();
          if (finished) return;
          failure = event.message;
          if (task) queue.complete(task.order);
          retire(worker);
          if (task) report();
          if (ready && !queue.empty) launch();
          settle();
        };
      };

      if (signal?.aborted) {
        stop();
        return;
      }
      this.active.add(stop);
      signal?.addEventListener('abort', stop, { once: true });
      timer = setTimeout(() => finish('budget'), budgetMs);
      const workers = typeof this.workers === 'number' ? this.workers : this.workers(baseline);
      for (let i = Math.min(workers, queue.total); i > 0; i--) launch();
      settle();
    });
  }

  /** Stops all improvements still running. */
  dispose(): void {
    for (const stop of [...this.active]) stop();
  }
}
