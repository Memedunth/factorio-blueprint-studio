import type { BlockSpec, BuildContext, IStampStrategy, IValidationRule, OptimizationProfile, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { computeBlueprintMetrics } from '../blueprintMetrics.js';
import type { BlueprintMetrics } from '../blueprintMetrics.js';
import { BeltRoutingRule } from '../validators/beltRoutingRule.js';
import { CircuitRule } from '../validators/circuitRule.js';
import { CoproductOutletRule } from '../validators/coproductOutletRule.js';
import { FluidBalanceRule } from '../validators/fluidBalanceRule.js';
import { FluidRoutingRule } from '../validators/fluidRoutingRule.js';
import { PowerCoverageRule } from '../validators/powerCoverageRule.js';
import { ThroughputValidationRule } from '../validators/throughputValidationRule.js';
import { LaneFlowValidationRule } from '../validators/laneFlowRule.js';
import { SteadyStateOverdrawRule } from '../validators/steadyStateRule.js';
import { ValidatorKernel } from '../validators/validatorKernel.js';
import type { ValidatorKernelFactory } from '../validators/validatorKernel.js';
import { ResearchLockedEntityRule } from '../validators/researchRule.js';
import { HeatingCoverageRule } from '../validators/heatingCoverageRule.js';
import { SurfaceConditionRule } from '../validators/surfaceConditionRule.js';
import { defaultWarmupLimitSec, WarmupTimeRule } from '../validators/warmupRule.js';
import { closeCatalystLoops } from './catalystLoop.js';
import type { CatalystLoopOutcome } from './catalystLoop.js';
import { BoundsConsistencyRule, NoOverlapRule, ValidationPipeline } from '../validators/validationPipeline.js';

/**
 * Every rule of the engine in order. With `kernelFactory` the belt routing, throughput, lane, steady-state and warmup
 * rules run on that backend, otherwise on TypeScript. `extra` — rules beyond the usual ones, such as `StrainedLanesRule`
 * of the improver.
 */
export function createStampValidation(kernelFactory?: ValidatorKernelFactory, extra: readonly IValidationRule[] = []): ValidationPipeline {
  const kernel = kernelFactory && new ValidatorKernel(kernelFactory);
  return new ValidationPipeline([
    new NoOverlapRule(), new BoundsConsistencyRule(), new PowerCoverageRule(), new BeltRoutingRule(kernel),
    new FluidRoutingRule(), new FluidBalanceRule(), new CircuitRule(), new ThroughputValidationRule(kernel), new LaneFlowValidationRule(kernel),
    new SteadyStateOverdrawRule(kernel), new WarmupTimeRule(defaultWarmupLimitSec, kernel), new ResearchLockedEntityRule(),
    new SurfaceConditionRule(), new HeatingCoverageRule(), new CoproductOutletRule(), ...extra
  ]);
}

interface StampCandidate {
  strategy: IStampStrategy;
  score: number;
  spatial: SpatialBlueprintIR;
  issues: ValidationIssue[];
  metrics: BlueprintMetrics;
  usedFallback?: boolean;
  /** Items the block returns to itself, whether its loop frame closed them, and why not (`closeCatalystLoops`). */
  catalystLoop?: { items: string[]; closed: boolean; reason?: string };
}

// Lexicographic costs keep each profile's primary objective independent of layout size.
const profileCosts: Record<OptimizationProfile, (metrics: BlueprintMetrics) => number[]> = {
  compact: (m) => [m.area, -m.machineDensity, m.entityCount, m.powerPoleCount],
  cheap: (m) => [m.machineCount, m.undergroundBeltCount + m.undergroundPipeCount, m.entityCount, m.powerPoleCount, m.area],
  ups: (m) => [m.entityCount, m.beltLength, m.powerPoleCount, m.area]
};

export class StampSelectionError extends Error {
  constructor(
    readonly code: 'NO_STAMP_SUPPORTS_BLOCK' | 'STAMP_BUILD_FAILED',
    readonly blockId: string,
    readonly failures: readonly string[] = []
  ) {
    super(
      code === 'STAMP_BUILD_FAILED'
        ? `Cannot build ${blockId}: ${failures.join('; ')}`
        : `No stamp supports block ${blockId}`
    );
  }
}

// Machine stamps look up the crafting prototype even while scoring. Passive processes have none.
type RegisteredStamp = IStampStrategy & { readonly passive?: boolean };

function stampScore(strategy: RegisteredStamp, block: BlockSpec, ctx: BuildContext): number {
  const passive = block.nodes[0]?.machineId === '';
  return passive === !!strategy.passive ? strategy.score(block, ctx) : 0;
}

export class StampRegistry {
  constructor(
    private readonly strategies: readonly IStampStrategy[] = [],
    private readonly fallbacks: readonly IStampStrategy[] = []
  ) {}

  /** Returns true if any registered primary or fallback strategy reports a positive score for `block`. */
  hasSupport(block: BlockSpec, ctx: BuildContext): boolean {
    return this.strategies.some((strategy) => stampScore(strategy, block, ctx) > 0)
      || this.fallbacks.some((strategy) => stampScore(strategy, block, ctx) > 0);
  }

  private evaluate(
    list: readonly RegisteredStamp[],
    block: BlockSpec,
    ctx: BuildContext,
    validation: ValidationPipeline
  ): { candidates: StampCandidate[]; failures: string[] } {
    const candidates: StampCandidate[] = [];
    const failures: string[] = [];
    for (const strategy of list) {
      const score = stampScore(strategy, block, ctx);
      if (!(score > 0)) continue;
      let spatial: SpatialBlueprintIR;
      let loop: CatalystLoopOutcome | undefined;
      try {
        // Spatial production drives crafting-machine simulation. Passive inventory stays in the graph and plan.
        spatial = { ...strategy.build(block, ctx), production: strategy.passive ? [] : block.nodes };
        loop = strategy.passive ? undefined : closeCatalystLoops(spatial, block, ctx);
      } catch (error) {
        failures.push(`${strategy.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      let looped: { spatial: SpatialBlueprintIR; issues: ValidationIssue[] } | undefined;
      if (loop?.spatial) {
        const loopIssues = validation.run(loop.spatial, ctx.catalog);
        const errors = [...new Set(loopIssues.filter(({ severity }) => severity === 'error').map(({ code }) => code))].sort();
        // A frame the validators reject leaves the block with its gross ports, as it was before loops existed.
        if (errors.length) loop = { items: loop.items, reason: `the loop frame fails ${errors.join(', ')}` };
        else looped = { spatial: loop.spatial, issues: loopIssues };
      }
      if (looped) spatial = looped.spatial;
      if (spatial.entities.some(({ prototypeId }) => prototypeId === 'bulk-inserter')
        && !spatial.description?.includes('Inserter capacity bonus')) {
        const note = 'Bulk inserters require Inserter capacity bonus 2 (hand size 4).';
        spatial.description = spatial.description ? `${spatial.description}\n${note}` : note;
      }
      if (spatial.entities.some(({ prototypeId }) => prototypeId === 'stack-inserter')
        && !spatial.description?.includes('belt stack size 4')) {
        const note = 'Stack inserters require Stack inserter + Transport belt capacity 2 (belt stack size 4).';
        spatial.description = spatial.description ? `${spatial.description}\n${note}` : note;
      }
      const issues = looped?.issues ?? validation.run(spatial, ctx.catalog);
      candidates.push({
        strategy, score, spatial, issues, metrics: computeBlueprintMetrics(spatial, ctx.catalog),
        ...(loop && { catalystLoop: { items: loop.items, closed: !!looped, ...(loop.reason && { reason: loop.reason }) } })
      });
    }
    return { candidates, failures };
  }

  select(block: BlockSpec, ctx: BuildContext, validation = createStampValidation()): StampCandidate {
    const primary = this.evaluate(this.strategies, block, ctx, validation);
    const primaryValid = primary.candidates.some(({ issues }) => !issues.some((issue) => issue.severity === 'error'));
    const fallback = primaryValid || this.fallbacks.length === 0
      ? { candidates: [], failures: [] }
      : this.evaluate(this.fallbacks, block, ctx, validation);
    const candidates = [
      ...primary.candidates.map((candidate) => ({ ...candidate, usedFallback: false })),
      ...fallback.candidates.map((candidate) => ({ ...candidate, usedFallback: true }))
    ];
    const failures = [...primary.failures, ...fallback.failures];
    if (candidates.length === 0) {
      throw new StampSelectionError(
        failures.length ? 'STAMP_BUILD_FAILED' : 'NO_STAMP_SUPPORTS_BLOCK',
        block.id,
        failures
      );
    }

    const cost = profileCosts[ctx.intent.options.optimizationProfile ?? 'compact'];
    const ranked = candidates.map((candidate) => ({
      candidate,
      costs: [Number(candidate.issues.some((issue) => issue.severity === 'error')), ...cost(candidate.metrics)]
    }));
    ranked.sort((a, b) => {
      for (const [index, value] of a.costs.entries()) {
        const difference = value - b.costs[index]!;
        if (difference) return difference;
      }
      // Strategy score and stable registration order break ties.
      return b.candidate.score - a.candidate.score;
    });
    // Keep an invalid layout available for diagnostics if every candidate failed validation.
    return ranked[0]!.candidate;
  }
}
