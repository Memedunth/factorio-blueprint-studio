import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii, simulateFactory, stopAtFirstError } from '@fbs/engine';
import type { CompactBlueprint, EngineProgress } from '@fbs/engine';
import type { IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { ValidationPipeline } from '../../packages/engine/src/validators/validationPipeline.js';
import { ProgressSpan, ProgressTracker } from '../../packages/engine/src/orchestrator/progress.js';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';
import { clockLimitMs } from '../support/machineSpeed';

/**
 * Speed: validation stops as soon as the verdict is known (candidates that cannot win are not validated at all), a
 * progress hook, skipping of hopeless attempts. Blueprints do not change — the byte lock and the scoreboard guard this;
 * here are the contracts of the new parts and one compact factory end to end.
 */
const catalog = new VanillaCatalog();
const scenario = (id: string) => SCENARIOS.find((candidate) => candidate.id === id)!;

describe('validation stops once the verdict is known', () => {
  const issue = (code: string, severity: ValidationIssue['severity']): ValidationIssue => ({ code, severity, message: code });
  const calls: string[] = [];
  const rule = (code: string, issues: ValidationIssue[]): IValidationRule => ({
    code,
    validate: () => {
      calls.push(code);
      return issues;
    }
  });
  const bp = { id: 'x', width: 1, height: 1, entities: [], inputs: [], outputs: [] } as unknown as SpatialBlueprintIR;

  it('runs every rule when nothing fails and stops after the first rule with an error', () => {
    const passing = new ValidationPipeline([rule('A', [issue('W', 'warning')]), rule('B', []), rule('C', [])]);
    calls.length = 0;
    expect(passing.runUntil(bp, catalog, stopAtFirstError)).toEqual({ issues: [issue('W', 'warning')], complete: true });
    expect(calls).toEqual(['A', 'B', 'C']);

    const failing = new ValidationPipeline([rule('A', []), rule('B', [issue('E', 'error')]), rule('C', [issue('F', 'error')])]);
    calls.length = 0;
    const partial = failing.runUntil(bp, catalog, stopAtFirstError);
    expect(partial).toEqual({ issues: [issue('E', 'error')], complete: false });
    expect(calls).toEqual(['A', 'B']);
    // The full run begins with the partial issues.
    expect(failing.run(bp, catalog).slice(0, partial.issues.length)).toEqual(partial.issues);
  });

  it('passes the codes of the rules not yet run to the stop condition', () => {
    const seen: string[][] = [];
    const pipeline = new ValidationPipeline([rule('A', []), rule('B', [issue('E', 'error')]), rule('C', [])]);
    pipeline.runUntil(bp, catalog, (_issues, remaining) => {
      seen.push([...remaining]);
      return false;
    });
    expect(seen).toEqual([['B', 'C'], ['C']]);
  });

  it('skips one rule and still runs the later ones; the run is then partial', () => {
    const pipeline = new ValidationPipeline([rule('A', [issue('E', 'error')]), rule('B', [issue('F', 'error')]), rule('C', [issue('W', 'warning')])]);
    calls.length = 0;
    expect(pipeline.runUntil(bp, catalog, () => false, (code) => code === 'B'))
      .toEqual({ issues: [issue('E', 'error'), issue('W', 'warning')], complete: false });
    expect(calls).toEqual(['A', 'C']);
    calls.length = 0;
    expect(pipeline.runUntil(bp, catalog, () => false, () => false).complete).toBe(true);
    expect(calls).toEqual(['A', 'B', 'C']);
  });

  it('runs the steady-state rule after the lane rule in the default order, so a lane-rejected bus layout can skip it', () => {
    const codes = (createStampValidation() as unknown as { rules: IValidationRule[] }).rules.map(({ code }) => code);
    expect(codes.indexOf('STEADY_STATE_SHORTFALL')).toBeGreaterThan(codes.indexOf('LANE_FLOW'));
    expect(codes.indexOf('LANE_FLOW')).toBeGreaterThan(-1);
  });
});

describe('progress', () => {
  it('maps stage shares onto the run, never decreases and reports a change of stage', () => {
    const events: EngineProgress[] = [];
    const tracker = new ProgressTracker((progress) => events.push(progress));
    tracker.report('plan', 1);
    tracker.report('compose', 0.5, 'flat');
    tracker.report('compose', 0.25, 'workshops');
    tracker.report('compose', 0.5001, 'workshops');
    tracker.done();
    expect(events.map(({ stage, step, fraction }) => [stage, step, Number(fraction.toFixed(4))])).toEqual([
      ['plan', undefined, 0.03], ['compose', 'flat', 0.56], ['compose', 'workshops', 0.56], ['encode', undefined, 1]
    ]);
  });

  it('nests composer shares', () => {
    const reported: number[] = [];
    const span = new ProgressSpan((fraction) => reported.push(fraction));
    span.within(0.4, 1, () => span.within(0.5, 1, () => span.report(0.5, 'top')));
    span.report(1, 'bus');
    expect(reported).toEqual([0.85, 1]);
  });

  it('reports a compact factory from 0 to 100 % without changing its blueprint', { timeout: 120_000 }, async () => {
    const { intent } = scenario('military-pack-red-compact');
    const events: EngineProgress[] = [];
    const watched = await new EngineOrchestrator({ onProgress: (progress) => events.push(progress) }).run(intent, catalog);
    const plain = await new EngineOrchestrator().run(intent, catalog);
    expect(watched.artifact.blueprintString).toBe(plain.artifact.blueprintString);
    expect(events[0]).toEqual({ stage: 'plan', fraction: 0 });
    expect(events.at(-1)).toEqual({ stage: 'encode', fraction: 1 });
    for (const [index, event] of events.entries()) if (index) expect(event.fraction).toBeGreaterThanOrEqual(events[index - 1]!.fraction);
    expect(new Set(events.map(({ stage }) => stage))).toEqual(new Set(['plan', 'blocks', 'compose', 'encode']));
    expect(events.filter(({ stage }) => stage === 'compose').every(({ step }) => step === 'flat')).toBe(true);

    // Layout invariants of the same factory: no validation errors, codec round trip, ASCII view.
    const spatial = watched.artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(watched.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const codec = new BlueprintCodec();
    expect(codec.fromDto(codec.decode(watched.artifact.blueprintString), catalog).entities).toEqual(spatial.entities);
    const ascii = renderGridToAscii(spatial, catalog);
    expect(ascii).not.toContain('?');
    expect(ascii.split('\n')).toHaveLength(spatial.height);
  });
});

describe('the factory simulation', () => {
  it('lives through 40 minutes of a factory of 756 entities in seconds', () => {
    const { working } = JSON.parse(gunzipSync(readFileSync(new URL('../fixtures/strained-cargo-wagon.json.gz', import.meta.url))).toString('utf8')) as Record<string, SpatialBlueprintIR>;
    const started = performance.now();
    const report = simulateFactory(working!, catalog, { supply: 'unlimited' });
    const ms = performance.now() - started;
    expect(report.seconds).toBe(2_400);
    // About 1.5 s on the reference machine.
    expect(ms).toBeLessThan(clockLimitMs(5_000));
  });
});
