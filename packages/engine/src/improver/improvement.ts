import type { BeaconDensity, ExportArtifact, IGameDataCatalog, IProductionSolver, ProductionIntent, ValidationIssue } from '@fbs/ir';
import type { RouteKernelFactory } from '../assemblers/routeKernel.js';
import { BlueprintValidationError, EngineOrchestrator } from '../orchestrator/engineOrchestrator.js';
import type { FactoryGraphView } from '../orchestrator/factoryGraphView.js';
import type { ILayoutStrategy } from '../orchestrator/layoutStrategy.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { STRAINED_LANES, strainsLanes } from '../validators/steadyStateRule.js';
import type { ValidationPipeline } from '../validators/validationPipeline.js';
import type { ValidatorKernelFactory } from '../validators/validatorKernel.js';

/**
 * The improver: the pure deterministic part. Only one step is here - an engine run with one variant of options, full
 * validation and scoring of the result. The loop, the clock, the time budget and cancellation live in the app
 * (`apps/web/src/improve`): the engine reads neither time nor randomness, and the seed of the variant order comes from
 * outside. The same request, variant, planner and catalog give the same bytes, but which variants the improver manages to
 * check depends on time, so its result is saved, not reproduced (`docs/architecture.md`).
 */

/** Blueprint score, the same as on the scoreboard (`tools/engine-bench`): block area, then entity count; lower is better. */
export interface BlueprintScore {
  /** Sum of `width × height` of the artifact's blocks, tiles. */
  area: number;
  /** Sum of entities of the blocks. */
  entities: number;
}

export function artifactScore(artifact: Pick<ExportArtifact, 'blocks'>): BlueprintScore {
  let area = 0;
  let entities = 0;
  for (const { spatial } of artifact.blocks) {
    area += spatial.width * spatial.height;
    entities += spatial.entities.length;
  }
  return { area, entities };
}

/** Negative means `a` is better; lexicographic: area, then entities. */
export function compareScores(a: BlueprintScore, b: BlueprintScore): number {
  return a.area - b.area || a.entities - b.entities;
}

/** Compact composer options that the improver iterates over (a subset of `EngineOrchestrator` options). */
export interface ImprovementComposeOptions {
  channelsFromRoutes?: boolean;
  channelsInWorkshops?: boolean;
  channelsWiden?: boolean;
  packingSearch?: boolean;
  replication?: boolean;
  retryWorkshopsWithoutSides?: boolean;
}

/**
 * One search variant: a deviation from the engine's default options. `id` is stable and short: it goes into the saved
 * result. `beaconDensity` is a uniform beacon density for the whole factory instead of `auto` (only when the request asks
 * for `auto`: the improver does not change the player's choice).
 */
export interface ImprovementVariant {
  id: string;
  compact?: ImprovementComposeOptions;
  beaconDensity?: Exclude<BeaconDensity, 'auto'>;
  /**
   * Ids of layout strategies (`ILayoutStrategy.id`) with which the engine works only in strategy mode
   * (`layoutStrategiesExclusive`): a miss is a rejected variant with code `LAYOUT_STRATEGY_MISS`, without the usual path.
   */
  strategies?: readonly string[];
}

/**
 * Composer deviations from the default options, one at a time; each makes sense only for `compact-factory`. The split is
 * based on measuring all variants on 17 compact scoreboard scenarios (4 workers): the first two options gave a smaller
 * blueprint on three factories each, the other four on none, and their pairs with density are no better than the density
 * alone.
 */
const winningChanges: readonly ImprovementVariant[] = [
  { id: 'channels-workshops', compact: { channelsInWorkshops: true } },
  { id: 'widen', compact: { channelsWiden: true } }
];
const otherChanges: readonly ImprovementVariant[] = [
  { id: 'retry-workshops', compact: { retryWorkshopsWithoutSides: true } },
  { id: 'no-packing', compact: { packingSearch: false } },
  { id: 'no-channels', compact: { channelsFromRoutes: false } },
  { id: 'no-replication', compact: { replication: false } }
];

/** Uniform beacon densities: `d4` beats `auto` on three factories, `d1` on two, `d8` on one, never beats `d4` or the options. */
const winningDensities: readonly ImprovementVariant[] = [{ id: 'd4', beaconDensity: 4 }];
const otherDensities: readonly ImprovementVariant[] = [{ id: 'd1', beaconDensity: 1 }, { id: 'd8', beaconDensity: 8 }];

/** Deterministic generator from a 32-bit seed (mulberry32): only for the order of variants. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], next: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

/** Pairs "composer option × beacon density". */
function paired(changes: readonly ImprovementVariant[], densities: readonly ImprovementVariant[]): ImprovementVariant[] {
  return changes.flatMap((change) => densities.map((density) => ({ ...change, ...density, id: `${change.id}+${density.id}` })));
}

/**
 * Search variants for a request: deviations from the default options one at a time (a composer option or a uniform beacon
 * density) and "option × density" pairs. They are ordered in tiers: first those that more often give a smaller blueprint
 * and their pairs, last those that gave none on any scoreboard scenario. The cost of a step does not change the order:
 * with Rust kernels, on average on large factories the variants cost 0.6–1.2 of the median, and the cheapest ones
 * (without replication) win nowhere. The seed shuffles only variants of one tier. The default run (the fast path gives
 * it) is not among the variants. An empty list means the request has nothing to iterate over (for example a bus with an
 * explicit beacon density).
 * `options.strategies` are ids of layout strategies that the app passes to `runImprovementStep`: for `compact-factory`
 * each becomes a separate variant `{ id, strategies: [id] }` in tier zero, in the given order and without shuffling (the
 * seed is not consumed, so the rest of the list is the same as without them).
 */
export function improvementVariants(
  intent: ProductionIntent, seed: number, options: { strategies?: readonly string[] } = {}
): ImprovementVariant[] {
  const compact = intent.layoutMode === 'compact-factory';
  const [winning, others] = compact ? [winningChanges, otherChanges] : [[], []];
  const { beaconDensity, modulePreset } = intent.options;
  const uniform = beaconDensity === 'auto' && modulePreset === 'beaconed-t3';
  const [lead, rest] = uniform ? [winningDensities, otherDensities] : [[], []];
  const next = seededRandom(seed);
  const strategyTier: ImprovementVariant[] = compact
    ? (options.strategies ?? []).map((id) => ({ id, strategies: [id] }))
    : [];
  const tiers = [
    [...winning, ...lead],
    paired(winning, lead),
    rest,
    paired(winning, rest),
    others,
    paired(others, [...lead, ...rest])
  ].flatMap((tier) => shuffled(tier, next));
  return [...strategyTier, ...tiers];
}

/** The variant's request: the same request, only with a uniform beacon density if the variant sets one. */
export function variantIntent(intent: ProductionIntent, variant: ImprovementVariant): ProductionIntent {
  return variant.beaconDensity === undefined ? intent
    : { ...intent, options: { ...intent.options, beaconDensity: variant.beaconDensity } };
}

export interface ImprovementStepInput {
  intent: ProductionIntent;
  catalog: IGameDataCatalog;
  variant: ImprovementVariant;
  /** Planner of the request (the same as the fast path's); without it, the default `LinearProductionSolver`. */
  solver?: IProductionSolver;
  /** The full set of validation rules; without it, `createStampValidation()`. */
  validation?: ValidationPipeline;
  /** Optional engine kernels; they do not affect the bytes. The final full check of a candidate stays on TypeScript. */
  routeKernel?: RouteKernelFactory;
  validatorKernel?: ValidatorKernelFactory;
  /**
   * Layout strategies from the app (composition root). A variant with `strategies` takes those whose ids it names, in the
   * order of this list; without a needed strategy the variant is rejected with `LAYOUT_STRATEGY_MISS`.
   */
  layoutStrategies?: readonly ILayoutStrategy[];
  /** An intermediate blueprint of a strategy that is still searching: validated the same way as the step's answer. */
  onCandidate?: (candidate: ImprovementCandidate) => void;
  /**
   * Whether the candidate would replace the best blueprint. On a large factory the lane check (`strainsLanes`) takes tens
   * of seconds, so a candidate the caller would reject anyway skips it; without the field all pass it.
   */
  wanted?: (candidate: ImprovementCandidate) => boolean;
}

export interface ImprovementCandidate {
  kind: 'candidate';
  variant: ImprovementVariant;
  artifact: ExportArtifact;
  trace: Awaited<ReturnType<EngineOrchestrator['run']>>['trace'];
  factoryGraph: FactoryGraphView;
  quality: Awaited<ReturnType<EngineOrchestrator['run']>>['quality'];
  score: BlueprintScore;
}

export type ImprovementStepResult =
  | ImprovementCandidate
  /** The variant gave no blueprint, or the blueprint has errors of the full check; `codes` are the error codes. */
  | { kind: 'rejected'; variant: ImprovementVariant; codes: string[] };

/**
 * One step of the improver: an engine run with the variant's options (no `fastFirst`, no clock), then the full
 * `ValidationPipeline` on every block of the artifact (the engine itself may stop checking rejected candidates at the
 * first error, so here all rules run). A candidate with an `error` level issue is rejected.
 */
export async function runImprovementStep(input: ImprovementStepInput): Promise<ImprovementStepResult> {
  const { catalog, variant, onCandidate, wanted: replaces = () => true } = input;
  const intent = variantIntent(input.intent, variant);
  const validation = input.validation ?? createStampValidation();
  const wanted = variant.strategies ?? [];
  // A working blueprint does not give way to a smaller one that rides its lanes without margin.
  const risky = (candidate: ImprovementCandidate) => intent.layoutMode === 'compact-factory' && replaces(candidate)
    && candidate.artifact.blocks.some(({ spatial }) => strainsLanes(spatial, catalog));
  const engine = new EngineOrchestrator({
    ...(input.solver && { solver: input.solver }),
    ...(input.routeKernel && { routeKernel: input.routeKernel }),
    ...(input.validatorKernel && { validatorKernel: input.validatorKernel }),
    ...(variant.compact && { compact: variant.compact }),
    ...(wanted.length > 0 && {
      layoutStrategies: (input.layoutStrategies ?? []).filter(({ id }) => wanted.includes(id)),
      layoutStrategiesExclusive: true,
      // The engine has already checked the intermediate blueprint with the same full set of rules.
      ...(onCandidate && { validation, onLayoutFound: (found) => {
        const candidate: ImprovementCandidate = { kind: 'candidate', variant, ...found, score: artifactScore(found.artifact) };
        if (!risky(candidate)) onCandidate(candidate);
      } })
    })
  });
  let built: Awaited<ReturnType<EngineOrchestrator['run']>>;
  try {
    built = await engine.run(intent, catalog);
  } catch (error) {
    if (error instanceof BlueprintValidationError) {
      return { kind: 'rejected', variant, codes: errorCodes(error.trace.issues) };
    }
    throw error;
  }
  const issues = built.artifact.blocks.flatMap(({ spatial }) => validation.run(spatial, catalog));
  const codes = errorCodes(issues);
  if (codes.length) return { kind: 'rejected', variant, codes };
  const candidate: ImprovementCandidate = { kind: 'candidate', variant, ...built, score: artifactScore(built.artifact) };
  return risky(candidate) ? { kind: 'rejected', variant, codes: [STRAINED_LANES] } : candidate;
}

function errorCodes(issues: readonly ValidationIssue[]): string[] {
  return [...new Set(issues.filter(({ severity }) => severity === 'error').map(({ code }) => code))].sort();
}

/** Whether the candidate beats the current best blueprint by scoreboard score (strictly: an equal one does not replace). */
export function isImprovement(candidate: BlueprintScore, best: BlueprintScore): boolean {
  return compareScores(candidate, best) < 0;
}
