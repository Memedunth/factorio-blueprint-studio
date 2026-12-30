import type { BlueprintScore } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import type { PlannerId } from '../generation/planner';
import type { GenerationSuccess } from '../generation/types';
import type { DrawingLimits } from './drawingLimits';

/** Default improvement budget: 2 minutes. */
export const DEFAULT_IMPROVE_BUDGET_MS = 120_000;

/** Improvement progress: how many variants of all were checked, time and the best score against the fast path. */
export interface ImprovementProgress {
  tried: number;
  total: number;
  elapsedMs: number;
  budgetMs: number;
  baseline: BlueprintScore;
  best: BlueprintScore;
  /** The variant a worker has just taken (`ImprovementVariant.id`); others may be checked in parallel. */
  variant?: string;
}

/** A blueprint better than the previous best: the full engine result, score and the variant that produced it. */
export interface Improvement {
  result: GenerationSuccess;
  score: BlueprintScore;
  variant: string;
}

/**
 * How improvement ended: `exhausted` — all variants checked, `budget` — time ran out, `stopped` — stopped by the player,
 * `failed` — worker failure (`message`). `best` is the best found (if anything at all beat the fast path).
 */
export interface ImprovementOutcome {
  reason: 'exhausted' | 'budget' | 'stopped' | 'failed';
  best?: Improvement;
  tried: number;
  total: number;
  seed: number;
  message?: string;
}

export interface ImproveOptions {
  planner?: PlannerId;
  /** Time limit, ms. */
  budgetMs: number;
  /** Seed of the variant order: comes from outside, the engine has no randomness. */
  seed: number;
  /** Limits from the first blueprint (`drawingLimits`); without them only the score judges a candidate. */
  limits?: DrawingLimits;
  /** Stopping: the promise resolves with `reason: 'stopped'` and the best found. */
  signal?: AbortSignal;
  onProgress?: (progress: ImprovementProgress) => void;
  onImprovement?: (improvement: Improvement) => void;
}

/**
 * Improver port: after the fast path it looks for a blueprint with a better scoreboard score (area, then entities),
 * each candidate passes the full `ValidationPipeline`. On the site several Web Workers are behind the port, in tests the same thread.
 */
export interface BlueprintImprover {
  improve(intent: ProductionIntent, baseline: BlueprintScore, options: ImproveOptions): Promise<ImprovementOutcome>;
  dispose?(): void;
}
