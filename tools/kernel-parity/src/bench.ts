/**
 * Measurement of the route search module: TypeScript in the engine itself against the Rust kernel (native and WASM in
 * Node) on the same cases. Each number is the median of 5 runs; runs go one after another in one container.
 *
 * - TypeScript: total time of `CompactCorridor.search` calls over a scenario run (the engine works as usual, only with a
 *   clock around `search`); the blueprint hash must match the recording.
 * - Rust native: `cargo run --release --example replay_bench` — state changes and searches from the recordings.
 * - WASM in Node: the same recordings through `KernelCorridor` (`npm run kernel:wasm`), including copying arrays into
 *   WASM memory. The output of each search is checked against the recording (WASM parity).
 *
 * Run: `npm run kernel:bench [-- --no-ts]`. Report — `tools/kernel-parity/.work/bench.md` and `bench.json`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import { loadKernelModule } from '../../kernel-wasm/src/index.js';
import type { WasmKernel } from '../../kernel-wasm/src/index.js';
import { SCENARIOS } from '../../engine-bench/src/scenarios.js';
import { readRecords, SearchInt, Status, Tag } from './format.js';
import type { RecordEntry } from './format.js';
import { PARITY_SCENARIOS, timeModule } from './hook.js';

const RUNS = 5;
const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(toolDir, '../..');
const casesDir = path.join(toolDir, 'cases');
const workDir = path.join(toolDir, '.work');

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const round = (value: number) => Math.round(value * 10) / 10;

const args = process.argv.slice(2);
const ids = PARITY_SCENARIOS.filter((id) => existsSync(path.join(casesDir, `${id}.bin.gz`)));
const recordings = new Map<string, RecordEntry[]>(ids.map((id) => [id, [...readRecords(gunzipSync(readFileSync(path.join(casesDir, `${id}.bin.gz`))))]]));

/** What the recordings cover: search statuses and modes. */
function coverage(entries: readonly RecordEntry[]): Record<string, number> {
  const counts: Record<string, number> = { searches: 0, found: 0, none: 0, exhausted: 0, fluid: 0, relaxed: 0, crossable: 0,
    landingGaps: 0, window: 0, cells: 0, extraCost: 0, cleanup: 0, preferTunnels: 0 };
  for (const entry of entries) {
    if (entry.tag !== Tag.Search) continue;
    const { ints, output } = entry.search;
    counts.searches!++;
    counts[output[0] === Status.Found ? 'found' : output[0] === Status.Exhausted ? 'exhausted' : 'none']!++;
    if (ints[SearchInt.Kind]) counts.fluid!++;
    if (ints[SearchInt.Relaxed]) counts.relaxed!++;
    if (ints[SearchInt.Crossable] === 1) counts.crossable!++;
    if (ints[SearchInt.Crossable] === 2) counts.landingGaps!++;
    if (ints[SearchInt.HasWindow]) counts.window!++;
    if (ints[SearchInt.HasCells]) counts.cells!++;
    if (ints[SearchInt.Costs]) counts.extraCost!++;
    if (ints[SearchInt.Cleanup]) counts.cleanup!++;
    if (ints[SearchInt.PreferTunnels]) counts.preferTunnels!++;
  }
  return counts;
}

/** One run of recordings through WASM; returns time and number of mismatches with the recording. */
function replayWasm(kernel: WasmKernel, entries: readonly RecordEntry[]): { ms: number; mismatches: number } {
  const corridors: InstanceType<WasmKernel['KernelCorridor']>[] = [];
  let mismatches = 0;
  const started = performance.now();
  for (const entry of entries) {
    if (entry.tag === Tag.Corridor) corridors[entry.id] = new kernel.KernelCorridor(entry.width, entry.height, entry.columns);
    else if (entry.tag === Tag.Diff) corridors[entry.id]!.apply(entry.array, entry.indices, entry.values);
    else {
      const { corridor, ints, floats, output } = entry.search;
      const actual = corridors[corridor]!.search(ints, floats);
      if (actual.length !== output.length || actual.some((value, index) => value !== output[index])) mismatches++;
    }
  }
  const ms = performance.now() - started;
  for (const corridor of corridors) corridor?.free();
  return { ms, mismatches };
}

interface Row { id: string; searches: number; ts?: number[]; compose?: number[]; native?: number; nativeSearch?: number; nativeRuns?: number[]; wasm?: number[]; wasmMismatches: number }
const rows = new Map<string, Row>(ids.map((id) => [id, { id, searches: coverage(recordings.get(id)!).searches!, wasmMismatches: 0 }]));

// 1. TypeScript in the engine.
if (!args.includes('--no-ts')) {
  const catalog = new VanillaCatalog();
  // JIT warm-up, as in `tools/engine-bench/probes/speed.ts`.
  await new EngineOrchestrator().run(SCENARIOS.find(({ id }) => id === 'automation-pack-red-compact')!.intent, catalog);
  for (const id of ids) {
    const row = rows.get(id)!;
    row.ts = [];
    row.compose = [];
    for (let run = 0; run < RUNS; run++) {
      const timing = await timeModule(id, catalog);
      if (timing.searches !== row.searches) throw new Error(`${id}: ${timing.searches} searches, recording has ${row.searches}`);
      row.ts.push(timing.ms);
      row.compose.push(timing.composeMs);
    }
    console.log(`ts ${id}: ${row.ts.map(Math.round).join(' ')} ms; compose ${row.compose.map(Math.round).join(' ')} ms`);
  }
}

// 2. Rust native.
const native = execFileSync('cargo', ['run', '--quiet', '--release', '-p', 'fbs-kernel', '--example', 'replay_bench', '--',
  ...ids.map((id) => path.join(casesDir, `${id}.bin.gz`))], { encoding: 'utf8', cwd: rootDir, maxBuffer: 1 << 24 });
for (const line of native.trim().split('\n')) {
  const parsed = JSON.parse(line) as { id: string; ms: number; searchMs: number; allMs: number[] };
  const row = rows.get(parsed.id);
  if (!row) continue;
  row.native = parsed.ms;
  row.nativeSearch = parsed.searchMs;
  row.nativeRuns = parsed.allMs;
  console.log(`native ${parsed.id}: ${parsed.allMs.join(' ')} ms`);
}

// 3. WASM in Node.
const kernel = loadKernelModule();
if (!kernel) throw new Error('no WASM build: run npm run kernel:wasm first');
replayWasm(kernel, recordings.get(ids[0]!)!); // warm-up
for (const id of ids) {
  const row = rows.get(id)!;
  row.wasm = [];
  for (let run = 0; run < RUNS; run++) {
    const { ms, mismatches } = replayWasm(kernel, recordings.get(id)!);
    row.wasm.push(ms);
    row.wasmMismatches = Math.max(row.wasmMismatches, mismatches);
  }
  console.log(`wasm ${id}: ${row.wasm.map(Math.round).join(' ')} ms, mismatches ${row.wasmMismatches}`);
}

// WASM parity on extra recordings (not measured), e.g. `landing-gaps` corridors.
const extras = readdirSync(casesDir).filter((file) => file.endsWith('.bin.gz') && !ids.some((id) => file === `${id}.bin.gz`)).sort();
const extraLines = extras.map((file) => {
  const entries = [...readRecords(gunzipSync(readFileSync(path.join(casesDir, file))))];
  const { mismatches } = replayWasm(kernel, entries);
  if (mismatches) process.exitCode = 1;
  return `- ${file}: WASM mismatches ${mismatches}; ${JSON.stringify(coverage(entries))}`;
});

const table = [...rows.values()];
const sum = (pick: (row: Row) => number | undefined) => table.reduce((total, row) => total + (pick(row) ?? NaN), 0);
const ts = (row: Row) => row.ts && median(row.ts);
const wasm = (row: Row) => row.wasm && median(row.wasm);
const ratio = (a: number | undefined, b: number | undefined) => (a && b ? `×${(a / b).toFixed(1)}` : '—');
const compose = (row: Row) => row.compose && median(row.compose);
/** Stage estimate if the TS module is replaced by the WASM kernel with no state sync cost: compose − TS + WASM. */
const projected = (row: Row) => (compose(row) === undefined || ts(row) === undefined || wasm(row) === undefined
  ? undefined : compose(row)! - ts(row)! + wasm(row)!);
const lines = [
  `Machine: ${cpus()[0]?.model ?? '?'} × ${cpus().length}, Node ${process.version}; median of ${RUNS} runs, ms.`,
  '',
  '| Scenario | Searches | TypeScript | Rust native | WASM in Node | TS / native | TS / WASM | WASM mismatches |',
  '|---|---:|---:|---:|---:|---:|---:|---:|',
  ...table.map((row) => `| ${row.id} | ${row.searches} | ${ts(row) === undefined ? '—' : Math.round(ts(row)!)} | ${round(row.native ?? NaN)} | `
    + `${round(wasm(row) ?? NaN)} | ${ratio(ts(row), row.native)} | ${ratio(ts(row), wasm(row))} | ${row.wasmMismatches} |`),
  `| **total** | ${sum((row) => row.searches)} | ${Math.round(sum(ts))} | ${round(sum((row) => row.native))} | ${round(sum(wasm))} | `
    + `${ratio(sum(ts), sum((row) => row.native))} | ${ratio(sum(ts), sum(wasm))} | ${sum((row) => row.wasmMismatches)} |`,
  '',
  'The `compose` stage in the same TypeScript runs (median) and the stage estimate with the WASM kernel (compose − TS + WASM, without',
  'the cost of synchronizing corridor state):',
  '',
  '| Scenario | compose, ms | module share | compose with WASM, estimate | stage gain |',
  '|---|---:|---:|---:|---:|',
  ...table.map((row) => `| ${row.id} | ${Math.round(compose(row) ?? NaN)} | ${((ts(row) ?? NaN) / (compose(row) ?? NaN) * 100).toFixed(0)} % | `
    + `${Math.round(projected(row) ?? NaN)} | ${ratio(compose(row), projected(row))} |`),
  `| **total** | ${Math.round(sum(compose))} | ${(sum(ts) / sum(compose) * 100).toFixed(0)} % | ${Math.round(sum(projected))} | `
    + `${ratio(sum(compose), sum(projected))} |`,
  '',
  'Recording coverage:',
  '',
  ...table.map((row) => `- ${row.id}: ${JSON.stringify(coverage(recordings.get(row.id)!))}`),
  ...extraLines
];
mkdirSync(workDir, { recursive: true });
writeFileSync(path.join(workDir, 'bench.md'), `${lines.join('\n')}\n`);
writeFileSync(path.join(workDir, 'bench.json'), `${JSON.stringify(table, null, 2)}\n`);
console.log(`\n${lines.join('\n')}`);
if (table.some((row) => row.wasmMismatches > 0)) process.exitCode = 1;
