import { artifactScore, BlueprintValidationError, constraintIssueCodes, EngineOrchestrator, engineString, isLongStrip, surfaceIssueCodes } from '@fbs/engine';
import type { EngineProgressListener, ILayoutStrategy, ModuleBuild, ModuleBuilds } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { catalog } from '../catalog/gameCatalog';
import { gameDataOfIntent, loadGameCatalog } from '../catalog/gameDataId';
import { drawingLimits } from '../improve/drawingLimits';
import { sha256Hex } from '../share/sha256';
import { createKernelHost } from './kernelHost';
import type { EngineKernels } from './kernelHost';
import type { PlannerId } from './planner';
import type { MainRowStrategies } from './rowStrategy';
import type { GenerationResult, StandRun } from './types';
import type { ModuleTask } from './workerProtocol';

/**
 * A legacy composer factory larger than this is never composed by the short search, and splitting takes time (over 14 s on
 * 21 thousand entities). Plain rows do not beat the legacy composer there either (1.3–4 times more entities), yet build for
 * up to 10 s.
 */
const largestSearched = 3_000;
/** Up to this many machines the legacy composer shows the first blueprint in a fraction of a second, so it goes before rows; rows compose a larger factory faster. */
const quickMachines = 100;
/** A long strip is awkward for the player, so it is priced at this multiple of its area: it replaces only a factory twice as large and yields to a squarer one. */
const stripPrice = 2;

export interface EngineRunOptions {
  /** Skip the row strategy (for automatic warm-up of the legacy composer and WASM without loading the rows chunk). */
  skipRowStrategy?: boolean;
}

/** One engine run with exceptions translated into `GenerationFailure`. */
export type EngineRunner = (
  intent: ProductionIntent, onProgress?: EngineProgressListener, planner?: PlannerId,
  onPreliminary?: (artifact: ExportArtifact) => void, runOptions?: EngineRunOptions
) => Promise<GenerationResult>;

/** An engine runner that also builds one replication module for a request from another Worker (`ModulePool`). */
export type SiteEngine = EngineRunner & { buildModule: (task: Omit<ModuleTask, 'rung'>) => Promise<ModuleBuild> };

export interface SiteEngineOptions {
  /** `false` — replication modules are ordered by the rung, not by the start of the ladder (the engine's `moduleBuildsAhead`). */
  modulesAhead?: boolean;
  /** Called with every Rust kernel call: a sign that the synchronous engine is working. */
  onKernelCall?: () => void;
  /** Lazy workshop search kernel: loaded with the first request not in the row library. Without it the first blueprint stays with the legacy composer. */
  loadRowSearch?: () => Promise<EngineKernels>;
}

/** Lazy loader of the row strategy for the main `compact-factory` path. */
export type RowStrategyLoader = () => Promise<MainRowStrategies>;

const defaultLoadRowStrategy: RowStrategyLoader = () =>
  import('./rowStrategy').then(({ loadMainRowStrategy }) => loadMainRowStrategy());

/** The `compact` profile, and also `ups` with explicit beacon density 1: an exact repeat of a record serves it (`rowOptionsAdmit`). */
function wantsRowStrategy(intent: ProductionIntent): boolean {
  const profile = intent.options.optimizationProfile ?? 'compact';
  return intent.layoutMode === 'compact-factory'
    && (profile === 'compact' || (profile === 'ups' && intent.options.beaconDensity === 1));
}

/**
 * An engine runner with its own `EngineOrchestrator` instances, one per planner. `loadKernels` are lazy Rust kernels:
 * loaded on the first request and serving all. Blueprint bytes do not depend on them, so without kernels (not loaded or
 * crashed) TypeScript runs the request and a warning stays in the console. `modules` are replication modules from other
 * Workers; bytes do not depend on them either.
 */
export function createEngineRunner(
  loadKernels?: () => Promise<EngineKernels>,
  loadRowStrategy: RowStrategyLoader = defaultLoadRowStrategy,
  modules?: (planner: PlannerId) => ModuleBuilds,
  { modulesAhead = true, onKernelCall, loadRowSearch }: SiteEngineOptions = {}
): SiteEngine {
  /** Listeners of the current run: one engine per Worker, but each request has its own listeners. */
  let listener: EngineProgressListener | undefined;
  let preliminaryListener: ((artifact: ExportArtifact) => void) | undefined;
  /**
   * "A fast result first" (`fastFirst`) is combined with the lazy row strategy for `compact-factory`. When rows hit
   * (limited by `maxMachineExcess`), the compact blueprint is returned at once; on a miss or a failed import the engine
   * switches to plain `fastFirst` automatically.
   */
  const engineOptions = {
    onProgress: ((progress) => listener?.(progress)) as EngineProgressListener,
    compact: { fastFirst: true },
    onPreliminary: (artifact: ExportArtifact) => preliminaryListener?.(artifact)
  };
  /** Blueprint of rows without thresholds for the current request on which `guarded` missed: the player sees it only after comparison. */
  let looseRows: EngineResult | undefined;
  const engines = new Map<string, Promise<EngineOrchestrator>>();
  const host = createKernelHost(loadKernels, onKernelCall);
  const searchHost = createKernelHost(loadRowSearch, onKernelCall);
  let rowStrategyPromise: Promise<MainRowStrategies | undefined> | undefined;
  let warnedRowStrategy = false;

  async function currentRowStrategy(intent: ProductionIntent, runOptions?: EngineRunOptions): Promise<MainRowStrategies | undefined> {
    if (runOptions?.skipRowStrategy || !wantsRowStrategy(intent)) return undefined;
    if (!rowStrategyPromise) {
      rowStrategyPromise = loadRowStrategy().catch((error: unknown) => {
        if (!warnedRowStrategy) {
          console.warn('Row layout strategy is unavailable, falling back to compact fastFirst:', error);
          warnedRowStrategy = true;
        }
        rowStrategyPromise = undefined;
        return undefined;
      });
    }
    return rowStrategyPromise;
  }

  /** `space-age` is the engine for Space Age requests: without the row strategy (its library was recorded on vanilla). */
  type EngineMode = 'plain' | 'rows' | 'challenger' | 'space-age';

  async function createEngine(planner: PlannerId, mode: EngineMode, strategies: readonly ILayoutStrategy[] | undefined): Promise<EngineOrchestrator> {
    // HiGHS: the solver package and WASM are loaded by dynamic import on the first request with this planner.
    const [kernels, solver] = await Promise.all([
      host.current(), planner === 'highs' ? import('./highsPlanner').then(({ createHighsSolver }) => createHighsSolver()) : undefined
    ]);
    return new EngineOrchestrator({
      ...engineOptions, ...kernels, ...(solver && { solver }), ...(modules && { moduleBuilds: modules(planner), moduleBuildsAhead: modulesAhead }),
      splitFactories: mode === 'space-age' ? true : 'on-request',
      ...(strategies && { layoutStrategies: strategies, layoutStrategiesExclusive: mode === 'challenger' }),
      ...(mode === 'rows' && { onLayoutFound: (found: EngineResult) => {
        looseRows = found;
      } })
    });
  }

  function engineFor(planner: PlannerId, mode: EngineMode, strategies?: readonly ILayoutStrategy[]): Promise<EngineOrchestrator> {
    const key = `${planner}:${mode}`;
    const existing = engines.get(key);
    if (existing) return existing;
    const created = createEngine(planner, mode, strategies);
    engines.set(key, created);
    // A failed load is not remembered: the next request tries again.
    created.catch(() => {
      if (engines.get(key) === created) engines.delete(key);
    });
    return created;
  }

  /**
   * A Space Age request: the set's catalog is loaded in this thread on the first such request, the planner is always HiGHS
   * (the built-in LP refuses 161 Space Age requests), and there is no row strategy.
   */
  async function attemptSpaceAge(intent: ProductionIntent): Promise<GenerationResult> {
    let spaceAgeCatalog: IGameDataCatalog;
    try {
      spaceAgeCatalog = await loadGameCatalog('space-age');
    } catch (error) {
      return { kind: 'failure', code: 'engine', message: error instanceof Error ? error.message : String(error) };
    }
    try {
      return { kind: 'success', ...await (await engineFor('highs', 'space-age')).run(intent, spaceAgeCatalog) };
    } catch (error) {
      return failureOf(error);
    }
  }

  /** A blueprint of one strategy or nothing: a competitor's failure does not take away what is already done. */
  async function challenger(intent: ProductionIntent, planner: PlannerId, strategy: ILayoutStrategy): Promise<EngineResult | undefined> {
    try {
      return await (await createEngine(planner, 'challenger', [strategy])).run(intent, catalog);
    } catch (error) {
      if (!searchHost.takeCrash() && !(error instanceof BlueprintValidationError)) console.warn('A smaller first blueprint could not be built:', error);
      return undefined;
    }
  }

  /**
   * For a request not among the recorded ones, rows without thresholds (`looseRows`) and a short live search compete with
   * the legacy composer's blueprint. They have at most 5 % more entities than the legacy blueprint, and each shown one is
   * smaller than the previous.
   */
  async function challenged(usual: EngineResult, intent: ProductionIntent, planner: PlannerId, { fallback, search }: MainRowStrategies): Promise<EngineResult & { maxEntities?: number }> {
    if ((intent.options.optimizationProfile ?? 'compact') !== 'compact' || usual.artifact.blocks.length !== 1 || usesRows(usual)) return usual;
    const { maxEntities } = drawingLimits(usual.artifact);
    let best = usual;
    const enter = (next: EngineResult | undefined) => {
      if (next && beats(next.artifact, best.artifact, usual.artifact, maxEntities)) best = next;
    };
    const loose = looseRows;
    enter(loose);
    if (best === usual) preliminaryListener?.(usual.artifact);
    // Rows without a known bound measure themselves by their own stack; with one, something both leaner and squarer is found.
    if (best !== loose || isStrip(best.artifact)) enter(await challenger(intent, planner, quiet(fallback(maxEntities))));
    if (search && artifactScore(usual.artifact).entities <= largestSearched) {
      if (best !== usual && !isStrip(best.artifact)) preliminaryListener?.(best.artifact);
      const { rowSearchKernel } = await searchHost.current();
      const next = rowSearchKernel && await challenger(intent, planner, search(rowSearchKernel, maxEntities));
      // After a kernel failure what was found is unreliable.
      if (!searchHost.takeCrash()) enter(next);
    }
    return best === usual ? usual : { ...best, maxEntities };
  }

  async function attempt(intent: ProductionIntent, planner: PlannerId, runOptions?: EngineRunOptions): Promise<GenerationResult> {
    if (gameDataOfIntent(intent) === 'space-age') return attemptSpaceAge(intent);
    const strategySet = await currentRowStrategy(intent, runOptions);
    looseRows = undefined;
    let engine: EngineOrchestrator | undefined;
    try {
      engine = await engineFor(planner, strategySet ? 'rows' : 'plain', strategySet && [quiet(strategySet.guarded), compared(strategySet.fallback())]);
      const usual = await engine.run(intent, catalog);
      if (!strategySet) return { kind: 'success', ...usual };
      const best = await challenged(usual, intent, planner, strategySet);
      const standRun = await standRunOf(best, strategySet);
      return { kind: 'success', ...best, ...(standRun && { standRun }) };
    } catch (error) {
      const loose = error instanceof BlueprintValidationError && strategySet
        ? looseRows as EngineResult | undefined ?? await challenger(intent, planner, quiet(strategySet.fallback())) : undefined;
      if (loose) return { kind: 'success', ...loose };
      if (!engine) return failureOf(error);
      try {
        // Not a single one-piece blueprint: a too large request becomes a book of identical factories.
        return { kind: 'success', ...await engine.splitRefused(error, intent, catalog) };
      } catch (refusal) {
        return failureOf(refusal);
      }
    }
  }

  /**
   * A module is built by the same kind of engine as the request's. There is no row strategy here: the replication rung does
   * not give it to modules. A module on which the kernel crashed is unreliable: an exception, and TypeScript computes the
   * following ones.
   */
  async function buildModule({ intent, copies, planner }: Omit<ModuleTask, 'rung'>): Promise<ModuleBuild> {
    const gameData = gameDataOfIntent(intent);
    const [engine, gameCatalog] = await Promise.all([
      gameData === 'space-age' ? engineFor('highs', 'space-age') : engineFor(planner, 'plain'), loadGameCatalog(gameData)
    ]);
    const build = await engine.buildReplicationModule(intent, copies, gameCatalog);
    if (!host.takeCrash()) return build;
    engines.clear();
    throw new Error('a Rust kernel crashed while building the module');
  }

  const run: EngineRunner = async (intent, onProgressOfRun, planner = 'linear', onPreliminary, runOptions) => {
    listener = onProgressOfRun;
    let shown = Infinity;
    // The next blueprint on screen is always smaller than the previous one: even the legacy composer's second is sometimes a bit larger.
    preliminaryListener = onPreliminary && ((artifact) => {
      const { area } = artifactScore(artifact);
      if (area >= shown) return;
      shown = area;
      onPreliminary(artifact);
    });
    try {
      const result = await attempt(intent, planner, runOptions);
      if (!host.takeCrash()) return result;
      // The kernel crashed during the run: its result is unreliable, so the same request is repeated without kernels.
      engines.clear();
      return await attempt(intent, planner, runOptions);
    } finally {
      listener = undefined;
      preliminaryListener = undefined;
    }
  };
  return Object.assign(run, { buildModule });
}

type EngineResult = Awaited<ReturnType<EngineOrchestrator['run']>>;

/** A strategy without intermediate blueprints: each one costs a full check. */
const quiet = ({ id, compose }: ILayoutStrategy): ILayoutStrategy => ({ id, compose: ({ found: _, ...ctx }) => compose(ctx) });

/** Rows of a large factory: they answer themselves, and a strip or smaller blueprint goes to `onLayoutFound` for comparison with the legacy composer. */
const compared = (strategy: ILayoutStrategy): ILayoutStrategy => ({ id: strategy.id, compose: async (ctx) => {
  const graph = await ctx.solve(ctx.intent).catch(() => undefined);
  if (!graph || graph.nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0) <= quickMachines) return undefined;
  const layout = await quiet(strategy).compose(ctx);
  if (!layout || (layout.spatial.entities.length > largestSearched && !isLongStrip(layout.spatial))) return layout;
  ctx.found?.(layout);
  return undefined;
} });

const isStrip = ({ blocks }: ExportArtifact) => blocks.some(({ spatial }) => isLongStrip(spatial));

/** Whether the blueprint is better than the current one: within the entity limit, smaller than the legacy composer's blueprint, with a strip priced at `stripPrice` areas. */
function beats(next: ExportArtifact, present: ExportArtifact, usual: ExportArtifact, maxEntities: number): boolean {
  const { area, entities } = artifactScore(next);
  const priced = (artifact: ExportArtifact) => artifactScore(artifact).area * (isStrip(artifact) ? stripPrice : 1);
  return entities <= maxEntities && area < artifactScore(usual).area && priced(next) < priced(present);
}

/** Trace label of the `rows` strategy. Its engine constant would pull the row library into the Worker's initial code. */
const recordedRows = 'layout:rows';
/** Whether recorded rows composed the blueprint. */
const usesRows = ({ trace }: EngineResult) => Object.values(trace.selectedStamps).some(({ stampId }) => stampId === recordedRows);

/** The stand run of the blueprint the player copies, whatever its name; only recorded rows have one. */
async function standRunOf(result: EngineResult, { standRun }: MainRowStrategies): Promise<StandRun | undefined> {
  const [block, ...others] = result.artifact.blocks;
  if (!standRun || !block || others.length || !usesRows(result)) return undefined;
  const sha256 = await sha256Hex(engineString(block)).catch(() => undefined);
  return sha256 === undefined ? undefined : standRun(sha256);
}

/** Errors of the request itself (nothing to craft, unknown item imported): no layout changes them. */
const requestIssue = /^(NO_BUILDABLE_BLOCKS$|SUPPLIED_|TECHNOLOGY_LEVEL_)/;

/** An engine exception as `GenerationFailure`. */
function failureOf(error: unknown): GenerationResult {
  if (error instanceof BlueprintValidationError) {
    const codes = new Set(error.trace.issues.map(({ code }) => code));
    const blocking = (list: readonly string[]) => error.trace.issues.some(({ code, severity }) => severity === 'error' && list.includes(code));
    return {
      kind: 'failure',
      code: codes.has('COMPACT_ROUTING_BUDGET') ? 'routing-budget'
        : codes.has('COMPACT_ROUTING_UNREACHABLE') ? 'routing-unreachable'
          : blocking(constraintIssueCodes) ? 'constraints'
            : blocking(surfaceIssueCodes) ? 'surface'
              : error.trace.issues.some(({ code, severity }) => severity === 'error' && requestIssue.test(code)) ? 'request'
                : 'validation',
      trace: error.trace, layouts: error.layouts, factoryGraph: error.factoryGraph
    };
  }
  return { kind: 'failure', code: 'engine', message: error instanceof Error ? error.message : String(error) };
}

/** Run without WASM kernels, on TypeScript alone: for tests and environments without Worker. */
export const runEngine = createEngineRunner();
