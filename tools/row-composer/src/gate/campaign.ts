import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BlueprintCodec, LinearProductionSolver, createStampValidation, rowLibrary } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { exportable } from '../../../../packages/engine/src/rows/exportable.js';
import { verifiedRows } from '../../../../packages/engine/src/rows/library/verifiedRows.js';
import { relabel } from '../../../../packages/engine/src/rows/relabel.js';
import { assembleWorkshops, shapeLabel } from '../../../../packages/engine/src/rows/workshopFactory.js';
import { planWorkshops, workshopUnits } from '../../../../packages/engine/src/rows/workshopPlan.js';
import type { WorkshopUnit } from '../../../../packages/engine/src/rows/workshopPlan.js';
import { scenarioById } from '../problem.js';
import { standHash, verifyInGame, workRoot } from '../ingame.js';
import type { InGameRun } from '../ingame.js';
import { applyEdit } from './edits.js';
import type { RunEdit } from './edits.js';
import { campaignRunId, intentOfRun, verifiedRuns } from './proofs.js';
import { GATE_REQUESTS } from './requests.js';

/**
 * Stand campaign: the matrix of shapes and loads the game must prove for the row strategy to serve arbitrary rates. The
 * matrix is computed from the row library, the planner and `verifiedRows`, sizes are not written by hand; the blueprint
 * is built by the same path as in the strategy (`planWorkshops` → `assembleWorkshops` → `relabel`).
 * Loads are not skipped by `verifiedRows`: the campaign itself writes that file (`verified.ts`), so only its log lets a
 * run be skipped, run by run and for the current stand.
 */

/** Smallest rate every unit reaches (for PU as on the scoreboard, 10/s). */
const TARGET_RATE: Readonly<Record<string, number>> = { 'processing-unit': 10 };
const DEFAULT_TARGET_RATE = 8;
/** A single workshop must prove a stack too, even when one is enough for the target rate. */
const MIN_WORKSHOP_COPIES = 2;
/** The smallest load of k copies is this much above (k − 1) full ones: the uncovered gap between neighboring k, units/s. */
const GAP = 0.001;
/** Smallest rate of one copy: the range served by the strategy starts from it. */
const LOWEST_RATE = 0.25;
/** Stand control: this many copies, one of which gets this share less raw material (the total shortfall of 2 % is within tolerance). */
const CONTROL_COPIES = 3;
const CONTROL_CUT = 0.06;

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6;

export type LoadName = 'min' | 'mid' | 'max';
export interface Load { name: LoadName; rate: number }

/** Loads of k copies of a unit: smallest, largest and, for oil ones, an intermediate. `lowest` — smallest for one copy. */
export function loadsFor(unitRate: number, k: number, oil: boolean, lowest: number): Load[] {
  // Downwards: rounding up would give the planner an extra copy.
  const max = Math.floor(k * unitRate * 1e6 + 1e-3) / 1e6;
  const min = k === 1 ? (max <= lowest + 1e-6 ? round6(max / 4) : lowest) : round6((k - 1) * unitRate + GAP);
  return [{ name: 'min', rate: min }, ...(oil ? [{ name: 'mid' as const, rate: round6((min + max) / 2) }] : []), { name: 'max', rate: max }];
}

export interface Size { width: number; height: number; area: number; entities: number; sha256: string; limitersMissed: number }

/** A dense composition replaces a proven one only if actually smaller; a shape without proof is always composed densely. */
export function choosePacked(packed: Size, unpacked: Size, proven: boolean): boolean {
  if (packed.sha256 === unpacked.sha256) return false;
  return !proven || packed.area < unpacked.area || (packed.area === unpacked.area && packed.entities < unpacked.entities);
}

export interface CampaignRun {
  id: string;
  label: string;
  packed: boolean;
  sha256: string;
  intent: ProductionIntent;
  targets: Array<[itemId: string, rate: number]>;
  width: number;
  height: number;
  entities: number;
  fluids: boolean;
  /** Stand control only: share of the planned raw material of each copy. The output plan stays, so the run must fail. */
  supply?: number[];
  /** Dry build errors: such a run does not go to the game. */
  problems: string[];
  /** Set P1b only: a blueprint edit (shift relative to chunks, artificial coupling) and a stack given explicitly, not by the planner. */
  edit?: RunEdit;
  stack?: Array<{ unit: string; level: number }>;
  /** Set P1b only: the blueprint shift in the world that the stand will give, and the expectation written before measuring. */
  offset?: { x: number; y: number };
  expect?: Expectation;
  /**
   * Set P1b only: minimum stand warm-up, ticks (`verifyInGame`, `warmupTicks`). A single workshop warms up to the start
   * of the measurement of the stack copy it is compared with by (ii), so that their measurements share game windows.
   * Does not change the bytes.
   */
  warmupTicks?: number;
}

/** Expectation of a P1b set run, written before measuring. */
export interface Expectation {
  /** `clean` must pass the P1 criterion; `coupled` — an artificial coupling the criterion must detect. */
  kind: 'clean' | 'coupled';
  why: string;
  /** Copies with the same place key that the copies of this run must match window for window (`run#copy`). */
  partners?: string[];
  /** Expected size of the coupling and what must detect it. */
  size?: string;
}

export interface CampaignShape {
  label: string;
  k: number;
  unitRate?: number;
  fluids: boolean;
  proven: boolean;
  packed: Size;
  unpacked: Size;
  chosen: 'packed' | 'unpacked';
  /** `measured` — these bytes at this rate already have a `verifiedRows` record. */
  loads: Array<{ name: LoadName | 'exact'; rates: number[]; measured: boolean; run: string }>;
  notes: string[];
}

export interface CampaignMatrix { shapes: CampaignShape[]; runs: CampaignRun[]; problems: string[] }

const codec = new BlueprintCodec();
const solver = new LinearProductionSolver();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
export const library = () => workshopUnits(rowLibrary);
export const targetsOf = (intent: ProductionIntent) => (intent.targets ?? []).map((target): [string, number] =>
  [target.itemId, 'ratePerSecond' in target ? target.ratePerSecond! : target.ratePerSec!]);
export const hasFluids = ({ nodes }: WorkshopUnit) => nodes.some(({ inputs, outputs }) => [...inputs, ...outputs].some(({ isFluid }) => isFluid));
export const withRate = (unit: WorkshopUnit, rate: number): ProductionIntent => {
  const { layoutMode, options } = scenarioById(unit.source.entry.id).intent;
  return { layoutMode, targets: [{ itemId: unit.product, ratePerSecond: rate }], options };
};

interface Planned { units: WorkshopUnit[]; levels: number[]; counts: number[] }

/** The strategy choice for an intent: units by copies and their levels. */
async function planned(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<Planned> {
  const choices = planWorkshops(intent, await solver.solve(intent, catalog), library(), catalog);
  return {
    units: choices.flatMap(({ unit, count }) => Array<WorkshopUnit>(count).fill(unit)),
    levels: choices.flatMap(({ load, count }) => Array<number>(count).fill(load)), counts: choices.map(({ count }) => count)
  };
}

const assemble = (units: readonly WorkshopUnit[], intent: ProductionIntent, catalog: IGameDataCatalog, packed: boolean) =>
  assembleWorkshops(units, intent, catalog, rowLibrary.prototypes, packed);

function sizeOf(units: readonly WorkshopUnit[], intent: ProductionIntent, catalog: IGameDataCatalog, packed: boolean): Size {
  const { blueprint, composed } = assemble(units, intent, catalog, packed);
  const { width, height, entities } = blueprint;
  return { width, height, area: width * height, entities: entities.length, sha256: sha(codec.encode(exportable(blueprint, catalog), catalog)), limitersMissed: composed?.limiters.missed ?? 0 };
}

/** Both compositions of a shape and the one the strategy will serve. */
function sizesOf(units: readonly WorkshopUnit[], intent: ProductionIntent, catalog: IGameDataCatalog) {
  const label = shapeLabel(units);
  const [packed, unpacked] = [sizeOf(units, intent, catalog, true), sizeOf(units, intent, catalog, false)];
  const usePacked = choosePacked(packed, unpacked, verifiedRows.some((run) => run.label === label && !run.packed));
  return { packed, unpacked, usePacked, chosen: usePacked ? packed : unpacked };
}

export interface BuiltRun {
  blueprint: WiredBlueprint;
  problems: string[];
  /** Unit and level of each copy in stack order; `groupOfBlock` — the copy of each composition block. */
  units: WorkshopUnit[];
  levels: number[];
  groupOfBlock: ReadonlyMap<string, number>;
  /** SHA-256 of the blueprint string that goes to the game; `marker` — id of the chest that only shifts the factory relative to chunks. */
  sha256: string;
  marker?: number;
}

/** A stack given explicitly (`CampaignRun.stack`): workshops and levels without the planner. */
function stackOf(stack: NonNullable<CampaignRun['stack']>): Planned {
  const units = stack.map(({ unit }) => {
    const found = library().find(({ id }) => id === unit);
    if (!found) throw new Error(`No unit ${unit} in the row library`);
    return found;
  });
  return { units, levels: stack.map(({ level }) => level), counts: units.map(() => 1) };
}

/**
 * Stack from a shape label (`shapeLabel`): `rows <id> x<k> + …` or a record label. Levels are as in the planner: the
 * product target split evenly between the group's copies. A run already measured in the game is thus reproduced with the
 * same bytes even when the library has a new record the planner would choose instead (nominals by workshop capacity).
 */
function labelStack(label: string, targets: CampaignRun['targets']): Planned | undefined {
  const units = library();
  const groups = label.startsWith('rows ')
    ? label.slice(5).split(' + ').map((part) => /^(.+) x(\d+)$/.exec(part)).map((match) => match && { unit: units.find(({ id }) => id === match[1]), count: Number(match[2]) })
    : [{ unit: units.find(({ kind, source }) => kind !== 'workshop' && source.entry.label === label), count: 1 }];
  if (!groups.length || groups.some((group) => !group?.unit)) return undefined;
  const plan: Planned = { units: [], levels: [], counts: [] };
  for (const { unit, count } of groups as Array<{ unit: WorkshopUnit; count: number }>) {
    const rate = targets.find(([itemId]) => itemId === unit.product)?.[1];
    if (rate === undefined) return undefined;
    plan.units.push(...Array<WorkshopUnit>(count).fill(unit));
    plan.levels.push(...Array<number>(count).fill(rate / unit.rate / count));
    plan.counts.push(count);
  }
  return plan;
}

/** Run blueprint relabeled to its load, and everything that must not be in it. */
export async function buildRun(run: Pick<CampaignRun, 'label' | 'packed' | 'sha256' | 'intent' | 'targets' | 'supply' | 'edit' | 'stack'>, catalog: IGameDataCatalog): Promise<BuiltRun> {
  const plan = run.stack ? stackOf(run.stack) : (run.label && labelStack(run.label, run.targets)) || await planned(run.intent, catalog);
  const built = assemble(plan.units, run.intent, catalog, run.packed);
  const at = (levels: readonly number[]) => relabel(built.blueprint, built.composed ? (block) => levels[built.groupOfBlock.get(block)!]! : levels[0]!);
  const { blueprint, marker } = applyEdit(at(plan.levels), run.edit);
  const problems: string[] = [];
  if (shapeLabel(plan.units) !== run.label) problems.push(`planner picked ${shapeLabel(plan.units)} instead of ${run.label}`);
  if (built.composed?.limiters.missed) problems.push(`${built.composed.limiters.missed} limiters missed`);
  const bytes = sha(codec.encode(exportable(blueprint, catalog), catalog));
  if (bytes !== run.sha256) problems.push('bytes differ from the matrix');
  for (const [itemId, rate] of run.targets) {
    const portOutput = blueprint.outputs.filter((port) => port.itemId === itemId).reduce((sum, port) => sum + port.ratePerSec, 0);
    const output = portOutput > 0
      ? portOutput
      : (blueprint.production ?? []).flatMap((node) => node.outputs).filter((flow) => flow.itemId === itemId).reduce((sum, flow) => sum + flow.ratePerSec, 0);
    if (!close(output, rate)) problems.push(`output ${itemId} ${output} instead of ${rate}`);
  }
  for (const { code, message } of createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error')) {
    if (!run.edit?.allowed?.includes(code)) problems.push(`${code}: ${message}`);
  }
  const copies = { units: plan.units, levels: plan.levels, groupOfBlock: built.groupOfBlock, sha256: bytes, ...(marker !== undefined && { marker }) };
  if (!run.supply) return { blueprint, problems, ...copies };
  // A starved copy may stand shifted (set P1-c: reference at the same place), but without added entities.
  if (run.edit?.add?.length || run.edit?.wires?.length || run.edit?.copper?.length) throw new Error('A starved-copy control cannot carry added entities');
  const fed = at(plan.levels.map((level, copy) => level * run.supply![copy]!));
  return { blueprint: { ...blueprint, ports: blueprint.ports!.map((port, index) => (port.direction === 'in' ? fed.ports![index]! : port)) }, problems, ...copies };
}

/** A shape with both compositions and the runs of its loads. */
async function addShape(matrix: CampaignMatrix, units: readonly WorkshopUnit[], intent: ProductionIntent, catalog: IGameDataCatalog,
  loads: ReadonlyArray<{ name: LoadName | 'exact'; intent: ProductionIntent }>): Promise<CampaignShape> {
  const label = shapeLabel(units);
  const records = verifiedRuns.filter((run) => run.label === label);
  const { packed, unpacked, usePacked, chosen } = sizesOf(units, intent, catalog);
  const fluids = units.some(hasFluids);
  const shape: CampaignShape = { label, k: units.length, fluids, proven: records.length > 0, packed, unpacked, chosen: usePacked ? 'packed' : 'unpacked', loads: [], notes: [] };
  if (packed.sha256 === unpacked.sha256) shape.notes.push('packing gives the same bytes');
  else if (packed.area > unpacked.area) shape.notes.push('packed is larger');
  if (usePacked && packed.entities > unpacked.entities) shape.notes.push('packed has more entities');
  // Proven bytes must reproduce here byte for byte: otherwise the campaign would measure not what the strategy serves.
  for (const record of records) {
    if (record.sha256 !== (record.packed ? packed : unpacked).sha256) matrix.problems.push(`${label}: rebuilt bytes differ from verifiedRows ${record.id}`);
  }
  for (const load of loads) {
    const targets = targetsOf(load.intent);
    const rates = targets.map(([, rate]) => rate);
    const measured = records.some((record) => record.sha256 === chosen.sha256
      && record.targets.every(([item, rate]) => targets.some(([itemId, asked]) => itemId === item && close(asked, rate))));
    const id = campaignRunId(label, load.name, rates);
    const run: CampaignRun = {
      id, label, packed: usePacked, sha256: chosen.sha256, intent: load.intent, targets, width: chosen.width, height: chosen.height, entities: chosen.entities, fluids, problems: []
    };
    run.problems = (await buildRun(run, catalog).catch((error: unknown) => ({ problems: [String(error)] }))).problems;
    matrix.problems.push(...run.problems.map((problem) => `${id}: ${problem}`));
    matrix.runs.push(run);
    shape.loads.push({ name: load.name, rates, measured, run: id });
  }
  matrix.shapes.push(shape);
  return shape;
}

/** Units the planner itself takes for their product: recorded factories, groups and single workshops without links. */
async function servedUnits(catalog: IGameDataCatalog): Promise<WorkshopUnit[]> {
  const served: WorkshopUnit[] = [];
  for (const unit of library().filter(({ linkInputs }) => !linkInputs.length)) {
    const { units } = await planned(withRate(unit, unit.rate / 2), catalog);
    if (units.length === 1 && units[0]!.id === unit.id) served.push(unit);
  }
  return served;
}

export async function campaignMatrix(catalog: IGameDataCatalog, log: (line: string) => void = () => undefined): Promise<CampaignMatrix> {
  const matrix: CampaignMatrix = { shapes: [], runs: [], problems: [] };
  for (const unit of await servedUnits(catalog)) {
    const goal = Math.ceil((TARGET_RATE[unit.product] ?? DEFAULT_TARGET_RATE) / unit.rate - 1e-6);
    const copies = Math.max(goal, unit.kind === 'workshop' ? MIN_WORKSHOP_COPIES : 1);
    for (let k = 1; k <= copies; k++) {
      const units = Array<WorkshopUnit>(k).fill(unit);
      const label = shapeLabel(units);
      const loads = loadsFor(unit.rate, k, hasFluids(unit), LOWEST_RATE);
      const shape = await addShape(matrix, units, withRate(unit, k * unit.rate), catalog, loads.map(({ name, rate }) => ({ name, intent: withRate(unit, rate) })));
      shape.unitRate = unit.rate;
      log(`${label}: ${shape.loads.length} runs`);
    }
  }
  // Mixes: those already served and the unproven b3 requests of the gate, each at its exact rates.
  const mixes = [
    ...verifiedRuns.filter(({ targets }) => targets.length > 1).map(intentOfRun),
    ...GATE_REQUESTS.filter(({ force }) => force === 'b3').map(({ intent }) => intent)
  ];
  const seen = new Set<string>();
  for (const intent of mixes) {
    const { units } = await planned(intent, catalog);
    const targets = targetsOf(intent);
    const label = shapeLabel(units);
    const key = JSON.stringify([label, targets]);
    if (seen.has(key)) continue;
    seen.add(key);
    await addShape(matrix, units, intent, catalog, [{ name: 'exact', intent }]);
    log(label);
  }
  return matrix;
}

/** Stand control: full load, the last copy gets less raw material — total within tolerance, but the verdict must be FAIL. */
export async function controlRuns(catalog: IGameDataCatalog): Promise<CampaignRun[]> {
  const runs: CampaignRun[] = [];
  for (const unit of (await servedUnits(catalog)).filter(({ kind }) => kind !== 'workshop')) {
    const units = Array<WorkshopUnit>(CONTROL_COPIES).fill(unit);
    const intent = withRate(unit, CONTROL_COPIES * unit.rate);
    const { usePacked, chosen } = sizesOf(units, intent, catalog);
    const run: CampaignRun = {
      id: `control-starved-${unit.id}`, label: shapeLabel(units), packed: usePacked, sha256: chosen.sha256, intent, targets: targetsOf(intent),
      supply: units.map((_, copy) => (copy === CONTROL_COPIES - 1 ? 1 - CONTROL_CUT : 1)),
      width: chosen.width, height: chosen.height, entities: chosen.entities, fluids: hasFluids(unit), problems: []
    };
    run.problems = (await buildRun(run, catalog)).problems;
    runs.push(run);
  }
  return runs;
}

// ---- Run log ----

export interface CampaignLine {
  id: string;
  /** Fingerprint of the stand (`standHash`) that gave the verdict. */
  stand: string;
  /** Run directory in `runs/`. */
  dir: string;
  label: string;
  packed: boolean;
  sha256: string;
  targets: Array<[string, number]>;
  width: number;
  height: number;
  entities: number;
  verdict: 'ok' | 'failed' | 'error';
  error?: string;
  gameVersion?: string;
  warmupSeconds?: number;
  measureSeconds?: number;
  settled?: boolean;
  unsettledReason?: string;
  /** `halves` — averages of the halves of the measurement, `steady` — whether they agree within tolerance. */
  outputs?: Array<{ port: string; resource: string; planned: number; actual: number; halves?: [number, number]; steady: boolean }>;
  /** Deviation of inputs from the supply plan: the worst ports of each resource, a share. */
  inputs?: Array<{ resource: string; planned: number; actual: number; lowest: number; highest: number }>;
  failures?: string[];
  /** Report caveats (game statistics against ports, oscillations) and catalog mismatches with the game: do not change the verdict. */
  warnings?: string[];
  networks?: number[];
  wallSeconds: number;
}

const r6 = (value: number) => Number(value.toFixed(6));

/** Short run directory: the full mix id with the game path approaches the Windows 260 character limit. */
export const runDir = (id: string) => `${id.slice(0, 40)}-${sha(id).slice(0, 8)}`;

export function lineOf(run: CampaignRun, result: InGameRun, stand: string): CampaignLine {
  const { report } = result;
  const warnings = [...report.blueprints.flatMap((blueprint) => blueprint.warnings), ...report.catalogDrift];
  const base = { id: run.id, stand, dir: runDir(run.id), label: run.label, packed: run.packed, sha256: result.sha256, targets: run.targets, width: run.width, height: run.height, entities: run.entities, wallSeconds: Math.round(result.wallMs / 1000) };
  // The game crashed or ran other bytes: not a measurement, so not a verdict either.
  if (report.fatal || result.sha256 !== run.sha256) {
    return { ...base, verdict: 'error', error: report.fatal ?? `job.lua holds ${result.sha256}, the matrix ${run.sha256}`, ...(report.gameVersion && { gameVersion: report.gameVersion }) };
  }
  const ports = report.blueprints.flatMap((blueprint) => blueprint.ports);
  const inputs = new Map<string, NonNullable<CampaignLine['inputs']>[number]>();
  for (const { port, actual, deviation } of ports.filter(({ port: own }) => own.direction === 'in')) {
    const known = inputs.get(port.resource) ?? { resource: port.resource, planned: 0, actual: 0, lowest: Infinity, highest: -Infinity };
    inputs.set(port.resource, { ...known, planned: known.planned + port.ratePerSecond, actual: known.actual + actual, lowest: Math.min(known.lowest, deviation), highest: Math.max(known.highest, deviation) });
  }
  return {
    ...base, verdict: report.passed ? 'ok' : 'failed', gameVersion: report.gameVersion, warmupSeconds: report.warmupSeconds, measureSeconds: report.measureSeconds, settled: report.settled,
    ...(report.unsettledReason && { unsettledReason: report.unsettledReason }),
    outputs: [
      ...ports.filter(({ port }) => port.direction === 'out')
        .map(({ port, actual, firstHalf, secondHalf, stable }) => ({ port: port.id, resource: port.resource, planned: r6(port.ratePerSecond), actual: r6(actual), halves: [r6(firstHalf), r6(secondHalf)] as [number, number], steady: stable })),
      ...report.blueprints.flatMap((blueprint) => blueprint.totals)
        .filter((row) => row.direction === 'out' && row.ports === 0)
        .map((row) => ({ port: `target:${row.resource}`, resource: row.resource, planned: r6(row.planned), actual: r6(row.actual), steady: row.stable }))
    ],
    inputs: [...inputs.values()].map((input) => ({ resource: input.resource, planned: r6(input.planned), actual: r6(input.actual), lowest: r6(input.lowest), highest: r6(input.highest) })),
    ...(!report.passed && { failures: [...(report.settleFailures ?? []), ...report.blueprints.flatMap(({ buildProblems, failures }) => [...buildProblems, ...failures])] }),
    ...(warnings.length && { warnings }), networks: result.networks
  };
}

/** Log; a truncated last line (process killed mid-write) is not a result. */
export function parseResults(text: string): CampaignLine[] {
  return text.split('\n').flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line) as CampaignLine] : [];
    } catch {
      return [];
    }
  });
}

const keyOf = ({ id, sha256 }: Pick<CampaignRun, 'id' | 'sha256'>, stand: string) => `${id}|${sha256}|${stand}`;

/** Runs without a verdict of this stand on the same bytes: a FAIL is also a verdict, a stand crash is not. */
export function pendingRuns(runs: readonly CampaignRun[], results: readonly CampaignLine[], stand: string): CampaignRun[] {
  const done = new Set(results.filter(({ verdict }) => verdict !== 'error').map((line) => keyOf(line, line.stand)));
  return runs.filter((run) => !done.has(keyOf(run, stand)));
}

// ---- Command ----

export interface CampaignOptions { jobs: number; only?: string; dry: boolean; control: boolean; out: string }

const size = ({ width, height, area, entities }: Size) => `${width}x${height}=${area}/${entities}`;

export function formatMatrix({ shapes, runs, problems }: CampaignMatrix): string {
  return [
    '| shape | k | packed WxH=area/entities | unpacked | runs use | loads (rate/s; "*" already in verifiedRows on the same bytes) | notes |', '|---|---:|---|---|---|---|---|',
    ...shapes.map((shape) => `| ${shape.label} | ${shape.k} | ${size(shape.packed)} | ${size(shape.unpacked)} | ${shape.chosen} ${shape[shape.chosen].sha256.slice(0, 8)}${shape.proven ? '' : ' (new)'} | `
      + `${shape.loads.map(({ name, rates, measured }) => `${name} ${rates.join('+')}${measured ? '*' : ''}`).join(', ')} | ${shape.notes.join('; ')} |`),
    '', `${shapes.length} shapes, ${runs.length} runs (${runs.filter(({ fluids }) => fluids).length} with fluids), ${problems.length} problems`, ...problems.map((problem) => `! ${problem}`)
  ].join('\n');
}

/**
 * `custom` — a separate set of runs (`campaign --set p1b`) with its own matrix and table. Its runs test the P1
 * criterion, not the strategy: the stand verdict there is data for `copies --set`, not success or failure, so the exit
 * code counts only runs without a verdict.
 */
export async function runCampaign(catalog: IGameDataCatalog, options: CampaignOptions, custom?: { matrix: CampaignMatrix; text: string }): Promise<{ failed: number }> {
  const directory = path.join(workRoot, options.out);
  const stand = standHash();
  // The starved copy control succeeds when the stand failed it.
  const wanted = (run: CampaignRun, verdict: CampaignLine['verdict'] | 'not run') =>
    (run.expect ? verdict === 'ok' || verdict === 'failed' : verdict === (options.control ? 'failed' : 'ok'));
  const resultsFile = path.join(directory, 'results.jsonl');
  mkdirSync(directory, { recursive: true });
  const matrix: CampaignMatrix = custom?.matrix ?? (options.control ? { shapes: [], runs: await controlRuns(catalog), problems: [] } : await campaignMatrix(catalog));
  if (!options.control) {
    writeFileSync(path.join(directory, 'matrix.json'), `${JSON.stringify(matrix, null, 1)}\n`);
    const text = custom?.text ?? formatMatrix(matrix);
    writeFileSync(path.join(directory, 'matrix.md'), `${text}\n`);
    console.log(text);
  }
  const pattern = options.only ? new RegExp(options.only) : undefined;
  const selected = matrix.runs.filter(({ id }) => !pattern || pattern.test(id));
  const invalid = selected.filter(({ problems }) => problems.length);
  for (const { id, problems } of invalid) console.log(`${id}: not run, ${problems.slice(0, 3).join(' | ')}`);
  const text = existsSync(resultsFile) ? readFileSync(resultsFile, 'utf8') : '';
  if (text && !text.endsWith('\n')) appendFileSync(resultsFile, '\n');
  const queue = pendingRuns(selected.filter(({ problems }) => !problems.length), parseResults(text), stand);
  console.log(`${selected.length} selected, ${selected.length - invalid.length - queue.length} already have a verdict, ${queue.length} to run; stand ${stand}; ${resultsFile}`);
  if (options.dry) return { failed: matrix.problems.length };
  const total = queue.length;
  let done = 0;
  const worker = async () => {
    for (let run = queue.shift(); run; run = queue.shift()) {
      const started = performance.now();
      let line: CampaignLine;
      try {
        const { blueprint, problems } = await buildRun(run, catalog);
        if (problems.length) throw new Error(problems.join(' | '));
        line = lineOf(run, await verifyInGame(runDir(run.id), blueprint, catalog, { modes: { plannedSupply: true }, root: path.join(directory, 'runs'), timeoutMinutes: 90, ...(run.warmupTicks && { warmupTicks: run.warmupTicks }) }), stand);
      } catch (error) {
        const { id, label, packed, sha256, targets, width, height, entities } = run;
        line = { id, stand, dir: runDir(id), label, packed, sha256, targets, width, height, entities, verdict: 'error', error: error instanceof Error ? error.message : String(error), wallSeconds: Math.round((performance.now() - started) / 1000) };
      }
      appendFileSync(resultsFile, `${JSON.stringify(line)}\n`);
      console.log(`${++done}/${total} ${line.id}: ${line.verdict.toUpperCase()}, warm-up ${line.warmupSeconds ?? '-'} s, measured ${line.measureSeconds ?? '-'} s, `
        + `${line.outputs?.map(({ planned: plan, actual }) => `${actual.toFixed(3)}/${plan.toFixed(3)}`).join(' ') ?? line.error}, ${line.wallSeconds} s`);
      for (const failure of line.failures ?? []) console.log(`  ${failure}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.jobs) }, worker));
  // The exit code covers all selected runs, not only the ones just executed.
  const results = parseResults(existsSync(resultsFile) ? readFileSync(resultsFile, 'utf8') : '');
  const latest = new Map(results.map((line) => [keyOf(line, line.stand), line]));
  const verdicts = selected.map((run) => latest.get(keyOf(run, stand))?.verdict ?? 'not run');
  const bad = selected.filter((run, index) => !wanted(run, verdicts[index]!)).length;
  if (options.control) console.log(`${verdicts.length - bad} of ${verdicts.length} controls failed as they must`);
  console.log(`${verdicts.filter((verdict) => verdict === 'ok').length} ok, ${verdicts.filter((verdict) => verdict === 'failed').length} failed, ${verdicts.filter((verdict) => verdict === 'error').length} errors, ${verdicts.filter((verdict) => verdict === 'not run').length} not run`);
  return { failed: bad };
}
