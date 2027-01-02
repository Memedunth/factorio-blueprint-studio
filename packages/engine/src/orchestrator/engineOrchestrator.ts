import type { BlockSpec, BlueprintQualityReport, FactoryPlanIR, ProductionGraphIR, ProductionNode, ExportArtifact, IGameDataCatalog, IInterBlockAssembler, IProductionSolver, ISegmentationPolicy, IStampStrategy, PipelineTrace, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { BlueprintBookAssembler } from '../assemblers/blueprintBookAssembler.js';
import { CompactFactoryComposer, CompactRoutingError, CompactValidationError } from '../assemblers/compactFactoryComposer.js';
import { MainBusComposer, MainBusRefusedError, MainBusValidationError } from '../assemblers/mainBusComposer.js';
import { asCompactBlueprint } from '../assemblers/compactBlueprint.js';
import type { CompactBlueprint } from '../assemblers/compactBlueprint.js';
import { CompactBusDeferred, firstCopyCount, maxReplicationAttempts, minReplicationBlocks, moduleBookLimit, moduleIntent, moduleSides, portsOnSides, ReplicationSearch, replicateModule, seamGap } from '../assemblers/compactReplication.js';
import type { ModuleBuild, ModuleBuilds } from '../assemblers/compactReplication.js';
import { moduleSplitMachines } from '../assemblers/moduleSplit.js';
import { applySnapToGrid } from '../assemblers/snapToGrid.js';
import { BlueprintCodec } from '../codec/blueprintCodec.js';
import { SimpleSegmenter } from '../segmenters/simpleSegmenter.js';
import { LayoutAwareSegmenter } from '../segmenters/layoutAwareSegmenter.js';
import type { FusionDecision } from '../segmenters/layoutAwareSegmenter.js';
import { LinearProductionSolver } from '../solvers/linearProductionSolver.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { analyzeSuppliedItems } from '../solvers/suppliedItems.js';
import { tagStaleFuel } from '../solvers/spoilableFuel.js';
import { BasicAssemblerStamp } from '../stamps/basicAssemblerStamp.js';
import { BeaconRowStamp } from '../stamps/beaconRowStamp.js';
import { ChemicalPlantStamp, DoubleSidedChemicalPlantStamp } from '../stamps/chemicalPlantStamp.js';
import { CompactFluidAssemblerStamp, ComplexAssemblerStamp, HalfBeltAssemblerStamp } from '../stamps/complexAssemblerStamp.js';
import { DirectInsertionCircuitStamp } from '../stamps/directInsertionCircuitStamp.js';
import { DirectInsertionPairStamp, LocalProducerPairStamp } from '../stamps/directInsertionPairStamp.js';
import { LocalCableCircuitStamp } from '../stamps/localCableCircuitStamp.js';
import { SmelterStamp } from '../stamps/smelterStamp.js';
import { HeatedRecyclerStamp } from '../stamps/heatedRecycler.js';
import { HeatedRowStamp } from '../stamps/heatedRow.js';
import { OilRefineryStamp } from '../stamps/oilRefineryStamp.js';
import { MultiSideAssemblerStamp } from '../stamps/multiSideAssemblerStamp.js';
import { MirroredBeaconRowStamp } from '../stamps/mirroredBeaconRowStamp.js';
import { Beacon4RowStamp, Beacon8SandwichStamp } from '../stamps/beaconSandwichStamp.js';
import { LabArrayStamp } from '../stamps/labArrayStamp.js';
import { BiolabArrayStamp } from '../stamps/biolabArrayStamp.js';
import { RocketSiloStamp } from '../stamps/rocketSiloStamp.js';
import { CentrifugeStamp } from '../stamps/centrifugeStamp.js';
import { RecyclerSortingStamp } from '../stamps/recyclerSortingStamp.js';
import { WideInputAssemblerStamp } from '../stamps/wideInputAssemblerStamp.js';
import { RatePacedAssemblerStamp } from '../stamps/ratePacedAssemblerStamp.js';
import { nodeAtBeaconDensity, requestedBeaconDensity } from '../beacons/beaconDensity.js';
import { createStampValidation, StampRegistry, StampSelectionError } from '../stamps/stampRegistry.js';
import { withoutClosedLoopLinks } from '../stamps/catalystLoop.js';
import { sorterRows, withoutDisposedSurplus } from '../assemblers/disposedSurplus.js';
import { chainSpoilableFuelBlocks } from '../assemblers/spoilableFuelChain.js';
import { fuelTakingBlock, spoilageFuelBlock } from '../assemblers/blockRings.js';
import { ingredientAgesOnBranch } from '../assemblers/workshopLimiters.js';
import type { ValidationPipeline } from '../validators/validationPipeline.js';
import { buildFactoryGraphView } from './factoryGraphView.js';
import type { FactoryGraphView } from './factoryGraphView.js';
import { evaluateBlueprintQuality } from '../blueprintQualityEvaluator.js';
import { analyzeUserConstraints } from '../constraints/userConstraints.js';
import { analyzeSurface } from '../surfaces/surfaceAnalysis.js';
import { analyzeTechnologyLevels } from '../constraints/technologyLevels.js';
import { coproductOutletWarnings } from '../solvers/coproductOutlet.js';
import { withScrapMargin } from '../solvers/scrapMargin.js';
import { spoilageStepIssue, spoilageStepNodes, withoutSpoilageSteps } from './spoilageSteps.js';
import { SpoilageBufferStamp } from '../stamps/spoilageBufferStamp.js';
import { StageTimer, TimedBlueprintCodec, TimedValidationPipeline } from './stageTimer.js';
import type { EngineClock } from './stageTimer.js';
import { ProgressSpan, ProgressTracker } from './progress.js';
import type { EngineProgressListener } from './progress.js';
import type { RouteKernelFactory } from '../assemblers/routeKernel.js';
import { LaneFlowValidationRule } from '../validators/laneFlowRule.js';
import { solveSteadyState, steadyStateShortfalls } from '../validators/steadyStateRule.js';
import { ValidatorKernel } from '../validators/validatorKernel.js';
import type { ValidatorKernelFactory } from '../validators/validatorKernel.js';
import { steadySolve } from '../solvers/steadyPlan.js';
import { namedArtifact } from '../naming/artifactNames.js';
import { finishLayout } from './layoutStrategy.js';
import { runAtLivingRate } from './livingRate.js';
import type { ILayoutStrategy, LayoutResult, PrebuiltLayout } from './layoutStrategy.js';
import { HeatedStartError, primedFactory } from './heatedStart.js';
import { busRefusal, estimatedTiles, factoryBook, factoryCounts, factoryIntent, flatStampTiles, isBaseGame, isTooLargeForOneFactory, previewsBus } from './splitFactories.js';

interface EngineOptions {
  solver?: IProductionSolver;
  /** Optional synchronous search backend for corridors of the compact composer. */
  routeKernel?: RouteKernelFactory;
  /** Optional synchronous backend of the lane and steady-state rules; a pipeline passed in `validation` brings its own rules. */
  validatorKernel?: ValidatorKernelFactory;
  segmenter?: ISegmentationPolicy;
  stamps?: StampRegistry;
  validation?: ValidationPipeline;
  assemblers?: Readonly<Partial<Record<ProductionIntent['options']['outputMode'], IInterBlockAssembler>>>;
  /**
   * The caller's clock in milliseconds. With it `trace.timingsMs` gets the stage times (`StageTimer`), without it it stays
   * empty, and the validation and codec wrappers are not created at all.
   */
  now?: EngineClock;
  /**
   * Compact composer options. `channelsFromRoutes` and `packingSearch` are on by default, the rest are probes, off by
   * default. `channelsFromRoutes` takes the width of channels and perimeter margins from the routes of the first routing
   * and routes again, on a flat factory and the workshop top level; `channelsInWorkshops` does the same inside workshops
   * too (measurement); `channelsWiden`: if the narrowed plan does not route, only the channels and margins at the failure
   * are widened and the factory is routed again; `packingSearch` is placement search: the best layouts from a search over
   * order and turns are routed as extra candidates on a flat factory and the workshop top level. `replication` (on by
   * default) is the replication rung between workshops and bus: a module at R/n is built once and becomes n copies in a
   * column; `replicationModule` is for stand measurement: the rung returns one copy of the chosen module instead of n
   * (ports at R/n). `retryWorkshopsWithoutSides` (off by default) runs the workshop variant without port sides even after
   * the variant with sides failed; the improver tries it as a separate variant. `replicationSplit` (off by default): before
   * the modules the rung counts the factory's whole machines for each n in the search window (`moduleSplitMachines`) and
   * skips n whose machine surplus exceeds `replicationSplitTolerance` (a share of the smallest in the window, 0 by
   * default); enable only after an in-game stand run.
   */
  compact?: {
    channelsFromRoutes?: boolean; channelsInWorkshops?: boolean; channelsWiden?: boolean; packingSearch?: boolean; fastFirst?: boolean;
    replication?: boolean; replicationModule?: boolean; retryWorkshopsWithoutSides?: boolean;
    replicationSplit?: boolean; replicationSplitTolerance?: number;
  };
  /**
   * Preliminary result (with `compact.fastFirst`, off by default): the first valid `compact-factory` blueprint found
   * before the composer's ladder ends. The final result of `run` is the same as without it.
   */
  onPreliminary?: (artifact: ExportArtifact) => void;
  /**
   * Run progress: stage, composer step and share of the work done, 0…1, never decreasing. The share is counted by work
   * (search nodes, workshops, bus candidates, blocks), not by time; the result does not depend on the callback.
   */
  onProgress?: EngineProgressListener;
  /**
   * Layout strategies: a finished blueprint of the whole factory, which `run()` tries in turn before segmentation. Empty by
   * default: the path and bytes are the same as without them. A strategy's blueprint passes full validation; with an
   * `error` level issue it counts as a miss. Child orchestrators (replication modules) do not inherit strategies.
   */
  layoutStrategies?: readonly ILayoutStrategy[];
  /**
   * Strategies only (improver): if none gave a valid blueprint, `run()` throws `BlueprintValidationError` with code
   * `LAYOUT_STRATEGY_MISS` instead of taking the usual path.
   */
  layoutStrategiesExclusive?: boolean;
  /** An intermediate blueprint of a strategy that is still searching: validated and finished, like the result of `run()`. */
  onLayoutFound?: (result: LayoutResult) => void;
  /**
   * Rivals of the finished blueprint (none by default, same bytes): after the usual path each of these strategies tries the
   * same request, and the blueprint with the smaller area, then fewer entities, stays. For `compact-factory`.
   */
  layoutChallengers?: readonly ILayoutStrategy[];
  /**
   * A too large request (off by default, the site enables it): a `compact-factory` or `main-bus` that could not be laid out
   * as one factory becomes a book of equal smaller factories that give the requested rate together, and if even a smaller
   * one does not compose, a modular book of blocks. Without the option such a request gives `BlueprintValidationError`.
   * With `'on-request'`, `run()` refuses the same way, without attempts doomed to fail, and `splitRefused` composes the
   * book: the caller gets to try something of its own in between.
   */
  splitFactories?: boolean | 'on-request';
  /**
   * Replication modules built elsewhere in parallel (on the site, Web Workers). The search order and the choice of winner
   * are the same, so bytes and diagnostics depend neither on the port nor on its timing. Without the port modules are built
   * here one by one.
   */
  moduleBuilds?: ModuleBuilds;
  /**
   * Whether to order modules from the port already before the workshop ladder (yes by default). A request that composes as
   * workshops will not need them, so `false` is for devices without spare threads: the replication rung orders the modules,
   * and the engine builds the first one itself.
   */
  moduleBuildsAhead?: boolean;
}

interface EngineResult {
  artifact: ExportArtifact;
  trace: PipelineTrace;
  factoryGraph: FactoryGraphView;
  quality: BlueprintQualityReport;
}

type StampCandidate = ReturnType<StampRegistry['select']>;

function specCacheKey(spec: BlockSpec): string {
  return JSON.stringify({
    id: spec.id,
    nodes: spec.nodes.map(({ id, recipeId, machineId, exactMachineCount, ceilMachineCount, beaconCount, items, inputs, outputs }) => [
      id, recipeId, machineId, Math.round(exactMachineCount * 1e6), ceilMachineCount, beaconCount ?? 0, items ?? null,
      inputs.map(({ itemId, ratePerSec, isFluid }) => [itemId, Math.round(ratePerSec * 1e6), isFluid]),
      outputs.map(({ itemId, ratePerSec, isFluid }) => [itemId, Math.round(ratePerSec * 1e6), isFluid])
    ]),
    inputs: spec.inputs.map(({ id, itemId, isFluid, ratePerSec, laneCount, side, offsetTile }) => [
      id, itemId, isFluid, Math.round(ratePerSec * 1e6), laneCount, side, offsetTile ?? null
    ]),
    outputs: spec.outputs.map(({ id, itemId, isFluid, ratePerSec, laneCount, side, offsetTile }) => [
      id, itemId, isFluid, Math.round(ratePerSec * 1e6), laneCount, side, offsetTile ?? null
    ])
  });
}

export class BlueprintValidationError extends Error {
  constructor(
    readonly trace: PipelineTrace,
    readonly layouts: readonly SpatialBlueprintIR[] = [],
    readonly factoryGraph?: FactoryGraphView
  ) {
    super('Blueprint validation failed');
  }
}

/** One factory could not be laid out (or is too large to try), although all its blocks are built; without `blocks` it is too large even to build them. */
class FactoryLayoutError extends BlueprintValidationError {
  constructor(trace: PipelineTrace, layouts: readonly SpatialBlueprintIR[], factoryGraph: FactoryGraphView | undefined,
    readonly blocks: Array<{ spec: BlockSpec; spatial: SpatialBlueprintIR }>, readonly counts: readonly number[],
    /** The catalog of the request's surface. */
    readonly catalog: IGameDataCatalog,
    /** Tiles of a composed factory refused only for its slow start (`HeatedStartError`). */
    readonly frozenTiles?: number) {
    super(trace, layouts, factoryGraph);
  }

  /** The layout refused for its flow alone (`STEADY_STATE_SHORTFALL`), as text to compare two of them. */
  get flowRefusedLayout(): string | undefined {
    const errors = this.trace.issues.filter(({ severity }) => severity === 'error');
    if (!errors.length || !errors.every(({ code }) => code === 'STEADY_STATE_SHORTFALL')) return undefined;
    return JSON.stringify(this.layouts[0]?.entities.map(({ prototypeId, tx, ty, dir, recipeId }) => [prototypeId, tx, ty, dir, recipeId]));
  }
}

/** Default ordered stamp strategies and fallbacks of `EngineOrchestrator`, for registries that add their own. */
export function defaultStampStrategies(): { strategies: IStampStrategy[]; fallbacks: IStampStrategy[] } {
  return { strategies: [
    new SmelterStamp(), new BasicAssemblerStamp(), new ComplexAssemblerStamp(), new CompactFluidAssemblerStamp(),
    new ChemicalPlantStamp(), new DoubleSidedChemicalPlantStamp(), new DirectInsertionCircuitStamp(), new OilRefineryStamp(),
    new LocalCableCircuitStamp(), new DirectInsertionPairStamp(), new LocalProducerPairStamp(), new HalfBeltAssemblerStamp(),
    new BeaconRowStamp(), new MirroredBeaconRowStamp(), new MultiSideAssemblerStamp(),
    new Beacon4RowStamp(), new Beacon8SandwichStamp(),
    new LabArrayStamp(), new BiolabArrayStamp(), new RocketSiloStamp(),
    new CentrifugeStamp(), new WideInputAssemblerStamp(), new RecyclerSortingStamp(), new SpoilageBufferStamp(),
    new HeatedRowStamp(), new HeatedRecyclerStamp()
  ], fallbacks: [
    new RatePacedAssemblerStamp()
  ] };
}

/** Creates the default ordered stamp registry used by `EngineOrchestrator`. */
export function createDefaultStampRegistry(): StampRegistry {
  const { strategies, fallbacks } = defaultStampStrategies();
  return new StampRegistry(strategies, fallbacks);
}

/** Smaller total blueprint area; at equal area, fewer entities. */
function isSmaller(a: EngineResult, b: EngineResult): boolean {
  const size = ({ artifact }: EngineResult) => artifact.blocks.reduce(([area, entities], { spatial }) =>
    [area + spatial.width * spatial.height, entities + spatial.entities.length] as const, [0, 0] as readonly [number, number]);
  const [[areaA, entitiesA], [areaB, entitiesB]] = [size(a), size(b)];
  return areaA < areaB || (areaA === areaB && entitiesA < entitiesB);
}

/** A result as the caller gets it: its blueprints have names for the player. */
const named = <T extends { artifact: ExportArtifact; trace: PipelineTrace }>(result: T, intent: ProductionIntent): T =>
  ({ ...result, artifact: namedArtifact(result.artifact, intent, result.trace.plan) });

export class EngineOrchestrator {
  private readonly solver: IProductionSolver;
  private readonly segmenter: ISegmentationPolicy;
  private readonly stamps: StampRegistry;
  private readonly validation: ValidationPipeline;
  private readonly assemblers: NonNullable<EngineOptions['assemblers']>;
  private readonly compact: CompactFactoryComposer;
  private readonly mainBus: MainBusComposer;
  private readonly clock: EngineClock | undefined;
  private readonly codec: BlueprintCodec | undefined;
  private timer: StageTimer | undefined;
  private readonly options: EngineOptions;
  private readonly replication: boolean;
  private readonly progressListener: EngineProgressListener | undefined;
  private readonly layoutStrategies: readonly ILayoutStrategy[];
  private readonly layoutStrategiesExclusive: boolean;
  private tracker: ProgressTracker | undefined;

  lastSegmentationDecisions: readonly FusionDecision[] = [];
  /**
   * Diagnostics of the last replication rung: every module attempt in order and the chosen copy count;
   * `undefined` when the last compact factory did not reach the rung.
   */
  lastReplication: {
    book: number; attempts: Array<{ n: number; outcome: string; area?: number; entities?: number; gap?: number }>; chosen?: number;
    /** With `compact.replicationSplit`: whole machines of every count of the search window and the counts skipped. */
    split?: Array<{ n: number; machines: number; excess: number }>; skipped?: number[];
  } | undefined;

  constructor(options: EngineOptions = {}) {
    this.options = options;
    this.replication = options.compact?.replication ?? true;
    this.solver = options.solver ?? new LinearProductionSolver();
    this.stamps = options.stamps ?? createDefaultStampRegistry();
    this.clock = options.now;
    this.progressListener = options.onProgress;
    this.layoutStrategies = options.layoutStrategies ?? [];
    this.layoutStrategiesExclusive = options.layoutStrategiesExclusive ?? false;
    const validation = options.validation ?? createStampValidation(options.validatorKernel);
    this.validation = this.clock ? new TimedValidationPipeline(validation, () => this.timer) : validation;
    this.codec = this.clock ? new TimedBlueprintCodec(new BlueprintCodec(), () => this.timer) : undefined;
    this.segmenter = options.segmenter ?? new LayoutAwareSegmenter({
      select: (block, ctx) => this.selectStamp(block, ctx)
    });
    // Composers analyse the lanes of built blocks on the validator kernel too; the answers are the same as without it.
    const laneRule = new LaneFlowValidationRule(options.validatorKernel && new ValidatorKernel(options.validatorKernel));
    this.compact = new CompactFactoryComposer(this.validation, this.codec, options.routeKernel, laneRule);
    this.compact.channelsFromRoutes = options.compact?.channelsFromRoutes ?? true;
    this.compact.channelsInWorkshops = options.compact?.channelsInWorkshops ?? false;
    this.compact.channelsWiden = options.compact?.channelsWiden ?? false;
    this.compact.packingSearch = options.compact?.packingSearch ?? true;
    this.compact.retryWorkshopsWithoutSides = options.compact?.retryWorkshopsWithoutSides ?? false;
    this.compact.deferBus = this.replication;
    const { onPreliminary } = options;
    if (options.compact?.fastFirst && onPreliminary) {
      this.compact.preliminary = (artifact, { catalog, intent }) => {
        try {
          onPreliminary(namedArtifact(primedFactory(artifact, catalog, this.codec), intent));
        } catch (error) {
          // A first factory that would stay frozen is not shown: the ladder goes on.
          if (!(error instanceof HeatedStartError)) throw error;
        }
      };
    }
    this.mainBus = new MainBusComposer(this.validation, this.codec, (b, p, c, o) => this.compact.composeCluster(b, p, c, o), laneRule);
    this.assemblers = { 'blueprint-book': new BlueprintBookAssembler(this.codec), ...options.assemblers };
  }

  private selectStamp(spec: BlockSpec, ctx: { intent: ProductionIntent; catalog: IGameDataCatalog }): StampCandidate {
    const timer = this.timer;
    return timer
      ? timer.time('stamps', () => this.stamps.select(spec, ctx, this.validation))
      : this.stamps.select(spec, ctx, this.validation);
  }

  private stage<T>(stage: 'segment' | 'compose' | 'quality', run: () => T): T {
    return this.timer ? this.timer.time(stage, run) : run();
  }

  /** A vanilla factory, single or on a main bus, that its own by-product fluid would stall gets a plan that finishes the leftover; others do not. */
  private async solve(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<ProductionGraphIR> {
    const plain = (request: ProductionIntent) => this.solver.solve(request, catalog);
    const isOneFactory = intent.layoutMode === 'compact-factory' || intent.layoutMode === 'main-bus';
    const solve = isOneFactory && isBaseGame(intent) ? steadySolve(plain, catalog) : plain;
    const graph = await (this.timer ? this.timer.timeAsync('solve', () => solve(intent)) : solve(intent));
    return withScrapMargin(graph, { intent, catalog });
  }

  /** `run()`, and for a single factory with spoilable fuel, at the lowest rate at which it stays alive (`livingRate.ts`). */
  runAtLivingRate(intent: ProductionIntent, dataCatalog: IGameDataCatalog): ReturnType<EngineOrchestrator['run']> {
    // Machines are researched but not tied to a surface: a recycler is built on Fulgora and works on Gleba too.
    const surface = analyzeSurface(intent, dataCatalog)?.catalog ?? dataCatalog;
    return runAtLivingRate({
      run: (request) => this.run(request, dataCatalog), isRefusal: (error) => error instanceof BlueprintValidationError,
      validate: (bp) => this.validation.run(bp, dataCatalog), codec: this.codec ?? new BlueprintCodec(),
      available: analyzeUserConstraints(intent, dataCatalog)?.catalog ?? dataCatalog,
      priced: analyzeUserConstraints(intent, surface)?.catalog ?? surface
    }, intent, dataCatalog);
  }

  async run(intent: ProductionIntent, dataCatalog: IGameDataCatalog): Promise<EngineResult> {
    return named(await this.runBest(intent, dataCatalog), intent);
  }

  private async runBest(intent: ProductionIntent, dataCatalog: IGameDataCatalog): Promise<EngineResult> {
    const { layoutChallengers = [] } = this.options;
    if (!layoutChallengers.length || intent.layoutMode !== 'compact-factory') return await this.runUsual(intent, dataCatalog);
    let best: EngineResult | undefined;
    let refusal: unknown;
    try {
      best = await this.runUsual(intent, dataCatalog);
    } catch (error) {
      if (!(error instanceof BlueprintValidationError)) throw error;
      refusal = error;
    }
    const { onPreliminary: _preliminary, onProgress: _progress, ...options } = this.options;
    for (const challenger of layoutChallengers) {
      try {
        const next = await new EngineOrchestrator({ ...options, solver: this.solver, stamps: this.stamps, validation: this.validation,
          layoutStrategies: [challenger], layoutStrategiesExclusive: true, layoutChallengers: [], splitFactories: false }).runBest(intent, dataCatalog);
        if (!best || isSmaller(next, best)) best = next;
      } catch (error) {
        if (!(error instanceof BlueprintValidationError)) throw error;
      }
    }
    if (!best) throw refusal;
    return best;
  }

  private async runUsual(intent: ProductionIntent, dataCatalog: IGameDataCatalog): Promise<EngineResult> {
    try {
      return await this.runWhole(intent, dataCatalog);
    } catch (error) {
      if (this.options.splitFactories !== true) throw error;
      return await this.splitLayout(error, intent, dataCatalog);
    }
  }

  /** The book of equal factories for a request that `run` refused with `error`; throws `error` when its cause is not the layout. */
  async splitRefused(error: unknown, intent: ProductionIntent, dataCatalog: IGameDataCatalog): Promise<EngineResult> {
    return named(await this.splitLayout(error, intent, dataCatalog), intent);
  }

  private async splitLayout(error: unknown, intent: ProductionIntent, dataCatalog: IGameDataCatalog): Promise<EngineResult> {
    if (!(error instanceof FactoryLayoutError)) throw error;
    return await this.splitFactory(error, intent, dataCatalog);
  }

  /**
   * The request that did not fit one factory as a book: equal factories at `R/n` (`factoryCounts`), or the blocks
   * themselves when no smaller factory composes either. The trace keeps the graph of the whole request.
   * A layout refused for its flow alone is not too large: without a smaller factory that passes, the refusal stands. So it
   * does at once when the smaller factory is that very layout: its machines are already the fewest. Likewise a factory that
   * thaws too slowly is not split further when the smaller one is no smaller on the ground.
   */
  private async splitFactory(refusal: FactoryLayoutError, intent: ProductionIntent, dataCatalog: IGameDataCatalog): Promise<EngineResult> {
    const { trace, factoryGraph, blocks, counts, catalog } = refusal;
    const reason = [...new Set(trace.issues.filter(({ severity }) => severity === 'error').map(({ code }) => code))].join(', ') || 'too many entities';
    const refused = refusal.flowRefusedLayout;
    const warnings = trace.issues.filter(({ severity }) => severity !== 'error');
    const { now: _now, onPreliminary: _preliminary, onProgress: _progress, ...options } = this.options;
    const child = new EngineOrchestrator({ ...options, solver: this.solver, stamps: this.stamps, validation: this.validation,
      layoutStrategies: [], layoutStrategiesExclusive: false, layoutChallengers: [], splitFactories: false });
    let frozenTiles = refusal.frozenTiles ?? Infinity;
    for (const count of counts) {
      try {
        const share = await child.runBest(factoryIntent(intent, count), dataCatalog);
        const factory = share.artifact.blocks[0]!.spatial;
        const targetIds = new Set(productionTargets(intent).map(({ itemId }) => itemId));
        const { artifact, plan, factoryGraph: graph } = factoryBook(factory, share.trace.graph.nodes, targetIds, count, dataCatalog, isBaseGame(intent));
        const quality = share.quality.factory;
        return {
          artifact, factoryGraph: graph,
          trace: { ...trace, plan, selectedStamps: share.trace.selectedStamps, issues: [...share.trace.issues, {
            code: 'FACTORY_SPLIT', severity: 'warning',
            message: `One factory for the whole request could not be laid out (${reason}): the book holds ${count} equal factories that give the requested rate together`
          }] },
          quality: { factory: quality, blocks: Object.fromEntries(artifact.blocks.map(({ blockId }) => [blockId, quality])) }
        };
      } catch (error) {
        if (!(error instanceof BlueprintValidationError)) throw error;
        if (!(error instanceof FactoryLayoutError)) continue;
        if (refused && error.flowRefusedLayout === refused) break;
        if (error.frozenTiles === undefined) continue;
        if (error.frozenTiles >= frozenTiles) break;
        frozenTiles = error.frozenTiles;
      }
    }
    if (refused || !blocks.length) throw refusal;
    const profile = intent.options.optimizationProfile ?? 'compact';
    const spatials = blocks.map(({ spatial }) => spatial);
    return {
      artifact: new BlueprintBookAssembler().assemble(blocks, trace.plan, { intent, catalog: dataCatalog }), factoryGraph: factoryGraph!,
      trace: { ...trace, issues: [...warnings, {
        code: 'FACTORY_SPLIT_BLOCKS', severity: 'warning',
        message: `One factory for the whole request could not be laid out (${reason}), nor a smaller one: the book holds the blocks, connect them by hand`
      }] },
      quality: {
        blocks: Object.fromEntries(spatials.map((spatial) => [spatial.id, evaluateBlueprintQuality(spatial, catalog, { profile })])),
        factory: evaluateBlueprintQuality(spatials, catalog, { profile })
      }
    };
  }

  private async runWhole(intent: ProductionIntent, dataCatalog: IGameDataCatalog): Promise<EngineResult> {
    // Surface of the request: the engine sees only what is allowed there; without `surfaceId` the catalog is the same.
    const surface = analyzeSurface(intent, dataCatalog);
    if (surface?.blocked) throw new BlueprintValidationError(surface.blockedTrace());
    // Player constraints: solvers see only available recipes and machines; without constraints the catalog is the same.
    const constraints = analyzeUserConstraints(intent, surface?.catalog ?? dataCatalog);
    if (constraints?.blocked) throw new BlueprintValidationError(constraints.blockedTrace());
    // Technology levels: recipe productivity from research in solvers and rules; without levels the catalog is the same.
    const research = analyzeTechnologyLevels(intent, constraints?.catalog ?? surface?.catalog ?? dataCatalog);
    if (research?.blocked) throw new BlueprintValidationError(research.blockedTrace());
    const catalog = research?.catalog ?? constraints?.catalog ?? surface?.catalog ?? dataCatalog;
    const supplied = analyzeSuppliedItems(intent, catalog);
    if (supplied?.errors.length) {
      throw new BlueprintValidationError({
        graph: { nodes: [], edges: [], rawInputs: [] }, plan: { blocks: [], links: [] }, selectedStamps: {},
        issues: [...supplied.errors], timingsMs: {}
      });
    }
    const requestWarnings = (graph: ProductionGraphIR): ValidationIssue[] =>
      [...(constraints?.warnings(graph) ?? []), ...(research?.warnings ?? []), ...(supplied?.warnings(graph) ?? []), ...coproductOutletWarnings(graph)];
    const assembler = intent.layoutMode === 'compact-factory'
      ? this.compact
      : intent.layoutMode === 'main-bus'
        ? this.mainBus
        : this.assemblers[intent.options.outputMode];
    if (!assembler) throw new Error(`Unsupported output mode: ${intent.options.outputMode}`);
    this.timer = this.clock ? new StageTimer(this.clock) : undefined;
    const tracker = this.progressListener ? new ProgressTracker(this.progressListener) : undefined;
    this.tracker = tracker;
    const composeSpan = tracker ? new ProgressSpan((fraction, step) => tracker.report('compose', fraction, step)) : undefined;
    this.compact.progress = composeSpan;
    this.mainBus.progress = composeSpan;
    tracker?.report('plan', 0);
    try {
      const prebuiltLayout = await this.tryLayoutStrategies(intent, catalog, requestWarnings);
      if (prebuiltLayout) {
        tracker?.done();
        return prebuiltLayout;
      }
      const { beaconDensity, modulePreset, optimizationProfile = 'compact' } = intent.options;
      const autoCompact = beaconDensity === 'auto' && modulePreset === 'beaconed-t3' && optimizationProfile === 'compact';
      let graph: ProductionGraphIR;
      let plan: FactoryPlanIR;
      let prebuilt: Map<string, StampCandidate>;
      let steppedBlocks: ReadonlyMap<string, { from: number; reason: 'feed-limited' | 'smaller-area' }> = new Map();
      if (autoCompact) {
        ({ graph, plan, prebuilt, steppedBlocks } = await this.chooseAutoDensity(intent, catalog));
      } else {
        graph = await this.solve(intent, catalog);
        plan = this.stage('segment', () => this.segmentBuildable(this.segmenter, graph, intent, catalog));
        prebuilt = new Map();
      }
      plan = tagStaleFuel(plan, catalog, intent.options.fuelItemId, ingredientAgesOnBranch(plan, catalog));
      this.lastSegmentationDecisions = this.segmenter instanceof LayoutAwareSegmenter ? this.segmenter.lastDecisions : [];
      if (!autoCompact) tracker?.report('plan', 1);
      const spoilageIssues = this.spoilageIssues(graph, intent, catalog);
      if (spoilageIssues.some(({ severity }) => severity === 'error')) {
        throw new BlueprintValidationError({
          graph, plan, selectedStamps: {}, issues: [...requestWarnings(graph), ...spoilageIssues],
          timingsMs: this.timer ? this.timer.snapshot() : {}
        });
      }
      if (plan.blocks.length === 0) {
        const targetList = productionTargets(intent).map(({ itemId }) => itemId).join(', ');
        const trace: PipelineTrace = {
          graph,
          plan,
          selectedStamps: {},
          issues: [...spoilageIssues, {
            code: 'NO_BUILDABLE_BLOCKS',
            severity: 'error',
            message: targetList
              ? `Production intent has no buildable blocks (${targetList})`
              : 'Production intent has no buildable blocks'
          }],
          timingsMs: this.timer ? this.timer.snapshot() : {}
        };
        throw new BlueprintValidationError(trace);
      }
      if (!autoCompact) {
        this.checkPlanSupport(graph, plan, { intent, catalog }, spoilageIssues);
      }

      const trace: PipelineTrace = { graph, plan, selectedStamps: {}, issues: [...requestWarnings(graph), ...spoilageIssues], timingsMs: {} };
      try {
        const result = await this.build(intent, catalog, assembler, graph, plan, prebuilt, trace, steppedBlocks);
        tracker?.done();
        return result;
      } finally {
        if (this.timer) Object.assign(trace.timingsMs, this.timer.snapshot());
      }
    } finally {
      this.timer = undefined;
      this.tracker = undefined;
      this.compact.progress = undefined;
      this.mainBus.progress = undefined;
    }
  }

  /**
   * Layout strategies in turn: the first whose blueprint passed full validation without errors gives the result of `run()`.
   * Without strategies, `undefined` at once. In `layoutStrategiesExclusive` mode a miss of all strategies is a
   * `BlueprintValidationError` with code `LAYOUT_STRATEGY_MISS` (the trace holds the last graph the strategy got).
   */
  private async tryLayoutStrategies(
    intent: ProductionIntent, catalog: IGameDataCatalog, requestWarnings: (graph: ProductionGraphIR) => ValidationIssue[]
  ): Promise<LayoutResult | undefined> {
    if (this.layoutStrategies.length === 0 && !this.layoutStrategiesExclusive) return undefined;
    let lastGraph: ProductionGraphIR | undefined;
    const ctx = {
      intent,
      catalog,
      validation: this.validation,
      solve: async (request: ProductionIntent) => {
        lastGraph = await this.solve(request, catalog);
        return lastGraph;
      }
    };
    const finish = (strategyId: string, layout: PrebuiltLayout): LayoutResult | undefined => {
      const issues = this.validation.run(layout.spatial, catalog);
      if (issues.some(({ severity }) => severity === 'error')) return undefined;
      return finishLayout({
        strategyId, layout, intent, catalog, codec: this.codec ?? new BlueprintCodec(),
        issues: [...requestWarnings(layout.graph), ...(layout.warnings ?? []), ...issues]
      });
    };
    const { onLayoutFound } = this.options;
    for (const strategy of this.layoutStrategies) {
      const own = onLayoutFound ? { ...ctx, found: (layout: PrebuiltLayout) => {
        const result = finish(strategy.id, layout);
        if (result) onLayoutFound(named(result, intent));
      } } : ctx;
      const layout = this.timer
        ? await this.timer.timeAsync('compose', () => strategy.compose(own))
        : await strategy.compose(own);
      const result = layout && this.stage('quality', () => finish(strategy.id, layout));
      if (!result) continue;
      if (this.timer) Object.assign(result.trace.timingsMs, this.timer.snapshot());
      return result;
    }
    if (!this.layoutStrategiesExclusive) return undefined;
    throw new BlueprintValidationError({
      graph: lastGraph ?? { nodes: [], edges: [], rawInputs: [] },
      plan: { blocks: [], links: [] },
      selectedStamps: {},
      issues: [{
        code: 'LAYOUT_STRATEGY_MISS',
        severity: 'error',
        message: this.layoutStrategies.length
          ? `No layout strategy built a valid blueprint (${this.layoutStrategies.map(({ id }) => id).join(', ')})`
          : 'No layout strategy is registered'
      }],
      timingsMs: this.timer ? this.timer.snapshot() : {}
    });
  }

  /** The compact composer still requires a crafting machine in each production block. */
  private canBuildBuffers(intent: ProductionIntent, catalog: IGameDataCatalog): boolean {
    return intent.layoutMode !== 'compact-factory' && !!catalog.getStackSize;
  }

  private spoilageIssues(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog): ValidationIssue[] {
    if (this.canBuildBuffers(intent, catalog)) return [];
    const singleBlueprint = intent.layoutMode === 'compact-factory' || intent.layoutMode === 'main-bus';
    return spoilageStepNodes(graph, catalog).map((node) => spoilageStepIssue(node, catalog, singleBlueprint ? 'error' : 'warning'));
  }

  private segmentBuildable(
    segmenter: ISegmentationPolicy, graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog
  ): FactoryPlanIR {
    return segmenter.segment(this.canBuildBuffers(intent, catalog) ? graph : withoutSpoilageSteps(graph, catalog), intent, catalog);
  }

  private hasStampSupportWithFallback(spec: BlockSpec, ctx: { intent: ProductionIntent; catalog: IGameDataCatalog }): boolean {
    if (this.stamps.hasSupport(spec, ctx)) return true;
    if (spec.nodes.length === 1 && (spec.nodes[0]!.beaconCount ?? 0) > 0) {
      for (const density of [1, 0] as const) {
        if ((spec.nodes[0]!.beaconCount ?? 0) <= density) continue;
        const stepped = nodeAtBeaconDensity(spec.nodes[0]!, density, ctx.intent, ctx.catalog);
        if (stepped && this.stamps.hasSupport({ ...spec, nodes: [stepped] }, ctx)) return true;
      }
    }
    return false;
  }

  /** `issues` are diagnostics the trace already has (spoilage steps): they stay in the trace here too. */
  private checkPlanSupport(
    graph: ProductionGraphIR,
    plan: FactoryPlanIR,
    ctx: { intent: ProductionIntent; catalog: IGameDataCatalog },
    issues: readonly ValidationIssue[] = []
  ): void {
    const unsupported = plan.blocks.filter((spec) => !this.hasStampSupportWithFallback(spec, ctx));
    if (unsupported.length === 0) return;
    const trace: PipelineTrace = {
      graph,
      plan,
      selectedStamps: {},
      issues: [...issues, ...unsupported.map((spec) => ({
        code: 'NO_STAMP_SUPPORTS_BLOCK',
        severity: 'error' as const,
        blockId: spec.id,
        message: `No stamp supports block ${spec.id}`
      }))],
      timingsMs: this.timer ? this.timer.snapshot() : {}
    };
    throw new BlueprintValidationError(trace);
  }

  private selectWithBeaconFallback(
    spec: BlockSpec,
    ctx: { intent: ProductionIntent; catalog: IGameDataCatalog }
  ): { spec: BlockSpec; candidate: StampCandidate; steppedFrom?: { from: number; reason: 'feed-limited' | 'smaller-area' } } {
    let primary: StampCandidate | undefined;
    let primaryError: unknown;
    try {
      primary = this.selectStamp(spec, ctx);
      if (!primary.issues.some((issue) => issue.severity === 'error') && !primary.usedFallback) {
        return { spec, candidate: primary };
      }
    } catch (error) {
      primaryError = error;
      if (!(error instanceof StampSelectionError)) throw error;
    }

    const primaryValid = Boolean(primary && !primary.issues.some((issue) => issue.severity === 'error'));
    const originalNode = spec.nodes[0];
    const originalBeacons = originalNode?.beaconCount ?? 0;
    if (spec.nodes.length === 1 && originalNode && originalBeacons > 0) {
      const options: Array<{ spec: BlockSpec; candidate: StampCandidate }> = [];
      if (primary && !primary.issues.some((issue) => issue.severity === 'error')) {
        options.push({ spec, candidate: primary });
      }
      for (const density of [1, 0] as const) {
        if (originalBeacons <= density) continue;
        const steppedNode = nodeAtBeaconDensity(originalNode, density, ctx.intent, ctx.catalog);
        if (!steppedNode) continue;
        const steppedSpec: BlockSpec = { ...spec, nodes: [steppedNode] };
        try {
          const built = this.selectStamp(steppedSpec, ctx);
          if (!built.issues.some((issue) => issue.severity === 'error')) {
            options.push({ spec: steppedSpec, candidate: built });
          }
        } catch (error) {
          if (!(error instanceof StampSelectionError)) throw error;
        }
      }
      if (options.length > 0) {
        options.sort((a, b) =>
          a.candidate.metrics.area - b.candidate.metrics.area
          || a.candidate.metrics.entityCount - b.candidate.metrics.entityCount
          || (b.spec.nodes[0]?.beaconCount ?? 0) - (a.spec.nodes[0]?.beaconCount ?? 0)
        );
        const best = options[0]!;
        const chosenBeacons = best.spec.nodes[0]?.beaconCount ?? 0;
        return {
          spec: best.spec,
          candidate: best.candidate,
          ...(chosenBeacons < originalBeacons && {
            steppedFrom: { from: originalBeacons, reason: primaryValid ? 'smaller-area' : 'feed-limited' }
          })
        };
      }
    }

    if (primary) return { spec, candidate: primary };
    throw primaryError;
  }

  private async build(
    intent: ProductionIntent, catalog: IGameDataCatalog, assembler: IInterBlockAssembler | CompactFactoryComposer | MainBusComposer,
    graph: ProductionGraphIR,
    plan: FactoryPlanIR, prebuilt: Map<string, StampCandidate>, trace: PipelineTrace,
    steppedBlocks: ReadonlyMap<string, { from: number; reason: 'feed-limited' | 'smaller-area' }> = new Map()
  ): Promise<{ artifact: ExportArtifact; trace: PipelineTrace; factoryGraph: FactoryGraphView; quality: BlueprintQualityReport }> {
    const ctx = { intent, catalog };
    const requested = requestedBeaconDensity(intent);
    const warnedFallback = new Set<string>();
    for (const node of graph.nodes) {
      if (requested && node.beaconCount !== undefined && node.beaconCount < requested) {
        warnedFallback.add(node.id);
        trace.issues.push({
          code: 'BEACON_DENSITY_FALLBACK', severity: 'warning', blockId: node.id,
          message: `${node.recipeId} uses ${node.beaconCount} beacon(s): no exact-coverage row with ${requested} fits its footprint, fluids, belt lanes or inserter faces`
        });
      }
    }
    if (assembler === this.compact || assembler === this.mainBus) {
      try {
        this.stage('compose', () => (assembler === this.compact ? this.compact : this.mainBus).checkSize(plan, ctx));
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
        trace.issues.push({ code: error.code, severity: 'error', message: error.message });
        if (isBaseGame(intent)) throw new FactoryLayoutError(trace, [], undefined, [], factoryCounts(estimatedTiles(plan, catalog), catalog, intent), catalog);
        throw new BlueprintValidationError(trace);
      }
    }
    const blocks = plan.blocks.map((spec, blockIndex) => {
      this.tracker?.report('blocks', (blockIndex + 1) / plan.blocks.length);
      let resolvedSpec = spec;
      let candidate: StampCandidate;
      let steppedFrom = steppedBlocks.get(spec.id);
      try {
        const cached = prebuilt.get(spec.id);
        if (cached) {
          candidate = cached;
        } else {
          const resolved = this.selectWithBeaconFallback(spec, ctx);
          resolvedSpec = resolved.spec;
          candidate = resolved.candidate;
          if (resolved.steppedFrom !== undefined) steppedFrom = resolved.steppedFrom;
        }
      } catch (error) {
        if (error instanceof StampSelectionError) {
          trace.issues.push({
            code: error.code,
            severity: 'error',
            blockId: error.blockId,
            message: error.message
          });
          throw new BlueprintValidationError(trace);
        }
        throw error;
      }
      if (steppedFrom !== undefined && !warnedFallback.has(resolvedSpec.id)) {
        warnedFallback.add(resolvedSpec.id);
        const chosenBeacons = resolvedSpec.nodes[0]?.beaconCount ?? 0;
        const why = steppedFrom.reason === 'smaller-area'
          ? 'feed-limited layout is smaller with fewer beacons'
          : 'belt or inserter throughput limits machine speed';
        trace.issues.push({
          code: 'BEACON_DENSITY_FALLBACK',
          severity: 'warning',
          blockId: resolvedSpec.id,
          message: `${resolvedSpec.label} stepped down from ${steppedFrom.from} to ${chosenBeacons} beacon(s): ${why}`
        });
      }
      const { strategy, score, spatial, issues, metrics } = candidate;
      trace.selectedStamps[resolvedSpec.id] = { stampId: strategy.id, score };
      trace.issues.push(...issues);
      const inItems = new Set(spatial.inputs.map(({ itemId }) => itemId));
      const outItems = new Set(spatial.outputs.map(({ itemId }) => itemId));
      for (const node of resolvedSpec.nodes) {
        const shared = node.inputs
          .filter((inp) => !inp.isFluid && inItems.has(inp.itemId) && outItems.has(inp.itemId)
            && node.outputs.some((out) => !out.isFluid && out.itemId === inp.itemId))
          .map((inp) => inp.itemId);
        if (shared.length) {
          // The loop frame (`closeCatalystLoops`) could not close this block's loops: say why.
          const why = candidate.catalystLoop?.reason;
          trace.issues.push({
            code: 'CATALYST_GROSS_PORTS',
            severity: 'warning',
            blockId: resolvedSpec.id,
            message: `${node.recipeId} exposes gross catalyst ports (${shared.join(', ')}); connect an external loop with starter catalyst${why ? ` (loop not closed: ${why})` : ''}`
          });
        }
      }
      return { spec: resolvedSpec, spatial, metrics, valid: !issues.some(({ severity }) => severity === 'error') };
    });

    // The trace holds the plan that was built: a block that stepped down has other machine and beacon counts.
    if (blocks.some(({ spec }, index) => spec !== plan.blocks[index])) trace.plan = { ...plan, blocks: blocks.map(({ spec }) => spec) };

    const factoryGraph = buildFactoryGraphView(plan, blocks.map(({ spec, spatial, metrics, valid }) => ({
      blockId: spec.id, layoutId: spatial.id, width: spatial.width, height: spatial.height, metrics, valid
    })));
    if (trace.issues.some((issue) => issue.severity === 'error')) {
      throw new BlueprintValidationError(trace, blocks.map(({ spatial }) => spatial), factoryGraph);
    }
    let composing = false;
    const tiles = blocks.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0);
    const layoutError = (layouts: readonly SpatialBlueprintIR[], frozenTiles?: number) =>
      new FactoryLayoutError(trace, layouts, factoryGraph, blocks, factoryCounts(tiles, catalog, intent), catalog, frozenTiles);
    try {
      // Blocks that closed their catalyst loops return the item inside themselves: no link of the block to itself.
      // In single-blueprint layouts (`compact-factory` / `main-bus`), spoilable burner fuel runs as one
      // pass-through line across its consumers instead of a splitter tree.
      const unlooped = withoutClosedLoopLinks(plan, blocks);
      const singleLayout = assembler === this.compact || assembler === this.mainBus;
      const unstartable = singleLayout ? spoilageFuelBlock(unlooped, catalog) : undefined;
      if (unstartable) {
        throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Block ${unstartable} makes the factory's fuel only from its own spoilage: `
          + 'such a factory did not start in the in-game test');
      }
      const taker = singleLayout ? fuelTakingBlock(unlooped, catalog) : undefined;
      if (taker) {
        throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Block ${taker} takes the fuel of the factory's machines as an ingredient: `
          + 'such a factory stopped soon after its start in the in-game test');
      }
      const voided = singleLayout ? withoutDisposedSurplus(unlooped, blocks) : { plan: unlooped, blocks };
      const chained = singleLayout ? chainSpoilableFuelBlocks(voided.plan, voided.blocks, ctx) : voided;
      const routed = chained.plan;
      const routedBlocks = chained.blocks;
      composing = singleLayout;
      let doomedBus: CompactRoutingError | undefined;
      if (singleLayout && this.options.splitFactories) {
        if (!isBaseGame(intent)) {
          if (isTooLargeForOneFactory(tiles, catalog, intent)) throw layoutError([]);
        } else {
          doomedBus = busRefusal(tiles, routedBlocks, routed, ctx);
          if (doomedBus && assembler === this.mainBus) throw doomedBus;
        }
      }
      // A book takes the place of a refused base-game bus: it needs the reason, not the invalid factory.
      this.mainBus.verdictOnly = this.compact.busVerdictOnly = singleLayout && !!this.options.splitFactories && isBaseGame(intent);
      let artifact: ExportArtifact;
      try {
        artifact = assembler === this.compact
          ? await this.composeCompact(routedBlocks, routed, ctx, trace, doomedBus)
          : this.stage('compose', () => assembler.assemble(routedBlocks, routed, ctx));
      } catch (error) {
        const disputed = this.stage('compose', () => this.disputedShortfall(error, ctx));
        if (!disputed) throw error;
        trace.issues.push(disputed.issue);
        artifact = disputed.artifact;
      }
      if (composing) artifact = primedFactory(artifact, catalog, this.codec);
      this.tracker?.report('encode', 0);
      if (intent.options.snapToGrid && artifact.blocks.some(({ spatial }) => !spatial.snapToGrid)) {
        const codec = this.codec ?? new BlueprintCodec();
        const snappedBlocks = artifact.blocks.map((block) => {
          const spatial = applySnapToGrid(block.spatial, intent.options.snapToGrid);
          if (spatial === block.spatial) return block;
          return { ...block, spatial, blueprintString: codec.encode(spatial, catalog) };
        });
        const blueprintString = artifact.mode === 'blueprint-book'
          ? codec.encodeBook(
            snappedBlocks.length === 1 ? snappedBlocks[0]!.label : 'Factory',
            snappedBlocks.map(({ spatial }) => spatial),
            catalog
          )
          : snappedBlocks.length === 1 ? snappedBlocks[0]!.blueprintString : artifact.blueprintString;
        artifact = { ...artifact, blocks: snappedBlocks, blueprintString };
      }
      const profile = intent.options.optimizationProfile ?? 'compact';
      const totalOutputPerSec = graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT')
        .reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
      const quality = this.stage('quality', () => ({
        blocks: Object.fromEntries(blocks.map(({ spatial }) => [spatial.id, evaluateBlueprintQuality(spatial, catalog, { profile })])),
        factory: evaluateBlueprintQuality(artifact.blocks.map(({ spatial }) => spatial), catalog, { profile, totalOutputPerSec })
      }));
      return { artifact, trace, factoryGraph, quality };
    } catch (error) {
      if (error instanceof CompactValidationError || error instanceof MainBusValidationError) {
        trace.issues.push(...error.issues);
        throw layoutError([error.layout]);
      }
      if (error instanceof MainBusRefusedError) {
        trace.issues.push(...error.issues);
        throw layoutError([]);
      }
      if (error instanceof CompactRoutingError) {
        trace.issues.push({ code: error.code, severity: 'error', message: error.message });
        if (error instanceof HeatedStartError) throw layoutError([error.factory], error.factory.width * error.factory.height);
        const layouts = blocks.map(({ spatial }) => spatial);
        if (composing) throw layoutError(layouts);
        throw new BlueprintValidationError(trace, layouts, factoryGraph);
      }
      throw error;
    }
  }

  /**
   * Second opinion on a factory refused only for `STEADY_STATE_SHORTFALL`: the steady-state iteration can settle on a
   * state below the plan that the game does not show (Nauvis, 10 electronic circuits a second on yellow belts: 8.758/s
   * by the rule, 10.000/s on the stand). When the reworked iteration (`solveSteadyState`) converges with every output
   * at its plan, the factory is given out with a warning. Its last step without convergence proves nothing.
   * Only for solid targets, whose ports the model compares with the plan. For fluid ones it sees the recipes alone, and the
   * game disproved it: the bus for thruster fuel and oxidizer (the same 973 entities at every rate) converges at the plan at
   * 15/s and not at 60/s, and gave 0 of 15 and 7.2 of 60 fuel a second on the platform stand.
   * The rule stays as it is: it also chooses between layouts.
   */
  private disputedShortfall(error: unknown, ctx: { intent: ProductionIntent; catalog: IGameDataCatalog }):
    { artifact: ExportArtifact; issue: ValidationIssue } | undefined {
    if (!(error instanceof CompactValidationError || error instanceof MainBusValidationError)) return undefined;
    const errors = error.issues.filter(({ severity }) => severity === 'error');
    if (!errors.every(({ code }) => code === 'STEADY_STATE_SHORTFALL')) return undefined;
    const isSolidPort = (id: string) => error.layout.outputs.some(({ itemId, isFluid }) => itemId === id && !isFluid);
    if (!productionTargets(ctx.intent).every(({ itemId }) => isSolidPort(itemId))) return undefined;
    const solution = solveSteadyState(error.layout, ctx.catalog);
    if (!solution?.converged || steadyStateShortfalls(error.layout, solution).length) return undefined;
    const issues = error.issues.filter(({ severity }) => severity !== 'error');
    const artifact = this.compact.finish({ spatial: error.layout, issues }, ctx);
    return {
      artifact: error instanceof MainBusValidationError ? { ...artifact, mode: 'main-bus' } : artifact,
      issue: {
        code: 'STEADY_STATE_DISPUTED', severity: 'warning', blockId: error.layout.id,
        message: `Two flow models disagree about this factory, and the more exact one finds the full rate: ${errors.map(({ message }) => message).join('; ')}`
      }
    };
  }

  /**
   * The compact ladder with the replication rung between the workshops and the main bus: when the
   * composer defers the bus, modules at R/n are built and replicated; the bus runs only when none of them works.
   * `doomedBus` is thrown in its place when it is certain to fail (`busRefusal`). A plan of up to 12 blocks may still
   * give out its flat composition after the bus, unless it is above the flat composer's stamp area.
   */
  private async composeCompact(blocks: ReadonlyArray<{ spec: BlockSpec; spatial: SpatialBlueprintIR }>, plan: FactoryPlanIR,
    ctx: { intent: ProductionIntent; catalog: IGameDataCatalog }, trace: PipelineTrace, doomedBus?: CompactRoutingError): Promise<ExportArtifact> {
    this.lastReplication = undefined;
    const book = blocks.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0);
    const modules = this.replication && plan.blocks.length >= minReplicationBlocks ? this.moduleBuilds(ctx) : undefined;
    // A book above `moduleBookLimit` hardly ever composes whole: its modules are built ahead, during the ladder.
    if (book > moduleBookLimit && this.options.moduleBuildsAhead !== false && !this.options.compact?.replicationSplit) modules?.expect(new ReplicationSearch(firstCopyCount(book)));
    const { preliminary } = this.compact;
    // A bus that is certain to fail or slower than the rest of the ladder gives no preliminary drawing; the last rung composes it when needed.
    if (plan.blocks.length >= minReplicationBlocks && isBaseGame(ctx.intent) && (doomedBus || !previewsBus(book, ctx.intent, !!modules))) this.compact.preliminary = undefined;
    try {
      return this.stage('compose', () => this.compact.assemble(blocks, plan, ctx));
    } catch (error) {
      // A module's composer defers the bus without a rung to catch it: the module fails, like any routing failure.
      if (!(error instanceof CompactBusDeferred) || !this.replication) throw error;
      const lastRung = () => {
        if (doomedBus && (plan.blocks.length >= minReplicationBlocks || book > flatStampTiles)) throw doomedBus;
        return error.resume();
      };
      if (plan.blocks.length < minReplicationBlocks) return this.stage('compose', () => this.compact.finish(lastRung(), ctx));
      const rows = sorterRows(blocks);
      const replicated = this.timer
        ? await this.timer.timeAsync('compose', () => this.replicate(book, rows, ctx, error.progress, modules))
        : await this.replicate(book, rows, ctx, error.progress, modules);
      modules?.release();
      // One module for the stand (`replicationModule`): the trace describes the module, so internal targets are R/n.
      if (replicated?.module) Object.assign(trace, { graph: replicated.module.graph, plan: replicated.module.plan });
      return this.stage('compose', () => this.compact.finish(replicated ?? lastRung(), ctx));
    } finally {
      modules?.release();
      this.compact.preliminary = preliminary;
    }
  }

  /**
   * The `moduleBuilds` port for one request; `undefined` without the option. A module the port was not told about before
   * the rung needs it is built `here`, while the port starts the ones that may follow: waiting for a fresh worker would
   * take longer. So is every module of a port that fails; one that throws is not asked again.
   */
  private moduleBuilds({ intent }: { intent: ProductionIntent }) {
    let port = this.options.moduleBuilds;
    if (!port) return undefined;
    const expected = new Set<number>();
    const guarded = (call: (port: ModuleBuilds) => void): void => {
      try {
        if (port) call(port);
      } catch {
        port = undefined;
      }
    };
    const expect = (counts: readonly number[]): void => {
      if (!counts.length) return;
      for (const count of counts) expected.add(count);
      guarded((builds) => builds.expect(intent, counts));
    };
    return {
      expect: (search: ReplicationSearch): void => expect(search.ahead()),
      build: async (search: ReplicationSearch, copies: number, here: () => Promise<ModuleBuild>): Promise<ModuleBuild> => {
        const awaited = expected.has(copies);
        expect(search.ahead().filter((count) => awaited || count !== copies));
        if (!awaited) return here();
        let built: ModuleBuild | undefined;
        try {
          built = await port?.take(intent, copies);
        } catch {
          built = undefined;
        }
        return built ?? here();
      },
      release: (): void => {
        if (expected.size) guarded((builds) => builds.release());
        expected.clear();
      }
    };
  }

  /**
   * The replication rung: copy counts from `ReplicationSearch` (first the smallest whose module fits `moduleBookLimit`),
   * one module each (a child orchestrator: compact factory, ports on the west and east edges, no main bus, no
   * replication), `n` copies in a column, the full validation pipeline. The smallest valid factory wins (area, then
   * entities). `undefined` when no copy count works.
   *
   * When that search finds nothing and a surplus-voiding sorter has more rows than the first count, a second search
   * starts at `sorterRows`, where a module holds one row.
   */
  private async replicate(book: number, sorterRows: number, { intent, catalog }: { intent: ProductionIntent; catalog: IGameDataCatalog },
    share: { from: number; to: number } = { from: 0, to: 1 }, modules?: ReturnType<EngineOrchestrator['moduleBuilds']>) {
    // Progress: one step of the rung's share per module attempt, reported as workshops (modules are built
    // from workshops; the site's progress labels are fixed by `ComposeProgressStep`).
    const report = (done: number) => this.compact.progress?.report(share.from + (share.to - share.from) * done, 'workshops');
    const attempts: NonNullable<EngineOrchestrator['lastReplication']>['attempts'] = [];
    this.lastReplication = { book, attempts };
    let best: { n: number; module: CompactBlueprint; trace: PipelineTrace; spatial: CompactBlueprint; issues: ValidationIssue[] } | undefined;
    let search = await this.replicationSearch(firstCopyCount(book), intent, catalog);
    let retry = sorterRows > firstCopyCount(book);
    for (;;) {
      let n = search.next();
      if (n === undefined && !best && retry) {
        retry = false;
        search = await this.replicationSearch(sorterRows, intent, catalog);
        n = search.next();
      }
      if (n === undefined) break;
      const here = () => this.buildModule(moduleIntent(intent, n), catalog);
      const built = await (modules ? modules.build(search, n, here) : here());
      const module = typeof built === 'string' ? built : built.spatial;
      let outcome = typeof module === 'string' ? module : 'ok';
      let factory: CompactBlueprint | undefined;
      let gap: number | undefined;
      if (typeof module !== 'string') {
        if (!portsOnSides(module)) outcome = 'ports off the module sides';
        else {
          gap = seamGap(module, catalog);
          factory = replicateModule(module, n, catalog, gap);
          if (!factory) outcome = 'no wire between copies';
        }
      }
      let smaller = false;
      if (factory) {
        const issues = this.validation.run(factory, catalog);
        const errors = issues.filter(({ severity }) => severity === 'error');
        if (errors.length) outcome = `validation: ${[...new Set(errors.map(({ code }) => code))].join(', ')}`;
        else {
          const area = factory.width * factory.height;
          const bestArea = best ? best.spatial.width * best.spatial.height : Infinity;
          smaller = area < bestArea || (area === bestArea && factory.entities.length < best!.spatial.entities.length);
          if (smaller) best = { n, module: module as CompactBlueprint, trace: (built as { trace: PipelineTrace }).trace, spatial: factory, issues };
        }
      }
      attempts.push({ n, outcome, ...(factory && { area: factory.width * factory.height, entities: factory.entities.length }),
        ...(gap !== undefined && { gap }) });
      search.report(n, outcome === 'ok' && factory ? { area: factory.width * factory.height, entities: factory.entities.length } : undefined);
      report(Math.min(1, attempts.length / maxReplicationAttempts));
    }
    report(1);
    this.lastReplication.chosen = best?.n;
    if (best && this.options.compact?.replicationModule) {
      const single = replicateModule(best.module, 1, catalog)!;
      return { spatial: single, issues: this.validation.run(single, catalog), module: best.trace };
    }
    return best && { spatial: best.spatial, issues: best.issues };
  }

  /**
   * The search over copy counts. With `compact.replicationSplit` (off by default) the counts it can reach
   * upward, `first`…`first + maxReplicationAttempts - 1`, are first counted in whole machines (`moduleSplitMachines`,
   * no spatial search) and those above the window's smallest factory by more than `replicationSplitTolerance` are
   * skipped; counts below `first` (the step down after a success) are never skipped.
   */
  private async replicationSearch(first: number, intent: ProductionIntent, catalog: IGameDataCatalog): Promise<ReplicationSearch> {
    if (!this.options.compact?.replicationSplit) return new ReplicationSearch(first);
    const window = Array.from({ length: maxReplicationAttempts }, (_, index) => first + index);
    const rows = await moduleSplitMachines(intent, window, catalog,
      { solver: this.solver, tolerance: this.options.compact.replicationSplitTolerance ?? 0 });
    const skipped = rows.filter(({ skip }) => skip).map(({ copies }) => copies);
    if (this.lastReplication) Object.assign(this.lastReplication, { split: rows.map(({ copies, machines, excess }) => ({ n: copies, machines, excess })), skipped });
    return new ReplicationSearch(first, maxReplicationAttempts, (n) => !skipped.includes(n), window[window.length - 1]);
  }

  /**
   * The other side of the `moduleBuilds` port: the module of `copies` for the whole request `intent`, as the rung of
   * `run(intent, dataCatalog)` builds it itself. The catalog is narrowed by the whole request first, as in `runWhole`.
   */
  async buildReplicationModule(intent: ProductionIntent, copies: number, dataCatalog: IGameDataCatalog): Promise<ModuleBuild> {
    const surface = analyzeSurface(intent, dataCatalog)?.catalog ?? dataCatalog;
    const constrained = analyzeUserConstraints(intent, surface)?.catalog ?? surface;
    const catalog = analyzeTechnologyLevels(intent, constrained)?.catalog ?? constrained;
    return this.buildModule(moduleIntent(intent, copies), catalog);
  }

  /** One replication module: the compact factory of the module request without the main bus; the reason when it fails. */
  private async buildModule(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<ModuleBuild> {
    // The child runs without the caller's clock, preliminary result and progress: the rung reports as one compose step.
    // Nor the caller's layout strategies: they compose whole factories, not modules at R/n. Nor `splitFactories`: a module
    // that does not compose has to fail, the first factory of its book would give the replicated factory a part of its rate.
    const { now: _now, onPreliminary: _preliminary, onProgress: _progress, ...options } = this.options;
    const child = new EngineOrchestrator({ ...options, solver: this.solver, stamps: this.stamps, validation: this.validation,
      compact: { ...options.compact, replication: false }, layoutStrategies: [], layoutStrategiesExclusive: false, layoutChallengers: [], splitFactories: false });
    child.compact.deferBus = true;
    child.compact.factorySides = moduleSides;
    // Modules compose their workshops without preferred sides even when the variant with them failed (the order before
    // the `research` 1/s yellow module at n = 3, which the stand passed, comes from that variant.
    child.compact.retryWorkshopsWithoutSides = true;
    try {
      const { artifact, trace } = await child.runBest(intent, catalog);
      const spatial = asCompactBlueprint(artifact.blocks[0]!.spatial);
      return spatial ? { spatial, trace } : 'not a compact factory';
    } catch (error) {
      if (error instanceof BlueprintValidationError) {
        const codes = [...new Set(error.trace.issues.filter(({ severity }) => severity === 'error').map(({ code }) => code))];
        return codes.join(', ') || error.message;
      }
      throw error;
    }
  }

  /**
   * `auto` under the compact profile keeps a denser beacon row for a block only when the built block is no larger
   * and scores no lower than its 1-beacon build. Beacons change machine counts, not item rates, so the blocks of
   * the 1-, 4- and 8-beacon plans share ports and links and can be mixed block by block. In a compact factory the
   * denser block must also fit the 1-beacon footprint: a taller block reshapes the floorplan and its routing.
   */
  private async chooseAutoDensity(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<{
    graph: ProductionGraphIR; plan: FactoryPlanIR; prebuilt: Map<string, StampCandidate>;
    steppedBlocks: Map<string, { from: number; reason: 'feed-limited' | 'smaller-area' }>
  }> {
    const fixed1 = { ...intent, options: { ...intent.options, beaconDensity: 1 as const } };
    const singleGraph = await this.solve(fixed1, catalog);
    const single = { graph: singleGraph, plan: this.stage('segment', () => this.segmentBuildable(this.segmenter, singleGraph, intent, catalog)) };
    if (single.plan.blocks.length === 0) {
      return { graph: single.graph, plan: single.plan, prebuilt: new Map(), steppedBlocks: new Map() };
    }
    this.checkPlanSupport(single.graph, single.plan, { intent, catalog }, this.spoilageIssues(single.graph, intent, catalog));
    const denserSegmenter = this.segmenter instanceof LayoutAwareSegmenter ? new SimpleSegmenter() : this.segmenter;
    const denser: Array<{ graph: ProductionGraphIR; plan: FactoryPlanIR }> = [];
    for (const density of [4, 8] as const) {
      const fixed = { ...intent, options: { ...intent.options, beaconDensity: density } };
      const variantGraph = await this.solve(fixed, catalog);
      denser.push({ graph: variantGraph, plan: this.stage('segment', () => this.segmentBuildable(denserSegmenter, variantGraph, fixed, catalog)) });
    }
    // A block is interchangeable when its ports match: same items at the same rates.
    const ports = ({ inputs, outputs }: BlockSpec) => JSON.stringify([inputs, outputs].map((list) =>
      list.map(({ itemId, isFluid, ratePerSec }) => [itemId, isFluid, Math.round(ratePerSec * 1e6)])));
    const ctx = { intent, catalog };
    const cache = new Map<string, StampCandidate | undefined>();
    const selectCached = (spec: BlockSpec): StampCandidate | undefined => {
      const key = specCacheKey(spec);
      if (cache.has(key)) return cache.get(key);
      try {
        const built = this.selectStamp(spec, ctx);
        cache.set(key, built);
        return built;
      } catch {
        cache.set(key, undefined);
        return undefined;
      }
    };
    const qualityOf = (built: StampCandidate | undefined) => {
      if (!built || built.issues.some(({ severity }) => severity === 'error')) return undefined;
      return {
        ...evaluateBlueprintQuality(built.spatial, catalog, { profile: 'compact' }),
        width: built.spatial.width,
        height: built.spatial.height
      };
    };
    const nodes = new Map<string, ProductionNode>();
    const prebuilt = new Map<string, StampCandidate>();
    const steppedBlocks = new Map<string, { from: number; reason: 'feed-limited' | 'smaller-area' }>();
    this.tracker?.report('plan', 1);
    const blocks = single.plan.blocks.map((spec, blockIndex) => {
      // Auto density builds the blocks here, before the plan is final: they count as the block stage.
      this.tracker?.report('blocks', blockIndex / single.plan.blocks.length);
      let baseSpec = spec;
      let baseBuilt: StampCandidate | undefined;
      let steppedFrom: { from: number; reason: 'feed-limited' | 'smaller-area' } | undefined;
      try {
        const resolved = this.selectWithBeaconFallback(spec, ctx);
        baseSpec = resolved.spec;
        baseBuilt = resolved.candidate;
        steppedFrom = resolved.steppedFrom;
        cache.set(specCacheKey(baseSpec), baseBuilt);
      } catch {
        baseBuilt = undefined;
      }
      const base = qualityOf(baseBuilt);
      let best: {
        spec: BlockSpec; built: StampCandidate | undefined; quality: ReturnType<typeof qualityOf>;
        steppedFrom?: { from: number; reason: 'feed-limited' | 'smaller-area' }
      } = {
        spec: baseSpec, built: baseBuilt, quality: base, ...(steppedFrom !== undefined && { steppedFrom })
      };
      for (const variant of denser) {
        const candidate = variant.plan.blocks.find(({ id }) => id === spec.id);
        if (!base || !candidate || ports(candidate) !== ports(spec)
          || candidate.nodes.length !== spec.nodes.length) continue;
        if (candidate.nodes.every((node, index) => node.beaconCount === best.spec.nodes[index]?.beaconCount)) continue;
        const candidateBuilt = selectCached(candidate);
        const quality = qualityOf(candidateBuilt);
        // Inside a compact factory the floorplan stays tight when the block fits the 1-beacon plank or cuts block area by >=35%.
        const fitsPlank = intent.layoutMode !== 'compact-factory'
          || (quality !== undefined && ((quality.width <= base.width && quality.height <= base.height)
            || (quality.height <= base.width && quality.width <= base.height)));
        const fitsCut = Boolean(quality) && intent.layoutMode === 'compact-factory' && quality!.area <= 0.65 * base.area;
        if (!quality || (!fitsPlank && !fitsCut) || quality.area > base.area || quality.profileScore < base.profileScore) continue;
        const bestFitsPlank = intent.layoutMode !== 'compact-factory'
          || (best.quality !== undefined && ((best.quality.width <= base.width && best.quality.height <= base.height)
            || (best.quality.height <= base.width && best.quality.width <= base.height)));
        const better = !best.quality
          || (fitsPlank && bestFitsPlank
            ? quality.profileScore > best.quality.profileScore
              || (quality.profileScore === best.quality.profileScore && quality.area < best.quality.area)
            : quality.area < best.quality.area
              || (quality.area === best.quality.area && quality.profileScore > best.quality.profileScore));
        if (better) best = { spec: candidate, built: candidateBuilt, quality };
      }
      if (best.built) prebuilt.set(best.spec.id, best.built);
      if (best.steppedFrom !== undefined) steppedBlocks.set(best.spec.id, best.steppedFrom);
      for (const node of best.spec.nodes) nodes.set(node.id, node);
      return best.spec;
    });
    return {
      graph: { ...single.graph, nodes: single.graph.nodes.map((node) => nodes.get(node.id) ?? node) },
      plan: { ...single.plan, blocks },
      prebuilt,
      steppedBlocks
    };
  }
}
