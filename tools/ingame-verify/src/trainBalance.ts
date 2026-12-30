import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from './factorio.js';
import { RESEARCH_PRESETS, toLua } from './job.js';

/** A station in a block. Rectangle `x1..y2` covers its equipment, `queue…` — the whole siding. Coordinates in field tiles. */
export interface BalanceSite {
  station: string;
  mode: 'load' | 'unload' | 'fuel';
  kind: 'item' | 'fluid';
  resource: string;
  /** Planned flow of the loading station. */
  rate: number;
  places: number;
  /** Train limit that IR does not have: the stand sets it by script. */
  limit?: number;
  /** Minutes during which the unloading station gives out nothing: its buffer fills and trains wait. */
  pausedFrom?: number;
  pausedTo?: number;
  x1: number; y1: number; x2: number; y2: number;
  queueX1: number; queueY1: number; queueX2: number; queueY2: number;
  powerX: number; powerY: number;
}

/** A train appears nose north on a straight track section of its loading station as soon as it is free. */
export interface BalanceTrain {
  flow: string;
  front: number; wagons: number; rear: number;
  wagon: string;
  /** Schedule records verbatim from the blueprint string. */
  records: unknown;
  x: number; y: number;
  /** Not before this tick. */
  at: number;
}

export interface BalanceJob {
  id: string;
  cell: string;
  sidings: string;
  pitch: number; columns: number; rows: number;
  /** Axis of the double track in the first cell. */
  axisX: number; axisY: number;
  sites: BalanceSite[];
  trains: BalanceTrain[];
  fuel: string;
  /** Fuel items in a locomotive at start. */
  startFuel: number;
  brakingBonus: number;
  sampleTicks: number;
  minutes: number;
}

interface Stops { count: number; ticks: number; longest: number }

export interface BalanceResult {
  factorioVersion: string;
  ticks: number;
  built: number;
  trains: number;
  lastSpawnTick?: number;
  /** Delivered by each station since start, every 10 minutes. */
  windows: Array<{ tick: number; delivered: number[] }>;
  /** `waited` — standing on the way, `clean` — trips no signal slowed. Time in ticks. */
  trips: Array<{ from: string; to: string; count: number; ticks: number; waited: number; clean: number; clean_ticks: number }>;
  visits: Array<{ station: string; count: number; ticks: number; longest: number }>;
  sites: Array<{ station: string; delivered: number; refused: number; occupied: number }>;
  minFuelMJ: number[];
  dryTicks: number;
  noPath: number;
  deadlock?: { tick: number; x: number; y: number; state: string };
  /** Positions of all trains at the first five stops on the main track longer than 15 s. */
  notes: Array<{ tick: number; trains: Array<{ x: number; y: number; state: string; to: string; here: boolean }> }>;
  /** All stops on the main track and those during which the destination station track was full. */
  mainStops: Stops;
  fullStops: Stops;
  wallMs: number;
}

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function runTrainBalance(job: BalanceJob, timeoutMs = 900_000): Promise<BalanceResult> {
  const workDir = path.join(TOOL_DIR, '.work', 'train-balance', job.id.replace(/[^\w.-]+/g, '_'));
  const jobLua = `return ${toLua({ ...job, research: RESEARCH_PRESETS['engine-model'], outputFile: RESULT_FILE })}\n`;
  const files = prepareWorkDir(workDir, locateFactorio(), path.join(TOOL_DIR, 'lua', 'trainBalance.lua'), jobLua, ['base']);
  const outcome = await runTestScenario(locateFactorio(), files, Math.round(job.minutes * 3600) + 600, timeoutMs);
  if (!existsSync(files.resultFile)) {
    throw new Error(`${job.id}: Factorio wrote no result (exit=${outcome.exitCode}, timedOut=${outcome.timedOut})\n${outcome.logTail}`);
  }
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as BalanceResult & { fatal?: string; message?: string };
  if (raw.fatal) throw new Error(`${job.id}: ${raw.fatal}: ${raw.message ?? ''}`);
  rmSync(workDir, { recursive: true, force: true });
  // An empty Lua table arrives as {}.
  const list = <T>(values: T[]): T[] => (Array.isArray(values) ? values : []);
  return { ...raw, trips: list(raw.trips), visits: list(raw.visits), minFuelMJ: list(raw.minFuelMJ), notes: list(raw.notes), wallMs: outcome.wallMs };
}
