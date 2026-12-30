import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { shapeLabel } from '../../packages/engine/src/rows/workshopFactory';
import { buildRun, library, runDir, targetsOf, withRate } from '../../tools/row-composer/src/gate/campaign';
import type { CampaignRun } from '../../tools/row-composer/src/gate/campaign';
import { jobToLuaModule } from '../../tools/ingame-verify/src/job';
import { DEFAULT_WARMUP_TICKS } from '../../tools/row-composer/src/ingame';
import { GAME, REFERENCE_P, REFERENCE_WARMUP_TICKS, inspect, jobFor, loneDraft, matrixText, placeKey } from '../../tools/row-composer/src/gate/p1c';
import type { Inspected, P1cPredictions, RunPrediction } from '../../tools/row-composer/src/gate/p1c';
import { judgeP1c } from '../../tools/row-composer/src/gate/p1cJudge';
import { readFileSync } from 'node:fs';
import { PREDICTIONS_FILE } from '../../tools/row-composer/src/gate/p1c';

/**
 * The P1-c judge end to end on made-up game results: the real matrix, `job.lua` and predictions for the `automation` ×2
 * stack with a shift, two references at the places of its copies and the k1 control, with `result.json` written by hand.
 */
const catalog = new VanillaCatalog();
const STAND = '5254016f9d42';
const SHIFT = 10;
const unit = library().find(({ id }) => id === 'automation-pack-red-compact')!;
let root: string;
let runs: Inspected[];

/** The set: the stack, two references, the control; `windowsOf` are the windows of each run (a settled even flow). */
async function build(): Promise<Inspected[]> {
  const intent = withRate(unit, 1.001);
  const host: CampaignRun = { id: 'stack', label: shapeLabel([unit, unit]), packed: true, sha256: '', intent, targets: targetsOf(intent), width: 0, height: 0, entities: 0, fluids: false, problems: [], edit: { shift: SHIFT }, expect: { kind: 'clean', why: 'test' } };
  const stack = await inspect(host, catalog, new Map());
  const references = await Promise.all(stack.places.map((place, index) => inspect({
    ...loneDraft(unit, 0.5005, false, `ref-${index}`), edit: { shift: -9 - place.absY }, warmupTicks: REFERENCE_WARMUP_TICKS, expect: { kind: 'clean', why: 'test' }
  }, catalog, new Map())));
  const control = await inspect({ ...host, id: 'control', edit: { shift: SHIFT, add: [{ prototypeId: 'inserter', tx: 1, ty: 19, dir: 'N' }], allowed: ['LANE_WRONG_OUTPUT_RESOURCE', 'LANE_STARVATION'] }, expect: { kind: 'coupled', why: 'test' } }, catalog, new Map());
  return [stack, ...references, control];
}

const prediction = ({ run, places, structure, warmupTicks, maxWarmupTicks, measureTicks }: Inspected, role: RunPrediction['role'], E: RunPrediction['copies'][number]['E'][]): RunPrediction => ({
  id: run.id, group: role === 'reference' ? 'ref' : role === 'control' ? 'V5' : 'V2', role, gating: true, why: 'test', offset: run.offset!, warmupTicks, maxWarmupTicks, measureTicks,
  maxWindows: (maxWarmupTicks + measureTicks) / 1800, minWindows: (warmupTicks + measureTicks) / 1800,
  S: { S1: structure.s1.length ? 'FAIL' : 'pass', S2: structure.s2.length ? 'FAIL' : 'pass', S4a: structure.s4a.length ? 'FAIL' : 'pass', kinds: [...new Set(structure.s2.map(({ kind }) => kind))].sort() },
  Sgame: { networks: 1, unpowered: 0, S4game: 'pass' },
  // A reference in frozen mode: P and P-d are only recorded, integrity is predicted as pass.
  ...(role === 'reference' ? { Pd: 'report' as const, integrity: 'pass' as const } : { Pd: 'pass' as const }),
  copies: places.map((place, index) => ({ copy: place.copy, unit: place.unit, level: place.level, key: placeKey(place), absX: place.absX, absY: place.absY, sha: place.sha, above: place.above, below: place.below, E: E[index]!, P: role === 'reference' ? 'report' : 'pass', S4b: 'pass' }))
});

interface Variant {
  warmWindows?: Record<string, number>; offset?: Record<string, { x: number; y: number }>; missing?: string[]; bump?: Record<string, number>;
  /** Runs where the game says "did not settle". */
  unsettled?: string[];
  /** Runs where the outputs in the last measurement windows give half of the plan (output shortfall). */
  short?: string[];
  /** Runs where the output in the measurement windows carries a foreign item. */
  foreign?: string[];
  /** Runs where the first output port returns an error. */
  portError?: string[];
  /** Fields appended to the blueprint result in `result.json`. */
  patch?: Record<string, Record<string, unknown>>;
  /** The game `importResult` for a run. */
  importResult?: Record<string, number>;
}

/** Writes the set folder and predictions; returns the path to the predictions file. */
async function write(variant: Variant = {}, controlE: Array<'FAIL' | 'any' | 'PASS'> = ['any', 'FAIL']): Promise<{ directory: string; predictions: string }> {
  const directory = mkdtempSync(path.join(root, 'set-'));
  const matrix = { shapes: [], runs: runs.map(({ run }) => run), problems: [] };
  writeFileSync(path.join(directory, 'matrix.json'), matrixText(matrix));
  const lines: string[] = [];
  for (const { run } of runs) {
    const built = await buildRun(run, catalog);
    const job = jobFor(built.blueprint, catalog, run.warmupTicks ?? DEFAULT_WARMUP_TICKS);
    const folder = path.join(directory, 'runs', runDir(run.id));
    mkdirSync(path.join(folder, 'scenarios', 'fbs-ingame-verify'), { recursive: true });
    mkdirSync(path.join(folder, 'script-output', 'fbs-ingame-verify'), { recursive: true });
    writeFileSync(path.join(folder, 'scenarios', 'fbs-ingame-verify', 'job.lua'), jobToLuaModule(job));
    writeFileSync(path.join(folder, 'factorio-current.log'), `   0.003 2026-12-17 10:00:00; Factorio ${GAME.version} (build ${GAME.build}, win64, steam, space-age)\n`);
    lines.push(JSON.stringify({ id: run.id, stand: STAND, dir: runDir(run.id), label: run.label, packed: run.packed, sha256: run.sha256, targets: run.targets, width: run.width, height: run.height, entities: run.entities, verdict: 'ok', settled: true, wallSeconds: 1 }));
    if (variant.missing?.includes(run.id)) continue;
    const warm = variant.warmWindows?.[run.id] ?? Math.max(60, job.warmupTicks / 1800);
    const total = warm + job.measureTicks / 1800;
    // An even flow by plan: each port gives or takes plan × 30 s per window; `bump` is one extra item in window 5.
    // `short` and `foreign` touch only measurement windows: for a reference these are windows after the stack ends, so the stack E does not change.
    const measuring = (index: number) => index >= total - job.measureTicks / 1800;
    const out = job.blueprints[0]!.ports.filter(({ direction }) => direction === 'out');
    const ports = job.blueprints[0]!.ports.map((port) => ({
      id: port.id,
      windows: Array.from({ length: total }, (_, index) => ({
        [port.resource]: port.ratePerSecond * 30 * (port.direction === 'out' && measuring(index) && variant.short?.includes(run.id) ? 0.5 : 1) + (index === 5 && variant.bump?.[run.id] === 1 && port.direction === 'out' ? 1 : 0),
        ...(port.direction === 'out' && measuring(index) && variant.foreign?.includes(run.id) && { wood: 1 })
      })),
      ...(port === out[0] && variant.portError?.includes(run.id) && { error: 'PORT_ENTITY_MISSING' })
    }));
    const result = {
      gameVersion: GAME.version, importResult: variant.importResult?.[run.id] ?? 0, settled: !variant.unsettled?.includes(run.id), ticks: { warmup: warm * 1800, measure: job.measureTicks, sample: 60, window: 1800 },
      blueprints: [{ id: job.blueprints[0]!.id, networkCount: 1, unpowered: { count: 0 }, offset: variant.offset?.[run.id] ?? run.offset, ports, machines: [], ...variant.patch?.[run.id] }]
    };
    writeFileSync(path.join(folder, 'script-output', 'fbs-ingame-verify', 'result.json'), JSON.stringify(result));
  }
  writeFileSync(path.join(directory, 'results.jsonl'), `${lines.join('\n')}\n`);
  const [stack, first, second, control] = runs;
  const predictions: P1cPredictions = {
    set: 'p1c', criterion: 'test', stand: STAND, matrixSha256: createHash('sha256').update(matrixText(matrix)).digest('hex'), windowTicks: 1800, sampleTicks: 60, referenceWarmupTicks: REFERENCE_WARMUP_TICKS,
    referenceP: 'report', game: { ...GAME }, references: [], notes: [],
    runs: [prediction(stack!, 'clean', ['PASS', 'PASS']), prediction(first!, 'reference', ['n/a']), prediction(second!, 'reference', ['n/a']), { ...prediction(control!, 'control', controlE), Pd: 'any', copies: prediction(control!, 'control', controlE).copies.map((copy) => ({ ...copy, P: 'any' })) }]
  };
  const file = path.join(directory, 'predictions.json');
  writeFileSync(file, `${JSON.stringify(predictions, null, 1)}\n`);
  return { directory, predictions: file };
}

const judge = async (variant?: Variant, controlE?: Array<'FAIL' | 'any' | 'PASS'>) => {
  const { directory, predictions } = await write(variant, controlE);
  return judgeP1c(catalog, directory, predictions, { recompute: false });
};
const sides = (judgement: Awaited<ReturnType<typeof judge>>, id: string) => judgement.runs.find((run) => run.id === id)!.copies.map(({ E, sides: own }) => `${E}:${own.map(({ verdict, reason }) => `${verdict}${reason ? `(${reason})` : ''}`).join('/')}`);

describe('the P1-c judge on made-up game results', () => {
  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'p1c-judge-'));
    runs = await build();
  }, 120_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('the set is built: stack copies stand at the reference places, and the control has the stack keys', () => {
    const [stack, first, second, control] = runs;
    expect(stack!.places.map(placeKey)).toEqual([first!.places[0]!, second!.places[0]!].map(placeKey));
    expect(control!.places.map(placeKey)).toEqual(stack!.places.map(placeKey));
    expect(control!.structure.s2.map(({ kind }) => kind)).toContain('inserter');
  });

  it('the correct case: everything as predicted, the control detected (window 5 of copy 1 differs)', async () => {
    const judgement = await judge({ bump: { control: 1 } });
    expect(judgement.mismatches).toEqual([]);
    expect(judgement.ok).toBe(true);
    expect(sides(judgement, 'stack')).toEqual(['PASS:PASS', 'PASS:PASS']);
    expect(judgement.runs.find(({ id }) => id === 'control')!.copies[1]!.sides[0]!.first).toBe(5);
  }, 120_000);

  it('a predicted FAIL came out identical — MISSED and stop, although S sees it', async () => {
    const judgement = await judge();
    expect(judgement.ok).toBe(false);
    const missed = judgement.mismatches.filter(({ run }) => run === 'control');
    expect(missed).toEqual([{ run: 'control', copy: 1, component: 'E', predicted: 'FAIL', actual: 'PASS', gating: true, missed: true }]);
    expect(judgement.runs.find(({ id }) => id === 'control')!.S!.S2).toBe('FAIL');
  }, 120_000);

  it('no reference result.json — stop, and the copy it served is NOT PROVEN (none)', async () => {
    const judgement = await judge({ bump: { control: 1 }, missing: ['ref-0'] });
    expect(judgement.ok).toBe(false);
    expect(judgement.mismatches.map(({ run, component }) => `${run} ${component}`)).toEqual(expect.arrayContaining(['ref-0 raw data', 'stack E']));
    expect(sides(judgement, 'stack')).toEqual(['NOT PROVEN:NOT PROVEN(none)', 'PASS:PASS']);
  }, 120_000);

  it('a reference shorter than the copy — NOT PROVEN (short) and stop', async () => {
    const judgement = await judge({ bump: { control: 1 }, warmWindows: { 'ref-1': 45, stack: 120 } });
    expect(judgement.ok).toBe(false);
    expect(sides(judgement, 'stack')[1]).toBe('NOT PROVEN:NOT PROVEN(short)');
    expect(judgement.mismatches).toContainEqual({ run: 'stack', copy: 1, component: 'E', predicted: 'PASS', actual: 'NOT PROVEN', gating: true });
  }, 120_000);

  it('a reference with a raw problem (another shift in the game) is not a reference: its copy is NOT PROVEN', async () => {
    const offset = runs[2]!.run.offset!;
    const judgement = await judge({ bump: { control: 1 }, offset: { 'ref-1': { x: offset.x, y: offset.y - 1 } } });
    expect(judgement.ok).toBe(false);
    expect(judgement.mismatches.find(({ run }) => run === 'ref-1')!.actual).toMatch(/world offset/);
    expect(sides(judgement, 'stack')[1]).toBe('NOT PROVEN:NOT PROVEN(none)');
  }, 120_000);
});

/**
 * Regression: for a reference only non-settling and output shortfall go into the report; build, import, module, power
 * and port errors, foreign items and data integrity violations block. The P rules of stacks did not change.
 */
describe('P1-c reference: what is only recorded and what blocks', () => {
  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'p1c-ref-'));
    runs = await build();
  }, 120_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('frozen predictions: every reference has P and P-d "report" and integrity pass', () => {
    expect(REFERENCE_P).toBe('report');
    const frozen = JSON.parse(readFileSync(PREDICTIONS_FILE, 'utf8')) as P1cPredictions;
    expect(frozen.referenceP).toBe('report');
    const references = frozen.runs.filter(({ role }) => role === 'reference');
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) {
      expect([reference.id, reference.Pd, reference.integrity, reference.gating]).toEqual([reference.id, 'report', 'pass', true]);
      expect(reference.copies.map(({ P }) => P)).toEqual(reference.copies.map(() => 'report'));
    }
    // Stacks and controls do not predict integrity separately: their P and P-d are judged as before.
    expect(frozen.runs.filter(({ role, integrity }) => role !== 'reference' && integrity !== undefined)).toEqual([]);
  });

  it('a reference did not settle and fell short of output — only a record, the campaign goes on', async () => {
    const judgement = await judge({ bump: { control: 1 }, unsettled: ['ref-0'], short: ['ref-0'] });
    expect(judgement.mismatches).toEqual([]);
    expect(judgement.ok).toBe(true);
    const reference = judgement.runs.find(({ id }) => id === 'ref-0')!;
    expect(reference.Pd).toBe('FAIL');
    expect(reference.pdFailures).toContain('not settled before measuring');
    expect(reference.copies[0]!.P).toBe('FAIL');
    expect(reference.integrity).toEqual([]);
    expect(sides(judgement, 'stack')).toEqual(['PASS:PASS', 'PASS:PASS']);
  }, 120_000);

  const blocking: Array<[string, Variant, RegExp]> = [
    ['blueprint import with errors', { importResult: { 'ref-0': 1 } }, /fatal: .*import_stack = 1/],
    ['entities not placed', { patch: { 'ref-0': { failedCount: 2, failed: [{ name: 'inserter', x: 1, y: 2 }] } } }, /build: 2 /],
    ['the game did not import all entities', { patch: { 'ref-0': { importedEntityCount: 3 } } }, /build: the game imported 3 /],
    ['empty module slots', { patch: { 'ref-0': { moduleSlotsMissing: 4 } } }, /build: 4 module slots/],
    ['entities without power', { patch: { 'ref-0': { unpowered: { count: 2, sample: [{ name: 'assembling-machine-2', tx: 1, ty: 1 }] } } } }, /build: 2 entities without an electric network/],
    ['output port error', { portError: ['ref-0'] }, /PORT_ENTITY_MISSING/],
    ['foreign item on an output', { foreign: ['ref-0'] }, /foreign resource wood|P-c .*foreign items/]
  ];
  it.each(blocking)('%s — blocks, even if the reference also has not settled yet', async (_, variant, pattern) => {
    const judgement = await judge({ bump: { control: 1 }, unsettled: ['ref-0'], short: ['ref-0'], ...variant });
    expect(judgement.ok).toBe(false);
    expect(judgement.mismatches).toContainEqual({ run: 'ref-0', component: 'integrity', predicted: 'pass', actual: 'FAIL', gating: true });
    expect(judgement.runs.find(({ id }) => id === 'ref-0')!.integrity.join('\n')).toMatch(pattern);
  }, 120_000);

  it('violation of reference data integrity (log with a game crash) — blocks', async () => {
    const judgement = await judge({ bump: { control: 1 }, missing: ['ref-0'] });
    expect(judgement.ok).toBe(false);
    expect(judgement.mismatches).toContainEqual(expect.objectContaining({ run: 'ref-0', component: 'raw data', gating: true }));
  }, 120_000);

  it('stack: non-settling and shortfall still stop the campaign (stack P rules unchanged)', async () => {
    const judgement = await judge({ bump: { control: 1 }, unsettled: ['stack'], short: ['stack'] });
    expect(judgement.ok).toBe(false);
    const components = judgement.mismatches.filter(({ run }) => run === 'stack').map(({ component, gating }) => `${component} ${gating}`);
    expect(components).toEqual(expect.arrayContaining(['P-d true', 'P true']));
    expect(components).not.toContain('integrity true');
  }, 120_000);
});
