import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { WiredBlueprint } from '@fbs/engine';
import { buildRun, library, targetsOf, withRate } from '../../tools/row-composer/src/gate/campaign';
import { analysisBlueprint } from '../../tools/row-composer/src/gate/p1b';
import { EXCLUDED_CHEMICAL_LEVEL, PREDICTIONS_FILE, REFERENCE_WARMUP_TICKS, assertAdditionsOnly, machineWorking, makespan } from '../../tools/row-composer/src/gate/p1c';
import type { P1cPredictions } from '../../tools/row-composer/src/gate/p1c';
import { firstDifferentWindow, joinSides, judgeSide, matches } from '../../tools/row-composer/src/gate/p1cJudge';
import type { JudgedCopy } from '../../tools/row-composer/src/gate/p1cJudge';

/** The P1-c set: only added entities in controls, E by exact repeat and recorded predictions. */
const catalog = new VanillaCatalog();

async function automation(): Promise<WiredBlueprint> {
  const intent = withRate(library().find(({ id }) => id === 'automation-pack-red-compact')!, 1.001);
  return analysisBlueprint(await buildRun({ label: '', packed: true, sha256: '', intent, targets: targetsOf(intent) }, catalog), undefined);
}

describe('P1-c: a control only adds entities', () => {
  it('added entities and wires between them pass; removal, a recipe change, covering and a removed wire do not', async () => {
    const host = await automation();
    const next = Math.max(...host.entities.map(({ id }) => id)) + 1;
    const added: WiredBlueprint = { ...host, entities: [...host.entities, { id: next, prototypeId: 'inserter', tx: 1, ty: 19, dir: 'N' }] };
    expect(() => assertAdditionsOnly(host, added, catalog)).not.toThrow();
    const [first, ...rest] = host.entities;
    expect(() => assertAdditionsOnly(host, { ...host, entities: rest }, catalog)).toThrow(/was removed/);
    const machine = host.entities.find(({ recipeId }) => recipeId)!;
    expect(() => assertAdditionsOnly(host, { ...host, entities: host.entities.map((entity) => (entity === machine ? { ...entity, recipeId: 'iron-gear-wheel' } : entity)) }, catalog)).toThrow(/was changed/);
    expect(() => assertAdditionsOnly(host, { ...host, entities: [...host.entities, { id: next, prototypeId: 'inserter', tx: first!.tx, ty: first!.ty, dir: 'N' }] }, catalog)).toThrow(/covers occupied tile/);
    const wired = { ...host, powerConnections: [[host.entities[0]!.id, host.entities[1]!.id] as [number, number]] };
    expect(() => assertAdditionsOnly(wired, host, catalog)).toThrow(/copper wire/);
  });
});

describe('P1-c: E is an exact repeat against the reference in the same place', () => {
  const windows = (values: number[], extra: Record<string, number> = {}) => values.map((value, index) => ({ 'iron-plate': value, ...(index === 2 ? extra : {}) }));
  const copy = (ports: Record<string, Array<Record<string, number>>>, neighbours: { above?: boolean; below?: boolean } = {}, key = 'k'): JudgedCopy => ({
    copy: 0, unit: 'u', level: '1.000000000000', sha: key, absX: 0, absY: -10, above: neighbours.above ? { unit: 'u', gap: 0 } : null, below: neighbours.below ? { unit: 'u', gap: 0 } : null,
    ports: [], windows: new Map(Object.entries(ports)), length: Math.min(...Object.values(ports).map((list) => list.length)), P: 'pass', pFailures: []
  });

  it('a difference from 0.01 in any window of any item is the first such window; smaller is the same', () => {
    const a = new Map([['plate-out-E0', windows([1, 2, 3, 4])]]);
    expect(firstDifferentWindow(a, new Map([['plate-out-E0', windows([1, 2, 3.009, 4])]]), 4)).toBe(-1);
    expect(firstDifferentWindow(a, new Map([['plate-out-E0', windows([1, 2, 3.02, 4])]]), 4)).toBe(2);
    // A foreign item in a window is also a difference, although the port's own item is the same.
    expect(firstDifferentWindow(a, new Map([['plate-out-E0', windows([1, 2, 3, 4], { 'copper-plate': 1 })]]), 4)).toBe(2);
    // A longer reference is compared only up to the end of the subject; a different set of ports is a failure.
    expect(firstDifferentWindow(a, new Map([['plate-out-E0', windows([1, 2, 3, 4, 9])]]), 4)).toBe(-1);
    expect(firstDifferentWindow(a, new Map([['other-out-E0', windows([1, 2, 3, 4])]]), 4)).toBe(-2);
  });

  it('side verdicts: PASS, FAIL with the first window, NOT PROVEN (none, neighbour, short)', () => {
    const subject = { run: 'stack', copy: copy({ p: windows([1, 2, 3]) }, { above: true }) };
    const lone = (values: number[], key = 'k') => ({ run: `lone-${values.join()}-${key}`, copy: copy({ p: windows(values) }, {}, key) });
    expect(judgeSide(subject, 'above', [lone([1, 2, 3], 'other')])).toMatchObject({ verdict: 'NOT PROVEN', reason: 'none' });
    expect(judgeSide(subject, 'above', [{ run: 'twin', copy: copy({ p: windows([1, 2, 3]) }, { above: true }) }])).toMatchObject({ verdict: 'NOT PROVEN', reason: 'neighbour' });
    expect(judgeSide(subject, 'above', [lone([1, 2])])).toMatchObject({ verdict: 'NOT PROVEN', reason: 'short' });
    expect(judgeSide(subject, 'above', [lone([1, 2, 3, 4])])).toMatchObject({ verdict: 'PASS' });
    expect(judgeSide(subject, 'above', [lone([1, 2, 3, 4]), lone([1, 5, 3, 4])])).toMatchObject({ verdict: 'FAIL', first: 1 });
    // A copy of the same run is never a reference for itself.
    expect(judgeSide(subject, 'above', [{ run: 'stack', copy: copy({ p: windows([1, 2, 3]) }) }])).toMatchObject({ verdict: 'NOT PROVEN', reason: 'none' });
    // The open side of the reference must be the one being checked.
    expect(judgeSide(subject, 'above', [{ run: 'edge', copy: copy({ p: windows([1, 2, 3]) }, { below: true }) }])).toMatchObject({ verdict: 'PASS' });
  });

  it('copy summary from its sides and comparison with the prediction', () => {
    const side = (verdict: 'PASS' | 'FAIL' | 'NOT PROVEN') => ({ side: 'above' as const, verdict, references: [] });
    expect([joinSides([]), joinSides([side('PASS'), side('PASS')]), joinSides([side('PASS'), side('NOT PROVEN')]), joinSides([side('NOT PROVEN'), side('FAIL')])]).toEqual(['n/a', 'PASS', 'NOT PROVEN', 'FAIL']);
    expect([matches('any', 'FAIL'), matches('report', 'FAIL'), matches('PASS', 'PASS'), matches('FAIL', 'PASS')]).toEqual([true, true, true, false]);
  });
});

describe('P1-c: control liveness and time estimate', () => {
  it('a machine works if it is among the lowest with a share > 0 or the whole group of its recipe works', () => {
    const blueprint = { entities: [{ id: 1, prototypeId: 'electric-furnace', tx: 0, ty: 0, dir: 'N', recipeId: 'iron-plate' }, { id: 2, prototypeId: 'electric-furnace', tx: 3, ty: 0, dir: 'N', recipeId: 'iron-plate' }] } as unknown as WiredBlueprint;
    const game = (laggards: unknown, count = 2) => ({ blueprints: [{ machines: [{ machine: 'electric-furnace', recipe: 'iron-plate', count, laggards }] }] }) as never;
    expect(machineWorking(game([{ tx: 0, ty: 0, utilization: 0.5, status: 'working' }]), blueprint, [0, 0]).status).toBe('working');
    expect(machineWorking(game([{ tx: 0, ty: 0, utilization: 0, status: 'no_ingredients' }]), blueprint, [0, 0]).status).toMatch(/^idle/);
    expect(machineWorking(game([{ tx: 3, ty: 0, utilization: 0.2, status: 'working' }]), blueprint, [0, 0]).status).toBe('working');
    expect(machineWorking(game([{ tx: 3, ty: 0, utilization: 0.2, status: 'working' }], 1), blueprint, [0, 0]).status).toMatch(/^not proven/);
  });

  it('a queue with several stands: the longest path', () => {
    expect(makespan([10, 10, 10, 10], 2)).toBe(20);
    expect(makespan([30, 10, 10, 10], 2)).toBe(30);
  });
});

describe('P1-c: recorded predictions', () => {
  const predictions = existsSync(PREDICTIONS_FILE) ? JSON.parse(readFileSync(PREDICTIONS_FILE, 'utf8')) as P1cPredictions : undefined;

  it('the file exists and is bound to one matrix and stand', () => {
    expect(predictions?.set).toBe('p1c');
    expect(predictions!.matrixSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(predictions!.stand).toMatch(/^[0-9a-f]{12}$/);
  });

  it('no chemical copy at 0.75025', () => {
    const level = EXCLUDED_CHEMICAL_LEVEL.toFixed(12);
    expect(predictions!.runs.flatMap(({ id, copies }) => copies.filter((copy) => copy.unit === 'chemical-pack-red-compact' && copy.level === level).map(() => id))).toEqual([]);
  });

  it('V2 and passive twins: E PASS on every copy with a reference on each side; P pass', () => {
    for (const run of predictions!.runs.filter(({ group, role }) => group === 'V2' || role === 'passive')) {
      for (const copy of run.copies) {
        expect([run.id, copy.copy, copy.E, copy.P]).toEqual([run.id, copy.copy, 'PASS', 'pass']);
        expect([run.id, copy.copy, Object.values(copy.references ?? {}).every((list) => list.length > 0)]).toEqual([run.id, copy.copy, true]);
      }
      if (run.group === 'V2') expect([run.id, run.S.S1, run.S.S2, run.S.S4a]).toEqual([run.id, 'pass', 'pass', 'pass']);
    }
  });

  it('controls: a mandatory E FAIL only on the copy next to the link, which has a reference; non-adjacent ones PASS', () => {
    const controls = predictions!.runs.filter(({ role }) => role === 'control');
    expect(controls.map(({ name }) => name).sort()).toEqual(['C3', 'C4a', 'C4b', 'C5', 'C6', 'C7a', 'C8a', 'C8b', 'C9a', 'C9b']);
    for (const run of controls) {
      const required = run.copies.filter(({ E }) => E === 'FAIL');
      for (const copy of required) expect([run.id, copy.copy, Object.values(copy.references ?? {}).every((list) => list.length > 0)]).toEqual([run.id, copy.copy, true]);
      if (run.name === 'C6') expect(run.copies.map(({ E }) => E)).toEqual(['any', 'FAIL']);
      if (run.name === 'C9a') expect(run.copies.map(({ E }) => E)).toEqual(['PASS', 'PASS', 'FAIL']);
      if (run.name === 'C7a') expect(run.copies.map(({ E }) => E)).toEqual(['PASS', 'PASS']);
      if (run.requireAnyEFail) expect(run.copies.some(({ copy, references }) => run.requireAnyEFail!.includes(copy) && Object.values(references ?? {}).every((list) => list.length > 0))).toBe(true);
    }
  });

  it('references warm up at least 240 windows and are longer than every copy they serve', () => {
    const runs = new Map(predictions!.runs.map((run) => [run.id, run]));
    for (const reference of predictions!.references) {
      const own = runs.get(reference.id)!;
      expect(own.warmupTicks).toBeGreaterThanOrEqual(REFERENCE_WARMUP_TICKS);
      expect(own.warmupTicks).toBe(own.maxWarmupTicks);
      for (const served of reference.serves) expect([served, own.minWindows >= runs.get(served.split('#')[0]!)!.maxWindows]).toEqual([served, true]);
    }
  });
});
