import type { ExportArtifact, LayoutMode, PipelineTrace, ProductionIntent } from '@fbs/ir';
import { rememberFreshness, stopsFromSpoilage, wholeFactory } from '../analysis/freshnessCache';
import type { BlueprintAnalyzer } from '../analysis/types';
import { gameDataOfIntent } from '../catalog/gameDataId';
import { workKey } from './crashGuard';
import type { CrashGuard } from './crashGuard';
import { abortError } from './types';
import type { BlueprintGenerator, GenerateOptions, GenerationFailure, GenerationResult, GenerationSuccess, LayoutFallback } from './types';

/**
 * How long to wait for a single Space Age blueprint. In a pass over 2,000 single factories, 56 took longer than 30 s
 * and another 107 did not finish within a minute; the book for the same request is ready in seconds.
 */
export const SINGLE_LAYOUT_LIMIT_MS = 30_000;

/** The layout the site gives instead of a failed one: a book lays no belts between blocks, so it builds where a single factory does not. */
const guaranteed: LayoutMode = 'modular';

/** Whether the failure of a single blueprint could depend on the layout. */
export function dependsOnLayout({ code }: GenerationFailure): boolean {
  return code !== 'request' && code !== 'constraints' && code !== 'surface' && code !== 'worker-start';
}

export interface LayoutFallbackOptions {
  /** Freshness check of a single Space Age factory; without it the blueprint is returned unchecked. */
  analyzer?: BlueprintAnalyzer;
  limitMs?: number;
  /** Memory of tab crashes: the request that killed it becomes a book at once. */
  guard?: CrashGuard;
}

/**
 * A generator that always leads to an answer: when the chosen single blueprint does not build, takes too long or would stop
 * because of spoilage, the same request becomes a modular book, and the result says why. The book itself has no fallback
 * layout: the bus did not succeed after it even once in 453 passes of the form. The time limit and freshness apply only to
 * Space Age.
 */
export class LayoutFallbackGenerator implements BlueprintGenerator {
  constructor(private readonly inner: BlueprintGenerator, private readonly options: LayoutFallbackOptions = {}) {}

  async generate(intent: ProductionIntent, options: GenerateOptions = {}): Promise<GenerationResult> {
    const requested = intent.layoutMode ?? guaranteed;
    if (requested === guaranteed) return this.inner.generate(intent, options);
    const single = await this.single(intent, options);
    if ('result' in single) return single.result;
    const fallback: LayoutFallback = { requested, used: guaranteed, ...single };
    options.onLayoutFallback?.(fallback);
    const book = await this.inner.generate({ ...intent, layoutMode: guaranteed }, options);
    // The book failed too: its reason is shown — it is about the block itself, not about belts between blocks.
    return book.kind === 'success' ? { ...book, fallback } : { ...book, triedLayouts: [requested, guaranteed] };
  }

  dispose(): void {
    this.inner.dispose?.();
  }

  /** A single blueprint that can be returned, or the reason to take the book. */
  private async single(intent: ProductionIntent, options: GenerateOptions): Promise<{ result: GenerationResult } | Pick<LayoutFallback, 'reason' | 'failure' | 'issues'>> {
    const { signal } = options;
    if (signal?.aborted) throw abortError();
    const work = workKey(intent, options.planner);
    if (this.options.guard?.crashed(work)) return { reason: 'failed', failure: { code: 'worker-crash' }, issues: [] };
    const end = this.options.guard?.begin(work);
    const spaceAge = gameDataOfIntent(intent) === 'space-age';
    const attempt = new AbortController();
    const cancel = () => attempt.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    let slow = false;
    let settled = false;
    const timer = spaceAge ? setTimeout(() => {
      slow = true;
      attempt.abort();
    }, this.options.limitMs ?? SINGLE_LAYOUT_LIMIT_MS) : undefined;
    // A preliminary blueprint is copied too, so a dead one is not shown; a shown one is already an answer and the time limit is lifted.
    const { onPreliminary } = options;
    const checkedPreliminary = !onPreliminary || !spaceAge ? onPreliminary : (artifact: ExportArtifact) => {
      void this.stops(artifact, undefined, attempt.signal).then((issues) => {
        if (settled || issues) return;
        clearTimeout(timer);
        onPreliminary(artifact);
      }, () => undefined);
    };
    let first: GenerationResult;
    try {
      first = await this.inner.generate(intent, { ...options, signal: attempt.signal, ...(checkedPreliminary && { onPreliminary: checkedPreliminary }) });
    } catch (error) {
      if (slow && !signal?.aborted) return { reason: 'slow' };
      throw error;
    } finally {
      end?.();
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    if (first.kind === 'success') return this.fresh(first, spaceAge, options);
    if (!dependsOnLayout(first)) return { result: first };
    const { code, message, trace } = first;
    return {
      reason: 'failed', failure: { code, ...(message !== undefined && { message }) },
      issues: trace?.issues.filter(({ severity }) => severity === 'error') ?? []
    };
  }

  private async fresh(result: GenerationSuccess, spaceAge: boolean, { signal, onFreshnessCheck }: GenerateOptions):
    Promise<{ result: GenerationResult } | Pick<LayoutFallback, 'reason' | 'issues'>> {
    if (!spaceAge || !this.options.analyzer) return { result };
    onFreshnessCheck?.();
    const issues = await this.stops(result.artifact, result.trace, signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      // A failure of the check itself does not condemn the blueprint: the result panel tries again and says it is not checked.
      return undefined;
    });
    return issues ? { reason: 'spoils', issues } : { result };
  }

  /** The freshness diagnostic if, according to it, the factory will stop. */
  private async stops(artifact: ExportArtifact, trace?: PipelineTrace, signal?: AbortSignal) {
    const drawing = wholeFactory(artifact, trace);
    if (!drawing || !this.options.analyzer) return undefined;
    const issues = await this.options.analyzer.freshness(drawing, { gameData: 'space-age', ...(signal && { signal }) });
    rememberFreshness(drawing, issues);
    return stopsFromSpoilage(issues) ? issues : undefined;
  }
}
