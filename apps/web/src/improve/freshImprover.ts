import type { BlueprintScore } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { rememberFreshness, stopsFromSpoilage } from '../analysis/freshnessCache';
import type { BlueprintAnalyzer } from '../analysis/types';
import { gameDataOfIntent } from '../catalog/gameDataId';
import type { BlueprintImprover, ImproveOptions, Improvement, ImprovementOutcome } from './types';

/**
 * An improver that does not return dead factories: a smaller single Space Age blueprint in which spoilable items do not
 * reach the machines is not an improvement. The base game and books go unchecked.
 */
export class FreshImprover implements BlueprintImprover {
  constructor(private readonly inner: BlueprintImprover, private readonly analyzer: BlueprintAnalyzer) {}

  async improve(intent: ProductionIntent, baseline: BlueprintScore, options: ImproveOptions): Promise<ImprovementOutcome> {
    if (gameDataOfIntent(intent) !== 'space-age' || (intent.layoutMode ?? 'modular') === 'modular') return this.inner.improve(intent, baseline, options);
    let last: Improvement | undefined;
    let checks: Promise<void> = Promise.resolve();
    const check = (improvement: Improvement) => {
      checks = checks.then(async () => {
        if (improvement === last || !await this.lives(improvement)) return;
        last = improvement;
        options.onImprovement?.(improvement);
      });
    };
    const { best, ...outcome } = await this.inner.improve(intent, baseline, { ...options, onImprovement: check });
    if (best) check(best);
    await checks;
    return { ...outcome, ...(last && { best: last }) };
  }

  dispose(): void {
    this.inner.dispose?.();
  }

  private async lives({ result: { artifact } }: Improvement): Promise<boolean> {
    const drawing = artifact.blocks[0]?.spatial;
    if (!drawing) return false;
    try {
      const issues = await this.analyzer.freshness(drawing, { gameData: 'space-age' });
      rememberFreshness(drawing, issues);
      return !stopsFromSpoilage(issues);
    } catch {
      return false;
    }
  }
}
