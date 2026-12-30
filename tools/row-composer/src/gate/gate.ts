import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IGameDataCatalog } from '@fbs/ir';
import { ensureBaseline } from './baseline.js';
import { loadSources, unitsOf } from './copies.js';
import { REGULAR_MIN_MACHINES, reportDigest, writeReports } from './report.js';
import type { GateSummary } from './report.js';
import { GATE_REQUESTS } from './requests.js';
import { measureRequest } from './run.js';
import type { GateContext, RequestResult } from './run.js';

/** `npm run rows:gate`: baseline (cache), measurement of each request, third SHA in a fresh process, reports. */

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = path.resolve(toolDir, '..', '..');
export const GATE_DIR = path.join(toolDir, '.work', 'gate');

export async function gateContext(catalog: IGameDataCatalog): Promise<GateContext> {
  const sources = await loadSources(catalog);
  return { catalog, sources, units: unitsOf(sources, catalog), baseline: {} };
}

function childShas(ids: readonly string[]): Promise<Record<string, string>> {
  mkdirSync(GATE_DIR, { recursive: true });
  const file = path.join(GATE_DIR, 'child-ids.json');
  writeFileSync(file, JSON.stringify(ids));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=4096', path.join(repoRoot, 'node_modules', 'vite-node', 'vite-node.mjs'),
      path.join(toolDir, 'src', 'gate', 'shaChild.ts'), file], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.on('close', (code) => {
      try {
        resolve(JSON.parse(out.trim().split('\n').at(-1) ?? '') as Record<string, string>);
      } catch {
        reject(new Error(`SHA child exited ${code}: ${out.slice(-300)}`));
      }
    });
  });
}

export async function runGate(catalog: IGameDataCatalog, options: { refresh: boolean; only?: string[]; jobs: number }): Promise<{ summary: GateSummary; digest: string; results: RequestResult[] }> {
  const started = performance.now();
  const requests = options.only?.length ? GATE_REQUESTS.filter(({ id }) => options.only!.some((pattern) => id === pattern || id.includes(pattern))) : GATE_REQUESTS;
  const log = (line: string) => console.log(`${((performance.now() - started) / 1000).toFixed(0).padStart(4)} s ${line}`);
  const baseline = await ensureBaseline(requests, GATE_REQUESTS, catalog, { refresh: options.refresh, jobs: options.jobs, log });
  const baselineSeconds = (performance.now() - started) / 1000;
  const context = await gateContext(catalog);
  context.baseline = baseline.records;
  const results: RequestResult[] = [];
  for (const request of requests) {
    const result = await measureRequest(request, context);
    results.push(result);
    log(`${request.id}: ${result.status === 'hit' ? `hit ${result.kind} ${result.blueprint!.width}x${result.blueprint!.height}` : `miss ${result.reason}`} (${Math.round(result.ms.total!)} ms)`);
  }
  // Third SHA: a fresh process builds all hits from scratch.
  const hits = results.filter(({ status }) => status === 'hit');
  const shas = hits.length ? await childShas(hits.map(({ id }) => id)) : {};
  for (const result of hits) {
    const child = shas[result.id];
    result.determinism!.child = child;
    result.determinism!.same = result.determinism!.same && child === result.blueprint!.sha256;
    if (!result.determinism!.same) {
      result.status = 'miss';
      result.reason = 'NONDETERMINISTIC';
      result.detail = `fresh process ${child} vs ${result.blueprint!.sha256}`;
    }
  }
  const seconds = (performance.now() - started) / 1000;
  const summary = writeReports(GATE_DIR, results, { baselineKey: baseline.key, requests: requests.length, ms: { total: Math.round(seconds * 1000), baseline: Math.round(baselineSeconds * 1000) } });
  const digest = reportDigest(results);
  const { built, uneven, fivePlus } = summary.quality;
  log(`median area / floor ${built.areaPerFloor} (uneven rates ${uneven.areaPerFloor}), row share ${built.rowShare} (${uneven.rowShare}; ` +
    `${fivePlus.rowShare} on ${fivePlus.requests} blueprints of ${REGULAR_MIN_MACHINES}+ machines), straight belts ${built.straightBeltShare} (${uneven.straightBeltShare}), ` +
    `larger than the current composer ${built.larger}/${built.compared} (${uneven.larger}/${uneven.compared}), strategy p95 ${summary.ms.strategyP95} ms`);
  log(`done: built ${summary.built}/${summary.requests}, served ${summary.served}; metric A ${summary.metricA.hits}/${summary.metricA.of} (expected ${summary.metricA.expected}); ` +
    `metric B (distinct intents; distinct blueprints) ${Object.entries(summary.metricB).map(([kind, b]) => `${kind} ${b.distinctIntents.hits}/${b.distinctIntents.attempts}; ${b.distinctBlueprints}`).join(', ')}; uncoded ${summary.uncoded}; ` +
    `report digest (ms stripped) ${digest.slice(0, 16)}; ${GATE_DIR}`);
  log(`real generator coverage (no forced experiments): ${summary.strategyCoverage.served}/${summary.strategyCoverage.of} ` +
    `(distinct intents ${summary.strategyCoverage.distinctIntents.hits}/${summary.strategyCoverage.distinctIntents.attempts}); ` +
    `misses: ${Object.entries(summary.strategyCoverage.reasons).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  return { summary, digest, results };
}
