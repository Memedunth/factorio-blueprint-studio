import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { asCompactBlueprint } from '../../../../packages/engine/src/assemblers/compactBlueprint.js';
import { spatialMachineEffects } from '../../../../packages/engine/src/productionEffects.js';
import type { WorkshopUnit } from '../../../../packages/engine/src/rows/workshopPlan.js';
import type { VerifyJob } from '../../../ingame-verify/src/job.js';
import { asArray, portVerdict, productLump, unsettledPorts } from '../../../ingame-verify/src/report.js';
import type { GameBlueprintResult, GameMachineGroup, GamePortResult, GameResult } from '../../../ingame-verify/src/report.js';
import { workRoot } from '../ingame.js';
import { buildRun, controlRuns, parseResults, runDir } from './campaign.js';
import type { CampaignLine, CampaignMatrix, CampaignRun, Expectation } from './campaign.js';
import { findCouplings, functionalCouplings, stripsOf } from './couplings.js';
import type { Strip } from './couplings.js';
import { analysisBlueprint } from './p1b.js';
import { MIN_SHARED, placeOf } from './places.js';
import { parseLuaModule } from './rejudge.js';

/**
 * P1 gate: whether copies in a stack are independent. Reads finished stand runs (`results.jsonl`, `matrix.json`, run
 * directories) and changes nothing in them; does not start the game. Ports are split between copies by the same
 * composition that produced the run's blueprint.
 *
 * The criterion was fixed before measuring set P1b.
 *
 * Difference measure of two equal copies (same workshop, level and supply) that delivered a₁…aₙ and b₁…bₙ over 30 s
 * windows: D(t) = Σ(aᵢ − bᵢ) / P for i ≤ t, P is the copy plan for these n windows; `drift` = max |D(t)|. Both copies
 * are taken on the same game windows counted from game start: on the common part of their measurements [from, from + n),
 * from is the later measurement start, n goes to the earlier end. For copies of one run this is its measurement; a copy
 * against a single workshop from another run is also aligned by game time, not by each one's measurement start.
 * - (a) a run has no equal copies of which one passed its port verdict and another did not;
 * - (b1) `drift` of a pair of equal copies of one run ≤ 1.25 %;
 * - (i) IDENTITY: copies with the same place key (`placeOf`: workshop, level, copy entities without poles, place in the
 *   32×32 chunk) in any clean runs of the same stand deliver the same in every 30-second window of every port from game
 *   start (on common windows). A difference above 0.01 item in any window is a FAIL;
 * - (ii) PHASE BOUND: pair `drift` ≤ `bound` and ≤ 1.25 %. `bound` is a null probe on BOTH series of the pair (X is the
 *   sum of the copy's output ports per window from game start, minus its linear trend on windows
 *   [from − 20, from + n)): max over X ∈ {a, b}, shifts s = 1…20 windows and t ≤ n of
 *   |Σ_{i<t}(X[from+i] − X[from+i−s])|, divided by the plan of X for n windows. A series and itself shifted in time are
 *   unrelated by construction, so this difference is the most the phase alone can give. Both series, because which copy
 *   of the pair counts as shifted is arbitrary; the bound depends only on the two series of the pair, not on other runs.
 *   Shifts 1…20: the stand starts measuring only when two adjacent sets of twenty windows gave equal sums
 *   (`settleWindows` = 20, `control.lua`, `settled`), and from is not earlier than the measurement start of X, so the
 *   shifted series lies in a stretch the stand already accepted as steady. A pair whose common measurement is shorter
 *   than 20 windows (the shortest stand measurement) is not compared;
 * - (ii) judges: all pairs of equal copies of one run; each copy of a stack or mix against each single run of the same
 *   workshop at the same level (they are independent by construction); and each pair of single runs of one workshop and
 *   level. A mix copy without a single run at its level with a common measurement ≥ 20 windows is unconfirmed: it keeps
 *   the exact-SHA allowance;
 * - (c) machine speeds and bonuses as in a single workshop; (d) one power network, nothing unpowered; (e) new game runs.
 *
 * Why the measure is aligned this way: (1) a single workshop settles 60–70 windows earlier than a stack, so comparing
 * from each one's measurement start compared different hours of the game, which the bound (shifts 1…20) does not cover:
 * the same series against itself with such a shift gave up to 1.56 %. (2) A bound taken from one reference depended on
 * which copy was first and when the reference started measuring (0.78…1.44 % for the same pair), so both series are on
 * the same game windows and the bound comes from both. (3) A bound from both series without removing the trend let a
 * growing coupling through: a copy whose output slowly falls widened its own bound (a synthetic series with a shortfall
 * growing to 1 % passed). A time shift creates no trend, so the bound is computed from the series without its linear
 * trend; on 909 campaign pairs this changed the bound little (the largest drift / bound ratio stayed 0.80).
 *
 * The old (b2) ("grows by no more than 0.5 % over the second half of the measurement", strictest reading) is printed
 * only for reference.
 */

export const DRIFT_LIMIT = 0.0125;
/** Old (b2), reference only: max |D(t) − D(middle)| in the second half of the measurement. */
export const OLD_GROWTH_LIMIT = 0.005;
/** Null probe shifts of (ii): 1…20 windows of 30 s. */
export const PHASE_SHIFTS = 20;
export { MIN_SHARED };
/** Windows are equal if they differ by less than this many items (fluids are fractional). */
const SAME_WINDOW = 0.01;
/** Stand tolerance the runs were judged with (`verifyInGame`). */
const TOLERANCE = 0.025;
/** A single copy and a stack copy have the same level if they are closer than the plan rounding (`loadsFor`). */
const SAME_LEVEL = 1e-5;
const EPS = 1e-9;

export interface Drift { drift: number; growth: number; end: number; sizeGrowth: number; peakGrowth: number }

/** Accumulated difference of two output series in shares of the plan (`plan` is for the whole series, its own for each). */
export function driftOf(a: readonly number[], planA: number, b: readonly number[], planB: number): Drift {
  if (a.length !== b.length || !a.length) throw new Error(`Series of ${a.length} and ${b.length} windows`);
  const sums = [0];
  a.forEach((value, index) => sums.push(sums[index]! + value / planA - b[index]! / planB));
  const half = Math.floor(a.length / 2);
  const end = sums.at(-1)!;
  const peak = (values: readonly number[]) => Math.max(...values.map(Math.abs));
  return {
    drift: peak(sums), growth: peak(sums.slice(half).map((sum) => sum - sums[half]!)), end,
    sizeGrowth: Math.abs(end) - Math.abs(sums[half]!), peakGrowth: peak(sums.slice(half)) - peak(sums.slice(0, half + 1))
  };
}

/** Output series of a copy: sum of output ports per window from game start, first measurement window and plan per window. */
export interface Series { windows: readonly number[]; warm: number; measured: number; perWindow: number }

/** Common measurement windows of two series by game time: [from, from + n). */
export function sharedSpan(a: Series, b: Series): { from: number; n: number } {
  const from = Math.max(a.warm, b.warm);
  const to = Math.min(a.warm + a.measured, b.warm + b.measured, a.windows.length, b.windows.length);
  return { from, n: Math.max(0, to - from) };
}

/**
 * Phase bound (ii) of one series: the largest accumulated difference of the series with itself shifted 1…`shifts`
 * windows back, on game windows [from, from + n), in shares of its plan for `n` windows. `from` is not earlier than the
 * measurement start of the series: the shifted windows lie at most `shifts` windows before it, in the stretch the stand
 * accepted as steady.
 */
export function phaseBound(series: Series, from: number, n: number, shifts = PHASE_SHIFTS): number {
  const { warm, perWindow } = series;
  if (warm < shifts) throw new Error(`Series warms ${warm} windows, fewer than ${shifts} shifts`);
  if (from < warm || n < 1 || from + n > series.windows.length) throw new Error(`Windows ${from}..${from + n} outside the measurement from ${warm} of ${series.windows.length}`);
  const windows = detrended(series.windows, from - shifts, from + n);
  let bound = 0;
  for (let shift = 1; shift <= shifts; shift++) {
    let total = 0;
    for (let index = 0; index < n; index++) {
      total += windows[from + index]! - windows[from + index - shift]!;
      bound = Math.max(bound, Math.abs(total));
    }
  }
  return bound / (perWindow * n);
}

/**
 * A series without its linear trend on windows [from, to) (least squares). A time shift creates no trend, while the
 * trend of one copy is a real difference that `drift` measures: the bound (ii) is computed from portions around the
 * trend, otherwise a copy whose output a coupling slowly reduces would widen its own bound. The difference of shifted
 * windows does not depend on the constant, only on the slope.
 */
export function detrended(windows: readonly number[], from: number, to: number): number[] {
  const count = to - from;
  let [sumX, sumY, sumXX, sumXY] = [0, 0, 0, 0];
  for (let index = from; index < to; index++) {
    sumX += index;
    sumY += windows[index]!;
    sumXX += index * index;
    sumXY += index * windows[index]!;
  }
  const slope = count > 1 ? (count * sumXY - sumX * sumY) / (count * sumXX - sumX * sumX) : 0;
  return windows.map((value, index) => value - slope * index);
}

export interface PhaseJudgement extends Drift {
  /** Common game windows [from, from + windows). */
  from: number;
  windows: number;
  /** Null probe bound of each of the two series; `bound` is the larger. */
  bounds: [number, number];
  bound: number;
  passed: boolean;
}

/** (ii) for a pair on the same game windows: `drift` ≤ null probe bound of both series and ≤ 1.25 %; no common measurement ≥ 20 windows — `undefined`. */
export function judgePhase(a: Series, b: Series): PhaseJudgement | undefined {
  const { from, n } = sharedSpan(a, b);
  if (n < MIN_SHARED) return undefined;
  const drift = driftOf(a.windows.slice(from, from + n), a.perWindow * n, b.windows.slice(from, from + n), b.perWindow * n);
  const bounds: [number, number] = [phaseBound(a, from, n), phaseBound(b, from, n)];
  const bound = Math.max(...bounds);
  return { ...drift, from, windows: n, bounds, bound, passed: drift.drift <= bound + EPS && drift.drift <= DRIFT_LIMIT + EPS };
}

/** Output oscillation of one copy: range of accumulated output against an even flow at its own average rate, in plan shares. */
export function rippleOf(outputs: readonly number[], plan: number): number {
  const mean = sum(outputs) / outputs.length;
  let [total, low, high] = [0, 0, 0];
  for (const value of outputs) {
    total += value - mean;
    low = Math.min(low, total);
    high = Math.max(high, total);
  }
  return (high - low) / plan;
}

/** Null probe of the old reading: one series' measurement against itself shifted 1…`shifts` windows back into warm-up (reference). */
export function shiftedDrifts(windows: readonly number[], measured: number, plan: number, shifts: number): Drift[] {
  const warm = windows.length - measured;
  return Array.from({ length: Math.min(shifts, warm) }, (_, index) =>
    driftOf(windows.slice(warm), plan, windows.slice(warm - index - 1, windows.length - index - 1), plan));
}

/** A copy with its place key and the series of all its ports from game start. */
export interface PlacedSeries { run: string; copy: number; key: string; ports: ReadonlyMap<string, readonly number[]> }

/** First window from game start in which two sets of ports differ (on common windows), or −1. */
export function firstDifference(a: PlacedSeries['ports'], b: PlacedSeries['ports']): number {
  if (a.size !== b.size) return 0;
  let first = -1;
  for (const [port, windows] of a) {
    const twin = b.get(port);
    if (!twin) return 0;
    const index = windows.findIndex((value, at) => at < twin.length && Math.abs(value - twin[at]!) >= SAME_WINDOW);
    if (index >= 0 && (first < 0 || index < first)) first = index;
  }
  return first;
}

/** Copies with the same key against the first of them: `differing` — those where any port differs in common windows. */
export function comparePlaces(copies: readonly PlacedSeries[]): { compared: number; acrossRuns: number; differing: string[] } {
  const first = new Map<string, PlacedSeries>();
  const differing: string[] = [];
  let [compared, acrossRuns] = [0, 0];
  for (const copy of copies) {
    const known = first.get(copy.key);
    if (!known) { first.set(copy.key, copy); continue; }
    compared++;
    if (known.run !== copy.run) acrossRuns++;
    if (firstDifference(copy.ports, known.ports) >= 0) differing.push(`${copy.run}#${copy.copy} and ${known.run}#${known.copy}`);
  }
  return { compared, acrossRuns, differing };
}

/** One copy over a measurement: `plan` — planned output for the whole measurement, `failures` — why its ports failed the verdict. */
export interface CopyOutput { copy: number; unit: string; level: number; plan: number; outputs: readonly number[]; failures: readonly string[] }

export interface PairDrift extends Drift { unit: string; copies: [number, number] }
export interface StackVerdict {
  /** Pairs of equal copies (same workshop and level) of which one passed the port verdict and the other did not. */
  split: string[];
  pairs: PairDrift[];
  /** Gates (a) and (b1). */
  passed: boolean;
}

/** Gates (a) and (b1) for one run. */
export function judgeCopies(copies: readonly CopyOutput[]): StackVerdict {
  const split: string[] = [];
  const pairs: PairDrift[] = [];
  copies.forEach((a, index) => {
    for (const b of copies.slice(index + 1)) {
      if (a.unit !== b.unit || Math.abs(a.level - b.level) > 1e-6) continue;
      if (!a.failures.length !== !b.failures.length) {
        split.push(`${a.unit}: copy ${a.failures.length ? a.copy : b.copy} fails (${[...a.failures, ...b.failures].join('; ')}), equal copy ${a.failures.length ? b.copy : a.copy} passes`);
      }
      pairs.push({ unit: a.unit, copies: [a.copy, b.copy], ...driftOf(a.outputs, a.plan, b.outputs, b.plan) });
    }
  });
  return { split, pairs, passed: !split.length && pairs.every(({ drift }) => drift <= DRIFT_LIMIT + EPS) };
}

// ---- Reading runs ----

export interface CopyPort { direction: 'in' | 'out'; resource: string; ratePerSecond: number; windows: number[] }
export interface Copy extends CopyOutput {
  source: WorkshopUnit;
  /** By the port's place within the copy: item, side, row from its top. */
  ports: Map<string, CopyPort>;
  /** Machines by place in the copy with computed speed, productivity and beacons. */
  machines: string[];
  /** Identity key (i). */
  place: string;
  /** Share of planned raw material (control with a starved copy), otherwise 1. */
  supply: number;
  series: Series;
}

/** Role of a run in judging: a clean one must pass, a coupled one must be detected. */
export type Role = 'clean' | 'coupled';

export interface RunCopies {
  id: string;
  role: Role;
  expect?: Expectation;
  /** The blueprint has added entities (artificial coupling or its passive twin): the seam check here is reference only. */
  edited: boolean;
  copies: Copy[];
  warm: number;
  measured: number;
  machines: GameMachineGroup[];
  networks: number;
  unpowered: number;
  /** Links between copies, except the power network. */
  couplings: string[];
  powerLinks: number;
  problems: string[];
  /** Stand verdict if the run failed it or did not settle: a clean run fails because of this (a coupled one does not). */
  standFailures?: string[];
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const short = (unit: string) => unit.replace(/-red-compact(-d1)?/, '').replace(/-pack/, '');
const percent = (value: number) => `${(100 * value).toFixed(2)}%`;

/** The copy of each blueprint port — by the composition flow that links the external port to the workshop port. */
export function copyOfPorts(blueprint: WiredBlueprint, groupOfBlock: ReadonlyMap<string, number>): (id: string) => number | undefined {
  const composition = asCompactBlueprint(blueprint)?.composition;
  if (!composition) return () => 0;
  const copies = new Map(composition.blocks.flatMap(({ id, ports }) => ports.map((port): [string, number] => [port.id, groupOfBlock.get(id)!])));
  for (const group of [...composition.beltFlows.map(({ source, target }) => [source, target]), ...composition.fluidGroups]) {
    const own = group.map(({ id }) => copies.get(id)).find((copy) => copy !== undefined);
    if (own !== undefined) for (const { id } of group) if (!copies.has(id)) copies.set(id, own);
  }
  return (id) => copies.get(id);
}

/** Copy machines: place relative to the leftmost machine and the copy top, recipe, module and beacon effects from the blueprint. */
function machinesOf(blueprint: WiredBlueprint, strip: Strip, catalog: IGameDataCatalog): string[] {
  const effects = spatialMachineEffects(blueprint, catalog);
  const own = blueprint.entities.filter(({ ty, recipeId }) => recipeId && ty >= strip.top && ty < strip.bottom);
  const left = Math.min(...own.map(({ tx }) => tx));
  return own.map((entity) => `${entity.prototypeId}|${entity.recipeId}@${entity.tx - left},${entity.ty - strip.top} ${JSON.stringify(effects(entity))}`).sort();
}

async function readRun(directory: string, run: CampaignRun, line: CampaignLine | undefined, role: Role, catalog: IGameDataCatalog): Promise<RunCopies> {
  const problems: string[] = [];
  const root = path.join(directory, 'runs', runDir(run.id));
  const job = parseLuaModule(readFileSync(path.join(root, 'scenarios', 'fbs-ingame-verify', 'job.lua'), 'utf8')) as VerifyJob;
  const game = JSON.parse(readFileSync(path.join(root, 'script-output', 'fbs-ingame-verify', 'result.json'), 'utf8')) as GameResult;
  // The same bytes in the matrix, the log, the game itself and the composition by which ports are split between copies.
  if (sha(job.exportString) !== run.sha256) problems.push('job.lua holds other bytes than the matrix');
  if (line?.sha256 !== run.sha256) problems.push('no journal line for these bytes');
  if (line && line.verdict === 'error') problems.push(`journal: ${line.error}`);
  const built = await buildRun(run, catalog);
  problems.push(...built.problems);

  const { units, levels, groupOfBlock } = built;
  // The shift marker chest stands outside the copies: copies, seams and place keys are read without it.
  const blueprint = analysisBlueprint(built, run.edit);
  const strips = stripsOf(blueprint, groupOfBlock);
  const copyOf = copyOfPorts(blueprint, groupOfBlock);
  const result = asArray<GameBlueprintResult>(game.blueprints)[0]! as GameBlueprintResult & { offset?: { x: number; y: number }; unpowered?: { count?: number } };
  if (!result.offset) problems.push('no world offset in result.json');
  else if (run.offset && (run.offset.x !== result.offset.x || run.offset.y !== result.offset.y)) {
    problems.push(`world offset ${result.offset.x},${result.offset.y} instead of the predicted ${run.offset.x},${run.offset.y}`);
  }
  if (result.unpowered?.count === undefined) problems.push('no unpowered count in result.json');
  const window = game.ticks!.window;
  const measured = game.ticks!.measure / window;
  const warm = game.ticks!.warmup / window;
  // A P1b single workshop warms up at least to the measurement start of the copy (ii) compares it with.
  if (run.warmupTicks && game.ticks!.warmup < run.warmupTicks) problems.push(`measured from tick ${game.ticks!.warmup}, before the requested warm-up ${run.warmupTicks}`);
  const seconds = game.ticks!.measure / 60;
  const played = new Map(asArray<GamePortResult>(result.ports).map((port) => [port.id, port]));
  const jobPorts = new Map(job.blueprints[0]!.ports.map((port) => [port.id, port]));
  const unsettled = unsettledPorts(job, game);
  if (played.size !== blueprint.ports!.length || jobPorts.size !== blueprint.ports!.length) problems.push(`${blueprint.ports!.length} ports built, ${jobPorts.size} in the job, ${played.size} measured`);

  const copies = strips.map(({ copy, top, bottom }): Copy => {
    const unit = units[copy]!;
    const ports = new Map<string, CopyPort>();
    const failures: string[] = [];
    for (const port of blueprint.ports!) {
      if (copyOf(port.id) !== copy) continue;
      if (port.ty < top || port.ty >= bottom) problems.push(`${port.id} lies outside copy ${copy}`);
      const known = jobPorts.get(port.id);
      const found = played.get(port.id);
      if (!known || known.ty !== port.ty || Math.abs(known.ratePerSecond - port.ratePerSecond) > 1e-6) problems.push(`${port.id} differs from job.lua`);
      const counts = asArray<Record<string, number>>(found?.windows);
      if (counts.length !== warm + measured) problems.push(`${port.id}: ${counts.length} windows`);
      const windows = counts.map((entry) => entry[port.resourceId] ?? 0);
      ports.set(`${port.resourceId}-${port.direction}-${port.side}${port.ty - top}`, { direction: port.direction, resource: port.resourceId, ratePerSecond: port.ratePerSecond, windows });
      if (port.direction !== 'out') continue;
      const lump = productLump(port.resourceId, unit.nodes.map(({ recipeId }) => recipeId), catalog);
      const verdict = portVerdict(port.ratePerSecond * seconds, sum(windows.slice(-measured)), lump, TOLERANCE);
      if (found?.error) failures.push(`${port.id}: ${found.error}`);
      if (verdict !== 'ok') failures.push(`${port.id}: ${verdict}`);
      if (counts.slice(-measured).some((entry) => Object.entries(entry).some(([item, count]) => item !== port.resourceId && count > 0))) failures.push(`${port.id}: foreign items`);
      failures.push(...unsettled.filter((text) => text.startsWith(`${port.id}:`)));
    }
    const outputs = [...ports.values()].filter(({ direction }) => direction === 'out');
    if (!outputs.length) problems.push(`copy ${copy} has no output port`);
    const all = Array.from({ length: warm + measured }, (_, index) => sum(outputs.map(({ windows }) => windows[index] ?? 0)));
    const perWindow = sum(outputs.map(({ ratePerSecond }) => ratePerSecond)) * window / 60;
    return {
      copy, unit: unit.id, level: levels[copy]!, source: unit, ports, failures, machines: machinesOf(blueprint, { copy, top, bottom }, catalog),
      place: placeOf(blueprint, { copy, top, bottom }, unit.id, levels[copy]!, result.offset ?? { x: 0, y: 0 }, catalog), supply: run.supply?.[copy] ?? 1,
      plan: perWindow * measured, outputs: all.slice(warm), series: { windows: all, warm, measured, perWindow }
    };
  });
  if (sum(copies.map(({ ports }) => ports.size)) !== blueprint.ports!.length) problems.push('some ports belong to no copy');
  const couplings = findCouplings(blueprint, strips, catalog);
  const functional = functionalCouplings(couplings);
  return {
    id: run.id, role, ...(run.expect && { expect: run.expect }), edited: !!run.edit?.add?.length || !!run.stack, copies, warm, measured,
    machines: asArray<GameMachineGroup>(result.machines), networks: result.networkCount ?? 0, unpowered: result.unpowered?.count ?? 0,
    couplings: functional.map(({ kind, text }) => `${kind}: ${text}`), powerLinks: couplings.length - functional.length, problems,
    standFailures: [
      ...(line && line.verdict !== 'ok' ? [`stand verdict ${line.verdict}`] : []),
      ...(line?.settled === false || game.settled === false ? ['stand: not settled before measuring'] : [])
    ]
  };
}

// ---- Gate (c) ----

/** A single workshop over all its runs: speed and bonus of each machine group per the game, machines per the blueprint. */
interface Single { groups: Map<string, { count: number; speed: number; bonus: number }>; totals: Map<string, number>; machines: string; problems: string[] }

const groupKey = ({ machine, recipe }: GameMachineGroup) => `${machine}|${recipe ?? ''}`;
const totalsOf = (groups: readonly GameMachineGroup[]) => groups.reduce((totals, { machine, count }) => totals.set(machine, (totals.get(machine) ?? 0) + count), new Map<string, number>());
const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9;

function singlesOf(runs: readonly RunCopies[]): Map<string, Single> {
  const singles = new Map<string, Single>();
  for (const run of runs) {
    if (run.copies.length !== 1) continue;
    const [copy] = run.copies;
    const single: Single = singles.get(copy!.unit) ?? { groups: new Map(), totals: totalsOf(run.machines), machines: copy!.machines.join('\n'), problems: [] };
    singles.set(copy!.unit, single);
    for (const group of run.machines) {
      const known = single.groups.get(groupKey(group));
      if (!known) single.groups.set(groupKey(group), { count: group.count, speed: group.craftingSpeed, bonus: group.productivityBonus });
      else if (!same(known.speed, group.craftingSpeed) || !same(known.bonus, group.productivityBonus)) single.problems.push(`${copy!.unit} alone: ${groupKey(group)} has several speeds`);
    }
  }
  return singles;
}

/**
 * Gate (c): speed and bonus of each "machine + recipe" group per the game are as in single workshops, and every copy
 * machine per the blueprint has the same effects at the same place. A furnace standing without raw material shows no
 * recipe, so the number of machines of a recipe depends on the load; the count is compared per prototype.
 */
function machineProblems(run: RunCopies, singles: ReadonlyMap<string, Single>): string[] {
  const problems: string[] = [];
  const totals = new Map<string, number>();
  const own: Single[] = [];
  for (const { unit, copy, machines } of run.copies) {
    const single = singles.get(unit);
    if (!single) { problems.push(`${unit}: no single run`); continue; }
    own.push(single);
    problems.push(...single.problems);
    if (single.machines !== machines.join('\n')) problems.push(`copy ${copy} (${unit}): machines of the blueprint differ from the single unit`);
    for (const [machine, count] of single.totals) totals.set(machine, (totals.get(machine) ?? 0) + count);
  }
  const counted = totalsOf(run.machines);
  for (const machine of new Set([...totals.keys(), ...counted.keys()])) {
    if (totals.get(machine) !== counted.get(machine)) problems.push(`${machine}: ${counted.get(machine) ?? 0} machines instead of ${totals.get(machine) ?? 0}`);
  }
  for (const group of run.machines) {
    const groups = own.flatMap((single) => single.groups.get(groupKey(group)) ?? []);
    // The game writes a group average. Different workshops of a mix may run the same recipe at different speeds: then a weighted one.
    const count = sum(groups.map((entry) => entry.count));
    const mean = (value: (entry: (typeof groups)[number]) => number) => (groups.every((entry) => same(value(entry), value(groups[0]!)))
      ? value(groups[0]!) : count === group.count ? sum(groups.map((entry) => entry.count * value(entry))) / count : NaN);
    if (!groups.length) problems.push(`${groupKey(group)}: no such group in the single units`);
    else if (!same(mean(({ speed }) => speed), group.craftingSpeed) || !same(mean(({ bonus }) => bonus), group.productivityBonus)) {
      problems.push(`${groupKey(group)}: speed ${group.craftingSpeed}, bonus ${group.productivityBonus} instead of ${mean(({ speed }) => speed)}, ${mean(({ bonus }) => bonus)}`);
    }
  }
  return problems;
}

// ---- Judging ----

export interface PhasePair extends PhaseJudgement { a: string; b: string; unit: string; level: number; sameRun: boolean }
export interface IdentityCheck { copy: string; partner: string; key: string; firstDifferentWindow: number }

export interface RunJudgement {
  id: string;
  role: Role;
  expect?: Expectation;
  copies: number;
  warmWindows: number;
  measuredWindows: number;
  split: string[];
  /** (b1): pairs of equal copies of this run. */
  pairs: PairDrift[];
  /** (ii): pairs of this run and copies against single runs. */
  phase: PhasePair[];
  /** Copies against single runs of the same level whose common measurement is shorter than 20 windows: (ii) does not judge them. */
  incomparable: string[];
  /** (i): copies of this run against the first clean copy with the same key. */
  identity: IdentityCheck[];
  /** Identity pairs written before measuring that the runs lack (the key did not match). */
  missingPartners: string[];
  networks: number;
  unpowered: number;
  machineProblems: string[];
  couplings: string[];
  powerLinks: number;
  problems: string[];
  /** Why a clean run failed or how the coupling was detected. */
  failed: string[];
  /** Clean passed / coupling detected. */
  ok: boolean;
}

export interface GateLine { item: string; passed: boolean; number: string }
export interface IndependenceReport {
  sources: string[];
  resultsSha256: Record<string, string>;
  definition: string;
  runs: RunJudgement[];
  gate: GateLine[];
  /** Old (b2) and the null probe of the old reading: reference, does not change the verdict. */
  readings: string[];
  /** Mix copies without a single run at the same level: keep the exact-SHA allowance. */
  unconfirmed: string[];
  passed: boolean;
}

const name = (run: RunCopies, copy: Copy) => `${run.id}#${copy.copy}`;
const sameLevel = (a: Copy, b: Copy) => a.unit === b.unit && Math.abs(a.level - b.level) <= SAME_LEVEL * a.level && same(a.supply, b.supply);
const portsOf = (copy: Copy) => new Map([...copy.ports].map(([port, { windows }]) => [port, windows]));

/** Judging a set of runs: clean ones are the pool of identity (i) and single references (ii); coupled ones are judged against it. */
export function evaluate(runs: readonly RunCopies[]): Omit<IndependenceReport, 'sources' | 'resultsSha256'> {
  const clean = runs.filter(({ role }) => role === 'clean');
  const singles = singlesOf(clean);
  const alone = clean.filter(({ copies }) => copies.length === 1);
  // Identity (i): the first clean copy of each key.
  const firstOf = new Map<string, { run: RunCopies; copy: Copy }>();
  for (const run of clean) for (const copy of run.copies) if (copy.supply === 1 && !firstOf.has(copy.place)) firstOf.set(copy.place, { run, copy });
  const unconfirmed = new Set<string>();

  const judged = runs.map((run): RunJudgement => {
    const { split, pairs } = judgeCopies(run.copies);
    const phase: PhasePair[] = [];
    const incomparable: string[] = [];
    // Pairs of one run: the run's measurement, bound from both copies.
    run.copies.forEach((a, index) => {
      for (const b of run.copies.slice(index + 1)) {
        if (a.unit !== b.unit || Math.abs(a.level - b.level) > 1e-6) continue;
        const verdict = judgePhase(a.series, b.series);
        if (verdict) phase.push({ a: name(run, a), b: name(run, b), unit: a.unit, level: a.level, sameRun: true, ...verdict });
        else incomparable.push(`${name(run, a)} vs ${name(run, b)}`);
      }
    });
    // A copy against each single run of the same level on the same game windows; pairs of singles once.
    const mix = new Set(run.copies.map(({ unit }) => unit)).size > 1;
    for (const copy of run.copies) {
      const matches = alone.filter((other) => other !== run && sameLevel(other.copies[0]!, copy) && (run.copies.length > 1 || run.role !== 'clean' || clean.indexOf(other) < clean.indexOf(run)));
      let compared = false;
      for (const other of matches) {
        const verdict = judgePhase(copy.series, other.copies[0]!.series);
        if (!verdict) { incomparable.push(`${name(run, copy)} vs ${other.id}#0`); continue; }
        compared = true;
        phase.push({ a: name(run, copy), b: `${other.id}#0`, unit: copy.unit, level: copy.level, sameRun: false, ...verdict });
      }
      if (mix && !compared) unconfirmed.add(`${short(copy.unit)} at ${copy.level.toFixed(4)} in ${run.id}`);
    }
    // Identity: each copy against the first clean copy with the same key (other than itself).
    const identity: IdentityCheck[] = [];
    for (const copy of run.copies) {
      const first = firstOf.get(copy.place);
      if (!first || (first.run === run && first.copy === copy) || copy.supply !== 1 && run.role === 'clean') continue;
      identity.push({ copy: name(run, copy), partner: name(first.run, first.copy), key: copy.place, firstDifferentWindow: firstDifference(portsOf(copy), portsOf(first.copy)) });
    }
    const missingPartners = (run.expect?.partners ?? []).filter((entry) => {
      const [copy, partner] = entry.split('=') as [string, string];
      const [partnerRun, partnerCopy] = partner.split('#') as [string, string];
      const own = run.copies.find((item) => String(item.copy) === copy);
      const other = runs.find(({ id }) => id === partnerRun)?.copies.find((item) => String(item.copy) === partnerCopy);
      return !own || !other || own.place !== other.place;
    });
    const machines = machineProblems(run, singles);
    const failed: string[] = [];
    if (split.length) failed.push('a');
    if (pairs.some(({ drift }) => drift > DRIFT_LIMIT + EPS)) failed.push('b1');
    if (identity.some(({ firstDifferentWindow }) => firstDifferentWindow >= 0)) failed.push('i');
    if (phase.some(({ passed }) => !passed)) failed.push('ii');
    if (run.role === 'clean') {
      if (machines.length) failed.push('c');
      if (run.networks !== 1 || run.unpowered) failed.push('d');
      if (!run.edited && run.couplings.length) failed.push('static');
      if (missingPartners.length) failed.push('partners');
      if (run.problems.length) failed.push('raw');
      if (run.standFailures?.length) failed.push('stand');
      // A new run (with an expectation) without any comparison confirms nothing.
      if (run.expect && !phase.length && !identity.length) failed.push('uncompared');
    }
    const caught = failed.filter((item) => ['a', 'b1', 'i', 'ii'].includes(item));
    return {
      id: run.id, role: run.role, ...(run.expect && { expect: run.expect }), copies: run.copies.length, warmWindows: run.warm, measuredWindows: run.measured, split, pairs, phase, incomparable, identity, missingPartners,
      networks: run.networks, unpowered: run.unpowered, machineProblems: machines, couplings: run.couplings, powerLinks: run.powerLinks, problems: run.problems,
      failed: run.role === 'clean' ? failed : caught, ok: run.role === 'clean' ? !failed.length : caught.length > 0 && !run.problems.length
    };
  });

  const cleanRuns = judged.filter(({ role }) => role === 'clean');
  const coupledRuns = judged.filter(({ role }) => role === 'coupled');
  const pairs = cleanRuns.flatMap(({ id, pairs: own }) => own.map((pair) => ({ id, ...pair })));
  const phase = cleanRuns.flatMap(({ phase: own }) => own);
  const identity = cleanRuns.flatMap(({ identity: own }) => own);
  const worst = <T>(items: readonly T[], value: (item: T) => number): T | undefined => items.reduce<T | undefined>((best, item) => (best && value(best) >= value(item) ? best : item), undefined);
  const top = worst(pairs, ({ drift }) => drift);
  const tightest = worst(phase, ({ drift, bound }) => drift - Math.min(bound, DRIFT_LIMIT));
  const count = (test: (run: RunJudgement) => boolean) => cleanRuns.filter(test).length;
  const gate: GateLine[] = [
    { item: 'raw data: bytes of the matrix, journal, job.lua and assembly agree; every port belongs to one copy; world offset as predicted', passed: !judged.some(({ problems }) => problems.length), number: `${judged.filter(({ problems }) => problems.length).length} of ${judged.length} runs with problems` },
    { item: 'a: an equal copy fails while another passes', passed: !count(({ split }) => split.length > 0), number: `${count(({ split }) => split.length > 0)} of ${count(({ pairs: own }) => own.length > 0)} clean runs with equal copies (${pairs.length} pairs)` },
    { item: `b1: accumulated difference of equal copies of one run <= ${percent(DRIFT_LIMIT)}`, passed: pairs.every(({ drift }) => drift <= DRIFT_LIMIT + EPS), number: `worst ${percent(top?.drift ?? 0)} (${top ? `${top.id}, copies ${top.copies.join(' and ')}` : 'no pairs'}); ${pairs.filter(({ drift }) => drift > DRIFT_LIMIT + EPS).length} of ${pairs.length} pairs over` },
    { item: 'i: copies with the same unit, load, entities and place in the 32-tile chunk are identical in every 30 s window of every port', passed: identity.every(({ firstDifferentWindow }) => firstDifferentWindow < 0), number: `${identity.filter(({ firstDifferentWindow }) => firstDifferentWindow >= 0).length} of ${identity.length} copies differ from the first copy with their key` },
    { item: `ii: on the same game windows, drift <= null-test bound (each of the two series against itself shifted by 1..${PHASE_SHIFTS} windows) and <= ${percent(DRIFT_LIMIT)}`, passed: phase.every(({ passed }) => passed), number: `${phase.filter(({ passed }) => !passed).length} of ${phase.length} pairs over (${phase.filter(({ sameRun }) => sameRun).length} within runs, ${phase.filter(({ sameRun }) => !sameRun).length} against a unit alone); tightest ${tightest ? `${percent(tightest.drift)} at bound ${percent(tightest.bound)} (${tightest.a} vs ${tightest.b})` : '-'}` },
    { item: 'c: machine speeds and productivity bonuses as in the single unit', passed: !count(({ machineProblems: own }) => own.length > 0), number: `${count(({ machineProblems: own }) => own.length > 0)} of ${cleanRuns.length} clean runs differ` },
    { item: 'd: one electric network, nothing unpowered', passed: !count(({ networks, unpowered }) => networks !== 1 || unpowered > 0), number: `${count(({ networks, unpowered }) => networks === 1 && !unpowered)} of ${cleanRuns.length} clean runs` },
    { item: 'static: nothing but electricity crosses a border between copies (blueprints without added entities)', passed: !count(({ failed }) => failed.includes('static')), number: `${count(({ failed }) => failed.includes('static'))} of ${count(({ copies }) => copies > 1)} clean runs with several copies` },
    { item: 'partners: the identity partners recorded before the runs exist with the same key', passed: !count(({ missingPartners }) => missingPartners.length > 0), number: `${count(({ missingPartners }) => missingPartners.length > 0)} clean runs miss a partner` },
    ...(coupledRuns.length ? [{ item: 'coupled runs detected by a, b1, i or ii', passed: coupledRuns.every(({ ok }) => ok), number: `${coupledRuns.filter(({ ok }) => ok).length} of ${coupledRuns.length}` }] : [])
  ];
  // Reference: old (b2) and its null probe.
  const oldOver = pairs.filter(({ growth }) => growth > OLD_GROWTH_LIMIT + EPS);
  const self = clean.filter(({ copies }) => copies.length === 1).flatMap(({ copies: [copy] }) => {
    const { windows, measured } = copy!.series;
    return shiftedDrifts(windows.slice(20), measured, copy!.plan, 20);
  });
  const readings = [
    `old b2 (strict, max |D(t) - D(half)| in the second half <= ${percent(OLD_GROWTH_LIMIT)}): ${oldOver.length} of ${pairs.length} pairs over, worst ${percent(Math.max(0, ...pairs.map(({ growth }) => growth)))}`,
    `old b2 null test, one unit alone against itself shifted by 1..20 windows (${self.length} comparisons): ${self.filter(({ growth }) => growth > OLD_GROWTH_LIMIT + EPS).length} over ${percent(OLD_GROWTH_LIMIT)}`,
    `${pairs.filter(({ drift }) => drift === 0).length} of ${pairs.length} pairs of equal copies are identical in every measured window`,
    `ii bounds: ${percent(Math.min(...phase.map(({ bound }) => bound)))}..${percent(Math.max(0, ...phase.map(({ bound }) => bound)))}; drifts ${percent(Math.max(0, ...phase.map(({ drift }) => drift)))} at most`,
    `ii: ${cleanRuns.reduce((total, { incomparable }) => total + incomparable.length, 0)} pairs of a copy and a unit alone at the same load share fewer than ${MIN_SHARED} measured windows and are not compared`,
    `i: ${identity.length} same-key comparisons over ${new Set(identity.map(({ key }) => key)).size} keys (${identity.filter(({ copy, partner }) => copy.split('#')[0] !== partner.split('#')[0]).length} across runs)`
  ];
  return {
    definition: `D(t) = sum over 30 s windows up to t of (a - b) / plan of one copy over the same windows; b1: max |D| <= ${percent(DRIFT_LIMIT)}; i: same key => same windows; ii: on the measured game windows both share (>= ${MIN_SHARED}), max |D| <= max over both series and s = 1..${PHASE_SHIFTS} of max |D| of the series against itself shifted by s, and <= ${percent(DRIFT_LIMIT)}`,
    runs: judged, gate, readings, unconfirmed: [...unconfirmed],
    passed: gate.every(({ passed }) => passed) && cleanRuns.every(({ ok }) => ok)
  };
}

export function formatIndependence({ gate, readings, runs, unconfirmed, definition }: IndependenceReport, detail = false): string {
  const label = (run: RunJudgement) => (run.role === 'clean' ? (run.ok ? 'pass  ' : 'FAILED') : run.ok ? 'caught' : 'MISSED');
  const lines = runs.filter((run) => detail || !run.ok).map((run) => {
    const worstPhase = run.phase.reduce<PhasePair | undefined>((best, pair) => (best && best.drift - best.bound >= pair.drift - pair.bound ? best : pair), undefined);
    const differ = run.identity.filter(({ firstDifferentWindow }) => firstDifferentWindow >= 0);
    return `${label(run)} ${run.role === 'coupled' ? 'coupled' : 'clean  '} ${run.id}: ${run.failed.join(', ') || '-'}; `
      + `b1 ${percent(Math.max(0, ...run.pairs.map(({ drift }) => drift)))}; ii ${worstPhase ? `${percent(worstPhase.drift)}/${percent(worstPhase.bound)}` : '-'} (${run.phase.length}); `
      + `i ${run.identity.length - differ.length}/${run.identity.length} same${differ.length ? ` (first different window ${Math.min(...differ.map(({ firstDifferentWindow }) => firstDifferentWindow))})` : ''}`
      + `${run.split.length ? `; ${run.split[0]}` : ''}${[...run.problems, ...run.machineProblems, ...run.missingPartners.map((entry) => `missing partner ${entry}`)].slice(0, 3).map((text) => `; ! ${text}`).join('')}`;
  });
  const coupled = runs.filter(({ role }) => role === 'coupled');
  return [
    definition, '', ...lines, '',
    ...gate.map(({ item, passed, number }) => `${passed ? 'OK    ' : 'FAILED'} ${item}: ${number}`),
    '', ...readings.map((text) => `info   ${text}`),
    ...(coupled.length ? ['', ...coupled.map((run) => `coupling ${run.ok ? 'detected' : run.problems.includes('not measured') ? 'NOT MEASURED' : 'MISSED'}: ${run.id} (${run.failed.join(', ') || 'nothing'})`)] : []),
    ...(unconfirmed.length ? ['', `unconfirmed, no unit alone at the load with >= ${MIN_SHARED} shared measured windows (admitted by exact SHA only): ${unconfirmed.join('; ')}`] : [])
  ].join('\n');
}

/** The control passed when in each run exactly the last copy failed and the rest matched the workshop that ran alone. */
export function controlHolds(runs: ReadonlyArray<{ id: string; split: readonly string[] }>, comparisons: ReadonlyArray<{ run: string; copy: number; copies: number; failed: boolean; identical: number }>): boolean {
  return runs.length > 0 && runs.every(({ id, split }) => {
    const own = comparisons.filter(({ run }) => run === id);
    return split.length > 0 && own.length > 0 && own.length === own[0]!.copies
      && own.every(({ copy, copies, failed, identical }) => (copy === copies - 1 ? failed : !failed && identical === 1));
  });
}

/** Share of 30-second windows of all ports from game start that matched the single run (common windows). */
function identicalShare(copy: Copy, other: Copy): number {
  let [equal, total] = [0, 0];
  for (const [port, { windows }] of copy.ports) {
    const twin = other.ports.get(port)?.windows ?? [];
    for (let index = 0; index < Math.min(windows.length, twin.length); index++) {
      total++;
      if (Math.abs(windows[index]! - twin[index]!) < SAME_WINDOW) equal++;
    }
  }
  return total ? equal / total : 0;
}

async function readSet(directory: string, matrixRuns: readonly CampaignRun[], role: (run: CampaignRun) => Role, catalog: IGameDataCatalog): Promise<RunCopies[]> {
  const journal = path.join(directory, 'results.jsonl');
  const lines = new Map(parseResults(existsSync(journal) ? readFileSync(journal, 'utf8') : '').map((line) => [line.id, line]));
  const runs: RunCopies[] = [];
  for (const run of matrixRuns) {
    // A run without a game result is not a measurement: a clean one does not pass because of it, a coupled one does not count as detected.
    if (!existsSync(path.join(directory, 'runs', runDir(run.id), 'script-output', 'fbs-ingame-verify', 'result.json'))) {
      runs.push({ id: run.id, role: role(run), ...(run.expect && { expect: run.expect }), edited: !!run.edit?.add?.length || !!run.stack, copies: [], warm: 0, measured: 0, machines: [], networks: 0, unpowered: 0, couplings: [], powerLinks: 0, problems: ['not measured'], standFailures: [] });
      continue;
    }
    runs.push(await readRun(directory, run, lines.get(run.id), role(run), catalog));
  }
  return runs;
}

const matrixOf = (directory: string) => (JSON.parse(readFileSync(path.join(directory, 'matrix.json'), 'utf8')) as CampaignMatrix);
const journalSha = (directory: string) => (existsSync(path.join(directory, 'results.jsonl')) ? sha(readFileSync(path.join(directory, 'results.jsonl'), 'utf8')) : 'none');

/**
 * `copies`: the P1 gate on the stand campaign. `set` (`p1b`) — set P1b with the campaign and five starved copy
 * controls: clean runs must pass, coupled ones must be detected. `control` — only the starved copy controls.
 */
export async function runIndependence(catalog: IGameDataCatalog, options: { dir?: string; control: boolean; set?: string; detail?: boolean }): Promise<{ ok: boolean; text: string; report: IndependenceReport; file: string }> {
  const locate = (name: string) => (existsSync(name) ? path.resolve(name) : path.join(workRoot, name));
  const main = locate(options.set ? 'campaign' : options.dir ?? 'campaign');
  const controls = locate('campaign-control');
  const sources = [main];
  const step5 = await readSet(main, matrixOf(main).runs, () => 'clean', catalog);
  let runs = step5;
  if (options.set || options.control) {
    sources.push(controls);
    runs = [...runs, ...await readSet(controls, await controlRuns(catalog), () => 'coupled', catalog)];
  }
  if (options.set) {
    const directory = locate(options.dir ?? options.set);
    sources.push(directory);
    runs = [...runs, ...await readSet(directory, matrixOf(directory).runs, (run) => run.expect?.kind ?? 'clean', catalog)];
  }
  const report: IndependenceReport = { sources, resultsSha256: Object.fromEntries(sources.map((source) => [path.basename(source), journalSha(source)])), ...evaluate(runs) };
  const file = path.join(workRoot, 'independence', `${options.set ?? (options.control ? 'campaign-control' : path.basename(main))}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
  if (options.control) {
    const own = report.runs.filter(({ role }) => role === 'coupled');
    const alone = step5.filter(({ copies }) => copies.length === 1);
    const comparisons = runs.filter(({ role }) => role === 'coupled').flatMap((run) => run.copies.map((copy) => {
      const other = alone.find((single) => single.copies[0]!.unit === copy.unit && Math.abs(single.copies[0]!.level - copy.level) <= SAME_LEVEL * copy.level);
      return { run: run.id, copy: copy.copy, copies: run.copies.length, failed: copy.failures.length > 0, identical: other ? identicalShare(copy, other.copies[0]!) : 0 };
    }));
    const held = controlHolds(own, comparisons);
    return { ok: held, report, file, text: `${formatIndependence({ ...report, runs: own }, true)}\n\n${own.filter(({ split }) => split.length).length} of ${own.length} starved copies caught; the other copies ${held ? 'match' : 'DO NOT all match'} the unit alone in every shared window\n${file}` };
  }
  const p1b = report.runs.filter(({ expect }) => expect);
  const verdict = options.set
    ? `${options.set}: ${p1b.filter(({ role, ok }) => role === 'clean' && ok).length} of ${p1b.filter(({ role }) => role === 'clean').length} clean runs pass, ${report.runs.filter(({ role, ok }) => role === 'coupled' && ok).length} of ${report.runs.filter(({ role }) => role === 'coupled').length} couplings detected; step 5: ${report.runs.filter(({ role, ok, expect }) => role === 'clean' && !expect && ok).length} of ${step5.length} pass`
    : `P1 on ${path.basename(main)}`;
  return { ok: report.passed, report, file, text: `${formatIndependence(report, options.detail)}\n\n${verdict}: ${report.passed ? 'passed' : 'FAILED'}\n${file}` };
}
