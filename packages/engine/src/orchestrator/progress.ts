/**
 * Progress of one engine run. The engine reports the stage and the share of work done through a callback in the
 * `EngineOrchestrator` options; the `packages/ir` contracts do not change. The share is work, not time: search nodes of the
 * composer's attempts, composed workshops, checked bus candidates, built blocks. It never decreases, and a ladder rung
 * that was not reached is simply skipped. The engine itself does not read time, so determinism is unaffected.
 */

/**
 * Stages: `plan` - solver and segmentation; `blocks` - block stamps; `compose` - factory composition; `encode` - codec and
 * quality report. The composer step tells where it is now: flat attempts, workshops, workshop top level or bus.
 */
export type EngineProgressStage = 'plan' | 'blocks' | 'compose' | 'encode';
export type ComposeProgressStep = 'flat' | 'workshops' | 'top' | 'bus';

export interface EngineProgress {
  stage: EngineProgressStage;
  step?: ComposeProgressStep;
  /** Share of the whole run, 0…1, never decreasing. */
  fraction: number;
}

export type EngineProgressListener = (progress: EngineProgress) => void;

/** Stage boundaries as shares of the whole run. */
const stageRanges: Readonly<Record<EngineProgressStage, readonly [number, number]>> = {
  plan: [0, 0.03],
  blocks: [0.03, 0.15],
  compose: [0.15, 0.97],
  encode: [0.97, 1]
};

/**
 * Turns a stage share into a run share and filters out small changes: an event goes out when the share grew by at least
 * 0.5 % or the stage or step changed, so the Worker is not flooded with messages.
 */
export class ProgressTracker {
  private fraction = 0;
  private last: EngineProgress | undefined;

  constructor(private readonly listener: EngineProgressListener) {}

  report(stage: EngineProgressStage, local: number, step?: ComposeProgressStep): void {
    const [from, to] = stageRanges[stage];
    const share = Number.isFinite(local) ? Math.min(1, Math.max(0, local)) : 0;
    this.fraction = Math.max(this.fraction, from + (to - from) * share);
    const last = this.last;
    if (last && last.stage === stage && last.step === step && this.fraction - last.fraction < 0.005 && this.fraction < 1) return;
    this.last = { stage, ...(step && { step }), fraction: this.fraction };
    this.listener(this.last);
  }

  done(): void {
    this.report('encode', 1);
  }
}

/**
 * The share inside the composer: nested ranges (`within`) divide its work among ladder rungs, workshops and attempts, and
 * `report` turns a local share into a share of the whole composition.
 */
export class ProgressSpan {
  private from = 0;
  private to = 1;

  constructor(private readonly sink: (fraction: number, step: ComposeProgressStep) => void) {}

  report(local: number, step: ComposeProgressStep): void {
    const share = Number.isFinite(local) ? Math.min(1, Math.max(0, local)) : 0;
    this.sink(this.from + (this.to - this.from) * share, step);
  }

  within<T>(from: number, to: number, run: () => T): T {
    const outer = { from: this.from, to: this.to };
    const width = outer.to - outer.from;
    this.from = outer.from + width * from;
    this.to = outer.from + width * to;
    try {
      return run();
    } finally {
      this.from = outer.from;
      this.to = outer.to;
    }
  }
}
