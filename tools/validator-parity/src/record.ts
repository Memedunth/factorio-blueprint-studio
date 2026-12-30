/**
 * Records inputs and outputs of the five TypeScript validation rules (`LaneFlowValidationRule`,
 * `SteadyStateOverdrawRule`, `BeltRoutingRule`, `WarmupTimeRule` — with the default limit and with limit 0,
 * `ThroughputValidationRule`) into `tools/validator-parity/cases/*.bin.gz`:
 * - `engine-bench.bin.gz`: all 41 scenarios of the quality scoreboard (`tools/engine-bench`);
 * - `ingame-verify.bin.gz`: all stand scenarios (`tools/ingame-verify`, including the module variants);
 * - `rejected-candidates.bin.gz`: real rejected / non-converged candidates from composer runs;
 * - `synthetic-edge-cases.bin.gz`: synthetic edge cases for diagnostic codes;
 * - `catalyst-loops.bin.gz`: blocks with catalyst loops (`catalystLoops.ts`), each with its own catalog.
 *
 * Run: `npm run validators:record` (synthetic only — `-- --only-synthetic`, loops only — `-- --only-loops`)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { VanillaCatalog } from '@fbs/data';
import {
  BeltRoutingRule, BlueprintValidationError, defaultWarmupLimitSec, encodeValidatorInput, EngineOrchestrator,
  LaneFlowValidationRule, SteadyStateOverdrawRule, WarmupTimeRule
} from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { SCENARIOS as BENCH_SCENARIOS } from '../../engine-bench/src/scenarios.js';
import { SCENARIOS as INGAME_SCENARIOS } from '../../ingame-verify/src/scenarios.js';
import type { VerifyScenario } from '../../ingame-verify/src/scenarios.js';
import {
  encodeBeltRoutingExpected, encodeLaneFlowExpected, encodeSteadyStateExpected, encodeThroughputExpected,
  encodeWarmupExpected
} from './expected.js';
import { RecordWriter } from './format.js';
import { buildCatalystLoopCases } from './catalystLoops.js';
import { buildSyntheticCases, buildThroughputCases, buildWarmupCases } from './synthetic.js';

const casesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cases');
mkdirSync(casesDir, { recursive: true });

const vanilla = new VanillaCatalog();
const catalog = vanilla;

function canonicalIntentKey(intent: ProductionIntent): string {
  const targets = intent.targets
    ? intent.targets.map((t) => ({ itemId: t.itemId, rate: t.ratePerSec ?? t.ratePerSecond ?? 0 }))
    : intent.targetItem
      ? [{ itemId: intent.targetItem, rate: intent.targetRate ?? 0 }]
      : [];
  const opts = Object.entries(intent.options)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({
    layoutMode: intent.layoutMode ?? 'modular',
    targets,
    options: opts
  });
}

/** Each case with its own catalog, or the vanilla one. */
function writePack(fileName: string, cases: Array<{ name: string; bp: SpatialBlueprintIR; catalog?: IGameDataCatalog }>): void {
  const writer = new RecordWriter();
  let lfIssues = 0;
  let ssIssues = 0;
  let ssFallback = 0;
  let brIssues = 0;
  let wuIssues = 0;
  let wuFindings = 0;
  let tpIssues = 0;
  for (const { name, bp, catalog: own } of cases) {
    const catalog = own ?? vanilla;
    const tables = encodeValidatorInput(bp, catalog);
    const laneFlow = encodeLaneFlowExpected(bp, catalog, tables);
    const steadyState = encodeSteadyStateExpected(bp, catalog, tables);
    lfIssues += laneFlow.ints[0] ?? 0;
    ssIssues += steadyState.ints[0] ?? 0;
    ssFallback += steadyState.ints[2] ?? 0;
    const beltRouting = encodeBeltRoutingExpected(bp, catalog, tables);
    const warmup = encodeWarmupExpected(bp, catalog, tables, defaultWarmupLimitSec);
    const warmupAll = encodeWarmupExpected(bp, catalog, tables, 0);
    brIssues += beltRouting.ints[0] ?? 0;
    wuIssues += warmup.ints[0] ?? 0;
    wuFindings += warmupAll.ints[0] ?? 0;
    const throughput = encodeThroughputExpected(bp, catalog, tables);
    tpIssues += throughput.ints[0] ?? 0;
    writer.writeCase({
      name, inInts: tables.ints, inFloats: tables.floats, laneFlow, steadyState, beltRouting, warmup, warmupAll, throughput
    });
  }
  const raw = writer.bytes();
  const packed = gzipSync(raw, { level: 9 });
  writeFileSync(path.join(casesDir, fileName), packed);
  console.log(`${fileName}: ${cases.length} cases, ${(raw.byteLength / 1e6).toFixed(2)} MB raw, `
    + `${(packed.byteLength / 1e6).toFixed(2)} MB gzip, lfIssues=${lfIssues}, ssIssues=${ssIssues}, ssFallback=${ssFallback}, `
    + `brIssues=${brIssues}, wuIssues=${wuIssues}, wuFindings=${wuFindings}, tpIssues=${tpIssues}`);
}

const intentCache = new Map<string, SpatialBlueprintIR[]>();

// Capture real rejected / unconverged intermediate candidates during the single orchestrator pass.
const rejectedCases: Array<{ name: string; bp: SpatialBlueprintIR }> = [];
const capturedKeys = new Set<string>();
const captureSet = new Set([
  'pu10-red-main-bus',
  'spm60-red-main-bus-dauto',
  'utility-pack-red-compact',
  'pu2-yellow-compact-d1',
  'research1-red-compact',
  'labs-silo-main-bus',
  'research5-blue-main-bus',
  'utility-science-pack-main-bus'
]);
const codeCap = new Map<string, number>();
let currentScenario = '';

const origLane = LaneFlowValidationRule.prototype.validate;
const origSteady = SteadyStateOverdrawRule.prototype.validate;
const origBelt = BeltRoutingRule.prototype.validate;
const origWarmup = WarmupTimeRule.prototype.validate;

function maybeCapture(scenarioId: string, bp: SpatialBlueprintIR, issues: readonly ValidationIssue[]): void {
  if (!captureSet.has(scenarioId) || issues.length === 0) return;
  const codes = [...new Set(issues.map((i) => i.code))].sort().join(',');
  const capKey = `${scenarioId}:${codes}`;
  const count = codeCap.get(capKey) ?? 0;
  if (count >= 2) return;
  const uniq = `${bp.id}:${bp.width}x${bp.height}:${bp.entities.length}:${codes}`;
  if (capturedKeys.has(uniq)) return;
  capturedKeys.add(uniq);
  codeCap.set(capKey, count + 1);
  rejectedCases.push({ name: `rejected:${scenarioId}:${rejectedCases.length}`, bp: structuredClone(bp) });
}

LaneFlowValidationRule.prototype.validate = function wrappedLane(bp: SpatialBlueprintIR, cat: IGameDataCatalog) {
  const res = origLane.call(this, bp, cat);
  maybeCapture(currentScenario, bp, res);
  return res;
};
SteadyStateOverdrawRule.prototype.validate = function wrappedSteady(bp: SpatialBlueprintIR, cat: IGameDataCatalog) {
  const res = origSteady.call(this, bp, cat);
  maybeCapture(currentScenario, bp, res);
  return res;
};

BeltRoutingRule.prototype.validate = function wrappedBelt(bp: SpatialBlueprintIR, cat: IGameDataCatalog) {
  const res = origBelt.call(this, bp, cat);
  maybeCapture(currentScenario, bp, res);
  return res;
};
WarmupTimeRule.prototype.validate = function wrappedWarmup(bp: SpatialBlueprintIR, cat: IGameDataCatalog) {
  const res = origWarmup.call(this, bp, cat);
  maybeCapture(currentScenario, bp, res);
  return res;
};

async function runCached(intent: ProductionIntent): Promise<SpatialBlueprintIR[]> {
  const key = canonicalIntentKey(intent);
  const hit = intentCache.get(key);
  if (hit) return hit;
  const { artifact } = await new EngineOrchestrator().run(intent, catalog);
  const bps = artifact.blocks.map((b) => b.spatial);
  intentCache.set(key, bps);
  return bps;
}

async function generateIngame(
  scenario: VerifyScenario,
  compact: NonNullable<ConstructorParameters<typeof EngineOrchestrator>[0]>['compact'] = {}
): Promise<SpatialBlueprintIR[]> {
  if (scenario.artifact) return scenario.artifact(catalog).blocks.map((b) => b.spatial);
  if (!scenario.intent) throw new Error(`Scenario ${scenario.id} has neither intent nor artifact`);
  const useCache = !scenario.segmenter && !scenario.stamps && Object.keys(compact).length === 0;
  if (useCache) {
    const key = canonicalIntentKey(scenario.intent);
    const hit = intentCache.get(key);
    if (hit) {
      if (scenario.onlyBlocks) {
        const keep = new Set(scenario.onlyBlocks);
        return hit.filter((b) => keep.has(b.id));
      }
      return hit;
    }
  }
  try {
    const { artifact } = await new EngineOrchestrator({
      ...(scenario.segmenter && { segmenter: scenario.segmenter }),
      ...(scenario.stamps && { stamps: scenario.stamps() }),
      ...(Object.keys(compact).length > 0 && { compact })
    }).run(scenario.intent, catalog);
    const allBps = artifact.blocks.map((b) => b.spatial);
    if (useCache) intentCache.set(canonicalIntentKey(scenario.intent), allBps);
    if (scenario.onlyBlocks) {
      const keep = new Set(scenario.onlyBlocks);
      const blocks = allBps.filter((b) => keep.has(b.id));
      if (!blocks.length) throw new Error(`${scenario.id}: no blocks matching ${scenario.onlyBlocks.join(',')}`);
      return blocks;
    }
    return allBps;
  } catch (err) {
    if (err instanceof BlueprintValidationError && err.layouts.length > 0) {
      return [...err.layouts];
    }
    throw err;
  }
}

/**
 * Synthetic cases of every code, plus compact blueprints with and without split limiters for `WARMUP_SLOW` and the
 * throughput cases (beacons, ports, pumps and pipe segments).
 */
async function syntheticPack(): Promise<Array<{ name: string; bp: SpatialBlueprintIR }>> {
  // The compact warmup cases run the orchestrator: keep their candidates out of the rejected pack.
  currentScenario = '';
  const warmupCases = await buildWarmupCases(catalog);
  return [...buildSyntheticCases(), ...warmupCases, ...buildThroughputCases(catalog)].map(({ name, bp }) => ({ name, bp }));
}

try {
  if (process.argv.includes('--only-synthetic')) {
    writePack('synthetic-edge-cases.bin.gz', await syntheticPack());
  } else if (process.argv.includes('--only-loops')) {
    writePack('catalyst-loops.bin.gz', await buildCatalystLoopCases());
  } else {
    // 1. All 41 engine-bench scenarios
    const benchCases: Array<{ name: string; bp: SpatialBlueprintIR }> = [];
    for (const [idx, scenario] of BENCH_SCENARIOS.entries()) {
      currentScenario = scenario.id;
      const t0 = performance.now();
      const bps = await runCached(scenario.intent);
      bps.forEach((bp, bIdx) => {
        const suffix = bps.length > 1 ? `#${bIdx}:${bp.id}` : '';
        benchCases.push({ name: `bench:${scenario.id}${suffix}`, bp });
      });
      console.log(`[bench ${idx + 1}/${BENCH_SCENARIOS.length}] ${scenario.id} (${bps.length} blk, ${(performance.now() - t0).toFixed(0)} ms)`);
    }
    writePack('engine-bench.bin.gz', benchCases);

    // 2. All ingame-verify scenarios (+ --compose module variants)
    const ingameCases: Array<{ name: string; bp: SpatialBlueprintIR }> = [];
    const moduleIds = ['copies-labs-rp01-red-compact', 'copies-research5-blue-compact', 'copies-research1-yellow-compact'];
    const totalIngame = INGAME_SCENARIOS.length + moduleIds.length;
    for (const [idx, scenario] of INGAME_SCENARIOS.entries()) {
      currentScenario = scenario.id;
      // A robot factory is built by the stand itself (`buildRobotScenario`): it has no blueprint here.
      if (!scenario.intent && !scenario.artifact) {
        console.log(`[ingame ${idx + 1}/${totalIngame}] ${scenario.id} skipped: no intent or artifact`);
        continue;
      }
      const t0 = performance.now();
      const bps = await generateIngame(scenario);
      bps.forEach((bp, bIdx) => {
        const suffix = bps.length > 1 ? `#${bIdx}:${bp.id}` : '';
        ingameCases.push({ name: `ingame:${scenario.id}${suffix}`, bp });
      });
      console.log(`[ingame ${idx + 1}/${totalIngame}] ${scenario.id} (${bps.length} blk, ${(performance.now() - t0).toFixed(0)} ms)`);
    }
    for (const [mIdx, id] of moduleIds.entries()) {
      currentScenario = `${id}:module`;
      const scenario = INGAME_SCENARIOS.find((s) => s.id === id)!;
      const t0 = performance.now();
      const bps = await generateIngame(scenario, { replicationModule: true });
      bps.forEach((bp, bIdx) => {
        const suffix = bps.length > 1 ? `#${bIdx}:${bp.id}` : '';
        ingameCases.push({ name: `ingame:${id}:module${suffix}`, bp });
      });
      console.log(`[ingame ${INGAME_SCENARIOS.length + mIdx + 1}/${totalIngame}] ${id}:module (${bps.length} blk, ${(performance.now() - t0).toFixed(0)} ms)`);
    }
    writePack('ingame-verify.bin.gz', ingameCases);
    writePack('rejected-candidates.bin.gz', rejectedCases);

    // 4. Synthetic edge cases covering every diagnostic code
    const syntheticCases = await syntheticPack();
    writePack('synthetic-edge-cases.bin.gz', syntheticCases);

    // 5. Catalyst loops, on vanilla and the committed Space Age data set
    const loopCases = await buildCatalystLoopCases();
    writePack('catalyst-loops.bin.gz', loopCases);

    console.log(`Total recorded cases: ${benchCases.length + ingameCases.length + rejectedCases.length + syntheticCases.length + loopCases.length}`);
  }
} finally {
  LaneFlowValidationRule.prototype.validate = origLane;
  SteadyStateOverdrawRule.prototype.validate = origSteady;
  BeltRoutingRule.prototype.validate = origBelt;
  WarmupTimeRule.prototype.validate = origWarmup;
}
