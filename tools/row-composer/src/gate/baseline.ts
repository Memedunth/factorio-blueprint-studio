import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IGameDataCatalog } from '@fbs/ir';
import type { GateRequest } from './requests.js';

/**
 * Gate baseline: the current compact composer (`EngineOrchestrator` without layout strategies) on every request of set
 * H, one process per request with a 300 s limit, several processes side by side. Cache —
 * `tools/row-composer/gate/baseline.json` (in git), key — `packages/engine` without `src/rows` and `packages/data` at
 * HEAD plus the catalog version (the current composer does not import rows, guarded by
 * `tests/invariants/row-gate.test.ts`); a request record is taken from the cache only if its intent hash also matched.
 * `--refresh-baseline` drops the cache.
 */

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = path.resolve(toolDir, '..', '..');
export const BASELINE_FILE = path.join(toolDir, 'gate', 'baseline.json');
export const BASELINE_TIMEOUT_MS = 300_000;
/** Part of the engine the baseline does not depend on. */
export const ROWS_DIR = 'packages/engine/src/rows/';

export interface BaselineRecord {
  id: string;
  intentHash: string;
  status: 'built' | 'failed' | 'timeout';
  error?: string;
  area?: number;
  entities?: number;
  width?: number;
  height?: number;
  blocks?: number;
  errors?: number;
  warnings?: number;
  /** Lower bound of the area of the current composer's plan (`floorTiles`, tiles). */
  floor?: number;
  regularity?: { machineCount: number; rowShare: number; axesPerMachine: number; straightBeltShare: number };
  sha256?: string;
  ms: number;
}

export interface BaselineKey {
  /** Hash of the engine file list without rows. */
  engineTree: string;
  dataTree: string;
  catalogVersion: string;
}

export interface BaselineFile {
  key: BaselineKey;
  records: Record<string, BaselineRecord>;
}

export const intentHash = (request: GateRequest) => createHash('sha256').update(JSON.stringify(request.intent)).digest('hex').slice(0, 16);

export function baselineKey(catalog: IGameDataCatalog): BaselineKey {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  const engine = git('ls-tree', '-r', 'HEAD', 'packages/engine').split('\n').filter((line) => !line.includes(`\t${ROWS_DIR}`));
  return { engineTree: createHash('sha256').update(engine.join('\n')).digest('hex'), dataTree: git('rev-parse', 'HEAD:packages/data'), catalogVersion: catalog.version };
}

const sameKey = (a: BaselineKey, b: BaselineKey) => a.engineTree === b.engineTree && a.dataTree === b.dataTree && a.catalogVersion === b.catalogVersion;

export function readBaseline(key: BaselineKey): BaselineFile {
  if (existsSync(BASELINE_FILE)) {
    const file = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as BaselineFile;
    if (sameKey(file.key, key)) return file;
  }
  return { key, records: {} };
}

/** Records in the order of set H: the file does not depend on the order in which processes finish. */
export function writeBaseline(file: BaselineFile, order: readonly GateRequest[]) {
  const records = Object.fromEntries(order.flatMap(({ id }) => (file.records[id] ? [[id, file.records[id]!]] : [])));
  writeFileSync(BASELINE_FILE, `${JSON.stringify({ key: file.key, records }, null, 1)}\n`);
}

/** One request in a separate process (`baselineChild.ts`): the result is the last stdout line as JSON. */
function runChild(request: GateRequest): Promise<BaselineRecord> {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--max-old-space-size=6144', path.join(repoRoot, 'node_modules', 'vite-node', 'vite-node.mjs'),
      path.join(toolDir, 'src', 'gate', 'baselineChild.ts'), request.id], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    const timer = setTimeout(() => child.kill(), BASELINE_TIMEOUT_MS);
    child.on('close', () => {
      clearTimeout(timer);
      const ms = Math.round(performance.now() - started);
      const line = out.trim().split('\n').at(-1) ?? '';
      try {
        const parsed = JSON.parse(line) as BaselineRecord;
        resolve({ ...parsed, id: request.id, intentHash: intentHash(request) });
      } catch {
        resolve(ms >= BASELINE_TIMEOUT_MS - 1_000
          ? { id: request.id, intentHash: intentHash(request), status: 'timeout', ms }
          : { id: request.id, intentHash: intentHash(request), status: 'failed', error: `child: ${(err || out).trim().split('\n').slice(-2).join(' ').slice(0, 200)}`, ms });
      }
    });
  });
}

/**
 * Baseline records for `requests`: from the cache if the key and intent hash matched, otherwise a process run. The cache
 * is rewritten after every request, so an interrupted run continues where it stopped.
 */
export async function ensureBaseline(requests: readonly GateRequest[], all: readonly GateRequest[], catalog: IGameDataCatalog,
  options: { refresh: boolean; jobs: number; log?: (line: string) => void }): Promise<BaselineFile> {
  const key = baselineKey(catalog);
  const file = options.refresh ? { key, records: {} } : readBaseline(key);
  const missing = requests.filter((request) => file.records[request.id]?.intentHash !== intentHash(request));
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const request = missing[next++]!;
      const record = await runChild(request);
      file.records[request.id] = record;
      writeBaseline(file, all);
      options.log?.(`baseline ${request.id}: ${record.status}${record.area ? ` ${record.area} tiles` : ''} ${record.ms} ms`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.jobs) }, worker));
  return file;
}
