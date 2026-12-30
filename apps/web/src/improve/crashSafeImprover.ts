import type { BlueprintScore } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { workKey } from '../generation/crashGuard';
import type { CrashGuard } from '../generation/crashGuard';
import type { BlueprintImprover, ImproveOptions, ImprovementOutcome } from './types';

/** An improver that does not take on again a request on which the tab crashed: otherwise the reloaded page would crash too. */
export class CrashSafeImprover implements BlueprintImprover {
  constructor(private readonly inner: BlueprintImprover, private readonly guard: CrashGuard) {}

  async improve(intent: ProductionIntent, baseline: BlueprintScore, options: ImproveOptions): Promise<ImprovementOutcome> {
    const work = workKey(intent, options.planner);
    if (this.guard.crashed(work)) return { reason: 'failed', tried: 0, total: 0, seed: options.seed, message: 'the browser tab ran out of memory' };
    const end = this.guard.begin(work);
    try {
      return await this.inner.improve(intent, baseline, options);
    } finally {
      end();
    }
  }

  dispose(): void {
    this.inner.dispose?.();
  }
}
