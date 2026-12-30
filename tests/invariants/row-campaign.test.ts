import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { jobToLuaModule } from '../../tools/ingame-verify/src/job';
import type { VerifyJob } from '../../tools/ingame-verify/src/job';
import type { ScenarioReport } from '../../tools/ingame-verify/src/report';
import { buildRun, choosePacked, controlRuns, lineOf, loadsFor, parseResults, pendingRuns, runDir } from '../../tools/row-composer/src/gate/campaign';
import type { CampaignLine, CampaignMatrix, CampaignRun, Size } from '../../tools/row-composer/src/gate/campaign';
import { campaignRunId, intentOfRun } from '../../tools/row-composer/src/gate/proofs';
import { parseLuaModule } from '../../tools/row-composer/src/gate/rejudge';
import { renderVerified, verifiedShapes } from '../../tools/row-composer/src/gate/verified';

/** The stand campaign: the pure parts of the matrix, the log and the re-evaluation; the game itself is not started here. */
const catalog = new VanillaCatalog();

describe('Stand campaign', () => {
  it('loads: the limits of k copies leave no gap to the neighbouring k, oil ones also have an intermediate', () => {
    expect(loadsFor(1, 1, false, 0.25)).toEqual([{ name: 'min', rate: 0.25 }, { name: 'max', rate: 1 }]);
    expect(loadsFor(0.25, 1, false, 0.25)).toEqual([{ name: 'min', rate: 0.0625 }, { name: 'max', rate: 0.25 }]);
    expect(loadsFor(0.25, 1, true, 0.25)).toEqual([{ name: 'min', rate: 0.0625 }, { name: 'mid', rate: 0.15625 }, { name: 'max', rate: 0.25 }]);
    expect(loadsFor(2, 3, true, 0.25)).toEqual([{ name: 'min', rate: 4.001 }, { name: 'mid', rate: 5.0005 }, { name: 'max', rate: 6 }]);
    for (const rate of [1, 2, 2.976190476190476, 2.3809523809523805, 10.884353741496598]) for (let k = 1; k <= 8; k++) {
      for (const load of loadsFor(rate, k, true, 0.25)) expect(Math.max(1, Math.ceil(load.rate / rate - 1e-6))).toBe(k);
    }
  });

  it('dense stacking changes proven bytes only when it is smaller', () => {
    const size = (area: number, entities: number, sha256: string): Size => ({ width: area, height: 1, area, entities, sha256, limitersMissed: 0 });
    expect(choosePacked(size(9, 5, 'a'), size(10, 5, 'b'), true)).toBe(true);
    expect(choosePacked(size(10, 4, 'a'), size(10, 5, 'b'), true)).toBe(true);
    expect(choosePacked(size(10, 5, 'a'), size(10, 5, 'b'), true)).toBe(false);
    expect(choosePacked(size(10, 5, 'a'), size(10, 5, 'b'), false)).toBe(true);
    expect(choosePacked(size(10, 5, 'a'), size(10, 5, 'a'), false)).toBe(false);
  });

  it('log: a verdict for (id, sha, stand) is not repeated; a failure, a cut line and a foreign stand are repeated', () => {
    const run = (id: string, sha256 = 's') => ({ id, sha256 }) as CampaignRun;
    const line = (id: string, verdict: CampaignLine['verdict'], sha256 = 's', stand = 'now') => JSON.stringify({ id, sha256, verdict, stand });
    const results = parseResults(`${line('ok', 'ok')}\n${line('failed', 'failed')}\n${line('error', 'error')}\n${line('bytes', 'ok', 'old')}\n${line('stand', 'ok', 's', 'then')}\n{"id":"cut","sha2`);
    expect(pendingRuns(['ok', 'failed', 'error', 'bytes', 'stand', 'cut'].map((id) => run(id)), results, 'now').map(({ id }) => id)).toEqual(['error', 'bytes', 'stand', 'cut']);
    expect(pendingRuns([run('error')], [...results, ...parseResults(line('error', 'ok'))], 'now')).toEqual([]);
  });

  it('stand records: shape by signature in a stable order; refusal if the run is missing, not ok or ran on another stand', () => {
    const runs = [['rows b x2', 'max', 2], ['rows b x2', 'min', 1.001], ['a', 'max', 1]].map(([label, load, rate]) =>
      ({ id: campaignRunId(label as string, load as string, [rate as number]), label, packed: label !== 'a', sha256: `sha-${label}`, targets: [['item', rate]] }) as unknown as CampaignRun);
    expect(runs.map(({ id }) => id)).toEqual(['b_x2-max-2', 'b_x2-min-1.001', 'a_x1-max-1']);
    const shapes = [{ loads: runs.map(({ id }) => ({ run: id, name: id.split('-')[1] })) }];
    const matrix = { shapes, runs, problems: [] } as unknown as CampaignMatrix;
    const lines = runs.map(({ id, sha256 }) => ({ id, sha256, stand: 'now', verdict: 'ok', settled: true, gameVersion: '2.1.25' }) as CampaignLine);
    const made = verifiedShapes(matrix, lines, 'now');
    expect(made.shapes).toEqual([
      { label: 'a', sha256: 'sha-a', items: ['item'], runs: [['max', 1]] },
      { label: 'rows b x2', packed: true, sha256: 'sha-rows b x2', items: ['item'], runs: [['min', 1.001], ['max', 2]] }
    ]);
    expect(renderVerified(verifiedShapes({ ...matrix, runs: [...runs].reverse() }, [...lines].reverse(), 'now'), 'now')).toBe(renderVerified(made, 'now'));
    const refuse = (change: Partial<CampaignLine>) => () => verifiedShapes(matrix, [{ ...lines[0]!, ...change }, ...lines.slice(1)], 'now');
    for (const change of [{ verdict: 'failed' }, { verdict: 'error' }, { settled: false }, { stand: 'then' }, { sha256: 'old' }, { id: 'other' }, { gameVersion: '2.1.24' }] as const) expect(refuse(change), JSON.stringify(change)).toThrow(/not written/);
    expect(() => verifiedShapes({ ...matrix, problems: ['x'] }, lines, 'now')).toThrow(/not written/);
    const other = { ...runs[1]!, sha256: 'other' };
    expect(() => verifiedShapes({ ...matrix, runs: [runs[0]!, other, runs[2]!] }, [lines[0]!, { ...lines[1]!, sha256: 'other' }, lines[2]!], 'now')).toThrow(/another blueprint/);
  });

  it('the run intent is restored from the shape: PU with one beacon per machine, a mix gets the default set', () => {
    const of = (label: string, ...items: string[]) => intentOfRun({ label, targets: items.map((item) => [item, 1]) }).options.beaconDensity;
    expect([of('rows pu2-red-compact-d1--electronic-circuit x2', 'electronic-circuit'), of('pu2-red-compact-d1', 'processing-unit')]).toEqual([1, 1]);
    expect(of('rows automation-pack-red-compact x1 + pu2-red-compact-d1 x1', 'automation-science-pack', 'processing-unit')).toBe('auto');
    expect(() => of('rows unknown x2', 'iron-plate')).toThrow(/No scenario/);
  });

  it('foreign bytes in job.lua and a scenario crash are a failure, not a verdict', () => {
    const run = { id: 'a', sha256: 's', targets: [] } as unknown as CampaignRun;
    const report = { passed: true, settled: true, blueprints: [], catalogDrift: ['recipe'] } as unknown as ScenarioReport;
    const line = (sha256: string, extra: Partial<ScenarioReport> = {}) => lineOf(run, { passed: true, text: '', report: { ...report, ...extra }, sha256, networks: [2], wallMs: 1 }, 'now');
    const verdict = (...args: Parameters<typeof line>) => line(...args).verdict;
    expect(line('s')).toMatchObject({ stand: 'now', warnings: ['recipe'], networks: [2] });
    expect([verdict('s'), verdict('other'), verdict('s', { fatal: 'SCRIPT_ERROR' }), verdict('s', { passed: false })]).toEqual(['ok', 'error', 'error', 'failed']);

    const internalReport = {
      passed: true, settled: true, catalogDrift: [],
      blueprints: [{
        ports: [],
        totals: [
          { direction: 'out', kind: 'item', resource: 'research', ports: 0, planned: 1, actual: 0.997476, deviation: -0.002524, status: 'ok', stable: true },
          { direction: 'out', kind: 'item', resource: 'rocket-part', ports: 0, planned: 0.1, actual: 0.099861, deviation: -0.00139, status: 'ok', stable: true }
        ],
        warnings: [], buildProblems: [], failures: []
      }]
    } as unknown as ScenarioReport;
    const withTargets = lineOf(run, { passed: true, text: '', report: internalReport, sha256: 's', networks: [1], wallMs: 5 }, 'now');
    expect(withTargets.outputs).toEqual([
      { port: 'target:research', resource: 'research', planned: 1, actual: 0.997476, steady: true },
      { port: 'target:rocket-part', resource: 'rocket-part', planned: 0.1, actual: 0.099861, steady: true }
    ]);
  });

  it('stand control: the output plan is full, only the last copy has 6 % less raw material; foreign bytes do not go into the game', async () => {
    const control = (await controlRuns(catalog)).find(({ label }) => label === 'rows automation-pack-red-compact x3')!;
    expect(control.problems).toEqual([]);
    const full = (await buildRun({ ...control, supply: undefined }, catalog)).blueprint.ports!;
    const fed = (await buildRun(control, catalog)).blueprint.ports!;
    const shares = (direction: 'in' | 'out') => fed.flatMap((port, index) => (port.direction === direction ? [Number((port.ratePerSecond / full[index]!.ratePerSecond).toFixed(6))] : []));
    expect(shares('out')).toEqual([1, 1, 1]);
    const inputs = shares('in');
    expect(inputs.filter((share) => share === 0.94)).toHaveLength(inputs.length / 3);
    expect(inputs.filter((share) => share === 1)).toHaveLength(inputs.length * 2 / 3);
    const cut = fed.filter((port, index) => port.ratePerSecond < full[index]!.ratePerSecond).map(({ ty }) => ty);
    expect(Math.min(...cut)).toBeGreaterThan(Math.max(...fed.filter(({ direction, ty }) => direction === 'in' && !cut.includes(ty)).map(({ ty }) => ty)));
    // Loose stacking is a different blueprint: a matrix record that does not match it does not go into the game.
    expect((await buildRun({ ...control, packed: false }, catalog)).problems).toEqual(['bytes differ from the matrix']);
  });

  it('the run folder is short and differs for different IDs', () => {
    const id = 'automation-pack-red-compact_x1_military-pack-red-compact_x1_chemical-pack-red-compact_x1-exact-1-1-1';
    expect(runDir(id).length).toBeLessThan(50);
    expect(runDir(id)).not.toBe(runDir(`${id}.5`));
  });

  it('the re-evaluation reads job.lua back as it was written', () => {
    const job = { exportString: '0eN+/=', settleTolerance: 0.01, outputFile: 'a"b\\c\n', blueprints: [{ id: 'rows', ports: [{ id: 'a-b', tx: -2, plannedSupply: true }], targets: [], production: [] }] } as unknown as VerifyJob;
    expect(parseLuaModule(jobToLuaModule(job))).toEqual({ ...job, blueprints: [{ id: 'rows', ports: [{ id: 'a-b', tx: -2, plannedSupply: true }], targets: [] }] });
  });
});
