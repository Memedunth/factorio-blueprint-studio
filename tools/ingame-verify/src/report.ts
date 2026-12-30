import type { IGameDataCatalog } from '@fbs/ir';
import type { JobBlueprint, JobPort, JobTarget, VerifyJob } from './job.js';

// ---- Raw game result (script-output/fbs-ingame-verify/result.json) ----

export interface GamePortResult {
  id: string;
  error?: string;
  windows: unknown;
}

export interface GameTargetResult {
  resource: string;
  kind: JobTarget['kind'];
  windows: unknown;
}

export interface GameMachineGroup {
  machine: string;
  recipe?: string;
  count: number;
  crafts: number;
  capacityCrafts: number;
  craftingSpeed: number;
  productivityBonus: number;
  status: unknown;
  laggards?: unknown;
}

/** Machine with the lowest load in its group: blueprint tile, share of the ceiling, status at the end. */
export interface MachineLaggard {
  tx: number;
  ty: number;
  utilization: number;
  status: string;
}

export interface GameBlueprintResult {
  id: string;
  importedEntityCount?: number;
  expectedEntityCount?: number;
  ghostCount?: number;
  revivedCount?: number;
  failedCount?: number;
  failed?: unknown;
  moduleSlotsMissing?: number;
  networkCount?: number;
  errors?: unknown;
  ports?: unknown;
  targets?: unknown;
  machines?: unknown;
  /** Blocking mode: machine groups over the pre-blocking measurement and over the last window with outputs closed. */
  machinesBefore?: unknown;
  machinesBlocked?: unknown;
  unpowered?: { count: number; sample?: unknown };
  /** Blueprint drills by status at the end of measurement. */
  drills?: { count: number; status?: unknown };
  /**
   * Power station over the measurement: gross generator output (sum of `energy_generated_last_tick`),
   * stand load consumption, and fields of solar (`dayNight`) and nuclear (`nuclear`) stations.
   */
  power?: {
    generatorCount: number;
    generatedMJ: number;
    sinkMJ: number;
    solarPanelCount?: number;
    accumulatorCount?: number;
    solarMJ?: number;
    brownoutTicks?: number;
    minTickSatisfaction?: number;
    startAccMJ?: number;
    minAccMJ?: number;
    endAccMJ?: number;
    nuclear?: {
      reactorCount: number;
      heatExchangerCount: number;
      heatPipeCount?: number;
      neighbourBonus?: number;
      reactorMinTemp?: number;
      reactorMaxTemp?: number;
      reactorStatus?: unknown;
      hxMinTemp?: number;
      hxMaxTemp?: number;
      hxStatus?: unknown;
    };
  };
  /**
   * Robot factory: how many robots the stand put into roboports, how many separate logistic networks the blueprint's
   * roboports have at the end of measurement, and the fewest free robots of the network at a window boundary.
   */
  robots?: { inserted: number; roboports: number; networks: number; minAvailable?: number; total?: number };
  /** Produced and consumed by machines over the measurement, by the game's own statistics. */
  flows?: Partial<Record<'item' | 'fluid', unknown>>;
}

export interface GamePrototypes {
  recipes?: Record<string, {
    energy: number;
    ingredients?: unknown;
    products?: unknown;
  }>;
  machines?: Record<string, { craftingSpeed?: number }>;
}

export interface GameResult {
  fatal?: string;
  message?: string;
  gameVersion?: string;
  mods?: Record<string, string>;
  importResult?: number;
  loader?: { name: string; itemsPerSecond: number };
  /** `warmup` - actual warm-up: the scenario decides itself when flows are steady. */
  ticks?: { warmup: number; measure: number; sample: number; window: number };
  settled?: boolean;
  unsettledReason?: string;
  /** Blocking mode: ticks at which outputs were closed, opened and the second measurement started. */
  blocking?: { blocked: number; reopened: number; measure: number };
  blueprints?: unknown;
  prototypes?: GamePrototypes;
}

/** `helpers.table_to_json` writes an empty Lua table as `{}`, so arrays must be restored. */
export function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === 'object') return Object.values(value) as T[];
  return [];
}

function asCounts(value: unknown): Record<string, number> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, number> : {};
}

// ---- Comparison with the plan ----

export type FlowStatus = 'ok' | 'short' | 'over';

export interface PortRow {
  port: JobPort;
  actual: number;
  /** Relative deviation of actual from plan. */
  deviation: number;
  status: FlowStatus;
  /** Flows of other resources that went through the port during measurement, units/s. */
  foreign: Record<string, number>;
  /** Averages of the first and second half of the measurement: a difference means the state is not steady. */
  firstHalf: number;
  secondHalf: number;
  stable: boolean;
  error?: string;
}

export interface ResourceRow {
  direction: JobPort['direction'];
  kind: JobPort['kind'];
  resource: string;
  ports: number;
  planned: number;
  actual: number;
  deviation: number;
  status: FlowStatus;
  stable: boolean;
  /**
   * The same flow by the game's production statistics, units/s: net machine output for an output,
   * net consumption for an input. Independent of the stand's counters on ports.
   */
  statistics?: number;
}

export interface MachineRow {
  machine: string;
  recipe: string;
  count: number;
  /**
   * Recipe cycles per second without productivity bonus cycles: the engine plan,
   * the machine ceiling in the game by their actual speed and what was actually done.
   */
  plannedCrafts?: number;
  capacityCrafts: number;
  actualCrafts: number;
  craftingSpeed: number;
  productivityBonus: number;
  status: Record<string, number>;
  /** Least loaded machines of the group: start the search for the starved link with them. */
  laggards: MachineLaggard[];
}

/** Return of one output to plan after blocking. */
export interface RecoveryRow {
  resource: string;
  planned: number;
  /** Output over the measurement before blocking. */
  before: number;
  /** Lowest output of a measurement-long segment after reopening outputs. */
  lowest: number;
  /** After how many seconds since reopening output no longer fell below plan with tolerance; `undefined` — did not return. */
  recoveredAfter?: number;
  /** How many times output after reopening was already at plan and fell below tolerance again. */
  dips: number;
}

export interface RecoveryReport {
  blockedSeconds: number;
  allowedSeconds: number;
  rows: RecoveryRow[];
  /** Share of machines still working at the end of blocking. */
  workingWhileBlocked: number;
  /** Recipes whose machines do fewer cycles after recovery than before blocking. */
  stuck: string[];
}

export interface BlueprintReport {
  id: string;
  label: string;
  /** The blueprint did not build as the engine describes it. Any record here fails the check. */
  buildProblems: string[];
  ports: PortRow[];
  totals: ResourceRow[];
  machines: MachineRow[];
  /** Output shortfall, foreign resources on outputs. */
  failures: string[];
  warnings: string[];
  notes?: string[];
  recovery?: RecoveryReport;
  passed: boolean;
}

export interface ScenarioReport {
  scenarioId: string;
  label: string;
  tolerance: number;
  gameVersion?: string;
  measureSeconds: number;
  warmupSeconds: number;
  /** `false` if the scenario reached the warm-up limit and flows never settled. */
  settled: boolean;
  unsettledReason?: string;
  /** `perPort` mode: the factory or an output port has no confirmed steady state before measurement. Any record fails the check. */
  settleFailures?: string[];
  blueprints: BlueprintReport[];
  catalogDrift: string[];
  /** Linked factory: sums of free ports of all blueprints. It is what gives the verdict. */
  factory?: ResourceRow[];
  factoryFailures?: string[];
  /** Modules of a linked factory doing less than their plan: the sum could be covered by neighbouring copies' spare. */
  factoryWarnings?: string[];
  fatal?: string;
  passed: boolean;
}

const EPSILON = 1e-9;
/** Inputs swing more than outputs (fuel, batched ingredients), so they get the ~ mark later. */
const INPUT_STABILITY_FACTOR = 4;

function isStable(direction: JobPort['direction'], firstHalf: number, secondHalf: number, scale: number, tolerance: number): boolean {
  const allowed = tolerance * (direction === 'in' ? INPUT_STABILITY_FACTOR : 1);
  return Math.abs(secondHalf - firstHalf) <= Math.max(scale, EPSILON) * allowed;
}

/** Largest share of generation taken by the station's own inserters (fast inserters on wood — ~3.5 %). */
const POWER_OWN_USE_SHARE = 0.1;
/** Allowed daily drift of total accumulator charge due to floating point error, MJ. */
const SOLAR_ACC_DRIFT_MJ = 0.01;

function classify(planned: number, actual: number, tolerance: number): FlowStatus {
  if (actual < planned * (1 - tolerance) - EPSILON) return 'short';
  if (actual > planned * (1 + tolerance) + EPSILON) return 'over';
  return 'ok';
}

/**
 * Per-port verdict (`VerifyModes.perPort`). A product leaves a machine in recipe batches, so a shortfall under one batch
 * is still counting, not starvation. Larger port swings are damped by measurement length (`PORT_MIN_ITEMS`), not by a
 * lenient verdict. When a batch is over this share of the plan, the starvation rule is blind and the port fails (`slow`).
 */
export const PORT_LUMP_LIMIT = 0.1;

export type PortVerdict = 'ok' | 'short' | 'slow';

/** All in resource units over the measurement; `lump` — batch of one recipe cycle (fluid — 0). */
export function portVerdict(planned: number, actual: number, lump: number, tolerance: number): PortVerdict {
  if (lump > planned * PORT_LUMP_LIMIT + EPSILON) return 'slow';
  return planned - actual > Math.max(planned * tolerance, lump) + 1e-6 ? 'short' : 'ok';
}

/** Largest item batch of one cycle of the blueprint's recipes. Without a recipe it is unknown, and the port is not judged (`slow`). */
export function productLump(resource: string, recipeIds: readonly string[], catalog: IGameDataCatalog): number {
  const amounts = recipeIds.flatMap((id) => catalog.getRecipe(id).results).filter(({ itemId }) => itemId === resource)
    .map(({ amount, isFluid }) => (isFluid ? 0 : amount));
  return amounts.length ? Math.max(...amounts) : Infinity;
}

/** The same threshold as `SETTLE_FLOOR` in `control.lua`. */
export const SETTLE_FLOOR = 3;

/** Output ports whose own flow had not settled before measurement: the `unsettled_output` rule of `control.lua`. */
export function unsettledPorts(job: VerifyJob, game: GameResult): string[] {
  const results = new Map(asArray<GameBlueprintResult>(game.blueprints).map((blueprint) => [blueprint.id, blueprint]));
  const start = (game.ticks?.warmup ?? job.warmupTicks) / job.windowTicks;
  const k = job.settleWindows;
  return job.blueprints.flatMap(({ id, ports }) => {
    const windows = new Map(asArray<GamePortResult>(results.get(id)?.ports).map((port) => [port.id, asArray<unknown>(port.windows).map(asCounts)]));
    return ports.filter(({ direction, linked, ratePerSecond }) => direction === 'out' && !linked && ratePerSecond > 0).flatMap((port) => {
      const counts = (windows.get(port.id) ?? []).slice(0, start);
      if (counts.length < 2 * k) return [`${port.id}: too few windows before measurement`];
      const recent = sumWindows(counts.slice(-k), port.resource);
      const earlier = sumWindows(counts.slice(-2 * k, -k), port.resource);
      if (recent === 0) return [`${port.id}: no output`];
      // Jobs written without this field are judged by the rule that was in force then.
      const allowed = Math.max((job.portSettleTolerance ?? job.settleTolerance) * Math.max(port.ratePerSecond * k * job.windowTicks / 60, recent, earlier), SETTLE_FLOOR);
      return Math.abs(recent - earlier) > allowed ? [`${port.id}: ${earlier.toFixed(0)} → ${recent.toFixed(0)} over adjacent segments`] : [];
    });
  });
}

function deviationOf(planned: number, actual: number): number {
  return planned > EPSILON ? (actual - planned) / planned : actual > EPSILON ? Infinity : 0;
}

function sumWindows(windows: Array<Record<string, number>>, resource: string): number {
  return windows.reduce((sum, counts) => sum + (counts[resource] ?? 0), 0);
}

function comparePort(port: JobPort, game: GamePortResult | undefined, job: VerifyJob, tolerance: number): PortRow {
  // The measurement is the last windows: the warm-up before them has variable length.
  const measured = asArray<unknown>(game?.windows).map(asCounts).slice(-job.measureTicks / job.windowTicks);
  const error = game ? game.error : 'PORT_NOT_MEASURED';
  const seconds = job.measureTicks / 60;
  const actual = sumWindows(measured, port.resource) / seconds;
  const half = Math.floor(measured.length / 2);
  const halfSeconds = half * job.windowTicks / 60;
  const firstHalf = half ? sumWindows(measured.slice(0, half), port.resource) / halfSeconds : actual;
  const secondHalf = half ? sumWindows(measured.slice(-half), port.resource) / halfSeconds : actual;
  const foreign: Record<string, number> = {};
  for (const counts of measured) {
    for (const [name, amount] of Object.entries(counts)) {
      if (name !== port.resource) foreign[name] = (foreign[name] ?? 0) + amount / seconds;
    }
  }
  return {
    port, actual, foreign, firstHalf, secondHalf,
    deviation: deviationOf(port.ratePerSecond, actual),
    status: classify(port.ratePerSecond, actual, tolerance),
    stable: isStable(port.direction, firstHalf, secondHalf, Math.max(port.ratePerSecond, actual), tolerance),
    ...(error && { error })
  };
}

function compareTarget(target: JobTarget, game: GameTargetResult | undefined, job: VerifyJob, tolerance: number): ResourceRow {
  const measured = asArray<unknown>(game?.windows)
    .map((value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0))
    .slice(-job.measureTicks / job.windowTicks);
  const seconds = job.measureTicks / 60;
  const total = measured.reduce((sum, count) => sum + count, 0);
  const actual = total / seconds;
  const half = Math.floor(measured.length / 2);
  const halfSeconds = half * job.windowTicks / 60;
  const firstHalf = half ? measured.slice(0, half).reduce((sum, count) => sum + count, 0) / halfSeconds : actual;
  const secondHalf = half ? measured.slice(-half).reduce((sum, count) => sum + count, 0) / halfSeconds : actual;
  return {
    direction: 'out', kind: 'item', resource: target.resource, ports: 0,
    planned: target.ratePerSecond, actual,
    deviation: deviationOf(target.ratePerSecond, actual),
    status: classify(target.ratePerSecond, actual, tolerance),
    stable: isStable('out', firstHalf, secondHalf, Math.max(target.ratePerSecond, actual), tolerance)
  };
}

function netStatistics(flows: GameBlueprintResult['flows'], row: ResourceRow, seconds: number): number | undefined {
  const entry = asCounts(flows?.[row.kind])[row.resource] as unknown as { produced?: number; consumed?: number } | undefined;
  // No record — machines neither produced nor consumed this resource, nothing to compare with.
  if (!entry) return undefined;
  const net = ((entry.produced ?? 0) - (entry.consumed ?? 0)) / seconds;
  return row.direction === 'out' ? net : -net;
}

function totalsOf(ports: readonly PortRow[], tolerance: number): ResourceRow[] {
  const rows = new Map<string, ResourceRow & { firstHalf: number; secondHalf: number }>();
  for (const { port, actual, firstHalf, secondHalf } of ports) {
    const key = `${port.direction}|${port.resource}`;
    const row = rows.get(key) ?? {
      direction: port.direction, kind: port.kind, resource: port.resource,
      ports: 0, planned: 0, actual: 0, deviation: 0, status: 'ok' as FlowStatus, stable: true, firstHalf: 0, secondHalf: 0
    };
    row.ports++;
    row.planned += port.ratePerSecond;
    row.actual += actual;
    row.firstHalf += firstHalf;
    row.secondHalf += secondHalf;
    rows.set(key, row);
  }
  return [...rows.values()].map(({ firstHalf, secondHalf, ...row }) => ({
    ...row,
    deviation: deviationOf(row.planned, row.actual),
    status: classify(row.planned, row.actual, tolerance),
    stable: isStable(row.direction, firstHalf, secondHalf, Math.max(row.planned, row.actual), tolerance)
  }));
}

/** Planned crafts per second per recipe: an ingredient flow divided by its amount in the recipe. */
export function plannedCraftsByRecipe(blueprint: JobBlueprint, catalog: IGameDataCatalog): Map<string, number> {
  const crafts = new Map<string, number>();
  for (const node of blueprint.production) {
    const recipe = catalog.getRecipe(node.recipeId);
    for (const ingredient of recipe.ingredients) {
      const input = node.inputs.find(({ itemId }) => itemId === ingredient.itemId);
      if (!input || ingredient.amount <= 0) continue;
      crafts.set(node.recipeId, (crafts.get(node.recipeId) ?? 0) + input.ratePerSec / ingredient.amount);
      break;
    }
  }
  return crafts;
}

function machineRows(groups: unknown, planned: ReadonlyMap<string, number>, seconds: number): MachineRow[] {
  const rows = asArray<GameMachineGroup>(groups).map((group): MachineRow => ({
    machine: group.machine,
    recipe: group.recipe ?? '(no recipe)',
    count: group.count,
    capacityCrafts: group.capacityCrafts / seconds,
    actualCrafts: group.crafts / seconds,
    craftingSpeed: group.craftingSpeed,
    productivityBonus: group.productivityBonus,
    status: asCounts(group.status),
    laggards: asArray<MachineLaggard>(group.laggards)
  }));
  // The engine plan is per recipe, while in the game several machine groups may run the same recipe.
  const groupsPerRecipe = new Map<string, number>();
  for (const { recipe } of rows) groupsPerRecipe.set(recipe, (groupsPerRecipe.get(recipe) ?? 0) + 1);
  for (const row of rows) {
    if (groupsPerRecipe.get(row.recipe) === 1 && planned.has(row.recipe)) row.plannedCrafts = planned.get(row.recipe);
  }
  return rows;
}

function compareRecovery(
  blueprint: JobBlueprint,
  game: GameBlueprintResult | undefined,
  job: VerifyJob,
  blocking: NonNullable<GameResult['blocking']>,
  tolerance: number
): RecoveryReport {
  const span = job.measureTicks / job.windowTicks;
  const windowSeconds = job.windowTicks / 60;
  const seconds = job.measureTicks / 60;
  const flows = new Map<string, { planned: number; windows: number[] }>();
  const collect = (resource: string, planned: number, counts: readonly number[]) => {
    const flow = flows.get(resource) ?? { planned: 0, windows: counts.map(() => 0) };
    flow.planned += planned;
    counts.forEach((count, index) => { flow.windows[index] = (flow.windows[index] ?? 0) + count; });
    flows.set(resource, flow);
  };
  const ports = new Map(asArray<GamePortResult>(game?.ports).map((port) => [port.id, port]));
  for (const port of blueprint.ports) {
    if (port.direction !== 'out' || port.linked) continue;
    collect(port.resource, port.ratePerSecond, asArray<unknown>(ports.get(port.id)?.windows).map((counts) => asCounts(counts)[port.resource] ?? 0));
  }
  const targets = new Map(asArray<GameTargetResult>(game?.targets).map((target) => [target.resource, target]));
  for (const { resource, ratePerSecond } of blueprint.targets) {
    collect(resource, ratePerSecond, asArray<unknown>(targets.get(resource)?.windows).map((value) => typeof value === 'number' ? value : 0));
  }
  const reopened = blocking.reopened / job.windowTicks;
  const blocked = blocking.blocked / job.windowTicks;
  const rows = [...flows].map(([resource, { planned, windows }]): RecoveryRow => {
    const rateFrom = (start: number) => windows.slice(start, start + span).reduce((sum, count) => sum + count, 0) / seconds;
    const after: number[] = [];
    for (let start = reopened; start + span <= windows.length; start++) after.push(rateFrom(start));
    const short = after.map((rate) => classify(planned, rate, tolerance) === 'short');
    const lastShort = short.lastIndexOf(true);
    return {
      dips: short.filter((value, index) => value && index > 0 && !short[index - 1]).length,
      resource, planned, before: rateFrom(blocked - span), lowest: after.length ? Math.min(...after) : 0,
      ...(lastShort < after.length - 1 && { recoveredAfter: (lastShort + 1) * windowSeconds })
    };
  });
  const groups = (value: unknown) => asArray<GameMachineGroup>(value);
  const key = (group: GameMachineGroup) => `${group.machine}|${group.recipe ?? ''}`;
  const inBlock = groups(game?.machinesBlocked);
  const working = inBlock.reduce((sum, { status }) => sum + (asCounts(status).working ?? 0), 0);
  const count = inBlock.reduce((sum, group) => sum + group.count, 0);
  const after = new Map(groups(game?.machines).map((group) => [key(group), group]));
  const stuck = groups(game?.machinesBefore).flatMap((before) => {
    const now = after.get(key(before));
    const crafts = now?.crafts ?? 0;
    if (crafts >= before.crafts * (1 - tolerance)) return [];
    const statuses = Object.entries(asCounts(now?.status)).sort(([, a], [, b]) => b - a).map(([name, amount]) => `${name}×${amount}`).join(' ');
    const worst = asArray<MachineLaggard>(now?.laggards).slice(0, 3).map(({ tx, ty, utilization, status }) => `(${tx}, ${ty}) ${(utilization * 100).toFixed(0)}% ${status}`);
    return [`${before.recipe ?? '(no recipe)'}: ${formatRate(before.crafts / seconds)} → ${formatRate(crafts / seconds)} crafts/s, ${statuses}${worst.length ? `; ${worst.join(', ')}` : ''}`];
  });
  return {
    blockedSeconds: (blocking.reopened - blocking.blocked) / 60, allowedSeconds: (blocking.measure - blocking.reopened) / 60,
    rows, workingWhileBlocked: count ? working / count : 0, stuck
  };
}

interface ProbabilisticOutputSpec {
  recipe: string;
  amount: number;
  probability: number;
}

function probabilisticOutputSpecs(
  blueprint: JobBlueprint,
  machines: readonly MachineRow[],
  prototypes: GamePrototypes | undefined,
  resource: string
): ProbabilisticOutputSpec[] | undefined {
  if (!prototypes?.recipes) return undefined;
  const recipeNames = blueprint.production.length > 0
    ? [...new Set(blueprint.production.map((node) => node.recipeId))]
    : [...new Set(machines.map((machine) => machine.recipe))];
  const specs: ProbabilisticOutputSpec[] = [];
  for (const recipeName of recipeNames) {
    const proto = prototypes.recipes[recipeName];
    if (!proto) continue;
    for (const prod of asArray<{ name: string; amount?: number; probability?: number }>(proto.products)) {
      if (prod.name !== resource) continue;
      if (prod.probability === undefined || prod.probability >= 1 - 1e-9) return undefined;
      specs.push({ recipe: recipeName, amount: prod.amount ?? 1, probability: prod.probability });
    }
  }
  return specs.length > 0 ? specs : undefined;
}

export function compareBlueprint(
  blueprint: JobBlueprint,
  game: GameBlueprintResult | undefined,
  job: VerifyJob,
  tolerance: number,
  catalog: IGameDataCatalog,
  prototypes?: GamePrototypes,
  blocking?: GameResult['blocking']
): BlueprintReport {
  const buildProblems: string[] = [];
  const failures: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const seconds = job.measureTicks / 60;
  const plannedCrafts = plannedCraftsByRecipe(blueprint, catalog);
  const machines = machineRows(game?.machines, plannedCrafts, seconds);
  if (!game) buildProblems.push('the game returned no result for this blueprint');
  for (const error of asArray<string>(game?.errors)) buildProblems.push(error);
  if (game && game.importedEntityCount !== undefined && game.importedEntityCount !== blueprint.entityCount) {
    buildProblems.push(`the game imported ${game.importedEntityCount} entities of ${blueprint.entityCount}`);
  }
  if (game?.failedCount) {
    const sample = asArray<{ name: string; x: number; y: number }>(game.failed)
      .slice(0, 5).map(({ name, x, y }) => `${name}@(${x}, ${y})`).join(', ');
    buildProblems.push(`${game.failedCount} entities could not be placed: ${sample}`);
  }
  if (game && game.revivedCount !== undefined && game.revivedCount !== blueprint.entityCount && !game.failedCount) {
    buildProblems.push(`placed ${game.revivedCount} entities of ${blueprint.entityCount}`);
  }
  if (game?.moduleSlotsMissing) buildProblems.push(`${game.moduleSlotsMissing} module slots were left empty`);
  if (game?.unpowered?.count) {
    const sample = asArray<{ name: string; tx: number; ty: number }>(game.unpowered.sample)
      .slice(0, 5).map(({ name, tx, ty }) => `${name}@(${tx}, ${ty})`).join(', ');
    buildProblems.push(`${game.unpowered.count} entities without an electric network: ${sample}`);
  }

  if (game?.drills?.count) {
    const statuses = Object.entries(asCounts(game.drills.status)).sort(([a], [b]) => a.localeCompare(b));
    notes.push(`drills (${game.drills.count}): ${statuses.map(([status, count]) => `${status}×${count}`).join(' ')}`);
  }

  if (game?.power) {
    const {
      generatorCount, generatedMJ, sinkMJ,
      solarPanelCount, accumulatorCount, solarMJ, brownoutTicks, minTickSatisfaction,
      startAccMJ, minAccMJ, endAccMJ, nuclear
    } = game.power;
    // The stand connects the load to every network and so joins them, while for a player a split station gives only part.
    if ((game.networkCount ?? 1) > 1) buildProblems.push(`the station has ${game.networkCount} separate electric networks instead of one`);
    if (blueprint.power?.dayNight) {
      const solarMW = (solarMJ ?? 0) / seconds;
      const sinkMW = sinkMJ / seconds;
      const minSatPct = ((minTickSatisfaction ?? 1) * 100).toFixed(1);
      const accSummary = startAccMJ !== undefined && endAccMJ !== undefined
        ? `, charge ${startAccMJ.toFixed(2)} → ${endAccMJ.toFixed(2)} MJ (min ${(minAccMJ ?? 0).toFixed(2)} MJ)`
        : '';
      notes.push(
        `Solar (${solarPanelCount ?? 0} panels, ${accumulatorCount ?? 0} acc.): `
        + `sun ${formatRate(solarMW)} MW, load ${formatRate(sinkMW)} MW${accSummary}, min satisfaction ${minSatPct}%`
      );
      if ((brownoutTicks ?? 0) > 0) {
        failures.push(`power brownout: ${brownoutTicks} ticks below plan (min satisfaction ${minSatPct}%)`);
      }
      if (startAccMJ !== undefined && endAccMJ !== undefined && endAccMJ < startAccMJ - SOLAR_ACC_DRIFT_MJ) {
        const delta = endAccMJ - startAccMJ;
        failures.push(`accumulators drain over a day: ${startAccMJ.toFixed(2)} → ${endAccMJ.toFixed(2)} MJ (${delta.toFixed(2)} MJ)`);
      }
      if (solarMJ !== undefined) {
        const drainMJ = startAccMJ !== undefined && endAccMJ !== undefined ? Math.max(0, startAccMJ - endAccMJ) : 0;
        if (sinkMJ > (solarMJ + drainMJ) * (1 + tolerance) + SOLAR_ACC_DRIFT_MJ) {
          warnings.push(`electricity: load ${formatRate(sinkMW)} MW against solar ${formatRate(solarMW)} MW`);
        }
      }
    } else {
      notes.push(`generators (${generatorCount}): gross ${formatRate(generatedMJ / seconds)} MW, load received ${formatRate(sinkMJ / seconds)} MW`);
      // The difference is only the station's own inserters; more means network statistics count something else than the stand.
      if (sinkMJ > generatedMJ * (1 + tolerance) || sinkMJ < generatedMJ * (1 - POWER_OWN_USE_SHARE)) {
        warnings.push(`electricity: load ${formatRate(sinkMJ / seconds)} MW against gross generators ${formatRate(generatedMJ / seconds)} MW`);
      }
    }
    if (nuclear) {
      const rStatus = asCounts(nuclear.reactorStatus);
      const hxStatus = asCounts(nuclear.hxStatus);
      const tempRange = (lo?: number, hi?: number) => (lo !== undefined && hi !== undefined ? `${lo.toFixed(1)}–${hi.toFixed(1)} °C` : '-');
      notes.push(
        `Nuclear (${nuclear.reactorCount} reactors, bonus ${nuclear.neighbourBonus ?? 0}, ${tempRange(nuclear.reactorMinTemp, nuclear.reactorMaxTemp)}; `
        + `${nuclear.heatExchangerCount} heat exch., ${tempRange(nuclear.hxMinTemp, nuclear.hxMaxTemp)})`
      );
      if ((rStatus.no_fuel ?? 0) > 0) {
        failures.push(`reactors without fuel during measurement (no_fuel×${rStatus.no_fuel})`);
      }
      if ((rStatus.full_burnt_result_output ?? 0) > 0) {
        failures.push(`clogged removal of spent reactor fuel (full_burnt_result_output×${rStatus.full_burnt_result_output})`);
      }
      if ((hxStatus.low_temperature ?? 0) > 0) {
        const minStr = nuclear.hxMinTemp !== undefined ? `, min ${nuclear.hxMinTemp.toFixed(1)} °C` : '';
        failures.push(`heat exchangers starve for heat (low_temperature×${hxStatus.low_temperature}${minStr})`);
      }
      const waterShortage = [
        ...(hxStatus.no_input_fluid ? [`no_input_fluid×${hxStatus.no_input_fluid}`] : []),
        ...(hxStatus.low_input_fluid ? [`low_input_fluid×${hxStatus.low_input_fluid}`] : [])
      ];
      if (waterShortage.length) {
        failures.push(`heat exchangers starve for water (${waterShortage.join(', ')})`);
      }
    }
  }

  if (blueprint.robots) {
    // Robots have no belt ports. Without an output chest an empty report would pass even at zero output.
    if (!blueprint.ports.some((port) => port.chest && port.direction === 'out' && port.ratePerSecond > 0)) {
      buildProblems.push('the robot factory has no output chest with planned output');
    }
    const robots = game?.robots;
    if (!robots) buildProblems.push('the game returned no robot state');
    else {
      if (robots.inserted < blueprint.robots.count) buildProblems.push(`roboports took ${robots.inserted} robots of ${blueprint.robots.count}`);
      // Robots do not serve chests outside the common network: separate networks are a blueprint error.
      if (robots.networks !== 1) buildProblems.push(`roboports have ${robots.networks} logistic networks instead of one`);
      notes.push(`robots: ${robots.inserted} × ${blueprint.robots.robot} in ${robots.roboports} roboports, free at least ${robots.minAvailable ?? '?'} of ${robots.total ?? '?'}`);
      // Without free robots the fleet, not the machines, holds back output: the fleet estimate is too small.
      if (robots.minAvailable === 0) warnings.push('robots: at a measurement window boundary the network had not a single free robot');
    }
  }

  const gamePorts = new Map(asArray<GamePortResult>(game?.ports).map((port) => [port.id, port]));
  const measuredPorts = blueprint.ports.map((port) => comparePort(port, gamePorts.get(port.id), job, tolerance));
  for (const { port, error } of measuredPorts) if (error) buildProblems.push(`port ${port.id}: ${error}`);
  // Linked ports have no counters: they are judged by the whole factory's output on free ports.
  const ports = measuredPorts.filter(({ port }) => !port.linked);
  if (ports.length < measuredPorts.length) notes.push(`linked ports: ${measuredPorts.length - ports.length} of ${measuredPorts.length}`);
  const gameTargets = new Map(asArray<GameTargetResult>(game?.targets).map((target) => [target.resource, target]));
  const targetRows = blueprint.targets.map((target) => {
    const measured = gameTargets.get(target.resource);
    if (!measured) buildProblems.push(`target ${target.resource}: TARGET_NOT_MEASURED`);
    return compareTarget(target, measured, job, tolerance);
  });
  const totals = [...totalsOf(ports, tolerance), ...targetRows];
  const probabilisticResources = new Set<string>();
  const probSpecsByResource = new Map<string, ProbabilisticOutputSpec[]>();
  const spentFuelItemId = blueprint.power?.spentFuelItemId;
  const spentFuelOutputs = new Set<string>();
  for (const row of totals) {
    if (row.ports === 0) continue;
    const statistics = netStatistics(game?.flows, row, seconds);
    if (statistics !== undefined) row.statistics = statistics;
    if (row.direction === 'out' && spentFuelItemId && row.resource === spentFuelItemId) {
      spentFuelOutputs.add(row.resource);
      continue;
    }
    if (row.direction === 'out') {
      const specs = probabilisticOutputSpecs(blueprint, machines, prototypes, row.resource);
      if (specs) {
        probabilisticResources.add(row.resource);
        probSpecsByResource.set(row.resource, specs);
        continue;
      }
    }
    if (statistics === undefined) continue;
    // Ports count more than machines processed: buffers are still filling or the stand counts the wrong thing.
    if (Math.abs(statistics - row.actual) > Math.max(row.planned, row.actual, EPSILON) * tolerance) {
      warnings.push(`${row.resource}: ports give ${formatRate(row.actual)}/s, game statistics ${formatRate(statistics)}/s`);
    }
  }

  for (const resource of spentFuelOutputs) {
    const row = totals.find((candidate) => candidate.direction === 'out' && candidate.resource === resource)!;
    const reactorCount = Math.max(1, game?.power?.nuclear?.reactorCount ?? 1);
    const deliveredCount = row.actual * seconds;
    const producedCount = (row.statistics ?? 0) * seconds;
    const plannedCount = row.planned * seconds;
    const burntBlocked = (asCounts(game?.power?.nuclear?.reactorStatus).full_burnt_result_output ?? 0) > 0;
    const hasForeign = ports.some(
      (portRow) => portRow.port.direction === 'out'
        && portRow.port.resource === resource
        && Object.values(portRow.foreign).some((rate) => rate > EPSILON)
    );
    // One burn cycle takes 200 s: over 600 s that is 3 cells per reactor, so a 2 s belt phase shift gives ±reactorCount.
    const producedOk = producedCount >= Math.max(1, plannedCount - reactorCount) - 1e-6;
    const deliveryOk = Math.abs(deliveredCount - producedCount) <= reactorCount + 1e-6;
    notes.push(
      `spent fuel ${resource}: produced ${Math.round(producedCount)} pcs `
      + `(plan ${plannedCount.toFixed(1)}), delivered ${Math.round(deliveredCount)} pcs (in-transit tolerance ±${reactorCount} pcs)`
    );
    if (!producedOk) {
      failures.push(
        `spent fuel ${resource}: produced ${Math.round(producedCount)} pcs, plan ${plannedCount.toFixed(1)} pcs`
      );
    }
    if (!deliveryOk) {
      failures.push(
        `spent fuel ${resource}: delivered ${Math.round(deliveredCount)} pcs `
        + `with ${Math.round(producedCount)} pcs produced (in-transit tolerance ±${reactorCount} pcs)`
      );
    }
    if (producedOk && deliveryOk && !burntBlocked && !hasForeign && row.status === 'short') {
      row.status = 'ok';
    }
  }

  for (const [resource, specs] of probSpecsByResource) {
    const row = totals.find((candidate) => candidate.direction === 'out' && candidate.resource === resource)!;
    const probRecipeSet = new Set(specs.map((spec) => spec.recipe));
    let plannedRate = 0;
    for (const recipeName of probRecipeSet) plannedRate += plannedCrafts.get(recipeName) ?? 0;
    let actualRate = 0;
    let hasMachine = false;
    for (const machine of machines) {
      if (!probRecipeSet.has(machine.recipe)) continue;
      hasMachine = true;
      actualRate += machine.actualCrafts;
    }
    const craftsOk = plannedRate <= EPSILON || (hasMachine && actualRate >= plannedRate * (1 - tolerance) - EPSILON);
    const deliveredCount = row.actual * seconds;
    const producedRate = row.statistics ?? 0;
    const producedCount = producedRate * seconds;
    const inTransit = Math.max(2, row.ports * 2, Math.ceil(Math.max(row.actual, producedRate) * 15));
    const deliveryOk = Math.abs(deliveredCount - producedCount) <= inTransit + 1e-6;
    const hasForeign = ports.some(
      (portRow) => portRow.port.direction === 'out'
        && portRow.port.resource === resource
        && Object.values(portRow.foreign).some((rate) => rate > EPSILON)
    );

    let expectedCount = 0;
    let variance = 0;
    for (const spec of specs) {
      for (const machine of machines) {
        if (machine.recipe !== spec.recipe) continue;
        const trials = machine.actualCrafts * seconds * (1 + machine.productivityBonus);
        expectedCount += trials * spec.amount * spec.probability;
        variance += trials * spec.amount * spec.amount * spec.probability * (1 - spec.probability);
      }
    }
    const sigma = Math.sqrt(variance);
    const z = sigma > EPSILON ? (deliveredCount - expectedCount) / sigma : 0;
    const zLabel = `${z >= 0 ? '+' : ''}${z.toFixed(2)} σ`;
    const probs = [...new Set(specs.map((spec) => Number(spec.probability.toPrecision(6))))].join('/');
    notes.push(
      `${resource} (random output, p=${probs}): expected ${expectedCount.toFixed(1)} pcs, `
      + `actual ${Math.round(deliveredCount)} pcs (${zLabel}); `
      + `crafts ${formatRate(actualRate)}/${formatRate(plannedRate)} crafts/s, `
      + `produced ${Math.round(producedCount)} pcs, delivered ${Math.round(deliveredCount)} pcs (in-transit tolerance ±${inTransit} pcs)`
    );

    if (!craftsOk) {
      failures.push(
        `random output ${resource}: craft rate ${formatRate(actualRate)}/s `
        + `below plan ${formatRate(plannedRate)}/s (${formatPercent(deviationOf(plannedRate, actualRate))})`
      );
    }
    if (!deliveryOk) {
      failures.push(
        `random output ${resource}: delivered ${Math.round(deliveredCount)} pcs `
        + `with ${Math.round(producedCount)} pcs produced (in-transit tolerance ±${inTransit} pcs)`
      );
    }
    if (craftsOk && deliveryOk && !hasForeign && row.status === 'short') {
      row.status = 'ok';
    }
  }

  for (const row of totals) {
    if (row.direction === 'out' && (probabilisticResources.has(row.resource) || spentFuelOutputs.has(row.resource))) continue;
    const flow = `${row.resource}: plan ${formatRate(row.planned)}/s, actual ${formatRate(row.actual)}/s (${formatPercent(row.deviation)})`;
    if (row.direction === 'out' && row.status === 'short' && job.links) {
      // A copy or a merge has no plan of its own: judge the sum of the whole factory (`compareScenario`).
      warnings.push(`below plan ${flow}`);
    } else if (row.direction === 'out' && row.status === 'short') {
      failures.push(`output shortfall ${flow}${row.stable ? '' : ', state not steady'}`);
    } else if (row.direction === 'in' && row.status !== 'ok') {
      warnings.push(`consumption ${flow}`);
    } else if (!row.stable) {
      warnings.push(`flow ${row.resource} did not settle during the measurement`);
    }
  }
  for (const { port, foreign } of ports) {
    for (const [name, rate] of Object.entries(foreign)) {
      if (port.direction === 'out' && rate > EPSILON) {
        failures.push(`port ${port.id} (${port.resource}) gives a foreign resource ${name}: ${formatRate(rate)}/s`);
      }
    }
  }
  if (job.perPort) {
    const recipes = blueprint.production.length ? blueprint.production.map(({ recipeId }) => recipeId)
      : machines.map(({ recipe }) => recipe).filter((recipe) => prototypes?.recipes?.[recipe]);
    for (const { port, actual } of ports) {
      if (port.direction !== 'out' || port.ratePerSecond <= EPSILON) continue;
      const lump = productLump(port.resource, recipes, catalog);
      const planned = port.ratePerSecond * seconds;
      const verdict = portVerdict(planned, actual * seconds, lump, tolerance);
      const flow = `port ${port.id} (${port.resource}): plan ${planned.toFixed(1)}, actual ${(actual * seconds).toFixed(1)} over ${seconds} s (${formatPercent(deviationOf(planned, actual * seconds))})`;
      if (verdict === 'short') failures.push(`shortfall of a single output, ${flow}`);
      if (verdict === 'slow') failures.push(`output too slow for a verdict: recipe batch ${lump} pcs is more than ${PORT_LUMP_LIMIT * 100} % of plan, ${flow}`);
    }
  }
  const skewed = ports.filter(({ port, status }) => port.direction === 'out'
    && !probabilisticResources.has(port.resource)
    && !spentFuelOutputs.has(port.resource)
    && status === 'short'
    && totals.find((row) => row.direction === 'out' && row.resource === port.resource)?.status !== 'short');
  if (skewed.length) warnings.push(`imbalance between output ports: ${skewed.map(({ port }) => port.id).join(', ')}`);

  const recovery = blocking && compareRecovery(blueprint, game, job, blocking, tolerance);
  for (const { resource, dips, lowest, planned } of recovery?.rows ?? []) {
    if (dips) warnings.push(`${resource} after reopening outputs ${dips} time(s) fell below tolerance after already being at plan (lowest ${formatRate(lowest)} of ${formatRate(planned)}/s): output may oscillate, the verdict depends on the measurement moment — check with a larger --recover-ticks`);
  }
  return {
    id: blueprint.id, label: blueprint.label, buildProblems, ports, totals, failures, warnings,
    ...(notes.length && { notes }),
    ...(recovery && { recovery }),
    machines,
    passed: buildProblems.length === 0 && failures.length === 0
  };
}

/** Differences between the engine catalog and game prototypes for the blueprint's recipes and machines. */
export function findCatalogDrift(prototypes: GamePrototypes | undefined, catalog: IGameDataCatalog): string[] {
  const drift: string[] = [];
  const differs = (a: number, b: number) => Math.abs(a - b) > 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
  for (const [name, game] of Object.entries(prototypes?.recipes ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    let recipe;
    try {
      recipe = catalog.getRecipe(name);
    } catch {
      drift.push(`recipe ${name}: in the game, not in the catalog`);
      continue;
    }
    if (differs(recipe.craftTimeSec, game.energy)) {
      drift.push(`recipe ${name}: craft time in the catalog ${recipe.craftTimeSec} s, in the game ${game.energy} s`);
    }
    const sides = [
      ['ingredient', recipe.ingredients, asArray<{ name: string; amount: number }>(game.ingredients)],
      ['product', recipe.results, asArray<{ name: string; amount: number; probability?: number }>(game.products)
        .map(({ name: item, amount, probability }) => ({ name: item, amount: amount * (probability ?? 1) }))]
    ] as const;
    for (const [role, catalogSide, gameSide] of sides) {
      const inGame = new Map(gameSide.map((entry) => [entry.name, entry.amount]));
      for (const { itemId, amount } of catalogSide) {
        const actual = inGame.get(itemId);
        if (actual === undefined) drift.push(`recipe ${name}: ${role} ${itemId} is in the catalog, not in the game`);
        else if (differs(amount, actual)) drift.push(`recipe ${name}: ${role} ${itemId} in the catalog ${amount}, in the game ${actual}`);
        inGame.delete(itemId);
      }
      for (const item of inGame.keys()) drift.push(`recipe ${name}: ${role} ${item} is in the game, not in the catalog`);
    }
  }
  for (const [name, game] of Object.entries(prototypes?.machines ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    let speed;
    try {
      speed = catalog.getEntity(name).craftingSpeed;
    } catch {
      drift.push(`machine ${name}: in the game, not in the catalog`);
      continue;
    }
    if (speed !== undefined && game.craftingSpeed !== undefined && differs(speed, game.craftingSpeed)) {
      drift.push(`machine ${name}: speed in the catalog ${speed}, in the game ${game.craftingSpeed}`);
    }
  }
  return drift;
}

/** Linked factory sums: free ports of all blueprints and internal targets. */
function factoryTotals(blueprints: readonly BlueprintReport[], tolerance: number): ResourceRow[] {
  const targets = new Map<string, ResourceRow>();
  for (const row of blueprints.flatMap(({ totals }) => totals.filter(({ ports }) => ports === 0))) {
    const sum = targets.get(row.resource) ?? { ...row, planned: 0, actual: 0, stable: true };
    const planned = sum.planned + row.planned;
    const actual = sum.actual + row.actual;
    targets.set(row.resource, {
      ...sum, planned, actual, deviation: deviationOf(planned, actual), status: classify(planned, actual, tolerance), stable: sum.stable && row.stable
    });
  }
  return [...totalsOf(blueprints.flatMap(({ ports }) => ports), tolerance), ...targets.values()];
}

/**
 * A linked port has no counter, so a starved copy is visible only by the cycles of the machines that make its output,
 * and by internal targets. Without these lines a shortfall of one copy covered by others' spare would not reach the report.
 */
function starvedModules(blueprints: readonly BlueprintReport[], job: VerifyJob, tolerance: number, catalog: IGameDataCatalog): string[] {
  return blueprints.flatMap(({ id, machines, totals }, index) => {
    const outputs = new Set(job.blueprints[index]!.ports.filter(({ linked, direction }) => linked && direction === 'out').map(({ resource }) => resource));
    const rows = [
      ...machines.flatMap(({ recipe, plannedCrafts, actualCrafts }) =>
        plannedCrafts !== undefined && catalog.getRecipe(recipe).results.some(({ itemId }) => outputs.has(itemId))
          ? [{ name: recipe, planned: plannedCrafts, actual: actualCrafts, unit: 'crafts/s' }] : []),
      ...totals.filter(({ ports }) => ports === 0).map(({ resource, planned, actual }) => ({ name: resource, planned, actual, unit: 'units/s' }))
    ];
    return rows.filter(({ planned, actual }) => classify(planned, actual, tolerance) === 'short').map(({ name, planned, actual, unit }) =>
      `module ${id} falls short of plan: ${name} ${formatRate(actual)} of ${formatRate(planned)} ${unit} (${formatPercent(deviationOf(planned, actual))})`);
  });
}

export function compareScenario(
  scenario: { id: string; label: string },
  job: VerifyJob,
  game: GameResult,
  tolerance: number,
  catalog: IGameDataCatalog
): ScenarioReport {
  const results = new Map(asArray<GameBlueprintResult>(game.blueprints).map((blueprint) => [blueprint.id, blueprint]));
  const fatal = game.fatal
    ? `${game.fatal}${game.message ? `: ${game.message}` : ''}`
    : game.importResult !== 0 ? `the game imported the blueprint string with errors (import_stack = ${game.importResult})` : undefined;
  const blueprints = fatal && game.fatal
    ? []
    : job.blueprints.map((blueprint) => compareBlueprint(blueprint, results.get(blueprint.id), job, tolerance, catalog, game.prototypes, game.blocking));
  const factory = job.links && blueprints.length ? factoryTotals(blueprints, tolerance) : undefined;
  const factoryFailures = factory?.filter(({ direction, status }) => direction === 'out' && status === 'short')
    .map(({ resource, planned, actual, deviation }) =>
      `factory output shortfall ${resource}: plan ${formatRate(planned)}/s, actual ${formatRate(actual)}/s (${formatPercent(deviation)})`);
  const factoryWarnings = factory && starvedModules(blueprints, job, tolerance, catalog);
  const settleFailures = job.perPort && !fatal ? [
    ...(game.settled === true ? [] : [`flows did not settle before the warm-up limit${game.unsettledReason ? ` (${game.unsettledReason})` : ''}`]),
    ...unsettledPorts(job, game).map((port) => `output port did not settle, ${port}`)
  ] : undefined;
  return {
    scenarioId: scenario.id, label: scenario.label, tolerance, blueprints,
    gameVersion: game.gameVersion,
    measureSeconds: job.measureTicks / 60,
    warmupSeconds: (game.ticks?.warmup ?? job.warmupTicks) / 60,
    settled: game.settled !== false,
    ...(game.unsettledReason && { unsettledReason: game.unsettledReason }),
    ...(settleFailures?.length && { settleFailures }),
    catalogDrift: findCatalogDrift(game.prototypes, catalog),
    ...(factory && { factory, factoryFailures, factoryWarnings }),
    ...(fatal && { fatal }),
    passed: !fatal && blueprints.length > 0 && blueprints.every(({ passed }) => passed) && !factoryFailures?.length && !settleFailures?.length
  };
}

// ---- Text report ----

export function formatRate(value: number): string {
  return value.toFixed(3);
}

export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return '+∞';
  const percent = fraction * 100;
  return `${percent >= 0 ? '+' : ''}${percent.toFixed(1)}%`;
}

function table(header: string[], rows: string[][], rightAligned: ReadonlySet<number>): string[] {
  const widths = header.map((cell, column) => Math.max(cell.length, ...rows.map((row) => row[column]!.length)));
  const line = (cells: string[]) => '  ' + cells
    .map((cell, column) => rightAligned.has(column) ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))
    .join('  ').trimEnd();
  return [line(header), '  ' + widths.map((width) => '-'.repeat(width)).join('  '), ...rows.map(line)];
}

const DIRECTION_LABEL = { in: 'input', out: 'output' } as const;

function statusLabel(direction: JobPort['direction'], status: FlowStatus, stable: boolean): string {
  const base = status === 'ok' ? 'ok'
    : status === 'short' ? (direction === 'out' ? 'SHORTFALL' : 'below plan')
      : (direction === 'out' ? 'above plan' : 'over plan');
  return stable ? base : `${base} ~`;
}

function totalsTable(totals: readonly ResourceRow[]): string[] {
  return table(
    ['Dir', 'Resource', 'Ports', 'Plan/s', 'Actual/s', 'Δ', 'Game stats/s', 'Status'],
    totals.map((row) => [
      DIRECTION_LABEL[row.direction], row.resource, row.ports === 0 ? 'internal' : String(row.ports),
      formatRate(row.planned), formatRate(row.actual),
      formatPercent(row.deviation), row.statistics === undefined ? '-' : formatRate(row.statistics),
      statusLabel(row.direction, row.status, row.stable)
    ]),
    new Set([2, 3, 4, 5, 6])
  );
}

export function formatBlueprintReport(report: BlueprintReport, verbose: boolean): string[] {
  const lines = [`Blueprint "${report.label}" (${report.id}): ${report.passed ? 'OK' : 'FAIL'}`];
  for (const problem of report.buildProblems) lines.push(`  ! build: ${problem}`);
  if (report.totals.length) lines.push(...totalsTable(report.totals));
  if (report.ports.length) lines.push('', ...table(
    ['Port', 'Dir', 'Resource', 'Tile', 'Plan/s', 'Actual/s', 'Δ', 'Status'],
    report.ports.map(({ port, actual, deviation, status, stable, error, foreign }) => [
      port.id, DIRECTION_LABEL[port.direction], port.resource, `${port.side} (${port.tx}, ${port.ty})`,
      formatRate(port.ratePerSecond), formatRate(actual), formatPercent(deviation),
      error ?? [statusLabel(port.direction, status, stable), ...Object.keys(foreign).map((name) => `+${name}`)].join(' ')
    ]),
    new Set([4, 5, 6])
  ));
  if ((verbose || !report.passed) && report.machines.length) {
    lines.push('', ...table(
      ['Recipe', 'Machine', 'Qty', 'Plan crafts/s', 'Cap crafts/s', 'Actual crafts/s', 'Speed', 'Prod.', 'Statuses at end'],
      report.machines.map((row) => [
        row.recipe, row.machine, String(row.count),
        row.plannedCrafts === undefined ? '-' : formatRate(row.plannedCrafts),
        formatRate(row.capacityCrafts), formatRate(row.actualCrafts), row.craftingSpeed.toFixed(3),
        formatPercent(row.productivityBonus),
        Object.entries(row.status).sort(([, a], [, b]) => b - a).map(([name, count]) => `${name}×${count}`).join(' ')
      ]),
      new Set([2, 3, 4, 5, 6, 7])
    ));
    const starving = report.machines
      .filter(({ laggards, capacityCrafts, actualCrafts }) => laggards.length && actualCrafts < capacityCrafts * 0.999)
      .map(({ recipe, laggards }) => `    ${recipe}: ` + laggards
        .map(({ tx, ty, utilization, status }) => `(${tx}, ${ty}) ${(utilization * 100).toFixed(0)}% ${status}`).join(', '));
    if (starving.length) lines.push('', '  Least loaded machines (blueprint tile, share of cap, status at end):', ...starving);
  }
  if (report.recovery?.rows.length) {
    const { rows, blockedSeconds, allowedSeconds, workingWhileBlocked } = report.recovery;
    lines.push('', `  Outputs blocked for ${blockedSeconds} s (at the end ${(workingWhileBlocked * 100).toFixed(0)}% of machines were working), for recovery ${allowedSeconds} s:`, ...table(
      ['Output', 'Plan/s', 'Before/s', 'Lowest after/s', 'Returned after, s'],
      rows.map(({ resource, planned, before, lowest, recoveredAfter }) => [
        resource, formatRate(planned), formatRate(before), formatRate(lowest), recoveredAfter === undefined ? 'DID NOT RETURN' : String(recoveredAfter)
      ]),
      new Set([1, 2, 3, 4])
    ));
  }
  for (const recipe of report.recovery?.stuck ?? []) lines.push(`  · less after blocking than before it — ${recipe}`);
  for (const failure of report.failures) lines.push(`  ✗ ${failure}`);
  for (const warning of report.warnings) lines.push(`  · ${warning}`);
  for (const note of report.notes ?? []) lines.push(`  · note: ${note}`);
  return lines;
}

export function formatScenarioReport(report: ScenarioReport, verbose: boolean): string {
  const lines = [
    `=== ${report.label} [${report.scenarioId}] — ${report.passed ? 'OK' : 'FAIL'} ===`,
    `Factorio ${report.gameVersion ?? '?'}, warm-up ${report.warmupSeconds} s, measurement ${report.measureSeconds} s, `
      + `tolerance ${(report.tolerance * 100).toFixed(1)}%. The ~ mark means the flow did not settle.`
  ];
  if (!report.settled && !report.fatal) {
    const reason = report.unsettledReason ? ` (${report.unsettledReason})` : '';
    lines.push(`  ! Flows did not settle before the warm-up limit${reason}: the factory is still ramping up or oscillating. Increase --max-warmup-ticks.`);
  }
  for (const failure of report.settleFailures ?? []) lines.push(`  ✗ ${failure}`);
  if (report.fatal) lines.push(`  ! ${report.fatal}`);
  if (report.factory) {
    lines.push('', `Linked factory (${report.blueprints.length} blueprints), free ports together:`, ...totalsTable(report.factory));
    for (const failure of report.factoryFailures ?? []) lines.push(`  ✗ ${failure}`);
    for (const warning of report.factoryWarnings ?? []) lines.push(`  · ${warning}`);
  }
  for (const blueprint of report.blueprints) {
    // Healthy copies and splits of a linked factory are not printed; when the factory lacks output, all with machines are.
    const details = verbose || !!report.factoryFailures?.length;
    if (report.factory && blueprint.passed && !details && !blueprint.recovery?.rows.length) continue;
    if (report.factory && !verbose && blueprint.passed && !blueprint.machines.length && !blueprint.recovery?.rows.length) continue;
    lines.push('', ...formatBlueprintReport(blueprint, details));
  }
  if (report.catalogDrift.length) {
    lines.push('', 'The engine catalog differs from the game prototypes:');
    for (const entry of report.catalogDrift) lines.push(`  · ${entry}`);
  }
  return lines.join('\n');
}
