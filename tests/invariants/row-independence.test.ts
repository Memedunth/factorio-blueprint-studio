import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { WiredBlueprint } from '@fbs/engine';
import type { PlacedEntity } from '@fbs/ir';
import { buildRun, controlRuns } from '../../tools/row-composer/src/gate/campaign';
import { findCouplings, functionalCouplings, stripsOf } from '../../tools/row-composer/src/gate/couplings';
import { MARKER, applyEdit, expectedOffset, withoutMarker } from '../../tools/row-composer/src/gate/edits';
import {
  DRIFT_LIMIT, MIN_SHARED, OLD_GROWTH_LIMIT, PHASE_SHIFTS, comparePlaces, controlHolds, copyOfPorts, driftOf, evaluate, firstDifference, formatIndependence, judgeCopies, judgePhase,
  detrended, phaseBound, rippleOf, sharedSpan, shiftedDrifts
} from '../../tools/row-composer/src/gate/independence';
import type { Copy, CopyOutput, RunCopies, Series } from '../../tools/row-composer/src/gate/independence';

/** Criterion of copy independence, fixed before the measurements, and the static seam check — on synthetic data. */
const catalog = new VanillaCatalog();

describe('P1: equal copies of one stack (a, b1)', () => {
  const windows = 60;
  const plan = 30 * windows;
  const copy = (index: number, outputs: readonly number[], failures: string[] = [], level = 1): CopyOutput => ({ copy: index, unit: 'unit', level, plan, outputs, failures });
  const even = Array<number>(windows).fill(30);

  it('identical copies pass; copies with different levels are not compared', () => {
    expect(judgeCopies([copy(0, even), copy(1, even), copy(2, even.map(() => 15), ['short'], 0.5)])).toEqual({
      split: [], passed: true, pairs: [{ unit: 'unit', copies: [0, 1], drift: 0, growth: 0, end: 0, sizeGrowth: 0, peakGrowth: 0 }]
    });
  });

  it('a starved copy fails the gate twice: its equal passes, and the difference exceeds the limit', () => {
    const { split, pairs, passed } = judgeCopies([copy(0, even), copy(1, even), copy(2, even.map((value) => value * 0.94), ['port: short'])]);
    expect(split).toHaveLength(2);
    expect(split[0]).toContain('copy 2 fails (port: short), equal copy 0 passes');
    expect(pairs.map(({ drift }) => drift > DRIFT_LIMIT)).toEqual([false, true, true]);
    expect(passed).toBe(false);
  });

  it('the difference is the largest over the whole measurement, not at its end', () => {
    const late = even.map((value, index) => (index < 10 ? value - 3 : index < 20 ? value + 3 : value));
    const pair = driftOf(even, plan, late, plan);
    expect([pair.end, pair.growth].map((value) => Math.abs(value) < 1e-12)).toEqual([true, true]);
    expect(pair.drift).toBeCloseTo(30 / plan, 9);
  });

  it('the old (b2) is kept for reference: a uniform 1.1 % lag within the b1 limit exceeds it, the gate (a, b1) does not', () => {
    const { pairs: [pair], passed } = judgeCopies([copy(0, even), copy(1, even.map((value) => value * 0.989))]);
    expect(pair!.drift).toBeCloseTo(0.011, 9);
    expect(pair!.growth).toBeGreaterThan(OLD_GROWTH_LIMIT);
    expect(passed).toBe(true);
  });

  it('copy oscillation is the swing against an even flow with its own average rate', () => {
    expect(rippleOf(even, plan)).toBe(0);
    expect(rippleOf(even.map((value) => value * 0.9), plan)).toBeCloseTo(0, 9);
    expect(rippleOf(even.map((value, index) => value + (index % 2 ? 9 : -9)), plan)).toBeCloseTo(9 / plan, 9);
  });

  it('null probe of the old reading: an even flow against itself with a shift does not differ, a batched one does', () => {
    const steady = Array<number>(80).fill(30);
    expect(shiftedDrifts(steady, windows, plan, 20).map(({ drift }) => drift)).toEqual(Array<number>(20).fill(0));
    const lumpy = steady.map((value, index) => value + (index % 4 < 2 ? 12 : -12));
    expect(shiftedDrifts(lumpy, windows, plan, 2).map(({ drift }) => drift * plan)).toEqual([24, 48].map((items) => expect.closeTo(items, 6)));
  });
});

describe('P1: identity (i)', () => {
  const ports = (...series: number[][]) => new Map(series.map((windows, index) => [`p${index}`, windows]));

  it('a difference in one window of one port is a failure; shared windows of different length are not', () => {
    const base = [10, 12, 11, 13, 10, 12];
    expect(firstDifference(ports(base, base), ports(base, base))).toBe(-1);
    expect(firstDifference(ports(base, base), ports(base.slice(0, 4), base))).toBe(-1);
    expect(firstDifference(ports(base, base), ports(base, base.map((value, index) => (index === 4 ? value + 1 : value))))).toBe(4);
    // Fluids are counted in fractions: a difference of 0.01 already means different windows.
    expect(firstDifference(ports([1.5]), ports([1.51]))).toBe(0);
    expect(firstDifference(ports(base), ports(base, base))).toBe(0);
  });

  it('copies with the same key are checked window by window, different keys are not', () => {
    const at = (run: string, copy: number, key: string, windows: number[]) => ({ run, copy, key, ports: new Map([['out', windows]]) });
    expect(comparePlaces([at('a', 0, 'k', [1, 2, 3]), at('b', 1, 'k', [1, 2]), at('b', 0, 'other', [9, 9, 9])])).toEqual({ compared: 1, acrossRuns: 1, differing: [] });
    expect(comparePlaces([at('a', 0, 'k', [1, 2, 3]), at('a', 2, 'k', [1, 2, 4])])).toEqual({ compared: 1, acrossRuns: 0, differing: ['a#2 and a#0'] });
  });
});

describe('P1: phase limit (ii)', () => {
  /** A series from game start: 40 warm-up windows, 60 measurement windows, batched output with a period of 7 windows around 30 per window. */
  const warm = 40;
  const measured = 60;
  const lumpy = Array.from({ length: warm + measured + 100 }, (_, index) => 30 + [6, -2, -4, 3, 1, -5, 1][index % 7]!);
  const series = (windows: readonly number[], length = warm + measured, start = warm): Series => ({ windows: windows.slice(0, length), warm: start, measured: length - start, perWindow: 30 });
  const reference = series(lumpy);
  const shifted = (shift: number) => series(lumpy.slice(shift));
  const judge = (a: Series, b: Series) => {
    const verdict = judgePhase(a, b);
    if (!verdict) throw new Error('not comparable');
    return verdict;
  };

  it('the limit is the largest difference of a series from itself shifted by 1…20 windows; an even flow has a limit of 0', () => {
    expect(phaseBound(series(Array<number>(warm + measured).fill(30)), warm, measured)).toBe(0);
    expect(phaseBound(reference, warm, measured)).toBeGreaterThan(0);
    // The limit requires 20 windows before the measurement and does not go beyond the series measurement.
    expect(() => phaseBound({ ...reference, warm: PHASE_SHIFTS - 1 }, PHASE_SHIFTS - 1, measured)).toThrow();
    expect(() => phaseBound(reference, warm - 1, measured)).toThrow();
    expect(() => phaseBound(reference, warm, measured + 1)).toThrow();
  });

  it('the limit is computed around the series trend: a linear slope does not change it, so a slowly weakening copy does not widen its limit', () => {
    expect(detrended([1, 3, 5, 7], 0, 4).map((value) => value - 1)).toEqual([0, 0, 0, 0]);
    const ramp = series(lumpy.map((value, index) => value - 0.02 * index));
    expect(phaseBound(ramp, warm, measured)).toBeCloseTo(phaseBound(reference, warm, measured), 9);
    // Without this the limit would grow with the slope: the difference of a series from itself shifted by 20 windows is 0.4 per window.
    expect(phaseBound(ramp, warm, measured)).toBeLessThan(0.4 * measured / (30 * measured));
  });

  it('a pure time shift passes at any shift of 1…20 and in either order of the pair', () => {
    for (const shift of [1, 3, 6, 13, 20]) {
      for (const [a, b] of [[reference, shifted(shift)], [shifted(shift), reference]] as const) {
        const verdict = judge(a, b);
        expect(verdict.drift).toBeGreaterThan(0);
        expect(verdict.passed).toBe(true);
      }
    }
  });

  it('slow batches: a shift of 15 windows is covered by a limit with longer shifts than 1…10', () => {
    // A wave with a period of 30 windows: 15 windows of 20, 15 of 40.
    const wave = Array.from({ length: 200 }, (_, index) => (index % 30 < 15 ? 20 : 40));
    const verdict = judge(series(wave), series(wave.slice(15)));
    expect(verdict.drift).toBeGreaterThan(0.05);
    expect(verdict.drift).toBeLessThanOrEqual(verdict.bound);
    // A limit with shifts of only 1…10 is smaller than this difference: longer shifts are needed.
    expect(Math.max(phaseBound(series(wave), warm, measured, 10), phaseBound(series(wave.slice(15)), warm, measured, 10))).toBeLessThan(verdict.drift);
  });

  it('the limit is taken from both series of a pair: an even series against a batched one does not fail because the even one is first', () => {
    const flat = series(Array<number>(warm + measured).fill(30));
    const verdict = judge(flat, shifted(3));
    expect(verdict.bounds[0]).toBe(0);
    expect(verdict.bounds[1]).toBeGreaterThan(verdict.drift);
    expect(verdict.bound).toBe(verdict.bounds[1]);
    expect(verdict.passed).toBe(true);
    const swapped = judge(shifted(3), flat);
    expect([swapped.drift, swapped.bound, swapped.passed]).toEqual([verdict.drift, verdict.bound, verdict.passed]);
  });

  it('copies are compared on the same game windows, not from the start of each measurement', () => {
    // The same game series with a slow drift, but one run started the measurement 30 windows later.
    const trend = Array.from({ length: 200 }, (_, index) => 30 + index * 0.05);
    const early = series(trend, 130, 40);
    const late = series(trend, 160, 70);
    expect(sharedSpan(early, late)).toEqual({ from: 70, n: 60 });
    const verdict = judge(early, late);
    expect([verdict.from, verdict.windows, verdict.drift]).toEqual([70, 60, 0]);
    expect(verdict.passed).toBe(true);
    // Fewer than 20 shared measurement windows — pair (ii) is not judged.
    expect(judgePhase(series(trend, 100, 40), series(trend, 160, 100 - MIN_SHARED + 1))).toBeUndefined();
    expect(judgePhase(series(trend, 100, 40), series(trend, 160, 100 - MIN_SHARED))).toBeDefined();
  });

  it('a constant shortfall of 0.9 %, less than 1.25 %, is caught', () => {
    const verdict = judge(reference, series(lumpy.map((value) => value * 0.991)));
    expect(verdict.drift).toBeLessThan(DRIFT_LIMIT);
    expect(verdict.drift).toBeGreaterThan(verdict.bound);
    expect(verdict.passed).toBe(false);
  });

  it('a shortfall that grows to 1 % by the end of the measurement is caught', () => {
    // The copy gives less and less: the accumulated shortfall grows quadratically and reaches 1 % of the measurement plan.
    const total = 30 * measured * 0.01;
    const growing = series(lumpy.map((value, index) => (index < warm ? value : value - (2 * total * (index - warm + 0.5)) / (measured * measured))));
    const verdict = judge(reference, growing);
    expect(verdict.drift).toBeCloseTo(0.01, 2);
    expect(verdict.drift).toBeLessThan(DRIFT_LIMIT);
    expect(verdict.passed).toBe(false);
  });

  it('the 1.25 % limit stays, even when the null probe gives more', () => {
    const wild = series(Array.from({ length: warm + measured }, (_, index) => (index % 40 < 20 ? 40 : 20)));
    const lagging = series(Array.from({ length: warm + measured }, (_, index) => (index % 40 < 20 ? 40 : 20) * 0.985));
    const verdict = judge(wild, lagging);
    expect(verdict.bound).toBeGreaterThan(DRIFT_LIMIT);
    expect(verdict.drift).toBeGreaterThan(DRIFT_LIMIT);
    expect(verdict.passed).toBe(false);
  });
});

describe('P1: judging the set — clean ones pass, coupled ones are detected', () => {
  const warm = 40;
  const measured = 60;
  const lumpy = Array.from({ length: warm + measured + 100 }, (_, index) => 30 + [6, -2, -4, 3, 1, -5, 1][index % 7]!);
  /** A copy with a series from game start; `start` is the first measurement window of its run. */
  const makeCopy = (copy: number, windows: readonly number[], key: string, failures: string[] = [], more: Partial<Pick<Copy, 'unit' | 'level'>> & { start?: number } = {}): Copy => {
    const start = more.start ?? warm;
    return {
      copy, unit: more.unit ?? 'unit', level: more.level ?? 0.5, plan: 30 * measured, outputs: windows.slice(start, start + measured), failures, source: {} as Copy['source'], machines: [], place: key, supply: 1,
      ports: new Map([['out', { direction: 'out', resource: 'item', ratePerSecond: 1, windows: [...windows.slice(0, start + measured)] }]]),
      series: { windows: windows.slice(0, start + measured), warm: start, measured, perWindow: 30 }
    };
  };
  const run = (id: string, role: RunCopies['role'], copies: Copy[], more: Partial<RunCopies> = {}): RunCopies => ({
    id, role, ...(role === 'coupled' && { expect: { kind: 'coupled', why: 'test' } }), edited: role === 'coupled', copies, warm: copies[0]?.series.warm ?? warm, measured,
    machines: [], networks: 1, unpowered: 0, couplings: [], powerLinks: 0, problems: [], ...more
  });
  const failedOf = (report: ReturnType<typeof evaluate>, id: string) => report.runs.find((entry) => entry.id === id)!;
  const alone = run('alone', 'clean', [makeCopy(0, lumpy, 'A')]);
  const stack = run('stack', 'clean', [makeCopy(0, lumpy, 'A'), makeCopy(1, lumpy.slice(3), 'B')]);

  it('a stack equal to a single workshop in the same place and phase-shifted in another passes', () => {
    const { runs, gate } = evaluate([alone, stack]);
    expect(runs.map(({ id, ok, failed }) => [id, ok, failed])).toEqual([['alone', true, []], ['stack', true, []]]);
    expect(gate.find(({ item }) => item.startsWith('i:'))!.number).toBe('0 of 1 copies differ from the first copy with their key');
  });

  it('a link that changed one window of a copy with a twin is detected by identity; the same without a twin is missed', () => {
    const touched = lumpy.map((value, index) => (index === 50 ? value + 1 : index === 51 ? value - 1 : value));
    const report = evaluate([alone, stack, run('k-subtle', 'coupled', [makeCopy(0, touched, 'A'), makeCopy(1, lumpy.slice(3), 'B')]), run('k-blind', 'coupled', [makeCopy(0, touched, 'C'), makeCopy(1, lumpy.slice(3), 'D')])]);
    const coupled = report.runs.filter(({ role }) => role === 'coupled');
    expect(coupled.map(({ id, ok, failed }) => [id, ok, failed])).toEqual([['k-subtle', true, ['i']], ['k-blind', false, []]]);
    const text = formatIndependence({ ...report, sources: [], resultsSha256: {} });
    expect(text).toContain('coupling detected: k-subtle (i)');
    expect(text).toContain('coupling MISSED: k-blind (nothing)');
    expect(report.passed).toBe(false);
  });

  it('a constant 1.5 % shortfall of a copy is detected by b1 and the phase limit, while the copy is still within stand tolerance', () => {
    const report = evaluate([alone, stack, run('k-share', 'coupled', [makeCopy(0, lumpy.map((value) => value * 0.985), 'C'), makeCopy(1, lumpy.slice(3), 'D')])]);
    expect(report.runs.find(({ id }) => id === 'k-share')!.failed).toEqual(['b1', 'ii']);
    expect(report.passed).toBe(true);
  });

  it('a clean run that differs from a twin with the same key fails (i)', () => {
    const report = evaluate([alone, run('again', 'clean', [makeCopy(0, lumpy.map((value, index) => (index === 7 ? value + 2 : value)), 'A')])]);
    expect(report.runs.find(({ id }) => id === 'again')!.failed).toEqual(['i']);
    expect(report.passed).toBe(false);
  });

  it('a clean stack with a copy shortfall smaller than (b1) fails (ii), and the whole report does not pass', () => {
    const report = evaluate([alone, run('short', 'clean', [makeCopy(0, lumpy, 'C'), makeCopy(1, lumpy.map((value) => value * 0.991), 'D')])]);
    expect(failedOf(report, 'short').failed).toEqual(['ii']);
    expect(failedOf(report, 'short').ok).toBe(false);
    expect(report.gate.find(({ item }) => item.startsWith('ii:'))!.passed).toBe(false);
    expect(report.gate.find(({ item }) => item.startsWith('b1:'))!.passed).toBe(true);
    expect(report.passed).toBe(false);
  });

  it('a clean run that the stand failed or that did not settle fails; a coupled one does not become missed because of it', () => {
    const failed = evaluate([alone, run('stand', 'clean', [makeCopy(0, lumpy, 'A')], { standFailures: ['stand verdict failed'] })]);
    expect(failedOf(failed, 'stand').failed).toEqual(['stand']);
    expect(failed.passed).toBe(false);
    const coupled = evaluate([alone, run('k', 'coupled', [makeCopy(0, lumpy.map((value, index) => (index === 7 ? value + 2 : value)), 'A')], { standFailures: ['stand verdict failed'] })]);
    expect(failedOf(coupled, 'k').ok).toBe(true);
  });

  it('a new clean run without any comparison confirms nothing and fails', () => {
    const lonely = evaluate([run('lonely', 'clean', [makeCopy(0, lumpy, 'Z')], { expect: { kind: 'clean', why: 'test' } })]);
    expect(failedOf(lonely, 'lonely').failed).toEqual(['uncompared']);
    expect(lonely.passed).toBe(false);
  });

  it('the pair limit does not depend on other runs: a single workshop in the copy place does not change the stack verdict', () => {
    const pair = run('pair', 'clean', [makeCopy(0, lumpy, 'A'), makeCopy(1, lumpy.slice(5), 'B')]);
    const without = evaluate([pair]).runs[0]!.phase[0]!;
    const late = run('late', 'clean', [makeCopy(0, lumpy, 'A', [], { start: warm + 9 })]);
    const withLone = evaluate([late, pair]).runs.find(({ id }) => id === 'pair')!.phase.find(({ sameRun }) => sameRun)!;
    expect([withLone.drift, withLone.bound, withLone.bounds]).toEqual([without.drift, without.bound, without.bounds]);
  });

  it('a copy against a single workshop on the same game windows: the same series with a later measurement matches rather than shifts', () => {
    const late = run('late', 'clean', [makeCopy(0, lumpy, 'A', [], { start: warm + 9 })]);
    const report = evaluate([late, stack]);
    const cross = failedOf(report, 'stack').phase.find(({ b }) => b === 'late#0' && failedOf(report, 'stack').phase.some(({ a }) => a === 'stack#0'))!;
    expect(cross.a).toBe('stack#0');
    expect([cross.from, cross.windows, cross.drift]).toEqual([warm + 9, measured - 9, 0]);
    expect(report.passed).toBe(true);
  });

  it('a pair with a shared measurement shorter than 20 windows is not judged; a mix copy without such a single one is unconfirmed', () => {
    const otherAlone = run('other-alone', 'clean', [makeCopy(0, lumpy, 'O', [], { unit: 'other', level: 0.9 })]);
    const far = run('far', 'clean', [makeCopy(0, lumpy, 'F', [], { start: warm + measured - MIN_SHARED + 1 })]);
    const mix = run('mix', 'clean', [makeCopy(0, lumpy, 'M0'), makeCopy(1, lumpy, 'M1', [], { unit: 'other', level: 0.5 })]);
    const report = evaluate([otherAlone, far, mix]);
    expect(failedOf(report, 'mix').phase).toEqual([]);
    expect(failedOf(report, 'mix').incomparable).toEqual(['mix#0 vs far#0']);
    expect(report.unconfirmed).toEqual(['unit at 0.5000 in mix', 'other at 0.5000 in mix']);
    // The same single workshop with a shared measurement of ≥ 20 windows confirms the copy of its workshop.
    const near = run('near', 'clean', [makeCopy(0, lumpy, 'F', [], { start: warm + measured - MIN_SHARED })]);
    const confirmed = evaluate([otherAlone, near, mix]);
    expect(failedOf(confirmed, 'mix').phase.map(({ a, b, windows }) => [a, b, windows])).toEqual([['mix#0', 'near#0', MIN_SHARED]]);
    expect(confirmed.unconfirmed).toEqual(['other at 0.5000 in mix']);
  });

  it('a level of another workshop off by 0.03 % is not the same: 0.75 is not checked against 0.75025', () => {
    const level = run('level', 'clean', [makeCopy(0, lumpy, 'L', [], { level: 0.75025 })]);
    const mix = run('mix', 'clean', [makeCopy(0, lumpy, 'M0', [], { level: 0.75 }), makeCopy(1, lumpy, 'M1', [], { unit: 'other', level: 0.9 })]);
    const other = run('other-alone', 'clean', [makeCopy(0, lumpy, 'O', [], { unit: 'other', level: 0.9 })]);
    const report = evaluate([level, other, mix]);
    expect(failedOf(report, 'mix').phase.map(({ b }) => b)).toEqual(['other-alone#0']);
    expect(report.unconfirmed).toEqual(['unit at 0.7500 in mix']);
  });

  it('a clean run is failed by raw data, the network, power and a missing twin; a coupled one with raw problems does not count as detected', () => {
    const variants: Array<[string, Partial<RunCopies>, string]> = [
      ['raw', { problems: ['job.lua holds other bytes than the matrix'] }, 'raw'],
      ['net', { networks: 2 }, 'd'],
      ['dark', { unpowered: 1 }, 'd'],
      ['twin', { expect: { kind: 'clean', why: 'test', partners: ['0=alone#1'] } }, 'partners'],
      ['seam', { couplings: ['belt: x'] }, 'static']
    ];
    for (const [id, more, gate] of variants) {
      const report = evaluate([alone, run(id, 'clean', [makeCopy(0, lumpy, 'A')], more)]);
      expect(failedOf(report, id).failed).toEqual([gate]);
      expect(report.passed).toBe(false);
    }
    const twin = evaluate([alone, run('twin', 'clean', [makeCopy(0, lumpy, 'A')], { expect: { kind: 'clean', why: 'test', partners: ['0=alone#0'] } })]);
    expect(failedOf(twin, 'twin').missingPartners).toEqual([]);
    const broken = evaluate([alone, run('k', 'coupled', [makeCopy(0, lumpy.map((value) => value * 0.9), 'A')], { problems: ['no world offset in result.json'] })]);
    expect([failedOf(broken, 'k').failed.includes('i'), failedOf(broken, 'k').ok]).toEqual([true, false]);
  });

  it('the control holds only when the last copy failed and the others behave as the workshop on its own', () => {
    const row = (copy: number, failed: boolean, identical = 1) => ({ run: 'r', copy, copies: 3, failed, identical });
    const caught = [{ id: 'r', split: ['copy 2 fails'] }];
    expect(controlHolds(caught, [row(0, false), row(1, false), row(2, true, 0.5)])).toBe(true);
    expect(controlHolds(caught, [row(0, false), row(1, false, 0.99), row(2, true, 0.5)])).toBe(false);
    expect(controlHolds(caught, [row(0, true, 0.5), row(1, false), row(2, false)])).toBe(false);
    expect(controlHolds(caught, [row(0, false), row(1, false)])).toBe(false);
    expect(controlHolds([{ id: 'r', split: [] }], [row(0, false), row(1, false), row(2, true, 0.5)])).toBe(false);
  });
});

describe('P1b: shift relative to chunks', () => {
  const blueprint = { id: 'x', label: 'x', width: 9, height: 19, entities: [{ id: 3, prototypeId: 'inserter', tx: 0, ty: 0, dir: 'N' }], inputs: [], outputs: [] } as unknown as WiredBlueprint;

  it('a marker chest extends the blueprint down by 2·shift rows and shifts the factory by shift tiles', () => {
    const { blueprint: moved, marker } = applyEdit(blueprint, { shift: 5 });
    expect([moved.width, moved.height, marker]).toEqual([9, 29, 4]);
    expect(moved.entities.at(-1)).toEqual({ id: 4, prototypeId: MARKER, tx: 4, ty: 28, dir: 'N' });
    expect(expectedOffset(moved.width, moved.height).y - expectedOffset(blueprint.width, blueprint.height).y).toBe(-5);
    expect(withoutMarker(moved, marker).entities).toEqual(blueprint.entities);
  });

  it('the added entities get new IDs and stay within the blueprint', () => {
    const { blueprint: edited } = applyEdit(blueprint, { add: [{ prototypeId: 'inserter', tx: 1, ty: 1, dir: 'S' }], wires: [[0, 1, 0, 2]] });
    expect(edited.entities.map(({ id }) => id)).toEqual([3, 4]);
    expect(edited.wires).toEqual([[4, 1, 4, 2]]);
    expect(() => applyEdit(blueprint, { add: [{ prototypeId: 'inserter', tx: 9, ty: 0, dir: 'N' }] })).toThrow();
  });
});

describe('P1: links between copies by the blueprint', () => {
  const belt = 'fast-transport-belt';
  const at = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir'], more: Partial<PlacedEntity> = {}) => ({ prototypeId, tx, ty, dir, ...more });
  const row = (prototypeId: string, ty: number, dir: PlacedEntity['dir']) => [0, 1, 2, 3].map((tx) => at(prototypeId, tx, ty, dir));
  /** Two copies: rows 0–3 and 4–7. */
  const strips = [{ copy: 0, top: 0, bottom: 4 }, { copy: 1, top: 4, bottom: 8 }];
  const kinds = (entities: Array<Omit<PlacedEntity, 'id'>>, more: Partial<WiredBlueprint> = {}, borders = strips) => {
    const blueprint = { id: 'x', label: 'x', width: 12, height: 8, entities: entities.map((entity, index) => ({ ...entity, id: index + 1 })), inputs: [], outputs: [], ...more } as WiredBlueprint;
    const found = findCouplings(blueprint, borders, catalog);
    const functional = functionalCouplings(found);
    return { functional: functional.map(({ kind, from, to }) => `${kind} ${from}>${to}`), power: found.filter((entry) => !functional.includes(entry)).map(({ kind }) => kind) };
  };
  const none = { functional: [], power: [] };

  it('adjacent but unconnected rows are not a link', () => {
    expect(kinds([...row(belt, 3, 'E'), ...row(belt, 4, 'E')])).toEqual(none);
    // Pipes of the same item one tile apart.
    expect(kinds([...row('pipe', 2, 'N'), ...row('pipe', 4, 'N')])).toEqual(none);
  });

  it('a belt, a splitter and an underground belt across the boundary', () => {
    expect(kinds([at(belt, 1, 3, 'S'), ...row(belt, 4, 'E')]).functional).toEqual(['belt 0>1']);
    expect(kinds([at('fast-splitter', 0, 3, 'S'), at(belt, 1, 4, 'S')]).functional).toEqual(['belt 0>1']);
    expect(kinds([at(belt, 1, 4, 'N'), at('fast-splitter', 0, 3, 'N')]).functional).toEqual(['belt 1>0']);
    expect(kinds([at('fast-underground-belt', 1, 2, 'S', { undergroundType: 'input' }), at('fast-underground-belt', 1, 5, 'S', { undergroundType: 'output' })]).functional).toEqual(['underground-belt 0>1']);
  });

  it('pipes with the same fluid, an underground pipe pair and an inserter', () => {
    expect(kinds([at('pipe', 1, 3, 'N'), at('pipe', 1, 4, 'N')]).functional).toEqual(['pipe 0>1']);
    expect(kinds([at('pipe-to-ground', 1, 2, 'N'), at('pipe-to-ground', 1, 6, 'S')]).functional).toEqual(['pipe 0>1']);
    expect(kinds([...row(belt, 2, 'E'), at('fast-inserter', 1, 3, 'S'), ...row(belt, 4, 'E')]).functional).toEqual(['inserter 0>1']);
  });

  it('a beacon reaches the neighbour\'s machine only within its area', () => {
    const pair = (gap: number) => kinds([at('beacon', 0, 1, 'N'), at('assembling-machine-3', 0, 4 + gap, 'N')], {}, [strips[0]!, { copy: 1, top: 4, bottom: 12 }]).functional;
    expect(pair(0)).toEqual(['beacon 0>1']);
    expect(pair(2)).toEqual(['beacon 0>1']);
    expect(pair(3)).toEqual([]);
  });

  it('a control wire is a link; copper and a pole area are only a shared network', () => {
    const poles = [at('medium-electric-pole', 0, 3, 'N'), at('medium-electric-pole', 0, 5, 'N')];
    expect(kinds(poles, { wires: [[1, 1, 2, 1]] })).toEqual({ functional: ['circuit 0>1'], power: [] });
    expect(kinds(poles, { powerConnections: [[1, 2]] })).toEqual({ functional: [], power: ['copper'] });
    expect(kinds([poles[0]!, at('assembling-machine-3', 0, 4, 'N')])).toEqual({ functional: [], power: ['pole-supply'] });
  });

  it('an entity on the boundary and an entity of no copy in the gap; a pole may stand in the gap', () => {
    expect(kinds([at('assembling-machine-3', 0, 2, 'N')]).functional).toEqual(['straddle 0>1']);
    const gap = [strips[0]!, { copy: 1, top: 5, bottom: 8 }];
    expect(kinds([at(belt, 0, 4, 'E')], {}, gap).functional).toEqual(['foreign -1>-1']);
    expect(kinds([at('medium-electric-pole', 0, 4, 'N')], {}, gap).functional).toEqual([]);
  });

  it('a real stack: three strips, every port in its own, only electricity between copies', async () => {
    const run = (await controlRuns(catalog)).find(({ label }) => label === 'rows automation-pack-red-compact x3')!;
    const { blueprint, groupOfBlock, units, levels } = await buildRun(run, catalog);
    expect([units.length, levels]).toEqual([3, [1, 1, 1]]);
    const real = stripsOf(blueprint, groupOfBlock);
    expect(real.map(({ copy }) => copy)).toEqual([0, 1, 2]);
    // A port belongs to a copy by the composition flow, and that copy is the same as by the blueprint rows.
    const copyOf = copyOfPorts(blueprint, groupOfBlock);
    expect(blueprint.ports!.map(({ id, ty }) => copyOf(id) === real.find(({ top, bottom }) => ty >= top && ty < bottom)?.copy)).toEqual(blueprint.ports!.map(() => true));
    expect(new Set(blueprint.ports!.map(({ id }) => copyOf(id)))).toEqual(new Set([0, 1, 2]));
    const found = findCouplings(blueprint, real, catalog);
    expect(found.length).toBeGreaterThan(0);
    expect(functionalCouplings(found)).toEqual([]);
  });
});
