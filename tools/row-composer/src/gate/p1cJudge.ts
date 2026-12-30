import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IGameDataCatalog } from '@fbs/ir';
import { jobToLuaModule } from '../../../ingame-verify/src/job.js';
import type { VerifyJob } from '../../../ingame-verify/src/job.js';
import { asArray, compareScenario, portVerdict, productLump, unsettledPorts } from '../../../ingame-verify/src/report.js';
import type { GameBlueprintResult, GameMachineGroup, GamePortResult, GameResult, ScenarioReport } from '../../../ingame-verify/src/report.js';
import { DEFAULT_WARMUP_TICKS, workRoot } from '../ingame.js';
import { shapeLabel } from '../../../../packages/engine/src/rows/workshopFactory.js';
import { buildRun, library, parseResults, runDir } from './campaign.js';
import type { CampaignLine, CampaignMatrix, CampaignRun } from './campaign.js';
import { stripsOf } from './couplings.js';
import { copyOfPorts } from './independence.js';
import { PREDICTIONS_FILE, P1C_SET, SAMPLE_TICKS, WINDOW_TICKS, addedIdsOf, jobFor, loneDraft, p1cPlan, placeKey, placesOf, portKey } from './p1c.js';
import type { CopyPlace, CopyPrediction, EVerdict, P1cPredictions, RunPrediction, Verdict } from './p1c.js';
import { analysisBlueprint } from './p1b.js';
import { parseLuaModule } from './rejudge.js';
import { staticStructure } from './structure.js';
import type { StructureReport } from './structure.js';

/**
 * Judge of set P1-c: reads only `.work/p1c/results.jsonl`, run directories, the frozen matrix and
 * `sets/p1c-predictions.json`; does not start the game and changes none of them. First checks the matrix SHA against the
 * predictions, the bytes (`job.lua`, log, composition), the stand, game version, window, polling step, planned supply
 * and measured blueprint shift, then judges S-static, S-game, E and P of each copy and compares each component with the
 * predicted one. Code 0 only when everything matched; any mismatch is printed by run, copy and component.
 */

/** Windows are equal if they differ by less than this (the same threshold as `SAME_WINDOW` in `independence.ts`). */
export const SAME_WINDOW = 0.01;
const TOLERANCE = 0.025;
const EPS = 1e-9;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

type Counts = Record<string, number>;
const countsOf = (value: unknown): Counts => (value && typeof value === 'object' && !Array.isArray(value) ? value as Counts : {});

export interface JudgedCopy extends CopyPlace {
  /** Copy ports by place: windows from game start, all items and fluids. */
  windows: Map<string, Counts[]>;
  length: number;
  P: 'pass' | 'FAIL';
  pFailures: string[];
}

export interface JudgedRun {
  id: string;
  measured: boolean;
  problems: string[];
  stand?: string;
  gameVersion?: string;
  copies: JudgedCopy[];
  structure?: StructureReport;
  networks?: number;
  unpowered?: number;
  machines: GameMachineGroup[];
  Pd?: 'pass' | 'FAIL';
  pdFailures: string[];
  /**
   * Run integrity violations: errors of build, import, modules, power, ports, foreign items, stand failure for any
   * reason other than output shortfall and unsteady flow. For a reference this blocks even when P and P-d are only
   * recorded.
   */
  integrity: string[];
  supply: boolean;
  added: boolean;
}

/**
 * Stand failures that are only recorded for a reference: output shortfall (total, of a single output, of the factory).
 * Everything else the stand counts as a failure is an integrity violation. The list is closed: an unknown failure blocks.
 */
export const DEVIATION_FAILURES = ['output shortfall ', 'shortfall of a single output, '] as const;
const isDeviation = (text: string) => DEVIATION_FAILURES.some((prefix) => text.startsWith(prefix));

/**
 * Splits the stand report into integrity violations (`integrity`) and deviations of productivity or settling
 * (`deviation`). A fatal game or import error, build problems (entities, modules, power, ports, targets, robot networks)
 * and all failures outside `DEVIATION_FAILURES` (foreign resource, power, reactors, too slow output…) are integrity;
 * output shortfall and unsteadiness are deviations.
 */
export function standClasses(report: ScenarioReport): { integrity: string[]; deviation: string[] } {
  const integrity: string[] = [];
  const deviation: string[] = [];
  if (report.fatal) integrity.push(`fatal: ${report.fatal}`);
  if (!report.blueprints.length) integrity.push('no blueprint in the stand report');
  for (const blueprint of report.blueprints) {
    integrity.push(...blueprint.buildProblems.map((text) => `build: ${text}`));
    for (const text of blueprint.failures) (isDeviation(text) ? deviation : integrity).push(text);
  }
  deviation.push(...report.factoryFailures ?? [], ...report.settleFailures ?? []);
  return { integrity, deviation };
}

/** E of one seam side of a copy. */
export interface SideVerdict { side: 'above' | 'below'; verdict: 'PASS' | 'FAIL' | 'NOT PROVEN'; reason?: string; first?: number; references: string[] }

/** First window from 0 to `length` in which ports differ (any item or fluid), or −1; −2 — different port sets. */
export function firstDifferentWindow(subject: ReadonlyMap<string, readonly Counts[]>, reference: ReadonlyMap<string, readonly Counts[]>, length: number): number {
  if ([...subject.keys()].sort().join() !== [...reference.keys()].sort().join()) return -2;
  let first = -1;
  for (const [port, windows] of subject) {
    const other = reference.get(port)!;
    for (let index = 0; index < length && (first < 0 || index < first); index++) {
      const [a, b] = [windows[index] ?? {}, other[index] ?? {}];
      if ([...new Set([...Object.keys(a), ...Object.keys(b)])].some((item) => Math.abs((a[item] ?? 0) - (b[item] ?? 0)) >= SAME_WINDOW)) { first = index; break; }
    }
  }
  return first;
}

/** E by the P1-c rule: the side's result against the reference pool. */
export function judgeSide(subject: { run: string; copy: JudgedCopy }, side: 'above' | 'below', pool: ReadonlyArray<{ run: string; copy: JudgedCopy }>): SideVerdict {
  const key = placeKey(subject.copy);
  const candidates = pool.filter(({ run, copy }) => run !== subject.run && placeKey(copy) === key);
  if (!candidates.length) return { side, verdict: 'NOT PROVEN', reason: 'none', references: [] };
  const open = candidates.filter(({ copy }) => copy[side] === null);
  if (!open.length) return { side, verdict: 'NOT PROVEN', reason: 'neighbour', references: [] };
  const full = open.filter(({ copy }) => copy.length >= subject.copy.length);
  if (!full.length) return { side, verdict: 'NOT PROVEN', reason: 'short', references: [] };
  const firsts = full.map(({ run, copy }) => ({ run: `${run}#${copy.copy}`, first: firstDifferentWindow(subject.copy.windows, copy.windows, subject.copy.length) }));
  const differing = firsts.filter(({ first }) => first !== -1);
  return differing.length
    ? { side, verdict: 'FAIL', first: Math.min(...differing.map(({ first }) => (first === -2 ? 0 : first))), references: firsts.map(({ run }) => run) }
    : { side, verdict: 'PASS', references: firsts.map(({ run }) => run) };
}

/** Copy result from its sides: FAIL if any failed, PASS if all passed. */
export function joinSides(sides: readonly SideVerdict[]): EVerdict {
  if (!sides.length) return 'n/a';
  if (sides.some(({ verdict }) => verdict === 'FAIL')) return 'FAIL';
  return sides.every(({ verdict }) => verdict === 'PASS') ? 'PASS' : 'NOT PROVEN';
}

/** Whether the verdict matches the predicted one (`any` — whatever, `report` — record only). */
export const matches = (predicted: string, actual: string) => predicted === 'any' || predicted === 'report' || predicted === actual;

/** Game version and build from the run's `factorio-current.log`. */
export function gameBuildOf(root: string): { version: string; build: number } | undefined {
  const file = path.join(root, 'factorio-current.log');
  const match = existsSync(file) ? /Factorio (\d+\.\d+\.\d+) \(build (\d+)/.exec(readFileSync(file, 'utf8')) : null;
  return match ? { version: match[1]!, build: Number(match[2]) } : undefined;
}

async function readRun(directory: string, run: CampaignRun, line: CampaignLine | undefined, predicted: RunPrediction | undefined, lone: ReadonlyMap<string, string>,
  game0: { version: string; build: number }, catalog: IGameDataCatalog): Promise<JudgedRun> {
  const root = path.join(directory, 'runs', runDir(run.id));
  const resultFile = path.join(root, 'script-output', 'fbs-ingame-verify', 'result.json');
  const jobFile = path.join(root, 'scenarios', 'fbs-ingame-verify', 'job.lua');
  const empty: JudgedRun = { id: run.id, measured: false, problems: [], copies: [], machines: [], pdFailures: [], integrity: [], supply: !!run.supply, added: !!run.edit?.add?.length };
  if (!existsSync(resultFile) || !existsSync(jobFile)) return { ...empty, problems: ['not measured'] };
  const problems: string[] = [];
  const jobText = readFileSync(jobFile, 'utf8');
  const job = parseLuaModule(jobText) as VerifyJob;
  const game = JSON.parse(readFileSync(resultFile, 'utf8')) as GameResult;
  if (sha256(job.exportString) !== run.sha256) problems.push('job.lua holds other bytes than the matrix');
  // The game is pinned: the same version and build as in all saved runs.
  const build = gameBuildOf(root);
  if (!build || build.version !== game0.version || build.build !== game0.build) problems.push(`game ${build ? `${build.version} build ${build.build}` : 'unknown (no factorio-current.log)'} instead of ${game0.version} build ${game0.build}`);
  if (game.gameVersion !== game0.version) problems.push(`result.json game version ${game.gameVersion} instead of ${game0.version}`);
  if (!line) problems.push('no journal line for these bytes');
  else if (line.verdict === 'error') problems.push(`journal: ${line.error}`);
  const built = await buildRun(run, catalog);
  problems.push(...built.problems);
  if (built.sha256 !== run.sha256) problems.push('the assembly gives other bytes than the matrix');
  const ticks = game.ticks!;
  if (ticks.window !== WINDOW_TICKS || job.windowTicks !== WINDOW_TICKS) problems.push(`window ${ticks.window} ticks instead of ${WINDOW_TICKS}`);
  if (ticks.sample !== SAMPLE_TICKS || job.sampleTicks !== SAMPLE_TICKS) problems.push(`sample ${ticks.sample} ticks instead of ${SAMPLE_TICKS}`);
  if (!job.blueprints[0]!.ports.filter(({ direction }) => direction === 'in').every(({ plannedSupply }) => plannedSupply)) problems.push('an input port is not fed at its planned rate');
  if (run.warmupTicks !== undefined && job.warmupTicks !== run.warmupTicks) problems.push(`job warm-up ${job.warmupTicks} instead of ${run.warmupTicks}`);
  const result = asArray<GameBlueprintResult>(game.blueprints)[0] as GameBlueprintResult & { offset?: { x: number; y: number }; unpowered?: { count?: number } };
  // The shift is checked first: without it the copy place is not the predicted one.
  if (!result?.offset) problems.push('no world offset in result.json');
  else if (!predicted || result.offset.x !== predicted.offset.x || result.offset.y !== predicted.offset.y) {
    problems.push(`world offset ${result.offset.x},${result.offset.y} instead of the predicted ${predicted?.offset.x},${predicted?.offset.y}`);
  }
  const offset = result?.offset ?? { x: 0, y: 0 };
  const analysis = analysisBlueprint(built, run.edit);
  const strips = stripsOf(analysis, built.groupOfBlock);
  const added = addedIdsOf(analysis, run.edit);
  const structure = staticStructure(analysis, strips, catalog, { units: built.units.map(({ id }) => id), lone, exclude: new Set(added) });
  const places = placesOf(analysis, built, offset, structure);
  const copyOf = copyOfPorts(analysis, built.groupOfBlock);
  const played = new Map(asArray<GamePortResult>(result?.ports).map((port) => [port.id, port]));
  const jobPorts = new Map(job.blueprints[0]!.ports.map((port) => [port.id, port]));
  // `job.lua` does not keep the production plan: the stand verdict is computed from the same job built again, and it
  // must match `job.lua` to the character.
  const full = jobFor(built.blueprint, catalog, run.warmupTicks ?? DEFAULT_WARMUP_TICKS);
  if (jobToLuaModule(full).replace(/\r\n/g, '\n') !== jobText.replace(/\r\n/g, '\n')) problems.push('job.lua differs from the job the stand builds for these bytes');
  const report = compareScenario({ id: run.id, label: run.label }, full, game, TOLERANCE, catalog);
  const rows = new Map(report.blueprints.flatMap((blueprint) => blueprint.ports).map((row) => [row.port.id, row]));
  const unsettled = unsettledPorts(full, game);
  const classes = standClasses(report);
  const integrity = [...classes.integrity];
  if (!played.size) integrity.push('no port results');
  const measured = job.measureTicks / WINDOW_TICKS;
  const seconds = job.measureTicks / 60;
  const total = (ticks.warmup + ticks.measure) / WINDOW_TICKS;
  const copies = strips.map((strip): JudgedCopy => {
    const place = places.find(({ copy }) => copy === strip.copy)!;
    const minTx = structure.shapes.find(({ copy }) => copy === strip.copy)!.minTx;
    const unit = built.units[strip.copy]!;
    const windows = new Map<string, Counts[]>();
    const pFailures: string[] = [];
    for (const port of analysis.ports ?? []) {
      if (copyOf(port.id) !== strip.copy) continue;
      const counts = asArray<unknown>(played.get(port.id)?.windows).map(countsOf);
      if (counts.length !== total) problems.push(`${port.id}: ${counts.length} windows instead of ${total}`);
      const known = jobPorts.get(port.id);
      if (!known || known.ty !== port.ty) problems.push(`${port.id} differs from job.lua`);
      const key = portKey(port, strip.top, minTx);
      if (windows.has(key)) problems.push(`copy ${strip.copy}: port key ${key} repeats`);
      windows.set(key, counts);
      const row = rows.get(port.id);
      if (port.direction === 'in') {
        // P-b: the input accepts at least the plan minus the stand tolerance.
        if (!row || row.status === 'short') pFailures.push(`P-b ${port.id}: accepts ${row ? (100 * row.deviation).toFixed(2) : '?'} % of plan`);
        if (!row) integrity.push(`P-b ${port.id}: not in the stand report`);
        continue;
      }
      // P-a: the stand verdict per port; P-c: no foreign item on the output.
      const lump = productLump(port.resourceId, unit.nodes.map(({ recipeId }) => recipeId), catalog);
      const verdict = portVerdict(port.ratePerSecond * seconds, sum(counts.slice(-measured).map((entry) => entry[port.resourceId] ?? 0)), lump, TOLERANCE);
      if (verdict !== 'ok') pFailures.push(`P-a ${port.id}: ${verdict}`);
      // `slow`: the output is too small for a verdict — not a deviation but inability to judge.
      if (verdict === 'slow') integrity.push(`P-a ${port.id}: slow`);
      if (played.get(port.id)?.error) {
        pFailures.push(`P-a ${port.id}: ${played.get(port.id)!.error}`);
        integrity.push(`P-a ${port.id}: ${played.get(port.id)!.error}`);
      }
      if (counts.slice(-measured).some((entry) => Object.entries(entry).some(([item, count]) => item !== port.resourceId && count > 0))) {
        pFailures.push(`P-c ${port.id}: foreign items`);
        integrity.push(`P-c ${port.id}: foreign items`);
      }
      pFailures.push(...unsettled.filter((text) => text.startsWith(`${port.id}:`)).map((text) => `P-d ${text}`));
    }
    if (!(analysis.ports ?? []).some((port) => copyOf(port.id) === strip.copy && port.direction === 'out')) problems.push(`copy ${strip.copy} has no output port`);
    return { ...place, windows, length: Math.min(total, ...[...windows.values()].map((list) => list.length)), P: pFailures.length ? 'FAIL' : 'pass', pFailures };
  });
  if (sum(copies.map(({ windows }) => windows.size)) !== (analysis.ports ?? []).length) problems.push('some ports belong to no copy');
  // P-d: the stand passed and settled.
  const pdFailures = [
    ...(report.passed ? [] : ['stand report failed']),
    ...(line && line.verdict !== 'ok' ? [`journal verdict ${line.verdict}`] : []),
    ...(line?.settled === false || game.settled === false ? ['not settled before measuring'] : [])
  ];
  return {
    id: run.id, measured: true, problems, stand: line?.stand, gameVersion: game.gameVersion, copies, structure, networks: result?.networkCount ?? 0,
    unpowered: result?.unpowered?.count ?? -1, machines: asArray<GameMachineGroup>(result?.machines), Pd: pdFailures.length ? 'FAIL' : 'pass', pdFailures,
    integrity: [...new Set(integrity)], supply: !!run.supply, added: added.length > 0
  };
}

/**
 * S4-game (secondary): each "machine + recipe" group of the run equals the sum of the groups of the single workshops of
 * its copies at their planned levels (same place key, otherwise same level and same copy bytes): same machine count,
 * average speed and productivity bonus weighted by count. The game averages a group over all copies, so a single crossed
 * beacon is visible only this way. A group for whose copy there is no single workshop at its level is not judged
 * (`unjudged`).
 */
export function s4game(run: Pick<JudgedRun, 'machines' | 'copies'>, lone: ReadonlyMap<string, GameMachineGroup[]>): { problems: string[]; unjudged: string[] } {
  const problems: string[] = [];
  const unjudged: string[] = [];
  const peers = run.copies.map((copy) => lone.get(placeKey(copy)) ?? lone.get(`${copy.unit}|${copy.level}|${copy.sha}`));
  for (const group of run.machines) {
    if (!group.recipe) continue;
    const key = `${group.machine}|${group.recipe}`;
    if (peers.some((own) => !own)) { unjudged.push(key); continue; }
    const parts = peers.flatMap((own) => own!.filter((other) => other.machine === group.machine && other.recipe === group.recipe));
    const count = sum(parts.map((part) => part.count));
    const mean = (value: (part: GameMachineGroup) => number) => (count ? sum(parts.map((part) => part.count * value(part))) / count : NaN);
    const [speed, bonus] = [mean(({ craftingSpeed }) => craftingSpeed), mean(({ productivityBonus }) => productivityBonus)];
    if (count !== group.count || !(Math.abs(speed - group.craftingSpeed) <= EPS * Math.max(1, speed)) || !(Math.abs(bonus - group.productivityBonus) <= EPS)) {
      problems.push(`${key}: ${group.count} machines, speed ${group.craftingSpeed}, bonus ${group.productivityBonus} instead of ${count}, ${speed}, ${bonus}`);
    }
  }
  return { problems, unjudged };
}

export interface Mismatch { run: string; copy?: number; component: string; predicted: string; actual: string; gating: boolean; missed?: boolean }

export interface P1cJudgement {
  matrixSha256: string;
  resultsSha256: string;
  runs: Array<{ id: string; group: string; role: string; name?: string; measured: boolean; problems: string[]; S?: Record<string, string>; Sgame?: Record<string, string | number>; Pd?: string; pdFailures: string[]; integrity: string[];
    copies: Array<{ copy: number; key: string; E: EVerdict; sides: SideVerdict[]; P: string; pFailures: string[]; S4b: string }>; attempts: string[] }>;
  mismatches: Mismatch[];
  ok: boolean;
}

/** P1-c judge. `directory` — set directory (default `.work/p1c`). */
export async function judgeP1c(catalog: IGameDataCatalog, directory = path.join(workRoot, P1C_SET), predictionsFile = PREDICTIONS_FILE, options: { recompute?: boolean } = {}): Promise<P1cJudgement> {
  const predictionsText = readFileSync(predictionsFile, 'utf8').replace(/\r\n/g, '\n');
  const predictions = JSON.parse(predictionsText) as P1cPredictions;
  const matrixFile = path.join(directory, 'matrix.json');
  const mismatches: Mismatch[] = [];
  // Predictions are computed again from the campaign matrix and saved data and must match the file in git byte for byte.
  if (options.recompute ?? true) {
    const { predictions: fresh } = await p1cPlan(catalog);
    if (`${JSON.stringify(fresh, null, 1)}\n` !== predictionsText) mismatches.push({ run: '-', component: 'predictions file', predicted: 'the predictions this code computes', actual: `differs (fresh matrix ${fresh.matrixSha256.slice(0, 12)})`, gating: true });
  }
  const matrixText = existsSync(matrixFile) ? readFileSync(matrixFile, 'utf8').replace(/\r\n/g, '\n') : '';
  const matrixSha256 = sha256(matrixText);
  if (matrixSha256 !== predictions.matrixSha256) mismatches.push({ run: '-', component: 'matrix sha256', predicted: predictions.matrixSha256, actual: matrixText ? matrixSha256 : 'no matrix.json', gating: true });
  const matrix: CampaignMatrix = matrixText ? JSON.parse(matrixText) as CampaignMatrix : { shapes: [], runs: [], problems: [] };
  const resultsFile = path.join(directory, 'results.jsonl');
  const resultsSha256 = existsSync(resultsFile) ? sha256(readFileSync(resultsFile, 'utf8')) : 'none';
  // The log line of each run: the last on the same bytes, a stand verdict before a crash.
  const all = existsSync(resultsFile) ? parseResults(readFileSync(resultsFile, 'utf8')) : [];
  const attempts = (run: CampaignRun) => all.filter(({ id }) => id === run.id);
  const lineOf = (run: CampaignRun) => {
    const own = all.filter(({ id, sha256: bytes }) => id === run.id && bytes === run.sha256);
    return own.filter(({ verdict }) => verdict !== 'error').at(-1) ?? own.at(-1);
  };
  const predicted = new Map(predictions.runs.map((run) => [run.id, run]));
  for (const id of new Set([...predicted.keys(), ...matrix.runs.map(({ id: own }) => own)])) {
    if (!predicted.has(id) || !matrix.runs.some(({ id: own }) => own === id)) mismatches.push({ run: id, component: 'run set', predicted: predicted.has(id) ? 'run' : 'no run', actual: predicted.has(id) ? 'missing in matrix' : 'extra in matrix', gating: true });
  }

  // S4-static (b): the shape of the single workshop of each unit, built by the same path as the set's references.
  const lone = new Map<string, string>();
  for (const unit of library()) {
    const sample = matrix.runs.find(({ label, stack }) => label === shapeLabel([unit]) && stack?.length === 1);
    if (!sample) continue;
    const built = await buildRun({ ...loneDraft(unit, 1, sample.packed, 'lone'), sha256: '' }, catalog);
    const analysis = analysisBlueprint(built, undefined);
    lone.set(unit.id, staticStructure(analysis, stripsOf(analysis, built.groupOfBlock), catalog).shapes[0]!.sha);
  }
  const judged = new Map<string, JudgedRun>();
  for (const run of matrix.runs) {
    const own = await readRun(directory, run, lineOf(run), predicted.get(run.id), lone, predictions.game, catalog);
    if (own.measured && own.stand !== predictions.stand) own.problems.push(`stand ${own.stand} instead of ${predictions.stand}`);
    judged.set(run.id, own);
  }
  const versions = new Set([...judged.values()].filter(({ measured }) => measured).map(({ gameVersion }) => gameVersion));
  if (versions.size > 1) mismatches.push({ run: '-', component: 'game version', predicted: 'one', actual: [...versions].join(', '), gating: true });

  // Reference pool: clean runs without added entities, with full supply, measured without raw problems.
  const roleOf = (id: string) => predicted.get(id)?.role;
  const pool = [...judged.values()].filter((run) => run.measured && !run.problems.length && !run.added && !run.supply && ['clean', 'reference', 'diagnostic'].includes(roleOf(run.id) ?? ''))
    .flatMap((run) => run.copies.map((copy) => ({ run: run.id, copy })));
  // Single pool workshops: by place key and by level (first in matrix order).
  const groups = new Map<string, GameMachineGroup[]>();
  for (const run of judged.values()) {
    if (run.copies.length !== 1 || !pool.some(({ run: id }) => id === run.id)) continue;
    const [copy] = run.copies;
    for (const key of [placeKey(copy!), `${copy!.unit}|${copy!.level}|${copy!.sha}`]) if (!groups.has(key)) groups.set(key, run.machines);
  }

  const report: P1cJudgement['runs'] = [];
  for (const run of matrix.runs) {
    const own = judged.get(run.id)!;
    const want = predicted.get(run.id);
    if (!want) continue;
    const add = (component: string, predictedValue: string, actual: string, copy?: number, missed?: boolean) => {
      if (!matches(predictedValue, actual)) mismatches.push({ run: run.id, ...(copy !== undefined && { copy }), component, predicted: predictedValue, actual, gating: want.gating, ...(missed && { missed }) });
    };
    if (!own.measured || own.problems.length) {
      mismatches.push({ run: run.id, component: 'raw data', predicted: 'measured, bytes and place as predicted', actual: own.problems.join('; ') || 'not measured', gating: want.gating });
    }
    // Repeated runs (several log lines) are not hidden: printed with the verdict of each attempt.
    const tries = attempts(run);
    const entry: P1cJudgement['runs'][number] = { id: run.id, group: want.group, role: want.role, ...(want.name && { name: want.name }), measured: own.measured, problems: own.problems, pdFailures: own.pdFailures, integrity: own.integrity, copies: [],
      attempts: tries.map(({ verdict, sha256: bytes, stand }) => `${verdict}${bytes === run.sha256 ? '' : ' (other bytes)'}${stand === predictions.stand ? '' : ` (stand ${stand})`}`) };
    report.push(entry);
    if (!own.measured) continue;
    const structure = own.structure!;
    const s = { S1: structure.s1.length ? 'FAIL' : 'pass', S2: structure.s2.length ? 'FAIL' : 'pass', S4a: structure.s4a.length ? 'FAIL' : 'pass', kinds: [...new Set(structure.s2.map(({ kind }) => kind))].sort().join(',') };
    entry.S = s;
    add('S1', want.S.S1, s.S1);
    add('S2', want.S.S2, s.S2);
    add('S4-static a', want.S.S4a, s.S4a);
    if (want.role !== 'passive') add('S2 kinds', want.S.kinds.join(','), s.kinds);
    const { problems: machineProblems, unjudged } = s4game(own, groups);
    // A group with nothing to compare against is not a "pass": where pass is predicted, it is a mismatch.
    const s4 = machineProblems.length ? 'FAIL' : unjudged.length ? 'unjudged' : 'pass';
    entry.Sgame = { networks: own.networks!, unpowered: own.unpowered!, S4game: s4, ...(unjudged.length && { unjudged: unjudged.join(' ') }), ...(machineProblems.length && { s4: machineProblems.slice(0, 2).join('; ') }) };
    add('S3 networks', String(want.Sgame.networks), String(own.networks));
    add('S3 unpowered', String(want.Sgame.unpowered), String(own.unpowered));
    add('S4-game', want.Sgame.S4game, s4);
    const [got, wanted] = [own.copies.map(({ copy }) => copy).sort().join(','), want.copies.map(({ copy }) => copy).sort().join(',')];
    if (got !== wanted) add('copies', wanted, got);
    entry.Pd = own.Pd;
    add('P-d', want.Pd, own.Pd!);
    // Reference integrity always blocks, even though its P and P-d are only recorded.
    if (want.integrity) add('integrity', want.integrity, own.integrity.length ? 'FAIL' : 'pass');
    for (const copy of own.copies) {
      const predictedCopy: CopyPrediction | undefined = want.copies.find((item) => item.copy === copy.copy);
      const sides = (['above', 'below'] as const).filter((side) => copy[side] !== null).map((side) => judgeSide({ run: run.id, copy }, side, pool));
      const E = own.copies.length > 1 ? joinSides(sides) : 'n/a';
      const s4b = structure.s4b.find((item) => item.copy === copy.copy)?.same === false ? 'FAIL' : 'pass';
      entry.copies.push({ copy: copy.copy, key: placeKey(copy), E, sides, P: copy.P, pFailures: copy.pFailures, S4b: s4b });
      if (!predictedCopy) { add('copy', 'predicted', 'not predicted', copy.copy); continue; }
      add('key', predictedCopy.key, placeKey(copy), copy.copy);
      add('E', predictedCopy.E, E, copy.copy, predictedCopy.E === 'FAIL' && want.role === 'control');
      add('P', predictedCopy.P as Verdict, copy.P, copy.copy);
      add('S4-static b', predictedCopy.S4b, s4b, copy.copy);
    }
    if (want.requireAnyEFail && !entry.copies.some(({ copy, E }) => want.requireAnyEFail!.includes(copy) && E === 'FAIL')) {
      mismatches.push({ run: run.id, component: 'E', predicted: `FAIL on one of copies ${want.requireAnyEFail.join(', ')}`, actual: entry.copies.map(({ copy, E }) => `${copy}: ${E}`).join(', '), gating: want.gating, missed: true });
    }
  }
  return { matrixSha256, resultsSha256, runs: report, mismatches, ok: !mismatches.some(({ gating }) => gating) };
}

export function formatP1cJudgement(judgement: P1cJudgement, detail = false): string {
  const byRun = new Map<string, Mismatch[]>();
  for (const mismatch of judgement.mismatches) byRun.set(mismatch.run, [...byRun.get(mismatch.run) ?? [], mismatch]);
  const lines: string[] = [];
  for (const run of judgement.runs) {
    const own = byRun.get(run.id) ?? [];
    if (!detail && !own.length) continue;
    const label = !run.measured ? 'NOT MEASURED' : own.some(({ missed }) => missed) ? 'MISSED' : own.some(({ gating }) => gating) ? 'MISMATCH' : own.length ? 'mismatch (recorded only)' : 'as predicted';
    lines.push(`${label.padEnd(12)} ${run.id} [${run.group}${run.name ? ` ${run.name}` : ''} ${run.role}]${run.S ? `: S ${run.S.S1}/${run.S.S2}/${run.S.S4a}${run.S.kinds ? ` (${run.S.kinds})` : ''}` : ''}`
      + `${run.Sgame ? `; S3 ${run.Sgame.networks}/${run.Sgame.unpowered}; S4-game ${run.Sgame.S4game}` : ''}${run.Pd ? `; P-d ${run.Pd}` : ''}`);
    if (run.integrity.length) lines.push(`    integrity: ${run.integrity.slice(0, 3).join('; ')}${run.integrity.length > 3 ? ` (+${run.integrity.length - 3})` : ''}`);
    if (run.attempts.length > 1) lines.push(`    attempts: ${run.attempts.length} (${run.attempts.join(', ')})`);
    for (const copy of run.copies) {
      lines.push(`    #${copy.copy} E ${copy.E}${copy.sides.map(({ side, verdict, reason, first }) => ` ${side}:${verdict}${reason ? `(${reason})` : ''}${first !== undefined ? `@w${first}` : ''}`).join('')}; P ${copy.P}${copy.pFailures.length ? ` (${copy.pFailures.slice(0, 2).join('; ')})` : ''}`);
    }
    for (const mismatch of own) lines.push(`    ! ${mismatch.copy !== undefined ? `#${mismatch.copy} ` : ''}${mismatch.component}: predicted ${mismatch.predicted}, got ${mismatch.actual}${mismatch.gating ? '' : ' (recorded only)'}`);
  }
  for (const mismatch of judgement.mismatches.filter(({ run }) => run === '-')) lines.push(`! ${mismatch.component}: predicted ${mismatch.predicted}, got ${mismatch.actual}`);
  const gating = judgement.mismatches.filter(({ gating: own }) => own);
  const controls = judgement.runs.filter(({ role }) => role === 'control');
  const missed = new Set(gating.filter(({ missed }) => missed).map(({ run }) => run));
  const asPredicted = controls.filter(({ id, measured }) => measured && !gating.some(({ run }) => run === id)).length;
  return [
    ...lines, '',
    `${judgement.runs.filter(({ measured }) => measured).length} of ${judgement.runs.length} runs measured; ${asPredicted} of ${controls.length} controls measured and as predicted${missed.size ? `, MISSED: ${[...missed].join(', ')}` : ''}`,
    `runs with several journal attempts: ${judgement.runs.filter(({ attempts }) => attempts.length > 1).map(({ id, attempts }) => `${id} (${attempts.join(', ')})`).join('; ') || 'none'}`,
    `${gating.length} mismatches that stop the campaign, ${judgement.mismatches.length - gating.length} recorded only; matrix ${judgement.matrixSha256.slice(0, 12)}, results ${judgement.resultsSha256.slice(0, 12)}`,
    `p1c: ${judgement.ok ? 'every run matches its pre-registered verdicts' : 'STOP: an outcome differs from the pre-registered verdicts'}`
  ].join('\n');
}

/** `p1c`: the judge; report — `.work/independence/p1c.json`. */
export async function runP1cJudge(catalog: IGameDataCatalog, options: { detail: boolean; dir?: string }): Promise<{ ok: boolean; text: string }> {
  const directory = options.dir ? (existsSync(options.dir) ? path.resolve(options.dir) : path.join(workRoot, options.dir)) : path.join(workRoot, P1C_SET);
  const judgement = await judgeP1c(catalog, directory);
  const file = path.join(workRoot, 'independence', `${P1C_SET}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(judgement, null, 1)}\n`);
  return { ok: judgement.ok, text: `${formatP1cJudgement(judgement, options.detail)}\n${file}` };
}
