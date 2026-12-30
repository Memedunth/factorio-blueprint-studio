/**
 * Validator benchmark: TypeScript (`LaneFlowValidationRule`, `SteadyStateOverdrawRule`, `BeltRoutingRule`,
 * `WarmupTimeRule`, `ThroughputValidationRule`) against Rust (native and WASM in Node) on the same scenarios. Median of
 * 5 runs. Before measuring checks WASM against all recorded cases; `--wasm-only` — only the check.
 *
 * Run: `npm run validators:bench`. Report — `tools/validator-parity/.work/bench.md` and `bench.json`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { VanillaCatalog } from '@fbs/data';
import {
  BeltRoutingRule, defaultWarmupLimitSec, encodeValidatorInput, EngineOrchestrator, LaneFlowValidationRule,
  SteadyStateOverdrawRule, ThroughputValidationRule, WarmupTimeRule
} from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { SCENARIOS as BENCH_SCENARIOS } from '../../engine-bench/src/scenarios.js';
import { SCENARIOS as INGAME_SCENARIOS } from '../../ingame-verify/src/scenarios.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../validators-wasm/src/index.js';
import {
  compareBeltRoutingOutputs, compareLaneFlowOutputs, compareSteadyStateOutputs, compareThroughputOutputs,
  compareWarmupOutputs, readRecords
} from './format.js';
import type { RecordedCase } from './format.js';

const RUNS = 5;
const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(toolDir, '../..');
const casesDir = path.join(toolDir, 'cases');
const workDir = path.join(toolDir, '.work');

const BENCH_IDS = [
  'labs-silo-main-bus',
  'research5-blue-main-bus',
  'research1-yellow-main-bus',
  'pu10-red-main-bus',
  'spm60-red-main-bus-dauto',
  'web-preset-main-bus-dauto',
  'research5-blue-compact',
  'research1-yellow-compact',
  'labs-rp01-red-compact',
  'pu2-yellow-compact-d1',
  'pu2-red-compact-d1',
  'research1-red-compact'
];

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const round2 = (v: number) => Math.round(v * 100) / 100;

const wasm = loadValidatorsModule();
if (!wasm) throw new Error('WASM validators are not built yet. Run npm run validators:wasm');
const openKernel = createWasmValidatorKernel(wasm);

const catalog = new VanillaCatalog();
const laneRule = new LaneFlowValidationRule();
const steadyRule = new SteadyStateOverdrawRule();
const beltRule = new BeltRoutingRule();
const warmupRule = new WarmupTimeRule();
const throughputRule = new ThroughputValidationRule();

// Load all recorded .bin.gz files and verify 0 WASM mismatches on every single case.
const allFiles = readdirSync(casesDir).filter((f) => f.endsWith('.bin.gz')).sort();
const casesByFile = new Map<string, RecordedCase[]>();
let totalCases = 0;
let totalWasmMismatches = 0;

for (const file of allFiles) {
  const recs = [...readRecords(gunzipSync(readFileSync(path.join(casesDir, file))))];
  casesByFile.set(file, recs);
  for (const c of recs) {
    totalCases++;
    const session = openKernel(c.inInts, c.inFloats)!;
    const lfErr = compareLaneFlowOutputs(c.laneFlow, session.laneFlow());
    if (lfErr) {
      totalWasmMismatches++;
      console.error(`WASM lane_flow mismatch on ${file} (${c.name}): ${lfErr}`);
    }

    const checks: Array<[string, string | undefined]> = [
      ['steady_state', compareSteadyStateOutputs(c.steadyState, session.steadyState())],
      ['belt_routing', compareBeltRoutingOutputs(c.beltRouting, session.beltRouting!())],
      ['warmup', compareWarmupOutputs(c.warmup, session.warmup!(defaultWarmupLimitSec))],
      ['warmup (limit 0)', compareWarmupOutputs(c.warmupAll, session.warmup!(0))],
      ['throughput', compareThroughputOutputs(c.throughput, session.throughput!())]
    ];
    for (const [rule, err] of checks) {
      if (!err) continue;
      totalWasmMismatches++;
      console.error(`WASM ${rule} mismatch on ${file} (${c.name}): ${err}`);
    }
  }
}
console.log(`WASM parity check: ${totalCases} cases across ${allFiles.length} files, ${totalWasmMismatches} mismatches`);
if (totalWasmMismatches > 0) process.exitCode = 1;
if (process.argv.includes('--wasm-only')) process.exit(totalWasmMismatches > 0 ? 1 : 0);

// Build live blueprints for TS timing on representative scenarios + utility-science-pack-main-bus.
const liveTargets: Array<{ caseName: string; label: string; bp: SpatialBlueprintIR }> = [];
for (const id of BENCH_IDS) {
  console.log(`Building live blueprint: ${id}...`);
  const sc = BENCH_SCENARIOS.find((s) => s.id === id)!;
  const { artifact } = await new EngineOrchestrator().run(sc.intent, catalog);
  liveTargets.push({ caseName: `bench:${id}`, label: id, bp: artifact.blocks[0]!.spatial });
}
{
  console.log('Building live blueprint: utility-science-pack-main-bus...');
  const utilBus = INGAME_SCENARIOS.find((s) => s.id === 'utility-science-pack-main-bus')!;
  const { artifact } = await new EngineOrchestrator().run(utilBus.intent!, catalog);
  liveTargets.push({
    caseName: 'ingame:utility-science-pack-main-bus',
    label: 'utility-science-pack-main-bus',
    bp: artifact.blocks[0]!.spatial
  });
}

// JIT warmup
for (let i = 0; i < 2; i++) {
  for (const { bp } of liveTargets.slice(0, 3)) {
    laneRule.validate(bp, catalog);
    steadyRule.validate(bp, catalog);
    beltRule.validate(bp, catalog);
    warmupRule.validate(bp, catalog);
    throughputRule.validate(bp, catalog);
    encodeValidatorInput(bp, catalog);
  }
}

const RULES = ['lane', 'steady', 'belt', 'warmup', 'throughput'] as const;
type Rule = (typeof RULES)[number];
type PerRule = Record<Rule, number>;

interface BenchRow {
  id: string;
  entities: number;
  ts: PerRule;
  flattenMs: number;
  nativeParseMs: number;
  native: PerRule;
  wasmParseMs: number;
  wasm: PerRule;
}

const benchFile = path.join(casesDir, 'engine-bench.bin.gz');
const ingameFile = path.join(casesDir, 'ingame-verify.bin.gz');
const benchRecs = casesByFile.get('engine-bench.bin.gz')!;
const ingameRecs = casesByFile.get('ingame-verify.bin.gz')!;
const recMap = new Map<string, RecordedCase>([
  ...benchRecs.map((c) => [c.name, c] as const),
  ...ingameRecs.map((c) => [c.name, c] as const)
]);

const caseNamesArg = liveTargets.flatMap(({ caseName }) => ['--case', caseName]);
const cargoBin = process.platform === 'win32'
  ? path.join(process.env.USERPROFILE ?? '', '.cargo', 'bin', 'cargo.exe')
  : 'cargo';
const cargoCmd = existsSync(cargoBin) ? cargoBin : 'cargo';

interface NativeTimes {
  id: string;
  cases: number;
  parseMs: number;
  laneFlowMs: number;
  steadyStateMs: number;
  beltRoutingMs: number;
  warmupMs: number;
  throughputMs: number;
  maxExactDiff: number;
  maxFixed3Diff: number;
  maxFixed4Diff: number;
}
const runNative = (files: readonly string[]) => execFileSync(
  cargoCmd,
  ['run', '--quiet', '--release', '-p', 'fbs-validators', '--example', 'validators_bench', '--', ...files],
  { encoding: 'utf8', cwd: rootDir, maxBuffer: 1 << 24 }
).trim().split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as NativeTimes);

const nativeByCase = new Map(runNative([benchFile, ingameFile, ...caseNamesArg]).map((t) => [t.id, t] as const));

const rows: BenchRow[] = [];
for (const { caseName, label, bp } of liveTargets) {
  const rec = recMap.get(caseName);
  if (!rec) throw new Error(`Missing recorded case ${caseName}`);
  const ts: Record<Rule, number[]> = { lane: [], steady: [], belt: [], warmup: [], throughput: [] };
  const wasmRuns: Record<Rule, number[]> = { lane: [], steady: [], belt: [], warmup: [], throughput: [] };
  const flattenRuns: number[] = [];
  const wasmParseRuns: number[] = [];
  const time = (into: number[], run: () => unknown) => {
    const t0 = performance.now();
    run();
    into.push(performance.now() - t0);
  };

  for (let r = 0; r < RUNS; r++) {
    time(ts.lane, () => laneRule.validate(bp, catalog));
    time(ts.steady, () => steadyRule.validate(bp, catalog));
    time(ts.belt, () => beltRule.validate(bp, catalog));
    time(ts.warmup, () => warmupRule.validate(bp, catalog));
    time(ts.throughput, () => throughputRule.validate(bp, catalog));
    time(flattenRuns, () => encodeValidatorInput(bp, catalog));
    let session!: NonNullable<ReturnType<typeof openKernel>>;
    time(wasmParseRuns, () => { session = openKernel(rec.inInts, rec.inFloats)!; });
    time(wasmRuns.lane, () => session.laneFlow());
    time(wasmRuns.steady, () => session.steadyState());
    time(wasmRuns.belt, () => session.beltRouting!());
    time(wasmRuns.warmup, () => session.warmup!(defaultWarmupLimitSec));
    time(wasmRuns.throughput, () => session.throughput!());
  }

  const nat = nativeByCase.get(caseName)!;
  const medians = (runs: Record<Rule, number[]>): PerRule =>
    Object.fromEntries(RULES.map((rule) => [rule, median(runs[rule])])) as PerRule;
  rows.push({
    id: label,
    entities: bp.entities.length,
    ts: medians(ts),
    flattenMs: median(flattenRuns),
    nativeParseMs: nat.parseMs,
    native: {
      lane: nat.laneFlowMs, steady: nat.steadyStateMs, belt: nat.beltRoutingMs, warmup: nat.warmupMs, throughput: nat.throughputMs
    },
    wasmParseMs: median(wasmParseRuns),
    wasm: medians(wasmRuns)
  });
}

// File-level totals for every recorded case
const rejectedFile = path.join(casesDir, 'rejected-candidates.bin.gz');
const syntheticFile = path.join(casesDir, 'synthetic-edge-cases.bin.gz');
const fileTotals = runNative([benchFile, ingameFile, rejectedFile, syntheticFile]);

const ratio = (a: number, b: number) => (b > 0 ? `×${(a / b).toFixed(1)}` : '—');
const sum = (pick: (r: BenchRow) => number) => rows.reduce((s, r) => s + pick(r), 0);
const triple = (v: PerRule) => RULES.map((rule) => round2(v[rule])).join(' / ');
const total = (pick: (r: BenchRow) => PerRule) => Object.fromEntries(RULES.map((rule) => [rule, sum((r) => pick(r)[rule])])) as PerRule;

const mdLines = [
  `Machine: ${cpus()[0]?.model ?? '?'} × ${cpus().length}, Node ${process.version}; median of ${RUNS} runs, ms.`,
  `Cases checked: ${totalCases} (${allFiles.join(', ')}), WASM mismatches: ${totalWasmMismatches}.`,
  'Rule columns: LaneFlow / SteadyState / BeltRouting / Warmup / Throughput. Input parsing (parse) and TS flatten are separate.',
  '',
  '| Scenario | Entities | TS | Rust native | WASM in Node | parse WASM | flatten TS | BeltRouting TS / WASM | Warmup TS / WASM | Throughput TS / WASM |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...rows.map((r) =>
    `| ${r.id} | ${r.entities} | ${triple(r.ts)} | ${triple(r.native)} | ${triple(r.wasm)} | ${round2(r.wasmParseMs)} | `
    + `${round2(r.flattenMs)} | ${ratio(r.ts.belt, r.wasm.belt)} | ${ratio(r.ts.warmup, r.wasm.warmup)} | `
    + `${ratio(r.ts.throughput, r.wasm.throughput)} |`
  ),
  `| **total (${rows.length} scenarios)** | — | ${triple(total((r) => r.ts))} | ${triple(total((r) => r.native))} | `
  + `${triple(total((r) => r.wasm))} | ${round2(sum((r) => r.wasmParseMs))} | ${round2(sum((r) => r.flattenMs))} | `
  + `${ratio(sum((r) => r.ts.belt), sum((r) => r.wasm.belt))} | ${ratio(sum((r) => r.ts.warmup), sum((r) => r.wasm.warmup))} | `
  + `${ratio(sum((r) => r.ts.throughput), sum((r) => r.wasm.throughput))} |`,
  '',
  'Full sets (Rust native, median of 5 runs):',
  ...fileTotals.map((f) => `- ${f.id} (${f.cases} cases): LaneFlow ${round2(f.laneFlowMs)} ms, SteadyState ${round2(f.steadyStateMs)} ms, `
    + `BeltRouting ${round2(f.beltRoutingMs)} ms, Warmup ${round2(f.warmupMs)} ms, Throughput ${round2(f.throughputMs)} ms, `
    + `parse ${round2(f.parseMs)} ms `
    + `(maxExactDiff=${f.maxExactDiff.toExponential(2)}, maxFixed3Diff=${f.maxFixed3Diff.toExponential(2)}, maxFixed4Diff=${f.maxFixed4Diff.toExponential(2)})`)
];

mkdirSync(workDir, { recursive: true });
writeFileSync(path.join(workDir, 'bench.md'), `${mdLines.join('\n')}\n`);
writeFileSync(path.join(workDir, 'bench.json'), `${JSON.stringify({ totalCases, totalWasmMismatches, rows, fileTotals }, null, 2)}\n`);
console.log(`\n${mdLines.join('\n')}`);
