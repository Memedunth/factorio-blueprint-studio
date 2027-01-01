import { createHash } from 'node:crypto';
import type { BlueprintScore, ImprovementCandidate, ImprovementStepResult, ImprovementVariant } from '@fbs/engine';
import { artifactScore, compareScores, ENGINE_VERSION, EngineOrchestrator, engineString, improvementVariants, rowLibrary } from '@fbs/engine';
import type { ExportArtifact } from '@fbs/ir';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { drawingLimits, waitsForEnd, withinLimits } from '../../apps/web/src/improve/drawingLimits';
import {
  IMPROVER_LAYOUT_STRATEGIES, improverVariants, runImprovementLoop, runImprovementTask
} from '../../apps/web/src/improve/improvementLoop';
import { improvementStep } from '../../apps/web/src/improve/improvementStep';
import type { ImproverRequest, ImproverResponse } from '../../apps/web/src/improve/improverProtocol';
import { InProcessImprover } from '../../apps/web/src/improve/inProcessImprover';
import type { Improvement, ImprovementProgress } from '../../apps/web/src/improve/types';
import { improverWorkers } from '../../apps/web/src/improve/workerCount';
import { WorkerImprover } from '../../apps/web/src/improve/workerImprover';
import { IndexedDbResultStore } from '../../apps/web/src/storage/indexedDbResultStore';
import { resultId } from '../../apps/web/src/storage/resultStore';
import type { StoredResult } from '../../apps/web/src/storage/resultStore';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios';

afterEach(() => {
  vi.useRealTimers();
});

const intent = SCENARIOS.find(({ id }) => id === 'pu2-red-compact-dauto')!.intent;
const baseline: BlueprintScore = { area: 1000, entities: 500 };

/** A candidate with a given score; the rest of the step fields do not matter to the loop. */
function candidate(variant: ImprovementVariant, score: BlueprintScore): ImprovementStepResult {
  const artifact = { mode: 'compact-factory', blueprintString: `0${variant.id}`, blocks: [] } as unknown as ExportArtifact;
  return { kind: 'candidate', variant, artifact, trace: {} as never, factoryGraph: {} as never, quality: {} as never, score };
}

describe('improvement loop', () => {
  it('keeps only strictly better candidates, in the seed order, until the variants run out', async () => {
    const scores: Record<string, BlueprintScore> = { d4: { area: 900, entities: 600 }, widen: { area: 900, entities: 450 }, d8: { area: 1000, entities: 400 } };
    const seen: string[] = [];
    const found: Improvement[] = [];
    const outcome = await runImprovementLoop({
      intent, baseline, seed: 42, budgetMs: 60_000, now: () => 0,
      step: async (variant) => {
        seen.push(variant.id);
        return scores[variant.id] ? candidate(variant, scores[variant.id]!) : { kind: 'rejected', variant, codes: ['LANE_FLOW'] };
      },
      onImprovement: (improvement) => found.push(improvement)
    });
    // 27 engine option variants preceded by "rows" and "row search": the site asks layout strategies first.
    expect(seen).toEqual(improvementVariants(intent, 42, { strategies: ['rows', 'rows-search'] }).map(({ id }) => id));
    expect(outcome).toMatchObject({ reason: 'exhausted', tried: 29, total: 29, seed: 42 });
    // d8 is not better by area, and equal scores do not replace the best one.
    let best = baseline;
    const expected: string[] = [];
    for (const id of seen) {
      const score = scores[id];
      if (score && compareScores(score, best) < 0) {
        best = score;
        expected.push(id);
      }
    }
    expect(found.map(({ variant }) => variant)).toEqual(expected);
    expect(outcome.best?.variant).toBe('widen');
    expect(outcome.best?.score).toEqual({ area: 900, entities: 450 });
    expect(outcome.best?.result).toMatchObject({ kind: 'success', artifact: { blueprintString: '0widen' } });
  });

  it('starts no step after the time limit and reports the progress', async () => {
    let clock = 0;
    const progress: ImprovementProgress[] = [];
    const outcome = await runImprovementLoop({
      intent, baseline, seed: 1, budgetMs: 25, now: () => clock,
      step: async (variant) => {
        clock += 10;
        return { kind: 'rejected', variant, codes: [] };
      },
      onProgress: (event) => progress.push(event)
    });
    expect(outcome).toMatchObject({ reason: 'budget', tried: 3, total: 29 });
    expect(progress.at(-1)).toMatchObject({ tried: 3, total: 29, elapsedMs: 30, budgetMs: 25, best: baseline, baseline });
  });

  it('stops between steps in the same thread and keeps what it found', async () => {
    const controller = new AbortController();
    const improver = new InProcessImprover({
      now: () => 0,
      step: async (_intent, variant) => {
        controller.abort();
        return candidate(variant, { area: 1, entities: 1 });
      }
    });
    const outcome = await improver.improve(intent, baseline, { budgetMs: 1000, seed: 3, signal: controller.signal });
    expect(outcome).toMatchObject({ reason: 'stopped', tried: 1 });
    expect(outcome.best?.score).toEqual({ area: 1, entities: 1 });
  });
});

/** Bus: three variants (`d1`, `d4`, `d8`). */
const bus = SCENARIOS.find(({ id }) => id === 'spm60-red-main-bus-dauto')!.intent;
const order = improvementVariants(bus, 9).map(({ id }) => id);

/** A Worker without a thread: the test decides when it is ready, what it answers and when it crashes. */
class FakeWorker {
  onmessage: ((event: MessageEvent<ImproverResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;
  readonly requests: ImproverRequest[] = [];
  postMessage(request: ImproverRequest): void {
    this.requests.push(request);
  }
  terminate(): void {
    this.terminated = true;
  }
  send(data: ImproverResponse): void {
    this.onmessage?.({ data } as MessageEvent<ImproverResponse>);
  }
  ready(): void {
    this.send({ ready: true });
  }
  /** Answer to the current job: a better blueprint with a given area, or "nothing better". */
  answer(area?: number): void {
    const { order: at, variant } = this.requests.at(-1)!.task;
    this.send({ order: at, ...(area !== undefined && { improvement: found(variant.id, area) }) });
  }
  crash(message = 'boom'): void {
    this.onerror?.({ message, preventDefault: () => {} } as ErrorEvent);
  }
  get current(): string | undefined {
    return this.requests.at(-1)?.task.variant.id;
  }
}

const found = (variant: string, area: number): Improvement => ({ result: { kind: 'success' } as never, score: { area, entities: 1 }, variant });

/** An improver with `count` fake Workers; `workers` are all those created, including replacements of crashed ones. */
function pool(count: number) {
  const workers: FakeWorker[] = [];
  const improver = new WorkerImprover(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  }, count);
  return { workers, improver };
}

describe('worker improver', () => {
  it('ends at the time limit on the main thread with the best result so far', async () => {
    vi.useFakeTimers();
    const { workers, improver } = pool(1);
    const improvements: Improvement[] = [];
    const pending = improver.improve(bus, baseline, { budgetMs: 50, seed: 9, planner: 'highs', onImprovement: (best) => improvements.push(best) });
    const [worker] = workers;
    worker!.ready();
    worker!.answer(800);
    await vi.advanceTimersByTimeAsync(49);
    expect(worker!.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const best = found(order[0]!, 800);
    await expect(pending).resolves.toEqual({ reason: 'budget', tried: 1, total: 3, seed: 9, best });
    expect(worker!.terminated).toBe(true);
    expect(improvements).toEqual([best]);
    expect(worker!.requests[0]).toMatchObject({ intent: bus, planner: 'highs', task: { order: 0, best: { score: baseline } } });
    expect(worker!.requests[0]!.leftMs).toBeGreaterThan(0);
  });

  it('stops at once and keeps the best result found', async () => {
    const { workers, improver } = pool(3);
    const controller = new AbortController();
    const pending = improver.improve(bus, baseline, { budgetMs: 60_000, seed: 9, signal: controller.signal });
    for (const worker of workers) worker.ready();
    workers[1]!.answer(700);
    controller.abort();
    await expect(pending).resolves.toMatchObject({ reason: 'stopped', tried: 1, best: found(order[1]!, 700) });
    expect(workers.every(({ terminated }) => terminated)).toBe(true);
  });

  it('ends when every variant is tried', async () => {
    const { workers, improver } = pool(1);
    const pending = improver.improve(bus, baseline, { budgetMs: 1000, seed: 2 });
    workers[0]!.ready();
    for (let i = 0; i < 3; i++) workers[0]!.answer();
    await expect(pending).resolves.toEqual({ reason: 'exhausted', tried: 3, total: 3, seed: 2 });
    expect(workers[0]!.terminated).toBe(true);
  });
});

describe('parallel improver', () => {
  it('shares one queue: every variant goes to exactly one worker, in the seed order', async () => {
    const { workers, improver } = pool(2);
    const progress: ImprovementProgress[] = [];
    const pending = improver.improve(intent, baseline, { budgetMs: 60_000, seed: 5, onProgress: (event) => progress.push(event) });
    expect(workers).toHaveLength(2);
    for (const worker of workers) worker.ready();
    for (let turn = 0; workers.some(({ terminated }) => !terminated); turn++) {
      // The first Worker is three times faster than the second.
      const worker = workers[turn % 4 === 3 ? 1 : 0]!;
      if (!worker.terminated) worker.answer();
    }
    // 27 option variants, with "rows" first.
    await expect(pending).resolves.toMatchObject({ reason: 'exhausted', tried: 29, total: 29 });
    const taken = workers.flatMap(({ requests }) => requests.map(({ task }) => task)).sort((a, b) => a.order - b.order);
    expect(taken.map(({ variant }) => variant.id)).toEqual(improvementVariants(intent, 5, { strategies: ['rows', 'rows-search'] }).map(({ id }) => id));
    expect(workers[1]!.requests.length).toBeGreaterThan(1);
    expect(progress.map(({ tried }) => tried)).toEqual([...progress.map(({ tried }) => tried)].sort((a, b) => a - b));
    expect(progress.at(-1)).toMatchObject({ tried: 29, total: 29 });
  });

  it('starts no more workers than there are variants, and none when there is nothing to try', async () => {
    const { workers, improver } = pool(8);
    const controller = new AbortController();
    const pending = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9, signal: controller.signal });
    expect(workers).toHaveLength(3);
    controller.abort();
    await pending;
    const explicit = SCENARIOS.find(({ id }) => id === 'spm60-red-main-bus-d1')!.intent;
    await expect(improver.improve(explicit, baseline, { budgetMs: 1000, seed: 9 })).resolves.toEqual({ reason: 'exhausted', tried: 0, total: 0, seed: 9 });
    expect(workers).toHaveLength(3);
  });

  it('takes the worker count from the processor, leaving two threads free, up to four', () => {
    expect([1, 2, 3, 4, 6, 8, 32].map(improverWorkers)).toEqual([1, 1, 1, 2, 4, 4, 4]);
    expect(improverWorkers(undefined)).toBe(2);
  });

  it('gives the same result whatever order the workers finish in, with ties broken by the variant order', async () => {
    const run = async (finish: readonly number[]) => {
      const { workers, improver } = pool(3);
      const pending = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9 });
      for (const worker of workers) worker.ready();
      // The third variant is worse, the first two have the same score.
      for (const at of finish) workers[at]!.answer([600, 600, 650][at]);
      return pending;
    };
    const outcomes = [await run([0, 1, 2]), await run([1, 0, 2]), await run([2, 1, 0])];
    for (const outcome of outcomes) expect(outcome.best).toEqual(found(order[0]!, 600));
  });

  it('counts the variant of a crashed worker as tried, replaces the worker and goes on', async () => {
    const { workers, improver } = pool(2);
    const pending = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9 });
    for (const worker of workers) worker.ready();
    workers[0]!.crash();
    expect(workers[0]!.terminated).toBe(true);
    expect(workers[1]!.terminated).toBe(false);
    expect(workers).toHaveLength(3);
    workers[2]!.ready();
    expect(workers.map(({ current }) => current)).toEqual(order);
    workers[1]!.answer(500);
    workers[2]!.answer();
    await expect(pending).resolves.toEqual({ reason: 'exhausted', tried: 3, total: 3, seed: 9, best: found(order[1]!, 500) });
  });

  it('goes on without a worker that cannot start and fails only when none is left', async () => {
    const { workers, improver } = pool(2);
    const pending = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9 });
    workers[0]!.crash('404');
    expect(workers).toHaveLength(2);
    workers[1]!.ready();
    expect(workers[1]!.current).toBe(order[0]);
    for (let i = 0; i < 3; i++) workers[1]!.answer();
    await expect(pending).resolves.toMatchObject({ reason: 'exhausted', tried: 3 });

    const dead = pool(2);
    const failed = dead.improver.improve(bus, baseline, { budgetMs: 1000, seed: 9 });
    for (const worker of [...dead.workers]) worker.crash('404');
    await expect(failed).resolves.toEqual({ reason: 'failed', tried: 0, total: 3, seed: 9, message: '404' });
    const refusing = new WorkerImprover(() => { throw new Error('no workers'); }, 2);
    await expect(refusing.improve(bus, baseline, { budgetMs: 1000, seed: 9 })).resolves.toMatchObject({ reason: 'failed', message: 'no workers' });
  });

  it('reports a failure when every variant threw, not when one did', async () => {
    const run = async (errors: number) => {
      const { workers, improver } = pool(1);
      const pending = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9 });
      workers[0]!.ready();
      for (let i = 0; i < 3; i++) workers[0]!.send({ order: i, ...(i < errors && { error: 'no solver' }) });
      return pending;
    };
    expect(await run(1)).toEqual({ reason: 'exhausted', tried: 3, total: 3, seed: 9 });
    expect(await run(3)).toEqual({ reason: 'failed', tried: 3, total: 3, seed: 9, message: 'no solver' });
  });

  it('ignores answers that arrive after a stop or after a new request', async () => {
    const { workers, improver } = pool(1);
    const controller = new AbortController();
    const improvements: Improvement[] = [];
    const listeners = { onImprovement: (best: Improvement) => improvements.push(best) };
    const first = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9, signal: controller.signal, ...listeners });
    workers[0]!.ready();
    const late = workers[0]!.onmessage!;
    const lateError = workers[0]!.onerror!;
    controller.abort();
    const second = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9, ...listeners });
    // Messages of the old Worker that the browser has already queued.
    late({ data: { order: 0, improvement: found(order[0]!, 1) } } as MessageEvent<ImproverResponse>);
    lateError({ message: 'late', preventDefault: () => {} } as ErrorEvent);
    expect(improvements).toEqual([]);
    expect(workers).toHaveLength(2);
    workers[1]!.ready();
    // An answer that is not for the current job does not close it.
    workers[1]!.send({ order: 2, improvement: found(order[2]!, 1) });
    for (let i = 0; i < 3; i++) workers[1]!.answer();
    await expect(first).resolves.toEqual({ reason: 'stopped', tried: 0, total: 3, seed: 9 });
    await expect(second).resolves.toEqual({ reason: 'exhausted', tried: 3, total: 3, seed: 9 });
    expect(improvements).toEqual([]);
  });

  it('starts nothing after a stop from inside a listener', async () => {
    const { workers, improver } = pool(1);
    const controller = new AbortController();
    let events = 0;
    const pending = improver.improve(bus, baseline, {
      budgetMs: 1000, seed: 9, signal: controller.signal,
      onProgress: ({ tried }) => {
        events++;
        if (tried) controller.abort();
      }
    });
    workers[0]!.ready();
    workers[0]!.crash();
    await expect(pending).resolves.toEqual({ reason: 'stopped', tried: 1, total: 3, seed: 9 });
    expect(workers).toHaveLength(1);

    const stopping = new AbortController();
    const second = improver.improve(bus, baseline, {
      budgetMs: 1000, seed: 9, signal: stopping.signal, onProgress: () => events++, onImprovement: () => stopping.abort()
    });
    workers[1]!.ready();
    events = 0;
    workers[1]!.answer(500);
    await expect(second).resolves.toMatchObject({ reason: 'stopped', tried: 1, best: found(order[0]!, 500) });
    expect(workers[1]!.requests).toHaveLength(1);
    expect(events).toBe(0);
  });

  it('sends a blueprint to the main thread only when it beats the best one known', async () => {
    const task = { order: 4, variant: { id: 'd4' }, best: { score: baseline, order: 2 } };
    const step = (score: BlueprintScore) => async (variant: ImprovementVariant) => candidate(variant, score);
    expect(await runImprovementTask(step({ area: 1000, entities: 499 }), task)).toMatchObject({ variant: 'd4', score: { area: 1000, entities: 499 } });
    expect(await runImprovementTask(step(baseline), task)).toBeUndefined();
    expect(await runImprovementTask(step({ area: 1001, entities: 1 }), task)).toBeUndefined();
    // An equal score of an earlier variant replaces the later one: the outcome does not depend on the order of answers.
    expect(await runImprovementTask(step(baseline), { ...task, best: { score: baseline, order: 7 } })).toBeDefined();
  });
});

describe('limits and interim blueprints of the improver', () => {
  const drawn = (width: number, height: number, entities: number, mode: 'compact-factory' | 'main-bus' = 'compact-factory') =>
    ({ mode, blueprintString: '', blocks: [{ spatial: { width, height, entities: Array(entities).fill({}) } }] }) as unknown as ExportArtifact;
  const within = (before: ExportArtifact, after: ExportArtifact) => withinLimits({ artifact: after, score: artifactScore(after) }, drawingLimits(before));

  it('refuses over 5 % more entities and a long thin strip, however small the area', () => {
    const before = drawn(100, 100, 1000);
    expect(within(before, drawn(80, 80, 1050))).toBe(true);
    expect(within(before, drawn(80, 80, 1051))).toBe(false);
    expect(within(before, drawn(20, 200, 900))).toBe(false);
    // A short stack is not a strip, and the bus is long by construction.
    expect(within(before, drawn(16, 82, 900))).toBe(true);
    expect(within(drawn(100, 100, 1000, 'main-bus'), drawn(20, 200, 900, 'main-bus'))).toBe(true);
    // A strip can only be replaced by a shorter and no more slender one.
    expect(within(drawn(50, 500, 1000), drawn(50, 400, 900))).toBe(true);
    expect(within(drawn(50, 500, 1000), drawn(30, 400, 900))).toBe(false);
  });

  it('takes a short thin stack only when it is a fifth smaller, and only at the end of the step', () => {
    const before = drawn(36, 55, 1000);
    // 14×120 is 15 % smaller than 36×55 but twice as long; 14×110 is 22 % smaller.
    expect(within(before, drawn(14, 120, 900))).toBe(false);
    expect(within(before, drawn(14, 110, 900))).toBe(true);
    expect(within(before, drawn(30, 60, 900))).toBe(true);
    expect(within(drawn(14, 120, 1000), drawn(14, 110, 900))).toBe(true);
    const waits = (artifact: ExportArtifact) => waitsForEnd({ artifact }, drawingLimits(before));
    expect([drawn(14, 110, 900), drawn(30, 60, 900)].map(waits)).toEqual([true, false]);
  });

  it('sends interim blueprints that beat the best one and stay within the limits', async () => {
    const task = { order: 0, variant: { id: 'rows' }, best: { score: { area: 1000, entities: 100 }, order: -1 } };
    const sized = (variant: ImprovementVariant, width: number, entities: number) =>
      ({ ...candidate(variant, { area: width * 10, entities }), artifact: drawn(width, 10, entities) }) as ImprovementCandidate;
    const partial: number[] = [];
    const final = await runImprovementTask(async (variant, onCandidate) => {
      for (const [width, entities] of [[90, 100], [95, 90], [50, 106], [80, 104]] as const) onCandidate!(sized(variant, width, entities));
      return sized(variant, 80, 104);
    }, task, { maxEntities: 105 }, ({ score }) => partial.push(score.area));
    expect(partial).toEqual([900, 800]);
    // The final blueprint is the same as the last one sent: it does not travel twice.
    expect(final).toBeUndefined();
  });

  it('keeps an interim blueprint when the time ends in the middle of the step', async () => {
    vi.useFakeTimers();
    try {
      const { workers, improver } = pool(1);
      const improved: number[] = [];
      const pending = improver.improve(bus, baseline, { budgetMs: 1000, seed: 9, onImprovement: ({ score }) => improved.push(score.area) });
      workers[0]!.ready();
      workers[0]!.send({ order: 0, partial: found(order[0]!, 700) });
      workers[0]!.send({ order: 0, partial: found(order[0]!, 800) });
      expect(workers[0]!.requests).toHaveLength(1);
      vi.advanceTimersByTime(1000);
      await expect(pending).resolves.toMatchObject({ reason: 'budget', tried: 0, best: found(order[0]!, 700) });
      expect(improved).toEqual([700]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('rows layout strategy in the improver', () => {
  /** pu2-red-compact-d1: recorded stack 3510 (1437 entities) -> dense record 2470 (1016) with a stand proof. */
  const dense = rowLibrary.entries.find(({ id, unitOnly }) => id === 'dense-pu2-red' && !unitOnly)!.expect;
  const denseArea = 2470;
  const pu2d1 = SCENARIOS.find(({ id }) => id === 'pu2-red-compact-d1')!.intent;
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

  it('asks for the rows variant first, before the seeded engine options', () => {
    expect(IMPROVER_LAYOUT_STRATEGIES).toEqual(['rows', 'rows-search']);
    const variants = improverVariants(pu2d1, 11);
    expect(variants[0]).toEqual({ id: 'rows', strategies: ['rows'] });
    expect(variants[1]).toEqual({ id: 'rows-search', strategies: ['rows-search'] });
    expect(variants.slice(2)).toEqual(improvementVariants(pu2d1, 11));
    // The bus has no "rows" variant.
    expect(improverVariants(bus, 9)).toEqual(improvementVariants(bus, 9));
  });

  it('picks rows on a library intent, and the stored result reopens byte-identical', { timeout: 120_000 }, async () => {
    const fast = await new EngineOrchestrator().run(pu2d1, catalog);
    const baseline = artifactScore(fast.artifact);
    // Step by step the clock advances by 1: a limit of 3 lets through "rows" and the first ordinary variant (real engine
    // runs); the row search takes tens of seconds, so it is a stub here (its test is row-search.test.ts).
    let clock = 0;
    const run = improvementStep(pu2d1);
    const seen: string[] = [];
    const outcome = await runImprovementLoop({
      intent: pu2d1, baseline, seed: 7, budgetMs: 3, now: () => clock,
      step: async (variant) => {
        seen.push(variant.id);
        const result = variant.id === 'rows-search' ? { kind: 'rejected' as const, variant, codes: ['LAYOUT_STRATEGY_MISS'] } : await run(variant);
        clock += 1;
        return result;
      }
    });
    expect(seen).toEqual(improverVariants(pu2d1, 7).slice(0, 3).map(({ id }) => id));
    expect(seen[0]).toBe('rows');
    expect(outcome).toMatchObject({ reason: 'budget', tried: 3, seed: 7 });
    const best = outcome.best!;
    expect(best.variant).toBe('rows');
    expect(best.score.area).toBe(denseArea);
    expect(sha256(engineString(best.result.artifact.blocks[0]!))).toBe(dense.sha256);
    expect(compareScores(best.score, baseline)).toBeLessThan(0);
    const { artifact } = best.result;

    // A record as useImprovement makes it, and a new storage on the same database: the same bytes and the "rows" origin.
    const idb = new IDBFactory();
    const record: StoredResult = {
      schema: 1, blueprintString: artifact.blueprintString, intent: pu2d1, planner: 'linear',
      engine: ENGINE_VERSION, catalog: catalog.version, score: best.score, baseline,
      origin: { variant: best.variant, seed: outcome.seed }, result: best.result
    };
    const id = await new IndexedDbResultStore(idb).save(record);
    const saved = await new IndexedDbResultStore(idb).load(id);
    expect(saved?.blueprintString).toBe(artifact.blueprintString);
    expect(sha256(engineString(saved!.result.artifact.blocks[0]!))).toBe(dense.sha256);
    expect(saved?.result.artifact.blueprintString).toBe(artifact.blueprintString);
    expect(saved).toMatchObject({ schema: 1, planner: 'linear', origin: { variant: 'rows', seed: 7 }, score: { area: denseArea } });
    expect(id).toBe(resultId(saved!));
  });

  it('uses the verified one-beacon layout for auto density', async () => {
    const result = await improvementStep(intent)({ id: 'rows', strategies: ['rows'] });
    expect(result.kind).toBe('candidate');
    if (result.kind === 'candidate') expect(result.score.area).toBe(denseArea);
  });

  it('rejects a non-library intent with LAYOUT_STRATEGY_MISS, and the loop carries on', { timeout: 60_000 }, async () => {
    // The row library has no stack inserters.
    const outside = { ...intent, targets: [{ itemId: 'bulk-inserter', ratePerSecond: 0.2 }] };
    const run = improvementStep(outside);
    const miss = await run({ id: 'rows', strategies: ['rows'] });
    expect(miss).toEqual({ kind: 'rejected', variant: { id: 'rows', strategies: ['rows'] }, codes: ['LAYOUT_STRATEGY_MISS'] });

    // A real step for "rows", stubs for the rest: the loop goes through all variants and takes the best ordinary one.
    const seen: string[] = [];
    const outcome = await runImprovementLoop({
      intent: outside, baseline, seed: 42, budgetMs: 60_000, now: () => 0,
      step: async (variant) => {
        seen.push(variant.id);
        if (variant.id === 'rows') return run(variant);
        return variant.id === 'd4' ? candidate(variant, { area: 900, entities: 450 }) : { kind: 'rejected', variant, codes: ['LANE_FLOW'] };
      }
    });
    expect(seen).toEqual(improverVariants(outside, 42).map(({ id }) => id));
    expect(outcome).toMatchObject({ reason: 'exhausted', tried: 29, total: 29 });
    expect(outcome.best?.variant).toBe('d4');
  });
});
