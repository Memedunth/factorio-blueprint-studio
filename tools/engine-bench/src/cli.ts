import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VanillaCatalog } from '@fbs/data';
import { ENGINE_VERSION } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { createWasmRouteKernel, loadKernelModule } from '../../kernel-wasm/src/index.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../validators-wasm/src/index.js';
import { runIntent, runScenario } from './bench.js';
import type { CompactProbe, EngineKernels, ScenarioResult } from './bench.js';
import type { AreaBreakdown } from './breakdown.js';
import { auditBlock, pairCensus, renderAudit } from './stampAudit.js';
import type { AuditRow } from './stampAudit.js';
import { renderComparison } from './compare.js';
import { rasterize } from './map.js';
import { measureReference, parseManifest } from './references.js';
import { renderBaselineMarkdown, renderConsole, sweepForBaseline, violations } from './report.js';
import type { Baseline } from './report.js';
import { bookIntent, SCENARIOS } from './scenarios.js';
import type { BenchScenario } from './scenarios.js';
import { catalogItems, summarizeSweep, sweepCatalog } from './sweep.js';

/** 0: mandatory conditions met; 1: violated (lower bound, determinism, validation errors); 2: startup error. */
const EXIT_OK = 0;
const EXIT_VIOLATION = 1;
const EXIT_USAGE = 2;

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workDir = path.join(toolDir, '.work');
const baselineJson = path.join(toolDir, 'baseline.json');
const baselineMd = path.join(toolDir, 'BASELINE.md');
const manifestPath = path.join(toolDir, 'references.json');

const HELP = `Engine quality scoreboard: reference requests, metrics, lower area bound, catalog sweep.

  npm run bench:engine                          all scenarios and the catalog sweep (0.1 and 1/s)
  npm run bench:engine -- --scenario <id>       only the chosen scenarios (the flag can be repeated), without the sweep
  npm run bench:engine -- --list                list of scenarios

Parameters:
  --compare             print "before -> after" against the committed baseline (baseline.json) and trade-offs
  --runs <n>            median of n measurements after warm-up (1 by default)
  --route-kernel        use the built WASM kernel for compact layout (npm run kernel:wasm)
  --validator-kernel    run the rules for lanes, steady state, belt routes, warm-up and throughput
                        in WASM (npm run validators:wasm); combines with --route-kernel
  --map                 draw PNG maps of the blueprints in tools/engine-bench/.work/maps/
  --no-sweep            without the catalog sweep
  --sweep-only          only the catalog sweep
  --sweep-full          add 10/s to the sweep (skipping oversized plans)
  --update-baseline     rewrite BASELINE.md and baseline.json (only for a full run)
  --compose <option>    compact composer option, can be repeated; channels and packing
                        are on by default, off disables both:
                        channels: widths of channels and margins from the routes of the first routing (flat factory and
                        the top level of workshops); channels-workshops: the same inside workshops too;
                        channels-widen: channels, and if the narrowed plan does not route, widening
                        only the channels near the failure and routing again (up to 4 times);
                        packing: placement search (c): the best layouts by order and rotations as
                        extra candidates on the flat factory and the top level of workshops;
                        no-replication: without the replication ladder step: the bus right after workshops
  --breakdown           area breakdown of the single factory: stamps, entities between blocks, empty space by cause
  --audit               audit of stamps on the books of the chosen scenarios and "port -> port" pairs (.work/audit.md)

Report of the last run: tools/engine-bench/.work/report.md and report.json.
Blueprints made by people: manifest references.json, strings in .work/references/<id>.txt.`;

class UsageError extends Error {}

const SWITCHES = ['compare', 'map', 'no-sweep', 'sweep-only', 'sweep-full', 'update-baseline', 'list', 'help', 'breakdown', 'audit', 'route-kernel', 'validator-kernel'] as const;

/**
 * Values of `--compose`: compact composer options. `channels` and `packing` are on by default in
 * `EngineOrchestrator`; `off` disables both (for comparison). `no-replication` disables the replication ladder step:
 * a factory that did not assemble from workshops goes to the bus.
 */
const COMPOSE_OPTIONS: Record<string, CompactProbe> = {
  channels: { channelsFromRoutes: true },
  'channels-workshops': { channelsFromRoutes: true, channelsInWorkshops: true },
  'channels-widen': { channelsFromRoutes: true, channelsWiden: true },
  packing: { packingSearch: true },
  off: { channelsFromRoutes: false, packingSearch: false },
  'no-replication': { replication: false }
};
type Switch = typeof SWITCHES[number];

interface Options {
  scenarios: readonly BenchScenario[];
  selected: boolean;
  switches: Set<Switch>;
  compact?: CompactProbe;
  runs?: number;
}

function parseOptions(argv: readonly string[]): Options {
  const switches = new Set<Switch>();
  const ids: string[] = [];
  let compact: CompactProbe | undefined;
  let runs: number | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') continue;
    const [name, inline] = arg === '-h' ? ['help'] : arg.startsWith('--') ? arg.slice(2).split(/=(.*)/s, 2) : [];
    if (SWITCHES.includes(name as Switch) && inline === undefined) {
      switches.add(name as Switch);
    } else if (name === 'scenario') {
      const value = inline ?? argv[++index];
      if (value === undefined) throw new UsageError('--scenario: missing value');
      ids.push(value);
    } else if (name === 'runs') {
      runs = Number(inline ?? argv[++index]);
      if (!Number.isSafeInteger(runs) || runs < 1) throw new UsageError('--runs: a positive integer is expected');
    } else if (name === 'compose') {
      const value = inline ?? argv[++index];
      const option = value === undefined ? undefined : COMPOSE_OPTIONS[value];
      if (!option) throw new UsageError(`--compose: expected ${Object.keys(COMPOSE_OPTIONS).join(' or ')}, got "${value ?? ''}"`);
      compact = { ...compact, ...option };
    } else {
      throw new UsageError(`Unknown argument "${arg}". Help: npm run bench:engine -- --help`);
    }
  }
  const scenarios = ids.length
    ? ids.map((id) => {
      const scenario = SCENARIOS.find((candidate) => candidate.id === id);
      if (!scenario) throw new UsageError(`Unknown scenario "${id}". List: npm run bench:engine -- --list`);
      return scenario;
    })
    : SCENARIOS;
  if (switches.has('update-baseline') && (ids.length || switches.has('no-sweep') || switches.has('sweep-only') || switches.has('route-kernel')
    || switches.has('validator-kernel') || compact)) {
    throw new UsageError('--update-baseline writes the baseline only from a full default run: all scenarios and the catalog sweep');
  }
  return { scenarios, selected: ids.length > 0, switches, compact, runs };
}

function environment(): Baseline['environment'] {
  const list = cpus();
  return { node: process.version, cpu: list[0]?.model.trim() ?? 'unknown', cores: list.length, platform: `${process.platform}-${process.arch}` };
}

function commit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

async function writePng(file: string, blueprints: readonly SpatialBlueprintIR[], catalog: VanillaCatalog): Promise<void> {
  // Dynamic import without sharp types: its declarations pull in @types/node, which the monorepo does not have.
  const moduleName = 'sharp';
  const { default: sharp } = await import(moduleName) as {
    default: (input: Uint8Array, options: { raw: { width: number; height: number; channels: 3 } }) => { png(): { toFile(path: string): Promise<unknown> } }
  };
  const raster = rasterize(blueprints, catalog);
  await sharp(raster.pixels, { raw: { width: raster.width, height: raster.height, channels: 3 } }).png().toFile(file);
}

/** Area breakdown (`--breakdown`): shares of empty space are of all empty space of the factory. */
function renderBreakdown(results: readonly ScenarioResult[]): string {
  const rows = results.filter((result): result is ScenarioResult & { breakdown: AreaBreakdown } => !!result.breakdown);
  if (!rows.length) return 'Area breakdown: there are no single factories among the chosen scenarios.';
  const cell = (value: number, empty: number) => `${value} (${(100 * value / empty).toFixed(1)} %)`;
  const lines = [
    '| Scenario | Area | Stamps | Belts / pipes / poles / other between blocks | Empty | Inside stamps | Channel excess | Margin excess | Channels and margins total | Channels within routes | Margins within routes | Packing holes | Port away from partner |',
    '|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  ];
  for (const { id, breakdown: b } of rows) {
    lines.push(`| ${id} | ${b.area} | ${b.stampTiles} | ${b.corridor.belt} / ${b.corridor.pipe} / ${b.corridor.pole} / ${b.corridor.other} | ${b.empty} (${
      (100 * b.empty / b.area).toFixed(1)} %) | ${cell(b.stampEmpty, b.empty)} | ${cell(b.channelExcess, b.empty)} | ${cell(b.marginExcess, b.empty)} | ${
      (100 * (b.channelExcess + b.marginExcess) / b.empty).toFixed(1)} % | ${cell(b.channelUsed, b.empty)} | ${cell(b.marginUsed, b.empty)} | ${
      cell(b.holes, b.empty)} | ${b.flowsFacingAway} of ${b.flows} |`);
  }
  return lines.join('\n');
}

/** Stamp audit (`--audit`): books of the chosen scenarios (each request once) and "port -> port" pairs for factories. */
async function auditScenarios(scenarios: readonly BenchScenario[], catalog: VanillaCatalog): Promise<string> {
  const rows: AuditRow[] = [];
  const seen = new Set<string>();
  const census: string[] = [];
  for (const scenario of scenarios) {
    const intent = bookIntent(scenario.intent);
    const key = JSON.stringify(intent);
    const factory = scenario.intent.layoutMode === 'compact-factory' || scenario.intent.layoutMode === 'main-bus';
    if (seen.has(key) && !factory) continue;
    const outcome = await runIntent(intent, catalog);
    if (!outcome.ok) continue;
    const blocks = new Map(outcome.artifact.blocks.map(({ blockId, spatial }) => [blockId, spatial]));
    if (!seen.has(key)) {
      seen.add(key);
      for (const [blockId, spatial] of blocks) rows.push(auditBlock(blockId, outcome.trace.selectedStamps[blockId]?.stampId ?? '?', spatial, catalog));
    }
    if (factory) {
      const { pairs, slots, withoutMirror, withMirror } = pairCensus(blocks, outcome.trace.plan.links);
      census.push(`| ${scenario.id} | ${pairs.length} | ${withoutMirror} / ${slots} | ${withMirror} / ${slots} | ${pairs.join(', ') || '—'} |`);
    }
  }
  return [renderAudit(rows), '', '| Scenario | "Port -> port" pairs | Places in stars without mirroring | With mirroring | Pairs |', '|---|---:|---:|---:|---|', ...census].join('\n');
}

async function main(argv: string[]): Promise<number> {
  const options = parseOptions(argv);
  const { switches } = options;
  if (switches.has('help')) {
    console.log(HELP);
    return EXIT_OK;
  }
  if (switches.has('list')) {
    for (const { id, label, ingameId } of SCENARIOS) console.log(`${id.padEnd(34)} ${label}${ingameId ? `  [stand: ${ingameId}]` : ''}`);
    return EXIT_OK;
  }
  mkdirSync(workDir, { recursive: true });
  const catalog = new VanillaCatalog();
  const env = environment();
  console.log(`Engine ${ENGINE_VERSION}, Node ${env.node}, ${env.cpu} (${env.cores} cores)\n`);

  const kernels: EngineKernels = {};
  let routeKernelLoadMs;
  let validatorKernelLoadMs;
  if (switches.has('route-kernel')) {
    const started = performance.now();
    const kernel = loadKernelModule();
    if (!kernel) throw new UsageError('The WASM kernel is not built yet. Run npm run kernel:wasm');
    kernels.routeKernel = createWasmRouteKernel(kernel);
    routeKernelLoadMs = Number((performance.now() - started).toFixed(2));
    console.log(`Loading and compiling WASM in Node: ${routeKernelLoadMs} ms\n`);
  }
  if (switches.has('validator-kernel')) {
    const started = performance.now();
    const wasm = loadValidatorsModule();
    if (!wasm) throw new UsageError('The WASM validators are not built yet. Run npm run validators:wasm');
    kernels.validatorKernel = createWasmValidatorKernel(wasm);
    validatorKernelLoadMs = Number((performance.now() - started).toFixed(2));
    console.log(`Loading and compiling the WASM validators in Node: ${validatorKernelLoadMs} ms\n`);
  }

  const results: ScenarioResult[] = [];
  if (!switches.has('sweep-only')) {
    const books = new Map();
    for (const scenario of options.scenarios) {
      process.stdout.write(`  ${scenario.id}...`);
      const result = await runScenario(scenario, { catalog, now: () => performance.now(), books,
        compact: options.compact, kernels, runs: options.runs, breakdown: switches.has('breakdown') });
      results.push(result);
      console.log(` ${result.status === 'built' ? `${result.area} tiles` : `${result.status}: ${result.error}`}, ${(result.timeMs / 1000).toFixed(2)} s`);
      if (switches.has('map') && result.status === 'built') {
        const outcome = await runIntent(scenario.intent, catalog, undefined, options.compact, kernels);
        if (outcome.ok) {
          mkdirSync(path.join(workDir, 'maps'), { recursive: true });
          await writePng(path.join(workDir, 'maps', `${scenario.id}.png`), outcome.artifact.blocks.map(({ spatial }) => spatial), catalog);
        }
      }
    }
    console.log(`\n${renderConsole(results)}\n`);
    if (switches.has('breakdown')) console.log(`${renderBreakdown(results)}\n`);
    if (switches.has('audit')) {
      const audit = await auditScenarios(options.scenarios, catalog);
      writeFileSync(path.join(workDir, 'audit.md'), `${audit}\n`);
      console.log(`${audit}\n`);
    }
  }

  let sweep: Baseline['sweep'] = null;
  if (!switches.has('no-sweep') && !options.selected) {
    const items = catalogItems(catalog.listRecipes());
    const full = switches.has('sweep-full');
    console.log(`Catalog sweep: ${items.length} items${full ? ', including 10/s' : ''}...`);
    let lastLine = '';
    const runs = await sweepCatalog(catalog, {
      items, full,
      onProgress: (done, total, label) => {
        const line = `  ${label.split(' ').slice(0, 2).join(' ')}`;
        if (line !== lastLine) {
          console.log(line);
          lastLine = line;
        }
        if (done === total) console.log(`  done: ${done} runs`);
      }
    });
    const summaries = runs.map(summarizeSweep);
    sweep = sweepForBaseline(runs, summaries, full);
    for (const s of summaries) {
      console.log(`  ${s.optionSet} ${s.rate}/s: built ${s.built} (with warnings ${s.warnings}), unusable ${s.unbuildable}, validation error ${s.validation}, exception ${
        s.exception}, skipped ${s.skipped}`);
    }
    console.log('');
  }

  const manifest = existsSync(manifestPath) ? parseManifest(readFileSync(manifestPath, 'utf8')) : [];
  const references = manifest.map((entry) => {
    const file = path.join(workDir, 'references', `${entry.id}.txt`);
    return measureReference(entry, existsSync(file) ? readFileSync(file, 'utf8') : undefined, catalog);
  });

  const baseline: Baseline = {
    schema: 1, engineVersion: ENGINE_VERSION, commit: commit(), generatedAt: new Date().toISOString().slice(0, 10),
    environment: env, scenarios: results, sweep, references
  };
  writeFileSync(path.join(workDir, 'report.json'), `${JSON.stringify({
    ...baseline, ...(routeKernelLoadMs !== undefined && { routeKernelLoadMs }), ...(validatorKernelLoadMs !== undefined && { validatorKernelLoadMs })
  }, null, 2)}\n`);
  writeFileSync(path.join(workDir, 'report.md'), renderBaselineMarkdown(baseline));

  if (switches.has('compare')) {
    if (!existsSync(baselineJson)) throw new UsageError(`No baseline yet: ${baselineJson}`);
    const base = JSON.parse(readFileSync(baselineJson, 'utf8')) as Baseline;
    const ids = new Set(results.map(({ id }) => id));
    console.log(`${renderComparison(base, baseline, options.selected ? ids : undefined)}\n`);
  }
  if (switches.has('update-baseline')) {
    writeFileSync(baselineJson, `${JSON.stringify(baseline, null, 2)}\n`);
    writeFileSync(baselineMd, renderBaselineMarkdown(baseline));
    console.log(`Baseline updated: ${baselineMd}`);
  }
  console.log(`Report: ${path.join(workDir, 'report.md')}`);

  const broken = results.filter((result) => violations(result).length > 0);
  for (const result of broken) console.error(`VIOLATED ${result.id}: ${violations(result).join('; ')}`);
  return broken.length ? EXIT_VIOLATION : EXIT_OK;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof UsageError ? error.message : error);
  process.exitCode = EXIT_USAGE;
}
