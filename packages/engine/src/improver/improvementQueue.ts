import { compareScores } from './improvement.js';
import type { BlueprintScore, ImprovementVariant } from './improvement.js';

/** A blueprint score with the place of its variant in the search order; the fast path's blueprint is at `BASELINE_ORDER`. */
export interface RankedScore {
  score: BlueprintScore;
  order: number;
}

/** The fast path stands before all variants, so a variant with the same score does not replace it. */
export const BASELINE_ORDER = -1;

/**
 * Whether `a` ranks before `b`: a strictly better score, and at equal scores the variant earlier in the search order. The
 * order is total, so the best of the checked variants does not depend on the sequence in which their results arrived.
 */
export function ranksBefore(a: RankedScore, b: RankedScore): boolean {
  return (compareScores(a.score, b.score) || a.order - b.order) < 0;
}

/** A task for a worker: the variant, its place in the order and the best at the moment of issue (worse need not be sent). */
export interface ImprovementTask {
  order: number;
  variant: ImprovementVariant;
  best: RankedScore;
}

/**
 * Shared queue of improver variants: several workers take variants in the given order, the queue counts the checked ones
 * and keeps the best score. A pure data structure: no time, threads or blueprints; the clock, Workers and the results
 * themselves are in the app. A worker that crashed closes its task without a score: the variant is checked.
 */
export class ImprovementQueue {
  private next = 0;
  private readonly running = new Set<number>();
  private leader: RankedScore;

  constructor(private readonly variants: readonly ImprovementVariant[], baseline: BlueprintScore) {
    this.leader = { score: baseline, order: BASELINE_ORDER };
  }

  get total(): number {
    return this.variants.length;
  }

  /** How many variants have been checked: including rejected ones and those whose worker crashed. */
  get tried(): number {
    return this.next - this.running.size;
  }

  get best(): RankedScore {
    return this.leader;
  }

  /** All variants are issued (some may still be running). */
  get empty(): boolean {
    return this.next === this.total;
  }

  /** All variants are issued and closed. */
  get done(): boolean {
    return this.tried === this.total;
  }

  /** The next variant, or `undefined` when all are issued. */
  take(): ImprovementTask | undefined {
    const variant = this.variants[this.next];
    if (!variant) return undefined;
    const order = this.next++;
    this.running.add(order);
    return { order, variant, best: this.leader };
  }

  /** An intermediate blueprint of a task still running: it becomes the best likewise, and the variant stays unchecked. */
  offer(order: number, score: BlueprintScore): boolean {
    const candidate = { score, order };
    if (!this.running.has(order) || !ranksBefore(candidate, this.leader)) return false;
    this.leader = candidate;
    return true;
  }

  /**
   * Closes a task: with the score of a candidate that passed the full check, or without it (variant rejected, worker
   * crashed). Returns whether the candidate became the best. A task that is not among the issued ones changes nothing.
   */
  complete(order: number, score?: BlueprintScore): boolean {
    if (!this.running.delete(order) || !score) return false;
    const candidate = { score, order };
    if (!ranksBefore(candidate, this.leader)) return false;
    this.leader = candidate;
    return true;
  }
}
