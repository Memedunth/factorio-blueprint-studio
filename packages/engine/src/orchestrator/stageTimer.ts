import type { IGameDataCatalog, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { BlueprintCodec } from '../codec/blueprintCodec.js';
import type { FactorioBlueprintDTO, WiredBlueprint } from '../codec/blueprintCodec.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';

/**
 * A clock in milliseconds passed by the caller (`performance.now` in Node or a browser). The engine does not read time
 * itself: without a clock `PipelineTrace.timingsMs` stays empty, and the result does not depend on the clock.
 */
export type EngineClock = () => number;

/** Stages of `PipelineTrace.timingsMs`. `other` is the rest of `total` that fell into no stage. */
export type EngineStage = 'solve' | 'segment' | 'stamps' | 'compose' | 'validation' | 'codec' | 'quality';

/**
 * Counts the own time of stages: the time of a nested stage is subtracted from the one that called it (stamp validation
 * goes to `validation`, not to `stamps`). So the stages plus `other` add up to `total`.
 */
export class StageTimer {
  private readonly totals = new Map<EngineStage, number>();
  private readonly stack: Array<{ start: number; nested: number }> = [];
  private readonly started: number;

  constructor(private readonly now: EngineClock) {
    this.started = now();
  }

  time<T>(stage: EngineStage, run: () => T): T {
    this.enter();
    try {
      return run();
    } finally {
      this.leave(stage);
    }
  }

  async timeAsync<T>(stage: EngineStage, run: () => Promise<T>): Promise<T> {
    this.enter();
    try {
      return await run();
    } finally {
      this.leave(stage);
    }
  }

  /** Milliseconds by stage, `other` and `total` since the timer was created. */
  snapshot(): Record<string, number> {
    const total = this.now() - this.started;
    const timings: Record<string, number> = {};
    let staged = 0;
    for (const stage of ['solve', 'segment', 'stamps', 'compose', 'validation', 'codec', 'quality'] as const) {
      const value = this.totals.get(stage);
      if (value === undefined) continue;
      timings[stage] = value;
      staged += value;
    }
    timings.other = Math.max(0, total - staged);
    timings.total = total;
    return timings;
  }

  private enter(): void {
    this.stack.push({ start: this.now(), nested: 0 });
  }

  private leave(stage: EngineStage): void {
    const frame = this.stack.pop()!;
    const elapsed = this.now() - frame.start;
    this.totals.set(stage, (this.totals.get(stage) ?? 0) + elapsed - frame.nested);
    const parent = this.stack[this.stack.length - 1];
    if (parent) parent.nested += elapsed;
  }
}

/** Delegates to the given pipeline and records its time in `validation` of the current run. */
export class TimedValidationPipeline extends ValidationPipeline {
  constructor(private readonly inner: ValidationPipeline, private readonly timer: () => StageTimer | undefined) {
    super([]);
  }

  override run(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const timer = this.timer();
    return timer ? timer.time('validation', () => this.inner.run(bp, catalog)) : this.inner.run(bp, catalog);
  }

  override runUntil(bp: SpatialBlueprintIR, catalog: IGameDataCatalog,
    stop: Parameters<ValidationPipeline['runUntil']>[2], skip?: Parameters<ValidationPipeline['runUntil']>[3],
    known?: Parameters<ValidationPipeline['runUntil']>[4]): ReturnType<ValidationPipeline['runUntil']> {
    return this.timed(() => this.inner.runUntil(bp, catalog, stop, skip, known));
  }

  override runFirst(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, code: string): ReturnType<ValidationPipeline['runFirst']> {
    const first = this.timed(() => this.inner.runFirst(bp, catalog, code));
    return { issues: first.issues, rest: (stop, skip) => this.timed(() => first.rest(stop, skip)) };
  }

  private timed<T>(run: () => T): T {
    const timer = this.timer();
    return timer ? timer.time('validation', run) : run();
  }

  override without(...codes: string[]): ValidationPipeline {
    return new TimedValidationPipeline(this.inner.without(...codes), this.timer);
  }
}

/** Delegates to the given codec and records the encoding time in `codec` of the current run. */
export class TimedBlueprintCodec extends BlueprintCodec {
  constructor(private readonly inner: BlueprintCodec, private readonly timer: () => StageTimer | undefined) {
    super();
  }

  private timed<T>(run: () => T): T {
    const timer = this.timer();
    return timer ? timer.time('codec', run) : run();
  }

  override toDto(bp: WiredBlueprint, catalog: IGameDataCatalog): FactorioBlueprintDTO {
    return this.timed(() => this.inner.toDto(bp, catalog));
  }

  override encode(bp: WiredBlueprint, catalog: IGameDataCatalog): string {
    return this.timed(() => this.inner.encode(bp, catalog));
  }

  override encodeBook(label: string, blocks: readonly WiredBlueprint[], catalog: IGameDataCatalog): string {
    return this.timed(() => this.inner.encodeBook(label, blocks, catalog));
  }
}
