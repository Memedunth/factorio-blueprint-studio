import type { BlueprintScore, ImprovementStepResult, ImprovementVariant } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { improvementStep } from './improvementStep';
import { runImprovementLoop } from './improvementLoop';
import type { ImprovementStep } from './improvementLoop';
import type { BlueprintImprover, ImprovementOutcome, ImproveOptions } from './types';

/**
 * Improver in the same thread: for tests and environments without Worker. An engine step is synchronous, so the time limit
 * and stopping take effect between steps. `now` and `step` can be replaced (tests).
 */
export class InProcessImprover implements BlueprintImprover {
  constructor(private readonly hooks: {
    now?: () => number;
    step?: (intent: ProductionIntent, variant: ImprovementVariant) => Promise<ImprovementStepResult>;
  } = {}) {}

  async improve(intent: ProductionIntent, baseline: BlueprintScore, options: ImproveOptions): Promise<ImprovementOutcome> {
    const { planner, budgetMs, seed, limits, signal, onProgress, onImprovement } = options;
    const { now = () => performance.now(), step } = this.hooks;
    const run: ImprovementStep = step ? (variant) => step(intent, variant) : improvementStep(intent, planner, undefined, budgetMs, limits);
    return runImprovementLoop({
      intent, baseline, seed, budgetMs, now, ...(limits && { limits }),
      // Yield control before every step so that stopping and interface updates get through between steps.
      step: async (variant, onCandidate, wanted) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return run(variant, onCandidate, wanted);
      },
      stopped: () => signal?.aborted ?? false,
      ...(onProgress && { onProgress }),
      ...(onImprovement && { onImprovement })
    });
  }
}
