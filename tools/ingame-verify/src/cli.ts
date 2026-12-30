import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, BlueprintValidationError, EngineOrchestrator } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, ProductionNode } from '@fbs/ir';
import {
  FactorioNotFoundError, RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario
} from './factorio.js';
import type { FactorioInstall } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule } from './job.js';
import { judgeKeptProduct, withRobotPipes, type PipedRobots } from './robotPipes.js';
import type { ResearchPreset, VerifyJob, VerifyModes } from './job.js';
import { linkBook, linkCopies } from './link.js';
import { compareScenario, formatBlueprintReport, formatScenarioReport } from './report.js';
import type { GameResult, ScenarioReport } from './report.js';
import { buildRobotScenario, SCENARIOS } from './scenarios.js';
import type { VerifyScenario } from './scenarios.js';
import { seedRun, startSeedsOf } from './startSeeds.js';

/** Exit codes: 0 - plan met, 1 - shortfall or the blueprint did not build, 2 - the stand could not do its work. */
const EXIT_OK = 0;
const EXIT_SHORTFALL = 1;
const EXIT_NOT_RUN = 2;

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const controlLua = path.join(toolDir, 'lua', 'control.lua');
/** Mod with a linked belt at full speed: enabled only for linked modules. */
const linkMod = path.join(toolDir, 'lua', 'link-mod');
const workRoot = path.join(toolDir, '.work');

/**
 * 60 ticks = 1 game second. Window 30 s, the steady-state check compares two 10 min segments:
 * on shorter segments batched machine work gives over 1 % noise.
 */
const DEFAULTS = {
  warmupTicks: 36_000, maxWarmupTicks: 432_000, measureTicks: 36_000,
  sampleTicks: 60, windowTicks: 1_800, settleWindows: 20, settleTolerance: 0.01
};

/** Time to recover after blocking outputs: the same as the measurement lasts. */
const RECOVER_TICKS = 36_000;

const HELP = `Check of generated blueprints in the real Factorio game (headless).

  npm run verify:ingame                         all default scenarios
  npm run verify:ingame -- --scenario <id>      only the chosen ones (the flag can be repeated)
  npm run verify:ingame -- --list               list of scenarios
  npm run verify:resource -- <kind>             sites and stations of one kind (iron-ore, crude-oil, steam, solar…) with
                                                the negative control; same as --resource <kind>

Options:
  --tolerance <fraction>   allowed shortfall, default 0.025 (2.5 %)
  --warmup-ticks <N>       minimum warm-up, default ${DEFAULTS.warmupTicks} ticks (60 ticks = 1 s of game);
                           then the stand waits until port flows are steady
  --max-warmup-ticks <N>   warm-up limit, default ${DEFAULTS.maxWarmupTicks} ticks
  --measure-ticks <N>      measurement length, default ${DEFAULTS.measureTicks} ticks
  --research <preset>      engine-model (default) or max: inserter capacity bonuses
  --timeout-min <N>        real time limit per scenario, default 30 min
  --verbose                print the machine table for successful blueprints too
  --invalid                also measure a single-factory blueprint that failed engine validation
                           (a check of the validator itself)
  --probe                  write the state of every entity at the end of measurement (lane contents, statuses,
                           fluids, machine cycles) and time series by window to script-output next to result.json
                           (the report records the --compose values and the size of every blueprint)
  --supply planned         every input gets exactly the planned amount (split over both lanes), not all it takes
  --block-outputs <N>      after measurement close all outputs for N ticks, reopen and within --recover-ticks
                           reach the plan again; the second measurement gives the verdict
  --recover-ticks <N>      time to recover after blocking, default ${RECOVER_TICKS} ticks
  --linked <N|book|book-lanes>
                           linked modules: N copies of a blueprint on shared supply and collection belts (via balancers)
                           or book — the book's blocks joined by ports into one factory
                           (book-lanes — also lane balancers at producer ports if consumers need more than one lane); modes can be combined
  --compose <option>       compact composer option, can be repeated; channels and packing
                           are on by default, off disables both:
                           channels — channel and margin widths from the routes of the first routing (flat
                           factory and top level of workshops); channels-workshops — the same in workshops too;
                           channels-widen — channels, and if the narrowed plan cannot be routed, widening
                           only the channels near the failure and routing again (up to 4 times);
                           packing — placement search: the best layouts by order and rotations as
                           extra candidates on the flat factory and the top level of workshops;
                           no-replication — without the replication step: main bus right after workshops;
                           module — only one copy of the module chosen by the replication step

The game is found automatically; another path is set by the FACTORIO_PATH variable.
Working files and full reports are in tools/ingame-verify/.work/.`;

interface Options {
  scenarios: readonly VerifyScenario[];
  tolerance: number;
  warmupTicks?: number;
  maxWarmupTicks?: number;
  measureTicks?: number;
  research: ResearchPreset;
  timeoutMs: number;
  verbose: boolean;
  probe: boolean;
  /** Also measure a blueprint that failed the engine's `ValidationPipeline`: is what the validator says true. */
  invalid: boolean;
  plannedSupply: boolean;
  block?: NonNullable<VerifyModes['block']>;
  /** Number of module copies or linked book blocks (`book-lanes` — with lane balancers). */
  linked?: number | 'book' | 'book-lanes';
  compact: NonNullable<EngineOptions['compact']>;
  /** `--compose` values in launch order; written to the report. */
  compose: string[];
}

/** Size of every blueprint of the scenario, so the stand report shows what exactly was measured. */
interface BlueprintSize {
  label: string;
  width: number;
  height: number;
  area: number;
}

type EngineOptions = NonNullable<ConstructorParameters<typeof EngineOrchestrator>[0]>;
/**
 * `--compose` values: compact composer options. `channels` and `packing` are on by default in
 * `EngineOrchestrator`; `off` disables both (for comparison). `no-replication` disables the replication step: a factory
 * that did not come together from workshops goes to the main bus; `module` — a blueprint of just one copy of the module
 * chosen by the replication step (the stand measures the module on its own R/n ports).
 */
const COMPOSE_OPTIONS: Record<string, NonNullable<EngineOptions['compact']>> = {
  channels: { channelsFromRoutes: true },
  'channels-workshops': { channelsFromRoutes: true, channelsInWorkshops: true },
  'channels-widen': { channelsFromRoutes: true, channelsWiden: true },
  packing: { packingSearch: true },
  off: { channelsFromRoutes: false, packingSearch: false },
  'no-replication': { replication: false },
  module: { replicationModule: true }
};

class UsageError extends Error {}

function positiveNumber(name: string, raw: string | undefined, integer: boolean): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new UsageError(`--${name}: expected a positive ${integer ? 'integer ' : ''}number, got "${raw}"`);
  }
  return value;
}

const VALUE_FLAGS = ['scenario', 'resource', 'tolerance', 'warmup-ticks', 'max-warmup-ticks', 'measure-ticks', 'research', 'timeout-min', 'compose',
  'supply', 'block-outputs', 'recover-ticks', 'linked'] as const;
const SWITCHES = ['verbose', 'probe', 'invalid', 'list', 'help'] as const;
type ValueFlag = typeof VALUE_FLAGS[number];
type Switch = typeof SWITCHES[number];

/** Parses `--name value`, `--name=value` and switches. An unknown flag is an error, not a silent skip. */
function readFlags(argv: readonly string[]): { values: Map<ValueFlag, string[]>; switches: Set<Switch> } {
  const values = new Map<ValueFlag, string[]>();
  const switches = new Set<Switch>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const [name, inline] = arg === '-h' ? ['help'] : arg.startsWith('--') ? arg.slice(2).split(/=(.*)/s, 2) : [];
    if (SWITCHES.includes(name as Switch) && inline === undefined) {
      switches.add(name as Switch);
    } else if (VALUE_FLAGS.includes(name as ValueFlag)) {
      const value = inline ?? argv[++index];
      if (value === undefined) throw new UsageError(`--${name}: missing value`);
      values.set(name as ValueFlag, [...(values.get(name as ValueFlag) ?? []), value]);
    } else {
      throw new UsageError(`Unknown argument "${arg}". Help: npm run verify:ingame -- --help`);
    }
  }
  return { values, switches };
}

function parseOptions(argv: string[]): Options | 'help' | 'list' {
  const { values, switches } = readFlags(argv);
  if (switches.has('help')) return 'help';
  if (switches.has('list')) return 'list';
  const last = (name: ValueFlag) => values.get(name)?.at(-1);
  const requested = values.get('scenario');
  const resource = last('resource');
  if (requested && resource) throw new UsageError('--scenario and --resource cannot be combined');
  const scenarios = requested
    ? requested.map((id) => {
      const scenario = SCENARIOS.find((candidate) => candidate.id === id);
      if (!scenario) throw new UsageError(`Unknown scenario "${id}". List: npm run verify:ingame -- --list`);
      return scenario;
    })
    : resource ? SCENARIOS.filter((scenario) => scenario.resource === resource) : SCENARIOS.filter((scenario) => scenario.default);
  if (!scenarios.length) {
    const kinds = [...new Set(SCENARIOS.flatMap((scenario) => scenario.resource ?? []))];
    throw new UsageError(`--resource: expected ${kinds.join(', ')}, got "${resource}"`);
  }
  const research = last('research') ?? 'engine-model';
  if (!Object.hasOwn(RESEARCH_PRESETS, research)) {
    throw new UsageError(`--research: expected ${Object.keys(RESEARCH_PRESETS).join(' or ')}, got "${research}"`);
  }
  const compact: Options['compact'] = {};
  for (const name of values.get('compose') ?? []) {
    const option = COMPOSE_OPTIONS[name];
    if (!option) throw new UsageError(`--compose: expected ${Object.keys(COMPOSE_OPTIONS).join(' or ')}, got "${name}"`);
    Object.assign(compact, option);
  }
  const supply = last('supply') ?? 'unlimited';
  if (supply !== 'planned' && supply !== 'unlimited') throw new UsageError(`--supply: expected planned or unlimited, got "${supply}"`);
  const blockTicks = positiveNumber('block-outputs', last('block-outputs'), true);
  const recoverTicks = positiveNumber('recover-ticks', last('recover-ticks'), true);
  if (recoverTicks !== undefined && blockTicks === undefined) throw new UsageError('--recover-ticks makes sense only with --block-outputs');
  const linkedRaw = last('linked');
  const linked = linkedRaw === 'book' || linkedRaw === 'book-lanes' ? linkedRaw : positiveNumber('linked', linkedRaw, true);
  if (linked === 1) throw new UsageError('--linked: at least 2 copies are needed');
  const tolerance = positiveNumber('tolerance', last('tolerance'), false) ?? 0.025;
  if (tolerance >= 1) throw new UsageError('--tolerance is a fraction below 1 (0.025 = 2.5 %)');
  return {
    scenarios, tolerance,
    warmupTicks: positiveNumber('warmup-ticks', last('warmup-ticks'), true),
    maxWarmupTicks: positiveNumber('max-warmup-ticks', last('max-warmup-ticks'), true),
    measureTicks: positiveNumber('measure-ticks', last('measure-ticks'), true),
    research: research as ResearchPreset,
    timeoutMs: (positiveNumber('timeout-min', last('timeout-min'), false) ?? 30) * 60_000,
    verbose: switches.has('verbose'),
    probe: switches.has('probe'),
    invalid: switches.has('invalid'),
    plannedSupply: supply === 'planned',
    ...(blockTicks !== undefined && { block: { blockTicks, recoverTicks: recoverTicks ?? RECOVER_TICKS } }),
    ...(linked !== undefined && { linked }),
    compact,
    compose: [...new Set(values.get('compose') ?? [])]
  };
}

/** Launch modes in one line: for the report and the working folder name. An empty string is a default launch. */
function modeSuffix({ plannedSupply, block, linked }: Options): string {
  return [
    ...(linked ? [`linked-${linked}`] : []), ...(plannedSupply ? ['planned'] : []), ...(block ? [`block-${block.blockTicks}`] : [])
  ].join('+');
}

async function generate(
  scenario: VerifyScenario,
  catalog: IGameDataCatalog,
  compact: Options['compact'] = {},
  invalid = false
): Promise<{ artifact: ExportArtifact; production: readonly ProductionNode[]; rejected?: string; robots?: PipedRobots }> {
  if (scenario.artifact) return { artifact: scenario.artifact(catalog), production: [] };
  if (scenario.robots) {
    const { artifact, robots } = await buildRobotScenario(scenario.robots, catalog);
    return { artifact, production: [], robots };
  }
  if (!scenario.intent) throw new Error(`Scenario ${scenario.id} has neither an intent nor a ready blueprint`);
  try {
    const { artifact, trace } = await new EngineOrchestrator({
      ...(scenario.segmenter && { segmenter: scenario.segmenter }), ...(scenario.stamps && { stamps: scenario.stamps() }),
      ...(Object.keys(compact).length > 0 && { compact })
    }).run(scenario.intent, catalog);
    if (scenario.onlyBlocks) {
      const keep = new Set(scenario.onlyBlocks);
      const blocks = artifact.blocks.filter((b) => keep.has(b.blockId));
      if (blocks.length === 0) {
        throw new Error(`no blocks found in the generated book [${scenario.onlyBlocks.join(', ')}]`);
      }
      const blueprintString = new BlueprintCodec().encodeBook(
        scenario.label,
        blocks.map((b) => b.spatial),
        catalog
      );
      return {
        artifact: { mode: 'blueprint-book', blueprintString, blocks },
        production: trace.graph.nodes
      };
    }
    return { artifact, production: trace.graph.nodes };
  } catch (error) {
    if (!(error instanceof BlueprintValidationError)) throw error;
    const issues = error.trace.issues.filter(({ severity }) => severity === 'error')
      .slice(0, 5).map(({ code, message }) => `${code}: ${message}`).join('; ');
    // The engine returns a single factory rejected by the validator as one blueprint: with --invalid the stand measures it.
    const [layout] = error.layouts;
    const single = scenario.intent.layoutMode === 'compact-factory' || scenario.intent.layoutMode === 'main-bus';
    if (!invalid || !single || error.layouts.length !== 1 || !layout || scenario.intent.options.snapToGrid) {
      throw new Error(`the engine did not generate a blueprint (${issues})`);
    }
    const blueprintString = new BlueprintCodec().encode(layout, catalog);
    return {
      artifact: {
        mode: scenario.intent.layoutMode === 'main-bus' ? 'main-bus' : 'compact-factory', blueprintString,
        blocks: [{ blockId: layout.id, label: layout.label, spatial: layout, blueprintString }]
      },
      production: error.trace.graph.nodes,
      rejected: issues
    };
  }
}

type ScenarioOutcome =
  | { kind: 'report'; report: ScenarioReport; wallMs: number; sizes: BlueprintSize[]; notes: string[] }
  | { kind: 'not-run'; reason: string };

async function runScenario(
  scenario: VerifyScenario,
  options: Options,
  install: FactorioInstall,
  catalog: IGameDataCatalog
): Promise<ScenarioOutcome> {
  let job: VerifyJob;
  let seeds: ReturnType<typeof startSeedsOf>;
  let sizes: BlueprintSize[];
  let notes: string[] = [];
  try {
    const generated = await generate(scenario, catalog, options.compact, options.invalid);
    const { production, rejected } = generated;
    let { artifact } = generated;
    const modes: VerifyModes = { plannedSupply: options.plannedSupply || scenario.plannedSupply, block: options.block };
    if (options.linked) {
      const factory = typeof options.linked === 'string' ? linkBook(artifact, catalog, options.linked === 'book-lanes') : linkCopies(artifact, production, options.linked, catalog);
      artifact = factory.artifact;
      modes.links = factory.links;
      notes = factory.notes;
    }
    if (rejected) console.log(`  ! The engine rejected the blueprint (${rejected}); measuring it (--invalid).`);
    sizes = artifact.blocks.map(({ spatial: { label, width, height } }) => ({ label, width, height, area: width * height }));
    const warmupTicks = options.warmupTicks ?? scenario.warmupTicks ?? DEFAULTS.warmupTicks;
    const [built] = artifact.blocks;
    seeds = startSeedsOf(artifact, catalog);
    job = withRobotPipes(buildJob(artifact, production, {
      ...DEFAULTS,
      warmupTicks,
      // The limit cannot be below the minimum warm-up if the user set only the latter.
      maxWarmupTicks: Math.max(warmupTicks, options.maxWarmupTicks ?? scenario.maxWarmupTicks ?? DEFAULTS.maxWarmupTicks),
      measureTicks: options.measureTicks ?? scenario.measureTicks ?? DEFAULTS.measureTicks
    }, RESEARCH_PRESETS[options.research], RESULT_FILE, options.probe, scenario.mining, modes, scenario.power, generated.robots), generated.robots, (tx, ty) => built?.spatial.entities.find((entity) => entity.tx === tx && entity.ty === ty)?.prototypeId);
  } catch (error) {
    return { kind: 'not-run', reason: error instanceof Error ? error.message : String(error) };
  }
  const suffix = modeSuffix(options);
  const workDir = path.join(workRoot, suffix ? `${scenario.id}+${suffix}` : scenario.id);
  const files = prepareWorkDir(
    workDir, install, controlLua, jobToLuaModule(job), modsForGameVersion(scenario.gameVersion), options.linked ? [linkMod] : []
  );
  seedRun(files, seeds);
  const blocking = options.block ? options.block.blockTicks + options.block.recoverTicks + job.measureTicks : 0;
  // Margin in ticks: the game stops by itself if the scenario somehow does not call finish_test.
  const outcome = await runTestScenario(install, files, job.maxWarmupTicks + job.measureTicks + blocking + 600, options.timeoutMs);
  if (outcome.timedOut) return { kind: 'not-run', reason: `the game exceeded the time limit, log: ${files.logFile}` };
  if (!existsSync(files.resultFile)) {
    const tail = outcome.logTail.trim().split(/\r?\n/).slice(-12).join('\n');
    return { kind: 'not-run', reason: `the game exited with code ${outcome.exitCode} without a result, log: ${files.logFile}\n${tail}` };
  }
  const game = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
  const report = judgeKeptProduct(compareScenario(scenario, job, game, options.tolerance, catalog), job);
  writeFileSync(path.join(workDir, 'report.json'), JSON.stringify({ ...report, compose: options.compose, sizes, ...(suffix && { modes: suffix, links: notes }) }, null, 2));
  return { kind: 'report', report, wallMs: outcome.wallMs, sizes, notes };
}

async function main(argv: string[]): Promise<number> {
  const options = parseOptions(argv);
  if (options === 'help') {
    console.log(HELP);
    return EXIT_OK;
  }
  if (options === 'list') {
    for (const { id, label, default: isDefault } of SCENARIOS) console.log(`${isDefault ? '*' : ' '} ${id.padEnd(38)} ${label}`);
    console.log('\n* included in a launch without --scenario');
    return EXIT_OK;
  }
  const install = locateFactorio();
  // Everything printed is also written to .work/report.txt, so the report can be passed on.
  const transcript: string[] = [];
  const say = (text: string) => {
    console.log(text);
    transcript.push(text);
  };
  say(`Factorio ${install.version}: ${install.executable}`);
  const { inserterStackSizeBonus, bulkInserterCapacityBonus } = RESEARCH_PRESETS[options.research];
  say(`Research "${options.research}": ordinary inserter +${inserterStackSizeBonus}, bulk +${bulkInserterCapacityBonus} capacity.`);
  say(`Composer options (--compose): ${options.compose.length ? options.compose.join(', ') : 'none (default behaviour)'}.${modeSuffix(options) ? '' : '\n'}`);
  if (modeSuffix(options)) say(`Stand modes: ${modeSuffix(options)}.\n`);
  mkdirSync(workRoot, { recursive: true });

  const catalog = new VanillaCatalog();
  const summary: Array<{ scenario: VerifyScenario; status: 'ok' | 'failed' | 'not-run'; note: string }> = [];
  const reports: Array<ScenarioReport & { sizes: BlueprintSize[] }> = [];
  let calibrationBroken = false;
  for (const scenario of options.scenarios) {
    if (calibrationBroken) {
      summary.push({ scenario, status: 'not-run', note: 'skipped: stand calibration failed' });
      continue;
    }
    console.log(`Running ${scenario.id}...`);
    const outcome = await runScenario(scenario, options, install, catalog);
    if (outcome.kind === 'not-run') {
      say(`=== ${scenario.label} [${scenario.id}] — NOT RUN ===\n  ! ${outcome.reason}\n`);
      summary.push({ scenario, status: 'not-run', note: outcome.reason.split('\n')[0]! });
      calibrationBroken ||= !!scenario.calibration;
      continue;
    }
    const { report, wallMs, sizes, notes } = outcome;
    reports.push({ ...report, sizes });
    if (scenario.table) {
      // A measurement scenario: hundreds of tiny blueprints, so print its table instead of the ports of each.
      say([`=== ${report.label} [${report.scenarioId}] ===`, ...(report.fatal ? [`  ! ${report.fatal}`] : []), ...scenario.table(report, catalog)].join('\n'));
      const broken = report.blueprints.filter(({ passed }) => !passed);
      for (const blueprint of broken.slice(0, 10)) say(formatBlueprintReport(blueprint, true).join('\n'));
      say(`  (game took ${(wallMs / 1000).toFixed(1)} s, warm-up ${report.warmupSeconds} s, measurement ${report.measureSeconds} s)\n`);
      summary.push({ scenario, status: report.passed ? 'ok' : 'failed', note: report.fatal ?? `${report.blueprints.length} rows, not built ${broken.length}` });
      continue;
    }
    say(formatScenarioReport(report, options.verbose));
    for (const note of notes) say(`  ${note}`);
    say(`  Blueprint: ${sizes.map(({ label, width, height, area }) => `${label} ${width}×${height} = ${area} tiles`).join('; ')}`);
    say(`  (game took ${(wallMs / 1000).toFixed(1)} s)\n`);
    const failed = report.blueprints.filter(({ passed }) => !passed).length;
    if (scenario.expectShortfall) {
      const seen = !report.fatal && report.blueprints.every(({ buildProblems, failures }) => !buildProblems.length && failures.length > 0);
      summary.push({ scenario, status: seen ? 'ok' : 'failed', note: seen ? 'control: the stand saw the shortfall' : 'control: a shortfall of a healthy build was expected' });
      continue;
    }
    summary.push({
      scenario,
      status: report.passed ? 'ok' : 'failed',
      note: report.passed ? `${report.blueprints.length} blueprints` : report.fatal ?? `failed ${failed} of ${report.blueprints.length} blueprints`
    });
    calibrationBroken ||= !!scenario.calibration && !report.passed;
  }
  writeFileSync(path.join(workRoot, 'report.json'),
    JSON.stringify({ factorio: install.version, research: options.research, compose: options.compose, reports }, null, 2));

  say('=== Summary ===');
  const labels = { ok: 'OK', failed: 'FAIL', 'not-run': 'NOT RUN' } as const;
  for (const { scenario, status, note } of summary) say(`  ${labels[status].padEnd(11)} ${scenario.id.padEnd(38)} ${note}`);
  if (calibrationBroken) say('Calibration failed: the results of the other scenarios cannot be trusted.');
  writeFileSync(path.join(workRoot, 'report.txt'), transcript.join('\n') + '\n');
  console.log(`\nReport: ${path.join(workRoot, 'report.txt')}, data: ${path.join(workRoot, 'report.json')}`);
  if (summary.some(({ status }) => status === 'not-run')) return EXIT_NOT_RUN;
  return summary.some(({ status }) => status === 'failed') ? EXIT_SHORTFALL : EXIT_OK;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError || error instanceof FactorioNotFoundError) {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exitCode = EXIT_NOT_RUN;
}
