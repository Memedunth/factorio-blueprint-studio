import { ImprovementQueue, ROW_FACTORY_STRATEGY_ID, ROW_SEARCH_STRATEGY_ID, improvementVariants, ranksBefore } from '@fbs/engine';
import type { BlueprintScore, ImprovementCandidate, ImprovementStepResult, ImprovementTask, ImprovementVariant } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { waitsForEnd, withinLimits } from './drawingLimits';
import type { DrawingLimits } from './drawingLimits';
import type { Improvement, ImprovementOutcome, ImprovementProgress } from './types';

/**
 * Layout strategies the improver tries first: "rows" — a factory from the library of recorded blueprints, then "row search"
 * — the same kind of factory found on the spot for a request outside the library. The worker creates the strategies
 * themselves (`improvementStep.ts`); a request the strategy cannot compose is rejected with `LAYOUT_STRATEGY_MISS`, and the
 * loop goes on with ordinary variants.
 */
export const IMPROVER_LAYOUT_STRATEGIES: readonly string[] = [ROW_FACTORY_STRATEGY_ID, ROW_SEARCH_STRATEGY_ID];

/** Improver variants for a request: layout strategies first, then engine options shuffled by the seed. */
export function improverVariants(intent: ProductionIntent, seed: number): ImprovementVariant[] {
  return improvementVariants(intent, seed, { strategies: IMPROVER_LAYOUT_STRATEGIES });
}

/** An engine step; `onCandidate` receives blueprints found before the end of the step, and only `wanted` ones go through the expensive check. */
export type ImprovementStep = (
  variant: ImprovementVariant, onCandidate?: (candidate: ImprovementCandidate) => void, wanted?: (candidate: ImprovementCandidate) => boolean
) => Promise<ImprovementStepResult>;

export interface ImprovementLoopInput {
  intent: ProductionIntent;
  /** Score of the fast path blueprint: a candidate must be strictly better. */
  baseline: BlueprintScore;
  seed: number;
  budgetMs: number;
  /** Application clock (`performance.now`); the engine does not read time. */
  now: () => number;
  /** One engine step (`runImprovementStep`) with the worker's planner and catalog. */
  step: ImprovementStep;
  /** Limits from the first blueprint: a candidate outside them is not an improvement, however small. */
  limits?: DrawingLimits;
  /** Checked between steps: the step itself is synchronous. */
  stopped?: () => boolean;
  onProgress?: (progress: ImprovementProgress) => void;
  onImprovement?: (improvement: Improvement) => void;
}

/**
 * Executes a queue task. Returns a blueprint only if it is better than the best one at the time the task was handed out:
 * the queue discards the rest anyway, so the Worker does not copy megabytes of a worse result to the main thread.
 */
export async function runImprovementTask(
  step: ImprovementStep, { order, variant, best }: ImprovementTask, limits?: DrawingLimits, onPartial?: (improvement: Improvement) => void
): Promise<Improvement | undefined> {
  let leader = best;
  const wanted = (candidate: ImprovementCandidate) => ranksBefore({ score: candidate.score, order }, leader) && (!limits || withinLimits(candidate, limits));
  const improvementOf = (result: ImprovementStepResult): Improvement | undefined => {
    if (result.kind !== 'candidate' || !wanted(result)) return undefined;
    const { artifact, trace, factoryGraph, quality, score } = result;
    return { result: { kind: 'success', artifact, trace, factoryGraph, quality }, score, variant: variant.id };
  };
  return improvementOf(await step(variant, onPartial && ((candidate) => {
    const improvement = improvementOf(candidate);
    if (!improvement || (limits && waitsForEnd(candidate, limits))) return;
    leader = { score: improvement.score, order };
    onPartial(improvement);
  }), wanted));
}

/**
 * Single-threaded improver loop: variants in `improvementVariants` order until they run out, time is exhausted or it is
 * stopped. A new step does not start past the time limit. The parallel version is `WorkerImprover`;
 * both work on the same `ImprovementQueue`.
 */
export async function runImprovementLoop(input: ImprovementLoopInput): Promise<ImprovementOutcome> {
  const { intent, baseline, seed, budgetMs, now, step, limits } = input;
  const queue = new ImprovementQueue(improverVariants(intent, seed), baseline);
  const started = now();
  let best: Improvement | undefined;
  const progress = (variant?: string) => input.onProgress?.(improvementProgress(queue, baseline, now() - started, budgetMs, variant));
  const outcome = (reason: ImprovementOutcome['reason']): ImprovementOutcome => ({
    reason, tried: queue.tried, total: queue.total, seed, ...(best && { best })
  });
  while (!queue.done) {
    if (input.stopped?.()) return outcome('stopped');
    if (now() - started >= budgetMs) return outcome('budget');
    const task = queue.take()!;
    progress(task.variant.id);
    const improvement = await runImprovementTask(step, task, limits);
    if (queue.complete(task.order, improvement?.score)) {
      best = improvement!;
      input.onImprovement?.(best);
    }
    progress();
  }
  return outcome('exhausted');
}

/** Improvement progress for the interface from the queue state. */
export function improvementProgress(
  queue: ImprovementQueue, baseline: BlueprintScore, elapsedMs: number, budgetMs: number, variant?: string
): ImprovementProgress {
  return { tried: queue.tried, total: queue.total, elapsedMs, budgetMs, baseline, best: queue.best.score, ...(variant && { variant }) };
}
