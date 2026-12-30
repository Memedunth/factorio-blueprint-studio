import type {
  BlueprintQualityReport, ExportArtifact, FactoryPlanIR, IGameDataCatalog, PipelineTrace, ProductionGraphIR, ProductionIntent,
  SpatialBlueprintIR, ValidationIssue
} from '@fbs/ir';
import { computeBlueprintMetrics } from '../blueprintMetrics.js';
import { evaluateBlueprintQuality } from '../blueprintQualityEvaluator.js';
import type { BlueprintCodec } from '../codec/blueprintCodec.js';
import type { ValidationPipeline } from '../validators/validationPipeline.js';
import { buildFactoryGraphView } from './factoryGraphView.js';
import type { FactoryBlockView, FactoryGraphView } from './factoryGraphView.js';

/**
 * A layout strategy is a finished blueprint of the whole factory instead of segmentation, stamps and the composer.
 * `EngineOrchestrator` tries registered strategies in turn at the start of `run()` (there are none by default, so the path
 * and bytes are the same). The strategy itself decides whether the request suits it and returns `undefined` if not; the
 * core does not branch on strategy type or scenario. The result passes the engine's full `ValidationPipeline`: a
 * blueprint with an `error` level issue counts as a miss, and the engine tries the next strategy.
 */
export interface LayoutStrategyContext {
  /** The player's request as `run()` received it. */
  intent: ProductionIntent;
  /** The catalog after player constraints (the same one the solver and stamps see). */
  catalog: IGameDataCatalog;
  /** The engine's planner (the same as the fast path's); the last graph obtained goes into the trace of a miss. */
  solve(intent: ProductionIntent): Promise<ProductionGraphIR>;
  /** The engine's validation with its kernel: a strategy comparing many blueprints does not run rules in slower TypeScript. */
  validation?: ValidationPipeline;
  /**
   * A long strategy hands over here every noticeably smaller blueprint as soon as it finds one: if it is stopped, the best
   * is not lost. Only when someone waits for it (`EngineOrchestratorOptions.onLayoutFound`); `compose` itself gives the
   * final answer.
   */
  found?(layout: PrebuiltLayout): void;
}

/** A finished blueprint of a strategy. */
export interface PrebuiltLayout {
  warnings?: readonly (ValidationIssue & { severity: 'warning' })[];
  /** The production graph the blueprint was built from (`trace.graph`). */
  graph: ProductionGraphIR;
  /** Block plan of the blueprint (`trace.plan`, block graph and quality card). */
  plan: FactoryPlanIR;
  /** The blueprint for validation and display: `artifact.blocks[0].spatial`. */
  spatial: SpatialBlueprintIR;
  /** A copy for the blueprint string, if it differs from `spatial`; by default `spatial` itself is encoded. */
  exported?: SpatialBlueprintIR;
  /** The `exported ?? spatial` string, if the strategy already encoded it with `BlueprintCodec`; by default the engine does. */
  blueprintString?: string;
  /** Block views for the factory graph, one per plan block; by default every plan block shows the whole blueprint. */
  views?: readonly FactoryBlockView[];
  /** Artifact mode; `compact-factory` by default. A strategy gives one blueprint, not a book. */
  mode?: Exclude<ExportArtifact['mode'], 'blueprint-book'>;
}

export interface ILayoutStrategy {
  /** A stable short id: `trace.selectedStamps[*].stampId` = `layout:<id>`, and the improver picks strategies by it. */
  readonly id: string;
  /**
   * A finished blueprint, or `undefined` if the request does not suit. It does not throw at all: a strategy turns its own
   * error (including one from `ctx.solve`) into a miss. The engine does not catch strategy exceptions - an exception
   * aborts `run()`, so that a bug in a strategy does not hide behind a silent switch to the usual path.
   */
  compose(ctx: LayoutStrategyContext): Promise<PrebuiltLayout | undefined>;
}

export interface LayoutResult {
  artifact: ExportArtifact;
  trace: PipelineTrace;
  factoryGraph: FactoryGraphView;
  quality: BlueprintQualityReport;
}

/**
 * The result of `run()` from a finished blueprint: artifact (the string is encoded from `exported ?? spatial`), trace with
 * the strategy's plan, block graph and quality score by the same calls as in `build()`. `issues` are warnings the engine
 * has already collected (player constraints, blueprint validation); there can be no `error` level issues here.
 */
export function finishLayout(args: {
  strategyId: string;
  layout: PrebuiltLayout;
  intent: ProductionIntent;
  catalog: IGameDataCatalog;
  codec: BlueprintCodec;
  issues: ValidationIssue[];
}): LayoutResult {
  const { strategyId, layout, intent, catalog, codec, issues } = args;
  const { graph, plan, spatial } = layout;
  const blueprintString = layout.blueprintString ?? codec.encode(layout.exported ?? spatial, catalog);
  const artifact: ExportArtifact = {
    mode: layout.mode ?? 'compact-factory',
    blueprintString,
    blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }]
  };
  const trace: PipelineTrace = {
    graph,
    plan,
    selectedStamps: Object.fromEntries(plan.blocks.map(({ id }) => [id, { stampId: `layout:${strategyId}`, score: 0 }])),
    issues,
    timingsMs: {}
  };
  const views = layout.views ?? wholeLayoutViews(plan, spatial, catalog);
  const factoryGraph = buildFactoryGraphView(plan, views);
  const profile = intent.options.optimizationProfile ?? 'compact';
  const totalOutputPerSec = graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT')
    .reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
  const quality: BlueprintQualityReport = {
    blocks: { [spatial.id]: evaluateBlueprintQuality(spatial, catalog, { profile }) },
    factory: evaluateBlueprintQuality([spatial], catalog, { profile, totalOutputPerSec })
  };
  return { artifact, trace, factoryGraph, quality };
}

function wholeLayoutViews(plan: FactoryPlanIR, spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): FactoryBlockView[] {
  const metrics = computeBlueprintMetrics(spatial, catalog);
  return plan.blocks.map(({ id }) => ({
    blockId: id, layoutId: spatial.id, width: spatial.width, height: spatial.height, metrics, valid: true
  }));
}
