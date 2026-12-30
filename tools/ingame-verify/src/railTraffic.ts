import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import type { IGameDataCatalog, SignalDirection } from '@fbs/ir';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from './factorio.js';
import { toLua } from './job.js';

/** Module port: doubled tile coordinates of the track axis on the module boundary, in blueprint tile space. */
export interface RailTrafficPort {
  id: string;
  role: 'in' | 'out';
  x2: number;
  y2: number;
  /** Direction of TRAVEL through the port: `in` — into the module, `out` — out of it. */
  dir16: 0 | 4 | 8 | 12;
}

export interface RailTrafficRoute {
  from: string;
  to: string;
  /** Integer weight: a train spawned at `from` picks `to` by an integer LCG with the job's seed. */
  weight: number;
  /** On the way the train stands `ticks` ticks at the module stop of this name. `via` alone tells apart equal `from` and `to`. */
  via?: { station: string; ticks: number };
}

export interface RailTrafficTrain {
  front: number;
  wagons: number;
  /** Tail locomotives, turned backwards. */
  rear: number;
}

/** Minutes from the start of the scenario, warm-up included. */
export type RailTrafficEvent =
  | { type: 'close-exit'; port: string; fromMinute: number; toMinute: number }
  /** The near exit stop disappears, with `both` both of them, i.e. the whole station; at `toMinute` they return. */
  | { type: 'remove-stop'; port: string; fromMinute: number; toMinute: number; both?: boolean };

export interface RailTrafficJob {
  id: string;
  exportString: string;
  expectedCount: number;
  width: number;
  height: number;
  ports: RailTrafficPort[];
  routes: RailTrafficRoute[];
  train: RailTrafficTrain;
  fuel: string;
  /** Fuel units into each locomotive; the game clamps to capacity. */
  fuelCount: number;
  /** `force.train_braking_force_bonus`: 0 — no research, 1 — +100 %. */
  brakingBonus: number;
  seed: number;
  warmupMinutes: number;
  /** Measurement minutes after warm-up. */
  minutes: number;
  /** Global limit of live trains. */
  maxTrains?: number;
  /** Per incoming track; by default a train appears as soon as the spawn zone is free. */
  supplyTrainsPerMinute?: number;
  /** From this minute (warm-up included) no new trains. A network without deadlock then empties: `totals.alive` becomes 0. */
  supplyUntilMinute?: number;
  stopNames?: 'per-exit' | 'shared';
  events?: RailTrafficEvent[];
  /**
   * Doubled coordinates of module rail centers in whose blocks trains may wait (track between network junctions).
   * A train with its nose in such a block counts as stuck after 18 000 ticks standing still; time with a closed exit is skipped.
   */
  waitingRails?: { x2: number; y2: number }[];
  dumpBlocks?: boolean;
  /** Enable the game mod with elevated rails: the module has ramps. */
  elevatedRails?: boolean;
  /** Default `false`: the scenario records the first deadlock and drives on. */
  stopOnDeadlock?: boolean;
}

export interface RailTrafficRouteResult {
  from: string;
  to: string;
  /** Name of the stop from `via`; without it the field is absent. */
  via?: string;
  spawned: number;
  departed: number;
  /** Share of a direction among trains of its entry: by the job weights and by trains spawned during the measurement. */
  requestedShare: number;
  spawnedShare: number;
  tpm: number;
  /** From the nose leaving the entry block (last block of the arm with module rails up to the first signal) to the tail past the port. */
  meanTransitTicks: number;
  /** Longest total standing of one train in the entry block. */
  maxEntryWaitTicks: number;
}

export interface RailTrafficEntryResult {
  port: string;
  departed: number;
  /** Trains of the arm slower than 0.25 tiles/tick, averaged over samples every 30 ticks. */
  meanQueue: number;
  maxQueue: number;
  maxHeadWaitTicks: number;
}

export interface RailTrafficStuckTrain {
  id: number;
  from: string;
  to: string;
  /** Center of the head car in blueprint tiles. */
  x: number;
  y: number;
  speed: number;
  state: string;
  ticksStopped: number;
  /**
   * By the rail block under the nose: `entry` — queue to the module, `out` — block at the exit port or the arm past it,
   * `waiting` — block from `waitingRails`, `inside` — the rest of the module.
   */
  place: 'entry' | 'inside' | 'waiting' | 'out';
}

export interface RailTrafficJam {
  tick: number;
  /**
   * `module-stuck` — a train stands on an `inside` spot for 7200 ticks, or there was no departure that long while trains
   * stand in the module; `waiting-stuck` — a train stands 18 000 ticks on a `waiting` spot while traffic goes on
   * elsewhere; `no-departure` — no departures but only queues stand. While an exit is closed the count is paused. After
   * reopening it restarts, and for `waiting-stuck` continues: otherwise frequent stop removals would hide deadlocks.
   */
  kind: 'module-stuck' | 'waiting-stuck' | 'no-departure';
  trains: RailTrafficStuckTrain[];
}

export interface RailTrafficClosureReport {
  type: 'close-exit';
  port: string;
  fromTick: number;
  toTick: number;
  /** Longest stop on an `inside` spot during the closure. */
  insideStoppedMax: number;
  /** First departure through this port after reopening; `null` — none until the end of the run. */
  firstDepartureAfterOpenTicks: number | null;
  /** `null` if the run ended earlier. */
  tpmBefore: number | null;
  tpmAfter: number | null;
  /** At reopening: how many trains stand on `waiting` spots and how many different blocks they occupy. */
  waitingTrains: number;
  waitingBlocks: number;
  /** When the last of these trains left, since reopening; `null` — not all left by the end of the run. */
  waitingClearedTicks: number | null;
}

export interface RailTrafficViaStop {
  /** Center of the stop in blueprint tiles. */
  x: number;
  y: number;
  station: string;
  /** How many times a train stopped at this stop over the whole run. */
  visits: number;
}

export interface RailTrafficStopReport {
  type: 'remove-stop';
  port: string;
  both: boolean;
  fromTick: number;
  toTick: number;
  /** Longest stop on an `inside` spot from the stop's removal to 2 min after its return. */
  insideStoppedMax: number;
  /** Distinct trains left without a path in the same time. */
  noPathTrains: number;
  /** Trains that headed to this exit when the stop disappeared and left through another. */
  rerouted: number;
}

export type RailTrafficEventReport = RailTrafficClosureReport | RailTrafficStopReport;

export interface RailTrafficBlockRail {
  name: string;
  direction: number;
  tx: number;
  ty: number;
  block: number;
}

export interface RailTrafficResult {
  id: string;
  factorioVersion: string;
  import: { expected: number; built: number; failed: number; attachedSignals: number; unattachedSignals: number };
  ticks: number;
  measuredTicks: number;
  spawned: number;
  departed: number;
  tpm: number;
  perRoute: RailTrafficRouteResult[];
  perEntry: RailTrafficEntryResult[];
  perWindow: Array<{ minute: number; departed: number }>;
  /** Share of per-second samples in which at every entry some train's nose was in the last block before the module. */
  saturated: number;
  /**
   * The same, but no farther than the last block plus braking distance. On a fast flow without stops `saturated` is low
   * even with full feed, because the last block empties between trains; a lack of feed shows in this field.
   */
  approaching: number;
  noPathTrains: number;
  pathLostInside: number;
  /** Longest continuous stop of one train over the whole run, ticks: on waiting spots and in the entry block. */
  longestStop: {
    waiting: number; entry: number;
    /** A stop with part of the train on module rails outside waiting spots. Measured only with `waitingRails`. */
    across: number;
  };
  /** Module stops named in `via`. */
  viaStops: RailTrafficViaStop[];
  /** How many times a train left before another that appeared earlier and was standing at a `via` stop. */
  overtakes: number;
  collisions: {
    /** Destroyed wagons and locomotives (`on_entity_died`). */
    destroyedStock: number;
    /** Trains whose composition changed. */
    brokenTrains: number;
    /** Uncouplings and couplings of trains outside the script. */
    trainChanges: number;
    first: Array<{ tick: number; name: string; x: number; y: number }>;
  };
  /** Over the whole run with warm-up: `spawned = removed + alive + collisions.brokenTrains`. */
  totals: { spawned: number; departed: number; removed: number; alive: number; earlyRemovals: number };
  /** Arm sizes in tiles, speed in tiles/tick, braking in tiles/tick². */
  stand: { trainLength: number; blockLength: number; maxSpeed: number; deceleration: number; brakingDistance: number };
  deadlock: RailTrafficJam | null;
  /** A stop in the module over 7200 ticks while an exit was closed: a jam, not a deadlock. */
  blockedDuringClosure: RailTrafficJam | null;
  /** In the order of the job's `events`. */
  events: RailTrafficEventReport[];
  /** Speed of the simulation itself by the game log time, without process launch. */
  ticksPerSecond: number;
  wallMs: number;
  blocks?: RailTrafficBlockRail[];
  warnings: string[];
}

export interface RailTrafficRunOptions {
  workDir: string;
  timeoutMs: number;
}

export interface RailTrafficBatchOptions {
  /** How many game processes at once. */
  concurrency: number;
  /**
   * Root of working folders; each job has its own in it. Default `tools/ingame-verify/.work/rail-traffic/<campaign>`:
   * there the folder of a successful run is deleted and failed ones stay. A custom root is not cleaned.
   */
  workRoot?: string;
  /** Campaign name under the default root; without it the process number, so simultaneous campaigns do not share folders. */
  campaign?: string;
  /** Called right after every run, in completion order. */
  onOutcome?: (outcome: RailTrafficOutcome, index: number) => void;
  /** Default 2 min plus the time at the slowest expected speed of 400 ticks/s. */
  timeoutMs?: number;
}

export type RailTrafficOutcome = { id: string; result: RailTrafficResult } | { id: string; error: string };

export class RailTrafficError extends Error {}

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TICKS_PER_MINUTE = 3600;
/** Intermediate numbers of a long run: every 100 min of measurement, with `"partial": true`. */
const CHECKPOINT_FILE = RESULT_FILE.replace(/[^/]+$/, 'partial.json');
const MIN_TICKS_PER_SECOND = 400;

function assertJob(job: RailTrafficJob): void {
  const problems: string[] = [];
  const ports = new Map(job.ports.map((port) => [port.id, port]));
  if (ports.size !== job.ports.length) problems.push('port ids are not unique');
  for (const port of job.ports) {
    if (![0, 4, 8, 12].includes(port.dir16)) problems.push(`port ${port.id}: dir16 ${port.dir16} is not orthogonal`);
    if (!Number.isInteger(port.x2) || !Number.isInteger(port.y2)) problems.push(`port ${port.id}: x2/y2 must be integers`);
    if (port.role === 'in' && !job.routes.some((route) => route.from === port.id && route.weight > 0)) {
      problems.push(`input port ${port.id} has no route`);
    }
  }
  if (!job.ports.some((port) => port.role === 'in')) problems.push('no input ports');
  for (const route of job.routes) {
    if (ports.get(route.from)?.role !== 'in') problems.push(`route ${route.from} -> ${route.to}: "from" is not an input port`);
    if (ports.get(route.to)?.role !== 'out') problems.push(`route ${route.from} -> ${route.to}: "to" is not an output port`);
    if (route.via && (!route.via.station || !Number.isInteger(route.via.ticks) || route.via.ticks < 0)) problems.push(`route ${route.from} -> ${route.to}: bad via`);
    if (!Number.isInteger(route.weight) || route.weight < 0) problems.push(`route ${route.from} -> ${route.to}: weight must be a whole number`);
  }
  if ((job.waitingRails ?? []).some(({ x2, y2 }) => !Number.isInteger(x2) || !Number.isInteger(y2))) problems.push('waitingRails must be integers');
  for (const event of job.events ?? []) {
    if (ports.get(event.port)?.role !== 'out') problems.push(`event ${event.type}: "${event.port}" is not an output port`);
    if (!(event.fromMinute >= 0 && event.toMinute > event.fromMinute)) problems.push(`event ${event.type}: bad time range`);
  }
  const removals = (job.events ?? []).filter(({ type }) => type === 'remove-stop');
  if (removals.some((a, i) => removals.some((b, j) => j > i && a.port === b.port && a.fromMinute < b.toMinute && b.fromMinute < a.toMinute))) {
    problems.push('remove-stop events of one port overlap');
  }
  const { front, wagons, rear } = job.train;
  if (![front, wagons, rear].every((n) => Number.isInteger(n) && n >= 0) || front < 1) problems.push('train needs a front locomotive');
  if (!Number.isInteger(job.seed) || job.seed < 0) problems.push('seed must be a non-negative integer');
  if (!(job.minutes > 0) || !(job.warmupMinutes >= 0)) problems.push('minutes must be positive');
  if (job.supplyTrainsPerMinute !== undefined && !(job.supplyTrainsPerMinute > 0)) problems.push('supplyTrainsPerMinute must be positive');
  if (problems.length > 0) throw new RailTrafficError(`${job.id}: ${problems.join('; ')}`);
}

/** An empty Lua table serializes as `{}`. */
function list<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Game log seconds between the start and end marks of the simulation. */
function simulationSeconds(logFile: string): number | undefined {
  if (!existsSync(logFile)) return undefined;
  const log = readFileSync(logFile, 'utf8');
  const start = /^\s*(\d+\.\d+)\s.*FBS_RAIL_TRAFFIC start/m.exec(log);
  const finish = /^\s*(\d+\.\d+)\s.*FBS_RAIL_TRAFFIC finish/m.exec(log);
  return start && finish ? Number(finish[1]) - Number(start[1]) : undefined;
}

/** Fields absent from the Lua table become `null` in the closure report. */
function eventReport(raw: RailTrafficEventReport): RailTrafficEventReport {
  if (raw.type === 'remove-stop') return raw;
  return {
    ...raw,
    firstDepartureAfterOpenTicks: raw.firstDepartureAfterOpenTicks ?? null,
    tpmBefore: raw.tpmBefore ?? null,
    tpmAfter: raw.tpmAfter ?? null,
    waitingClearedTicks: raw.waitingClearedTicks ?? null
  };
}

type RawJam = Omit<RailTrafficJam, 'trains'> & { trains: unknown };

function jam(raw: RawJam | undefined): RailTrafficJam | null {
  return raw ? { ...raw, trains: list<RailTrafficStuckTrain>(raw.trains) } : null;
}

function blockRails(raw: unknown, catalog: IGameDataCatalog): RailTrafficBlockRail[] {
  return list<{ name: string; direction: number; cx: number; cy: number; block: number }>(raw).map((rail) => {
    const size = catalog.getRailway?.(rail.name)?.footprints?.[rail.direction as SignalDirection];
    if (!size) throw new RailTrafficError(`No footprint for ${rail.name}:${rail.direction}`);
    return { name: rail.name, direction: rail.direction, tx: rail.cx - size.width / 2, ty: rail.cy - size.height / 2, block: rail.block };
  });
}

/** Places the module into headless Factorio, runs trains and returns the measured traffic. */
export async function runRailTraffic(job: RailTrafficJob, opts: RailTrafficRunOptions): Promise<RailTrafficResult> {
  assertJob(job);
  const install = locateFactorio();
  const controlLua = path.join(TOOL_DIR, 'lua', 'railTraffic.lua');
  const jobLua = `-- Generated by railTraffic.ts\nreturn ${toLua({ ...job, outputFile: RESULT_FILE, checkpointFile: CHECKPOINT_FILE })}\n`;
  const files = prepareWorkDir(opts.workDir, install, controlLua, jobLua, ['base', ...(job.elevatedRails ? ['elevated-rails'] : [])]);
  const ticks = Math.round((job.warmupMinutes + job.minutes) * TICKS_PER_MINUTE);
  const outcome = await runTestScenario(install, files, ticks + 600, opts.timeoutMs);
  const checkpoint = path.join(path.dirname(files.resultFile), 'partial.json');
  const kept = existsSync(checkpoint) ? `; numbers up to the last checkpoint: ${checkpoint}` : '';
  if (!existsSync(files.resultFile)) {
    throw new RailTrafficError(`${job.id}: Factorio wrote no result (exit=${outcome.exitCode}, timedOut=${outcome.timedOut})${kept}\n${outcome.logTail}`);
  }
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as Record<string, unknown>;
  if (raw.fatal) throw new RailTrafficError(`${job.id}: ${String(raw.fatal)}: ${String(raw.message)}${kept}`);

  const base = raw as unknown as RailTrafficResult;
  const seconds = simulationSeconds(files.logFile) ?? outcome.wallMs / 1000;
  const { blocks, ...rest } = base;
  return {
    ...rest,
    id: job.id,
    perRoute: list(base.perRoute),
    perEntry: list(base.perEntry),
    perWindow: list(base.perWindow),
    viaStops: list(base.viaStops),
    collisions: { ...base.collisions, first: list(base.collisions.first) },
    deadlock: jam(raw.deadlock as RawJam | undefined),
    blockedDuringClosure: jam(raw.blockedDuringClosure as RawJam | undefined),
    events: list<RailTrafficEventReport>(raw.events).map(eventReport),
    ticksPerSecond: seconds > 0 ? base.ticks / seconds : 0,
    wallMs: outcome.wallMs,
    ...(job.dumpBlocks && { blocks: blockRails(blocks, job.elevatedRails ? await loadSpaceAgeCatalog() : new VanillaCatalog()) }),
    warnings: list(base.warnings)
  };
}

/** The stand's minimal Node declarations have no `pid`. */
const PROCESS_ID = (process as unknown as { readonly pid: number }).pid;
let campaigns = 0;

/** Windows sometimes still holds files of a just closed game; a spare folder is no reason to lose the result. */
function removeQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // The folder stays until the next cleanup.
  }
}

/** Parallel runs. A failure of one job does not lose the rest: results follow the order of `jobs`. */
export async function runRailTrafficMany(jobs: readonly RailTrafficJob[], options: RailTrafficBatchOptions): Promise<RailTrafficOutcome[]> {
  const campaign = options.campaign?.replace(/[^\w.-]+/g, '_') || `${PROCESS_ID}-${campaigns++}`;
  const root = options.workRoot ?? path.join(TOOL_DIR, '.work', 'rail-traffic', campaign);
  const outcomes: RailTrafficOutcome[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const index = next++;
      const job = jobs[index]!;
      const simulated = (job.warmupMinutes + job.minutes) * TICKS_PER_MINUTE;
      const timeoutMs = options.timeoutMs ?? 120_000 + (simulated / MIN_TICKS_PER_SECOND) * 1000;
      const workDir = path.join(root, `${index}-${job.id.replace(/[^\w.-]+/g, '_')}`);
      let outcome: RailTrafficOutcome;
      try {
        outcome = { id: job.id, result: await runRailTraffic(job, { workDir, timeoutMs }) };
        if (options.workRoot === undefined) removeQuietly(workDir);
      } catch (error) {
        outcome = { id: job.id, error: error instanceof Error ? error.message : String(error) };
      }
      outcomes[index] = outcome;
      options.onOutcome?.(outcome, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency, jobs.length)) }, worker));
  if (options.workRoot === undefined && options.campaign === undefined && outcomes.every((outcome) => 'result' in outcome)) removeQuietly(root);
  return outcomes;
}
