import type { BlockPort, BlockSpec, BuildContext, CardinalDir, ExportArtifact, IGameDataCatalog, FactoryPlanIR, ValidationIssue } from '@fbs/ir';
import { evaluateBlueprintQuality } from '../blueprintQualityEvaluator.js';
import { BlueprintCodec } from '../codec/blueprintCodec.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { withBlockPorts, toPortSpec } from '../stamps/blockPorts.js';
import { mergeSingleLaneOutputs } from '../stamps/laneMerger.js';
import { LaneFlowValidationRule } from '../validators/laneFlowRule.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { stopAtFirstError } from '../validators/validationPipeline.js';
import type { ValidationPipeline } from '../validators/validationPipeline.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import { compactEmptyStrips, tightenFloorplan } from './compactCompaction.js';
import { CompactCorridor } from './compactCorridor.js';
import type { Mouth } from './compactCorridor.js';
import { CompactRouter, emptyStats } from './compactRouter.js';
import type { RoutingStats } from './compactRouter.js';
import { clusterSubPlan } from './compactClusters.js';
import type { ChannelTier } from './compactClusters.js';
import { joinNestedFlows, workshopLayout, workshopTag } from './compactNesting.js';
import type { NestedPlacement } from './compactNesting.js';
import { beltRequests, prepareFlows, reserveFluidEscapes, routeBelts, routeFluids } from './compactFlows.js';
import { trunkRequests } from './compactTrunks.js';
import type { CompactFlows, PortSides } from './compactFlows.js';
import { compactFloorplans, layoutFloorplans, layoutKey, planLayouts, toFloorplan } from './compactFloorplan.js';
import type { BuiltBlock, Floorplan } from './compactFloorplan.js';
import { stitchPower } from './compactPower.js';
import { noWidening, routeChannelFloorplan, widenAt } from './compactRouteChannels.js';
import { searchLayouts } from './packingSearch.js';
import { CompactRoutingError, SearchBudget } from './compactSearch.js';
import type { RouteKernelFactory } from './routeKernel.js';
import { CompactBusDeferred, factoryPortSides } from './compactReplication.js';
import type { FactorySides } from './compactReplication.js';
import { MainBusComposer, MainBusRefusedError } from './mainBusComposer.js';
import type { ClusterComposeOptions } from './superblocks.js';
import { reserveSharedFluid } from './sharedFluidReserve.js';
import { applySnapToGrid } from './snapToGrid.js';
import { guardSurplusPumps } from './surplusPump.js';
import { heatComposedBlueprint, withHeatingFuelLinks } from './aquiloHeating.js';
import type { ComposeProgressStep, ProgressSpan } from '../orchestrator/progress.js';
import { coProductFluidLimitsFromPlan, overdrawLimits, placeInputLimiters, placeOutputLimiters, placeSplitLimiters, spoilableFuelInputLimitsFromPlan } from './workshopLimiters.js';
import { blockRings, isProductionRing, ringDescription, ringSeeds } from './blockRings.js';
import type { InputLimit, OutputLimit } from './workshopLimiters.js';
import { defaultWorkshopLimits, groupWorkshops, workshopTopPlan } from './workshops.js';
import type { WorkshopGroup, WorkshopLimits } from './workshops.js';
export { CompactRoutingError } from './compactSearch.js';

interface RouteOptions {
  strategy: number;
  trunked: boolean;
  crossable: CompactCorridor['crossable'];
  protectEscapes: boolean;
  consolidate: boolean;
  splitAtBlocks: boolean;
  portSides: ReadonlyMap<string, PortSides> | undefined;
  priorityConsumers?: ReadonlySet<string> | undefined;
}

const compactDelegationThreshold = 12;
const maxBlocks = 32;
const maxStampArea = 45_000;
const maxFactoryArea = 75_000;
/** The top level of workshops places a dozen large blocks: its stamp and floorplan areas get their own limits. */
const maxTopStampArea = 150_000;
const maxTopFactoryArea = 250_000;
/**
 * Search nodes of the whole top-level composition, all phases together: successful top levels use at most 0,78 M
 * (utility science 1/s), failed ones 6–7 M before the ladder moves to the main bus. Deterministic, unlike a clock.
 */
const topNodeBudget = 1_000_000;
/** Mechanism (b'): widening rounds after the first narrowed routing, tiles added per round, reach around a failure. */
const widenRounds = 4;
const widenStep = 2;
const widenReach = 2;
/** Mechanism (b'): node budget of all its reroutes together, in attempt budgets of the phase. */
const widenBudgetFactor = 4;
const shortBeltReach = 5;
/** `HeatingCoverageRule.code`. */
const heatingRuleCode = 'HEATING_COVERAGE';
/** How many routings rejected for cold entities are repaired, the smallest first: where these fail, the rest rarely works. */
const repairedAttempts = 4;
/** Placement search: checked positions per rotate mode, and how many of its best layouts are routed. */
const packingNodeBudget = 30_000;
const packingRoutes = 2;

/** One successful composition, recorded when `traceFloorplans` is on. */
export interface FloorplanTrace {
  top: boolean;
  consolidate: boolean;
  fastBudget: boolean;
  built: readonly BuiltBlock[];
  plan: FactoryPlanIR;
  tier: ChannelTier;
  rotateModes: readonly boolean[];
  packing: { clustered: boolean; keep: number; portFacing: boolean };
  /** The floorplans of the winning tier in the order they were routed; `chosen` is the one whose routing won. */
  floorplans: readonly Floorplan[];
  chosen: Floorplan;
  /** Whether the tightened follow-up of `chosen` won instead. */
  tightened: boolean;
  result: { width: number; height: number; entities: number };
  /** Routes a floorplan with the winning attempt's options and budget: footprint and errors, or the routing failure. */
  route: (floorplan: Floorplan) => { width: number; height: number; entities: number; errors: number } | string;
}
/**
 * Routing phases. The dense phase tries tight channels with the default budget; the wide phase escalates to loose
 * channels, keeps every parallel lane bundle thin enough for a tunnel to cross and spends a larger budget.
 */
interface Phase {
  /** From dense to loose: minimum clearance, extra tracks per facing port and perimeter clearance. */
  tiers: readonly ChannelTier[];
  floorplans: number;
  strategies: readonly number[];
  crossable: boolean;
  attemptBudget: number;
  budget: number;
  startWithoutTrunks?: boolean;
  preferArea?: boolean;
  singleCluster?: boolean;
  protectEscapes?: boolean;
  keep?: number;
}
const wideTier: ChannelTier = { base: 9, factor: 1.5, border: 8 };
const standardPhases: readonly Phase[] = [
  {
    tiers: [
      { base: 2, factor: 0.5, border: 3 },
      { base: 3, factor: 0.75, border: 4 },
      { base: 4, factor: 1, border: 5 },
      { base: 6, factor: 1, border: 6 },
      { base: 8, factor: 1.25, border: 8 }
    ],
    floorplans: 4, strategies: [0, 1, 2], crossable: false, attemptBudget: 300_000, budget: 1_500_000
  },
  {
    tiers: [
      { base: 4, factor: 1, border: 4 },
      { base: 6, factor: 1.25, border: 6 },
      wideTier
    ],
    floorplans: 3, strategies: [2, 0], crossable: true, attemptBudget: 1_000_000, budget: 4_000_000
  }
];

function routingPhases(blocks: readonly BuiltBlock[], plan: FactoryPlanIR, { catalog, intent }: BuildContext): readonly Phase[] {
  const lanes = plan.links.reduce((count, link) => count + (link.isFluid ? 0 : link.laneCount), 0);
  const builtInIntermediates = blocks.some(({ spec }) => spec.nodes.length > 1 && spec.inputs.length > 2);
  const dense: Phase = {
    tiers: [{ base: 2, factor: 0.25, border: 2 }], floorplans: 3, strategies: [2],
    crossable: false, attemptBudget: 35_000, budget: 75_000, startWithoutTrunks: true, protectEscapes: true, keep: 3
  };
  if (builtInIntermediates && blocks.length <= 9) {
    // Built-in intermediates create smaller solid clusters. Try their low-clearance floorplans before widening.
    return [dense, {
      tiers: [{ base: 2, factor: 0.25, border: 2 }], floorplans: 4, strategies: [1, 2, 0],
      crossable: false, attemptBudget: 90_000, budget: 450_000, startWithoutTrunks: true, preferArea: true
    }, ...standardPhases];
  }
  const area = blocks.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0);
  if (builtInIntermediates && blocks.length <= 12 && area <= 4_500) {
    // On small plants, the solid and fluid blocks can interleave around the compound stamps.
    return [{
      tiers: [{ base: 2, factor: 0.5, border: 3 }], floorplans: 8, strategies: [2, 0, 1],
      crossable: true, attemptBudget: 120_000, budget: 1_500_000, preferArea: true, singleCluster: true
    }, ...standardPhases];
  }
  if (blocks.length >= 10 && lanes >= 20) {
    // Busy graphs need room to fan out at the stamp mouths before the routes enter shared channels.
    const underground = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
    const reach = (catalog.getEntity(underground).maxUndergroundDistance ?? -1) + 1;
    const portFacing: Phase = {
      tiers: [{ base: 4, factor: 1, border: 5 }], floorplans: 3, strategies: [2],
      crossable: false, attemptBudget: 135_000, budget: 405_000, startWithoutTrunks: true, protectEscapes: true, keep: 3
    };
    if (reach >= 2 && reach <= shortBeltReach) {
      return [portFacing, { ...portFacing, tiers: [{ base: 9, factor: 1, border: 10 }], floorplans: 4,
        attemptBudget: 160_000, budget: 640_000 }, {
        tiers: [{ ...wideTier, lanesPerBundle: reach - 1 }], floorplans: 3, strategies: [2, 0],
        crossable: true, attemptBudget: 200_000, budget: 450_000, startWithoutTrunks: true
      }, ...standardPhases];
    }
    return [portFacing, {
      tiers: [wideTier], floorplans: 3, strategies: [0, 2], crossable: true,
      attemptBudget: 625_000, budget: 1_250_000, startWithoutTrunks: true, preferArea: true
    }, ...standardPhases];
  }
  const ports = blocks.flatMap(({ spatial }) => spatial.ports ?? []);
  if (blocks.length <= 4 && ports.filter(({ kind }) => kind === 'fluid').length > ports.length / 2) {
    // Few solid routes compete for the channels in a small fluid cluster. Try reduced port and edge padding first.
    return [{
      tiers: [{ base: 2, factor: 0.25, border: 2 }], floorplans: 2, strategies: [1, 2, 0],
      crossable: false, attemptBudget: 20_000, budget: 60_000
    }, ...standardPhases];
  }
  if (blocks.length <= 4) return [dense, ...standardPhases];
  if (!plan.links.some(({ isFluid }) => isFluid)) return [
    { ...dense, tiers: [{ base: 3, factor: 0.6, border: 4 }], strategies: [0, 2], floorplans: 4 },
    ...standardPhases
  ];
  return standardPhases;
}

export interface CompactStats {
  attempts: number;
  /** Index of the phase that produced the result (or the last phase tried). */
  phase: number;
  nodes: number;
  routing: RoutingStats;
  /** Channel tier of the returned layout: minimum clearance, tracks per facing port and perimeter clearance. */
  tier?: ChannelTier;
}

/**
 * Hard Factorio 2.0 limit for one connected fluid segment: the ports of every fluid must fit in one
 * `fluidSegmentLimit` square, measured on the floorplan before any pipe is routed. Solid blocks are unconstrained.
 */
function fluidSpansFit(floorplan: Floorplan, { catalog }: BuildContext): boolean {
  const limit = catalog.fluidSegmentLimit;
  if (!limit) return true;
  const boxes = new Map<string, { left: number; top: number; right: number; bottom: number }>();
  for (const { spatial, tx, ty } of floorplan.blocks) {
    for (const port of spatial.ports ?? []) {
      if (port.kind !== 'fluid') continue;
      const box = boxes.get(port.resourceId) ?? { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
      box.left = Math.min(box.left, tx + port.tx);
      box.top = Math.min(box.top, ty + port.ty);
      box.right = Math.max(box.right, tx + port.tx + 1);
      box.bottom = Math.max(box.bottom, ty + port.ty + 1);
      boxes.set(port.resourceId, box);
    }
  }
  return [...boxes.values()].every(({ left, top, right, bottom }) => right - left <= limit && bottom - top <= limit);
}

/**
 * Routers join block outputs through lane-preserving splitters. Outputs that fill a single lane stack on that lane
 * when a consumer port needs more than one lane of the item, so such outputs get a local lane balancer first.
 */
export function balanceStackedLanes(built: readonly BuiltBlock[], { catalog, intent }: BuildContext): BuiltBlock[] {
  const belt = catalog.getBeltEntityId(intent.options.beltTier);
  const lane = (catalog.getEntity(belt).beltCapacity ?? 0) / 2;
  const peak = new Map<string, number>();
  for (const { spatial } of built) {
    for (const { itemId, isFluid, ratePerSec } of spatial.inputs) {
      if (!isFluid) peak.set(itemId, Math.max(peak.get(itemId) ?? 0, ratePerSec));
    }
  }
  const rule = new LaneFlowValidationRule();
  return built.map((block) => {
    const { spec, spatial } = block;
    if (!spatial.outputs.some(({ itemId, isFluid }) => !isFluid && (peak.get(itemId) ?? 0) > lane + 1e-9)) return block;
    const lanes = rule.outputLanes(spatial, catalog);
    const merged = mergeSingleLaneOutputs(spatial, catalog, belt, ({ id, itemId }) => {
      const [right, left] = lanes.get(id) ?? [0, 0];
      return (peak.get(itemId) ?? 0) > lane + 1e-9 && right + left > 1e-9 && Math.min(right, left) <= 1e-9;
    });
    return merged === spatial ? block : { spec, spatial: withBlockPorts(merged, catalog) };
  });
}

/**
 * A composition with the issues of its validation. `complete: false`: the rules stopped at the first one
 * with an error, which is enough to reject it; `compose` runs the rest before a rejected result leaves the composer.
 */
type Verdict = { spatial: CompactBlueprint; issues: ValidationIssue[]; complete?: boolean };

export class CompactValidationError extends Error {
  constructor(readonly layout: CompactBlueprint, readonly issues: ValidationIssue[]) {
    super('Compact factory validation failed');
  }
}

export class CompactFactoryComposer {
  private readonly mainBus: MainBusComposer;

  constructor(
    private readonly validation: ValidationPipeline = createStampValidation(), private readonly codec = new BlueprintCodec(),
    private readonly routeKernel?: RouteKernelFactory, laneRule?: LaneFlowValidationRule
  ) {
    this.mainBus = new MainBusComposer(validation, codec, (b, p, c, o) => this.composeCluster(b, p, c, o), laneRule);
  }

  /** `MainBusComposer.verdictOnly` of the last rung. */
  set busVerdictOnly(value: boolean) {
    this.mainBus.verdictOnly = value;
  }

  /**
   * Progress of `compose` as a share of its work, set by `EngineOrchestrator` for one run: the flat
   * attempts take the first 40 % (by search nodes of their phase budgets), the workshops (each workshop, then the top
   * level by its node budget) most of the rest, the main bus (superblocks, then candidates) the end. Diagnostics only.
   */
  progress: ProgressSpan | undefined;

  private rung<T>(from: number, to: number, run: () => T): T {
    return this.progress ? this.progress.within(from, to, run) : run();
  }

  /** Limits of the workshop grouping; a field so the tuning measurements can change them. */
  workshopLimits: WorkshopLimits = defaultWorkshopLimits;

  checkSize(plan: FactoryPlanIR, ctx: BuildContext): void {
    if (plan.blocks.length > compactDelegationThreshold) {
      this.mainBus.checkSize(plan, ctx);
      return;
    }
    const { catalog } = ctx;
    const machineTiles = plan.blocks.reduce((sum, { nodes }) => sum + nodes.reduce((area, node) => {
      const { baseWidth, baseHeight } = catalog.getEntity(node.machineId);
      return area + node.ceilMachineCount * baseWidth * baseHeight;
    }, 0), 0);
    if (plan.blocks.length > maxBlocks || machineTiles > maxStampArea) {
      throw new CompactRoutingError('COMPACT_ROUTING_BUDGET', 'The number of blocks or machine tiles exceeds the compact routing budget');
    }
  }

  assemble(built: readonly BuiltBlock[], plan: FactoryPlanIR, ctx: BuildContext): ExportArtifact {
    return this.finish(this.compose(built, plan, ctx), ctx);
  }

  /**
   * A factory whose shared fluids are held back where it needs that, if it still passes every rule. `guardSurplusPumps` only in the
   * base game, where it was measured. Without `reserveSharedFluid`, *Space Age* `rocket-fuel` and `nuclear-fuel` stood still for good in
   * the simulation as soon as less of them was taken than planned.
   */
  private withHeldFluids(spatial: CompactBlueprint, { intent, catalog }: BuildContext): CompactBlueprint {
    const guards = intent.options.gameVersion === 'vanilla-2.0' ? [guardSurplusPumps, reserveSharedFluid] : [reserveSharedFluid];
    let held = spatial;
    for (const guard of guards) held = guard(held, catalog) ?? held;
    return held === spatial || this.validation.run(held, catalog).some(({ severity }) => severity === 'error') ? spatial : held;
  }

  /** The artifact of a composed factory: throws on validation errors, snaps to the grid and encodes. */
  finish({ spatial: rawSpatial, issues }: { spatial: CompactBlueprint; issues: ValidationIssue[] }, ctx: BuildContext): ExportArtifact {
    if (issues.some(({ severity }) => severity === 'error')) throw new CompactValidationError(rawSpatial, issues);
    return this.artifact(rawSpatial, ctx);
  }

  private artifact(rawSpatial: CompactBlueprint, ctx: BuildContext): ExportArtifact {
    const spatial = applySnapToGrid(this.withHeldFluids(rawSpatial, ctx), ctx.intent.options.snapToGrid);
    const blueprintString = this.codec.encode(spatial, ctx.catalog);
    return {
      mode: 'compact-factory', blueprintString,
      blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }]
    };
  }

  /**
   * Off by default: a valid factory found before the ladder ends goes here first, the final result stays
   * the ladder's (the same bytes as without it). Above 12 blocks the main bus runs first and its result is reused as
   * the last rung; up to 12 blocks a quick flat composition (the bus clusters' budget, no placement search or channel
   * narrowing) runs first, at extra cost. Set by `EngineOrchestrator` with `compact.fastFirst` and `onPreliminary`.
   */
  preliminary: ((artifact: ExportArtifact, catalog: IGameDataCatalog) => void) | undefined;

  /** Diagnostics of the last `compose` call: attempts, routing phase, search nodes and router outcomes. */
  lastStats: CompactStats | undefined;

  /**
   * Diagnostics only (off by default, no effect on the result): the failed routing attempt that placed the most nets,
   * with its floorplan, the corridor entities placed so far and the net that stopped it.
   */
  captureFailures = false;
  /** Overdraw limiters of the last routed top level: ports that got one and ports without room. */
  lastLimiters: { placed: number; missed: number } | undefined;
  /** Limiters on the splits in front of blocks of the last top-level routing (`placeSplitLimiters`). */
  lastSplitLimiters: { placed: number; missed: number } | undefined;
  bestFailure: {
    placed: number; floorplan: Floorplan; corridor: Array<Omit<WiredBlueprint['entities'][number], 'id'>>;
    stop?: { kind: 'budget' | 'unroutable'; name: string; sources: Mouth[]; targets: Mouth[] };
  } | undefined;

  /**
   * Workshops of the last `compose` call that went past the flat composer (diagnostics and tuning).
   * `issues` of a rejected composition hold the rules up to the first one with an error, not every rule.
   */
  lastWorkshops: {
    groups: WorkshopGroup[]; layouts: Map<string, CompactBlueprint>; failure?: string; issues?: ValidationIssue[]; rejected?: CompactBlueprint;
    /** Routing statistics of the last top-level composition, including the nets that stopped its attempts. */
    topStats?: CompactStats;
  } | undefined;

  /**
   * The ladder: the flat composer for up to 12 blocks; workshops when the plan has more blocks or the
   * flat composition cannot be routed or validated; the main bus when the workshops fail too. A plan the flat
   * composer builds without errors never reaches the later rungs, so its bytes do not change.
   */
  compose(built: readonly BuiltBlock[], plan: FactoryPlanIR, ctx: BuildContext): { spatial: CompactBlueprint; issues: ValidationIssue[] } {
    return withRingSeeds(this.composeLadder(built, plan, ctx), plan, ctx);
  }

  private composeLadder(built: readonly BuiltBlock[], plan: FactoryPlanIR, ctx: BuildContext): { spatial: CompactBlueprint; issues: ValidationIssue[] } {
    ({ built, plan } = withHeatingFuelLinks(built, plan, ctx));
    const valid = (result: { issues: ValidationIssue[] } | undefined) => !!result && !result.issues.some(({ severity }) => severity === 'error');
    const balanced = balanceStackedLanes(built, ctx);
    this.lastWorkshops = undefined;
    this.narrowingLog = [];
    this.boundarySides = this.factorySides && factoryPortSides(plan, this.factorySides);
    let flat: Verdict | undefined;
    let failure: unknown;
    const flatEnd = built.length <= compactDelegationThreshold ? 0.4 : 0;
    const workshopsEnd = flatEnd + (1 - flatEnd) * 0.75;
    // With the replication rung, the first half of the remaining share is its own.
    const busStart = this.deferBus ? workshopsEnd + (1 - workshopsEnd) * 0.5 : workshopsEnd;
    // Fast first result (off by default): the bus runs before the workshops and stands in as the last rung.
    let earlyBus: { result?: Verdict; error?: unknown } | undefined;
    if (this.preliminary && built.length > compactDelegationThreshold) {
      try {
        this.mainBus.progress = undefined;
        earlyBus = { result: this.mainBus.compose(built, plan, ctx, 'compact-factory') };
        if (valid(earlyBus.result)) this.preliminary(this.artifact(earlyBus.result!.spatial, ctx), ctx.catalog);
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
        earlyBus = { error };
      }
    } else if (this.preliminary) {
      try {
        const quick = this.composeBlocks(balanced, plan, ctx, { fastBudget: true });
        if (valid(quick)) this.preliminary(this.artifact(quick.spatial, ctx), ctx.catalog);
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
      }
    }
    if (built.length <= compactDelegationThreshold) {
      try {
        const fuelInputLimits = spoilableFuelInputLimitsFromPlan(plan, ctx.catalog);
        const coProductLimits = coProductFluidLimitsFromPlan(plan, ctx.catalog);
        const inputLimits = [...fuelInputLimits, ...coProductLimits.inputLimits];
        const flatOptions = {
          ...(this.boundarySides && { portSides: this.boundarySides }),
          ...(coProductLimits.outputLimits.length && { limits: coProductLimits.outputLimits }),
          ...(inputLimits.length && { inputLimits })
        };
        flat = this.rung(0, flatEnd, () => this.composeBlocks(balanced, plan, ctx, Object.keys(flatOptions).length ? flatOptions : undefined));
        if (valid(flat)) return flat;
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
        failure = error;
      }
    }
    const workshops = this.rung(flatEnd, workshopsEnd, () => this.composeBothWorkshopVariants(balanced, plan, ctx));
    if (valid(workshops)) return workshops!;
    // The last rung: the main bus; the invalid flat composition when the bus is not valid either.
    const busRung = (): Verdict => {
      try {
        this.mainBus.progress = this.progress;
        if (earlyBus?.error) throw earlyBus.error;
        const bus = earlyBus?.result ?? this.rung(busStart, 1, () => this.mainBus.compose(built, plan, ctx, 'compact-factory'));
        if (valid(bus) || !flat) return bus;
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
        // The verdict on the bus stands in for the invalid bus layout, which would have been returned.
        failure = error instanceof MainBusRefusedError ? error : failure ?? error;
      }
      if (flat) return flat.complete === false ? { spatial: flat.spatial, issues: this.validation.run(flat.spatial, ctx.catalog) } : flat;
      throw failure;
    };
    // The replication rung runs between the workshops and the main bus, in the orchestrator (it re-plans).
    if (this.deferBus) throw new CompactBusDeferred(busRung, { from: workshopsEnd, to: busStart });
    return busRung();
  }

  /**
   * Workshops with boundary ports facing their partners and without that preference; the smaller valid factory wins
   * (area, then entity count). Small plants can grow from the preference, large ones shrink. Workshops
   * composed by one variant are reused by the other. The plain variant runs only after a valid
   * preferred one (`retryWorkshopsWithoutSides` restores the old order).
   */
  private composeBothWorkshopVariants(built: readonly BuiltBlock[], plan: FactoryPlanIR, ctx: BuildContext): { spatial: CompactBlueprint; issues: ValidationIssue[] } | undefined {
    const cache = new Map<string, CompactBlueprint | string>();
    const valid = (result: { issues: ValidationIssue[] } | undefined) => !!result && !result.issues.some(({ severity }) => severity === 'error');
    const variants: Array<{ result: ReturnType<CompactFactoryComposer['composeWorkshops']>; diagnostics: CompactFactoryComposer['lastWorkshops'] }> = [];
    const sideVariants = this.workshopPortSides ? [true, false] : [false];
    for (const [index, sides] of sideVariants.entries()) {
      const share = sideVariants.length > 1 ? [[0, 0.6], [0.6, 1]][index]! : [0, 1];
      const result = this.rung(share[0]!, share[1]!, () => this.composeWorkshops(built, plan, ctx, sides, cache));
      variants.push({ result, diagnostics: this.lastWorkshops });
      // On every benchmark plan where the preferred sides failed, the plain variant failed too
      // research 1/s yellow, research 5/s blue, 60 SPM + labs, 10 PU/s: top-level budget or the same lane errors),
      // and it costs 5–15 s; it still runs after a valid first variant, where it can be smaller (utility science).
      if (sides && !valid(result) && !this.retryWorkshopsWithoutSides) break;
    }
    const size = ({ spatial }: { spatial: CompactBlueprint }) => [spatial.width * spatial.height, spatial.entities.length] as const;
    const best = variants.filter(({ result }) => valid(result)).sort((a, b) => {
      const [areaA, countA] = size(a.result!);
      const [areaB, countB] = size(b.result!);
      return areaA - areaB || countA - countB;
    })[0] ?? variants[0]!;
    this.lastWorkshops = best.diagnostics;
    return best.result;
  }

  /**
   * Groups the blocks into workshops (`groupWorkshops`), composes each multi-block workshop with one input per
   * resource and composes the top level from the workshops. A workshop that cannot be routed or validated is split
   * into the units it was merged from and the grouping repeats (the fallback rung). `undefined` when the grouping
   * keeps every block apart, exceeds the top level or the top level cannot be routed or validated.
   */
  private composeWorkshops(built: readonly BuiltBlock[], plan: FactoryPlanIR, ctx: BuildContext, withSides: boolean,
    composedWorkshops: Map<string, CompactBlueprint | string>): { spatial: CompactBlueprint; issues: ValidationIssue[] } | undefined {
    const capacity = ctx.catalog.getBeltThroughput(ctx.intent.options.beltTier);
    const byId = new Map(built.map((block) => [block.spec.id, block]));
    const apart: string[][] = [];
    const failures: string[] = [];
    for (;;) {
      const groups = groupWorkshops(built, plan, capacity, this.workshopLimits, apart);
      if (!groups || groups.every(({ blockIds }) => blockIds.length === 1)) {
        if (this.lastWorkshops) this.lastWorkshops.failure = [...failures, groups ? 'no workshop left' : 'grouping exceeds the top level'].join('; ');
        return undefined;
      }
      const layouts = new Map<string, CompactBlueprint>();
      this.lastWorkshops = { groups, layouts, failure: failures.join('; ') || undefined, ...(this.lastWorkshops?.issues && {
        issues: this.lastWorkshops.issues, rejected: this.lastWorkshops.rejected }) };
      const specs = new Map<string, BlockSpec>(plan.blocks.map((spec) => [spec.id, spec]));
      const sides = withSides ? this.roughPortSides(groups, byId, plan, ctx) : new Map<string, Map<string, CardinalDir>>();
      const top: BuiltBlock[] = [];
      let broken: string[] | undefined;
      const multi = groups.filter(({ blockIds }) => blockIds.length > 1).length;
      let composedCount = 0;
      for (const { id, blockIds } of groups) {
        const members = blockIds.map((blockId) => byId.get(blockId)!);
        if (members.length === 1) {
          top.push(members[0]!);
          continue;
        }
        const slot = composedCount++;
        const within = <T>(run: () => T) => this.rung(0.5 * slot / multi, 0.5 * (slot + 1) / multi, run);
        const portSides = sides.get(id);
        const key = [blockIds.join('\u0000'), ...[...portSides ?? []].map(([port, side]) => `${port}=${side}`)].join('\u0001');
        if (!composedWorkshops.has(key)) {
          // The preferred sides are a preference: a workshop that cannot be composed with them is composed without.
          const plain = blockIds.join('\u0000');
          let composed = within(() => this.composeWorkshop(id, members, plan, ctx, portSides));
          if (typeof composed === 'string' && portSides?.size) {
            if (!composedWorkshops.has(plain)) composedWorkshops.set(plain, within(() => this.composeWorkshop(id, members, plan, ctx)));
            composed = composedWorkshops.get(plain)!;
          }
          composedWorkshops.set(key, composed);
        }
        const composed = composedWorkshops.get(key)!;
        if (typeof composed === 'string') {
          failures.push(`${id}: ${composed}`);
          broken = blockIds;
          break;
        }
        const spatial: CompactBlueprint = { ...composed, id, label: id };
        layouts.set(id, spatial);
        const spec: BlockSpec = { id, label: id, tags: [workshopTag], nodes: members.flatMap(({ spec: member }) => member.nodes),
          inputs: spatial.inputs, outputs: spatial.outputs };
        specs.set(id, spec);
        top.push({ spec, spatial });
      }
      if (broken) {
        apart.push(broken);
        continue;
      }
      try {
        let result: { spatial: CompactBlueprint; issues: ValidationIssue[] };
        try {
          const fuelInputLimits = spoilableFuelInputLimitsFromPlan(plan, ctx.catalog);
          const coProductLimits = coProductFluidLimitsFromPlan(plan, ctx.catalog);
          const inputLimits = [...fuelInputLimits, ...coProductLimits.inputLimits];
          result = this.rung(0.5, 1, () => this.composeBlocks(top, workshopTopPlan(groups, specs, plan), ctx, {
            top: true,
            limits: [...overdrawLimits(plan), ...coProductLimits.outputLimits],
            ...(inputLimits.length && { inputLimits }),
            ...(this.boundarySides && { portSides: this.boundarySides })
          }));
        } finally {
          if (this.lastStats) this.lastWorkshops.topStats = this.lastStats;
        }
        const errors = result.issues.filter(({ severity }) => severity === 'error');
        if (errors.length) {
          failures.push(`top level: ${[...new Set(errors.map(({ code }) => code))].join(', ')}`);
          Object.assign(this.lastWorkshops, { issues: errors, rejected: result.spatial });
        }
        this.lastWorkshops.failure = failures.join('; ') || undefined;
        return result;
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
        failures.push(`top level: ${error.message}`);
        this.lastWorkshops.failure = failures.join('; ');
        return undefined;
      }
    }
  }

  /** Workshop boundary ports face their top-level partners (rough placement); a field for the tuning measurements. */
  workshopPortSides = true;
  /**
   * Off by default: compose the workshops without preferred sides even when the variant with them failed.
   * A field for the measurements that check the skip still changes no benchmark blueprint.
   */
  retryWorkshopsWithoutSides = false;

  /**
   * Sides of the factory's own ports (raw inputs on one, outputs and surpluses on another), a strong
   * preference on the flat composition and the workshop top level. Set on the composer of a replication module.
   */
  factorySides: FactorySides | undefined;
  /** The port sides of the current `compose` call, from `factorySides` and the plan. */
  private boundarySides: ReadonlyMap<string, PortSides> | undefined;
  /**
   * Instead of the main bus, `compose` throws `CompactBusDeferred`, whose `resume` runs the bus rung. The
   * orchestrator tries the replication rung in between; a module composer that does not catch it fails without a bus.
   */
  deferBus = false;

  /**
   * Off here and on by default in `EngineOrchestrator`: after a valid routing, the channels between blocks and the
   * perimeter margins are resized to the tracks that routing actually ran (`routeChannelFloorplan`) and the factory
   * is routed again; the smaller valid result wins (area, then entities), a failed second routing keeps the first.
   */
  channelsFromRoutes = false;
  /**
   * Probe, off by default, with `channelsFromRoutes`: when the narrowed floorplan does not
   * route, only the channels and margins next to the failure are widened and the factory is routed again.
   */
  channelsWiden = false;
  /**
   * Placement search: after the first valid routing of the flat composition or the workshop top
   * level, the layouts of the winning tier are searched over placement order and quarter turns with longest-path
   * compaction (`searchLayouts`), and its best layouts are routed with the winning attempt's options on a quarter of
   * its budget; a valid result wins only when both its area and its area × entities are smaller. Not inside workshops:
   * a smaller workshop can pack the top level worse. Off here and on by default in `EngineOrchestrator`.
   */
  packingSearch = false;
  /** Mechanism (b) inside workshops too, not only on the flat composition and the top level (measurements). */
  channelsInWorkshops = false;
  /** Diagnostics of mechanism (b): one entry per narrowing attempt, newest last. */
  narrowingLog: string[] = [];
  /**
   * Probe, off by default: record every successful composition (its blocks, plan, tier, packing
   * options, the floorplans it routed and the one that won) in `floorplanTrace`, with a function that routes any
   * floorplan the way the winning attempt did. Diagnostics only: the result does not change.
   */
  traceFloorplans = false;
  floorplanTrace: FloorplanTrace[] = [];

  /** Offset of every routed blueprint in its floorplan's coordinates, for `routeChannelFloorplan`. */
  private readonly routeOrigins = new WeakMap<CompactBlueprint, { left: number; top: number }>();

  /**
   * Rough top-level placement before any workshop is composed: a workshop stands in as a square of twice
   * its stamp area with its outputs on the east and inputs on the west at mid-height (flow left to right), a one-block
   * workshop as its stamp. The cheapest floorplan of the standard channel tier gives each boundary port of a workshop
   * the side towards the rate-weighted centre of its partners. Deterministic: same floorplanner, no routing.
   */
  private roughPortSides(groups: readonly WorkshopGroup[], byId: ReadonlyMap<string, BuiltBlock>, plan: FactoryPlanIR,
    ctx: BuildContext): Map<string, Map<string, CardinalDir>> {
    const specs = new Map<string, BlockSpec>(plan.blocks.map((spec) => [spec.id, spec]));
    const draft: BuiltBlock[] = [];
    const topLinks = workshopTopPlan(groups, new Map(groups.map(({ id }) => [id, specs.get(id) ?? { id, label: id, tags: [], nodes: [], inputs: [], outputs: [] }])), plan).links;
    for (const { id, blockIds } of groups) {
      if (blockIds.length === 1) {
        const block = byId.get(blockIds[0]!)!;
        draft.push({ spec: block.spec, spatial: block.spatial.ports ? block.spatial : withBlockPorts(block.spatial, ctx.catalog) });
        continue;
      }
      const book = blockIds.reduce((sum, blockId) => sum + byId.get(blockId)!.spatial.width * byId.get(blockId)!.spatial.height, 0);
      const size = Math.ceil(Math.sqrt(2 * book));
      const ports = new Map<string, BlockPort>();
      for (const { fromBlockId, toBlockId, itemId, isFluid, ratePerSec } of topLinks) {
        const out = fromBlockId === id;
        if (!out && toBlockId !== id) continue;
        const key = `${out ? 'out' : 'in'}:${itemId}`;
        const port = ports.get(key) ?? { id: key, kind: isFluid ? 'fluid' : 'item', resourceId: itemId, direction: out ? 'out' : 'in',
          tx: out ? size - 1 : 0, ty: Math.floor(size / 2), side: out ? 'E' : 'W', ratePerSecond: 0, capacity: Infinity } as BlockPort;
        ports.set(key, { ...port, ratePerSecond: port.ratePerSecond + ratePerSec });
      }
      const list = [...ports.values()];
      const inputs = list.filter(({ direction }) => direction === 'in').map(toPortSpec);
      const outputs = list.filter(({ direction }) => direction === 'out').map(toPortSpec);
      draft.push({ spec: { id, label: id, tags: [], nodes: blockIds.flatMap((blockId) => byId.get(blockId)!.spec.nodes), inputs, outputs },
        spatial: { id, label: id, width: size, height: size, entities: [], inputs, outputs, ports: list } });
    }
    const draftPlan = workshopTopPlan(groups, new Map(draft.map(({ spec }) => [spec.id, spec])), plan);
    const floorplan = compactFloorplans(draft, draftPlan, standardPhases[0]!.tiers[0]!, ctx.catalog, false)
      .sort((a, b) => a.cost - b.cost)[0];
    const sides = new Map<string, Map<string, CardinalDir>>();
    if (!floorplan) return sides;
    const centre = new Map(floorplan.blocks.map(({ spec, spatial, tx, ty }) => [spec.id, { x: tx + spatial.width / 2, y: ty + spatial.height / 2 }]));
    for (const { id, blockIds } of groups) {
      if (blockIds.length === 1) continue;
      const own = centre.get(id)!;
      const pulls = new Map<string, { x: number; y: number }>();
      for (const { fromBlockId, toBlockId, itemId, ratePerSec } of draftPlan.links) {
        const out = fromBlockId === id;
        const partner = centre.get(out ? toBlockId : fromBlockId);
        if ((!out && toBlockId !== id) || !partner) continue;
        const key = `${out ? 'FINAL_OUTPUT' : 'RAW_INPUT'}:${itemId}`;
        const pull = pulls.get(key) ?? { x: 0, y: 0 };
        pulls.set(key, { x: pull.x + (partner.x - own.x) * ratePerSec, y: pull.y + (partner.y - own.y) * ratePerSec });
      }
      sides.set(id, new Map([...pulls].sort(([a], [b]) => a.localeCompare(b)).map(([key, { x, y }]) =>
        [key, Math.abs(x) >= Math.abs(y) ? (x >= 0 ? 'E' : 'W') : (y >= 0 ? 'S' : 'N')] as const)));
    }
    return sides;
  }

  /** Composes one workshop; the reason as a string when it cannot be routed or validated. */
  private composeWorkshop(id: string, members: readonly BuiltBlock[], plan: FactoryPlanIR, ctx: BuildContext,
    portSides?: ReadonlyMap<string, CardinalDir>): CompactBlueprint | string {
    try {
      // A workshop alone treats its exported intermediates as endless sinks, so the steady-state rule would run its
      // over-provisioned machines at full speed; that rule judges the whole factory once the top level is built.
      const subPlan = clusterSubPlan(new Set(members.map(({ spec }) => spec.id)), members, plan);
      const subFuelInputLimits = spoilableFuelInputLimitsFromPlan(subPlan, ctx.catalog);
      const composed = this.composeBlocks(members, subPlan, ctx, {
        consolidate: true,
        validation: this.validation.without('STEADY_STATE_SHORTFALL', 'WARMUP_SLOW'),
        ...(subFuelInputLimits.length && { inputLimits: subFuelInputLimits }),
        ...(portSides && { portSides })
      });
      const errors = composed.issues.filter(({ severity }) => severity === 'error');
      if (!errors.length) return composed.spatial;
      if (this.lastWorkshops) Object.assign(this.lastWorkshops, { issues: errors, rejected: composed.spatial });
      return [...new Set(errors.map(({ code }) => code))].join(', ');
    } catch (error) {
      if (!(error instanceof CompactRoutingError)) throw error;
      return error.message;
    }
  }

  /**
   * Composes a small internal sub-cluster (such as a Petrochemical Superblock) with zero 90° stamp
   * rotations and a tight search budget so megabase assembly stays fast and preserves native stamp orientation.
   */
  composeCluster(built: readonly BuiltBlock[], plan: FactoryPlanIR, ctx: BuildContext,
    options: ClusterComposeOptions = {}): { spatial: CompactBlueprint; issues: ValidationIssue[] } | undefined {
    try {
      // A ring of blocks alone treats what it exports as endless sinks, so the steady-state rule would run
      // the ring's own consumers at full speed and starve its export (as for a workshop); the bus judges the whole factory.
      const validation = options.sinksJudgedOutside ? this.validation.without('STEADY_STATE_SHORTFALL', 'WARMUP_SLOW') : undefined;
      const fuelInputLimits = spoilableFuelInputLimitsFromPlan(plan, ctx.catalog, options.ingredientMeters);
      return this.composeBlocks(built, plan, ctx, {
        allowRotate: false,
        fastBudget: true,
        ...(validation && { validation }),
        ...(fuelInputLimits.length && { inputLimits: fuelInputLimits })
      });
    } catch (error) {
      if (error instanceof CompactRoutingError) return undefined;
      throw error;
    }
  }

  private composeBlocks(
    built: readonly BuiltBlock[],
    plan: FactoryPlanIR,
    ctx: BuildContext,
    options: {
      allowRotate?: boolean; fastBudget?: boolean; consolidate?: boolean; top?: boolean; validation?: ValidationPipeline;
      limits?: readonly OutputLimit[];
      inputLimits?: readonly InputLimit[];
      /** Preferred sides of a workshop's boundary ports, keyed `RAW_INPUT:<item>` / `FINAL_OUTPUT:<item>`. */
      portSides?: ReadonlyMap<string, PortSides>;
    } = {}
  ): Verdict {
    const pipeline = options.validation ?? this.validation;
    const allowRotate = options.allowRotate ?? true;
    const fastBudget = options.fastBudget ?? false;
    const consolidate = options.consolidate ?? false;
    const splitAtBlocks = options.top ?? false;
    const portSides = options.portSides;
    const priorityConsumers = options.inputLimits?.length
      ? new Set(options.inputLimits.map(({ blockId, itemId }) => `${blockId}:${itemId}`))
      : undefined;
    const floorplanArea = options.top ? maxTopFactoryArea : maxFactoryArea;
    if (!built.length) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'The plan has no blocks');
    const area = built.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0);
    const ports = built.reduce((sum, { spatial }) => sum + spatial.inputs.length + spatial.outputs.length, 0);
    if (built.length > maxBlocks || area > (options.top ? maxTopStampArea : maxStampArea) || ports > 256) {
      throw new CompactRoutingError('COMPACT_ROUTING_BUDGET', 'The number of blocks, tiles, or ports exceeds the compact routing budget');
    }
    interface Attempt {
      floorplan: Floorplan;
      options: RouteOptions;
      routed: CompactBlueprint;
      /** Search nodes this routing took, and the budgets it ran on. */
      spent: number;
      attemptBudget: number;
      total: SearchBudget;
      tier: ChannelTier;
      packing: { clustered: boolean; keep: number; portFacing: boolean };
      rotateModes: readonly boolean[];
      floorplans: readonly Floorplan[];
    }
    const stats: CompactStats = { attempts: 0, phase: 0, nodes: 0, routing: emptyStats() };
    this.lastStats = stats;
    const normalized = built.map(({ spec, spatial }) => ({ spec, spatial: spatial.ports ? spatial : withBlockPorts(spatial, ctx.catalog) }));
    let failure: CompactRoutingError | undefined;
    let invalid: Verdict | undefined;
    const fluids = plan.links.some(({ isFluid }) => isFluid);
    const totalOutputPerSec = plan.links.filter(({ toBlockId }) => toBlockId === 'FINAL_OUTPUT')
      .reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    const score = (bp: CompactBlueprint) => evaluateBlueprintQuality(bp, ctx.catalog, {
      totalOutputPerSec, profile: ctx.intent.options.optimizationProfile ?? 'compact'
    }).profileScore;
    const chooseCompacted = (routed: CompactBlueprint) => {
      const compacted = compactEmptyStrips(routed, ctx.catalog);
      return compacted !== routed && score(compacted) > score(routed) ? compacted : routed;
    };
    // The rules stop at the first one with an error, since a rejected candidate needs no more; a rejected
    // result that leaves the composer is completed by `compose` (`complete: false` marks the skipped rules).
    const validate = (routed: CompactBlueprint, spatial = chooseCompacted(routed)): Verdict => {
      const heated = heatComposedBlueprint(spatial, ctx.catalog, repairing);
      const checked = pipeline.runUntil(heated, ctx.catalog, stopAtFirstError);
      if (spatial !== routed && checked.issues.some(({ severity }) => severity === 'error')) {
        const heatedRaw = heatComposedBlueprint(routed, ctx.catalog, repairing);
        return { spatial: heatedRaw, ...pipeline.runUntil(heatedRaw, ctx.catalog, stopAtFirstError) };
      }
      return { spatial: heated, ...checked };
    };
    const phases = fastBudget
      ? [{
          tiers: [
            { base: 2, factor: 0.5, border: 3 },
            { base: 4, factor: 1, border: 4 },
            { base: 6, factor: 1, border: 5 }
          ],
          floorplans: 2, strategies: [2, 0], crossable: false, attemptBudget: 60_000, budget: 180_000
        }]
      : routingPhases(normalized, plan, ctx);
    // The packed layouts of a tier and turn mode are planned once and reused by the placement search.
    const plannedLayouts = new Map<string, ReturnType<typeof planLayouts>>();
    const layoutsOf = (tier: ChannelTier, rotate: boolean, packing: { clustered: boolean; keep: number; portFacing: boolean }) => {
      const key = JSON.stringify([tier, rotate, packing]);
      let planned = plannedLayouts.get(key);
      if (!planned) plannedLayouts.set(key, planned = planLayouts(normalized, plan, tier, ctx.catalog, rotate, packing));
      return planned;
    };
    const overall = options.top ? new SearchBudget(topNodeBudget) : undefined;
    // Progress: search nodes spent against the nodes the phases may spend; a cluster of the main bus
    // (`fastBudget`) reports nothing, the bus reports its own candidates.
    const step: ComposeProgressStep = options.top ? 'top' : consolidate ? 'workshops' : 'flat';
    const planned = Math.min(options.top ? topNodeBudget : Infinity, phases.reduce((sum, { budget }) => sum + budget, 0));
    let spentBefore = 0;
    const report = (spent: number) => {
      if (!fastBudget) this.progress?.report(spent / planned, step);
    };
    const beltCap = ctx.catalog.getBeltThroughput(ctx.intent.options.beltTier);
    // Overdraw limiters (workshop top level only) go in before validation, so every rule sees them.
    const routeLimited = (floorplan: Floorplan, routeOptions: Parameters<CompactFactoryComposer['route']>[3],
      budget: SearchBudget, routing: RoutingStats) => {
      const routed = this.route(floorplan, plan, ctx, routeOptions, budget, routing);
      if (options.limits?.length) this.lastLimiters = placeOutputLimiters(routed, options.limits, beltCap, ctx.catalog);
      if (options.inputLimits?.length) placeInputLimiters(routed, options.inputLimits, beltCap, ctx.catalog);
      // A branch of a split in front of a block that gets more than its ports' plan is capped at it.
      if (splitAtBlocks) this.lastSplitLimiters = placeSplitLimiters(routed, beltCap, ctx.catalog);
      return routed;
    };
    const smaller = (a: CompactBlueprint, b: CompactBlueprint) =>
      a.width * a.height - b.width * b.height || a.entities.length - b.entities.length;
    // Mechanism (b): widths from the tracks of the first routing; the first result stays when the reroute fails, does
    // not validate or is not smaller. Early rejection: a reroute that exhausts its budget or cannot route ends the
    // attempt (the wider slack 2 never helped where slack 1 could not route), and slack 2 runs only after a slack 1
    // routing that was not better. Mechanism (b') instead widens the channels and margins next to the tiles where
    // routing failed and routes again, at most `widenRounds` times, all on one budget of its own.
    const narrowChannels = (current: Verdict, routed: CompactBlueprint,
      floorplan: Floorplan, tier: ChannelTier, routeOptions: Parameters<CompactFactoryComposer['route']>[3], attemptBudget: number,
      firstSpent: number) => {
      const origin = this.routeOrigins.get(routed);
      if (!origin) return current;
      const limiters = this.lastLimiters;
      const widen = this.channelsWiden;
      const shared = widen ? new SearchBudget(widenBudgetFactor * attemptBudget) : undefined;
      const area = floorplan.width * floorplan.height;
      for (const slack of widen ? [1] : [1, 2]) {
        const widening = noWidening();
        for (let round = 0; round <= (widen ? widenRounds : 0); round++) {
          const narrow = routeChannelFloorplan(floorplan, routed, origin, tier, ctx.catalog, slack, widening);
          const tag = `${built.length} blocks, slack ${slack}${widen ? `, round ${round}` : ''}, ${floorplan.width}x${floorplan.height}, first ${firstSpent} nodes`;
          if (!narrow || narrow.width * narrow.height >= area || narrow.width * narrow.height > floorplanArea || !fluidSpansFit(narrow, ctx)) {
            this.narrowingLog.push(`${tag}: no smaller floorplan`);
            this.lastLimiters = limiters;
            return current;
          }
          const budget = new SearchBudget(attemptBudget, shared);
          try {
            const rerouted = routeLimited(narrow, routeOptions, budget, stats.routing);
            // Validation decides nothing when neither the routing nor its compaction is smaller.
            const compacted = chooseCompacted(rerouted);
            if (smaller(compacted, current.spatial) >= 0 && smaller(rerouted, current.spatial) >= 0) {
              this.narrowingLog.push(`${tag} -> ${narrow.width}x${narrow.height} (${budget.spent} nodes): routed ${compacted.width}x${
                compacted.height} vs ${current.spatial.width}x${current.spatial.height}, not smaller, not validated`);
              break;
            }
            const alternative = validate(rerouted, compacted);
            const errors = alternative.issues.filter(({ severity }) => severity === 'error');
            this.narrowingLog.push(`${tag} -> ${narrow.width}x${narrow.height} (${budget.spent} nodes): routed ${alternative.spatial.width}x${
              alternative.spatial.height} vs ${current.spatial.width}x${current.spatial.height}${
              errors.length ? `, errors ${[...new Set(errors.map(({ code }) => code))].join(',')}` : ''}`);
            if (!errors.length && smaller(alternative.spatial, current.spatial) < 0) return alternative;
            break;
          } catch (error) {
            if (!(error instanceof CompactRoutingError)) throw error;
            this.narrowingLog.push(`${tag} -> ${narrow.width}x${narrow.height} (${budget.spent} nodes): ${error.message} @${
              error.points.map(({ tx, ty }) => `${tx},${ty}`).join(' ')}`);
            // Widen near the failure; when the channels there are back at their first width, look twice as far.
            const shape = (plan: Floorplan) => `${plan.width}x${plan.height}:${plan.blocks.map(({ tx, ty }) => `${tx},${ty}`).join(';')}`;
            let changed = false;
            if (widen && !shared?.exhausted) {
              for (let reach = widenReach; !changed && reach <= 2 * Math.max(narrow.width, narrow.height); reach *= 2) {
                if (!widenAt(narrow, error.points, widening, widenStep, reach)) break;
                const next = routeChannelFloorplan(floorplan, routed, origin, tier, ctx.catalog, slack, widening);
                changed = !next || shape(next) !== shape(narrow);
              }
            }
            if (!changed) {
              this.lastLimiters = limiters;
              return current;
            }
          }
        }
      }
      this.lastLimiters = limiters;
      return current;
    };
    // A searched layout wins only when it is smaller and does not buy the area with more belts than it saves: the
    // product of area and entity count must fall too (utility-pack-red-compact: -4.3 % area for +20 % entities).
    const leaner = (a: CompactBlueprint, b: CompactBlueprint) => a.width * a.height < b.width * b.height
      && a.width * a.height * a.entities.length < b.width * b.height * b.entities.length;
    // Search the winning tier's layouts and route the best ones the way the winning attempt did.
    const searchPlacement = (current: Verdict, tier: ChannelTier,
      rotateModes: readonly boolean[], packing: { clustered: boolean; keep: number; portFacing: boolean },
      routeOptions: Parameters<CompactFactoryComposer['route']>[3], attemptBudget: number, routed: readonly Floorplan[]) => {
      const key = (floorplan: Floorplan) => `${floorplan.width}x${floorplan.height}:${floorplan.blocks
        .map(({ spec, tx, ty, spatial }) => `${spec.id}@${tx},${ty},${spatial.width}x${spatial.height}`).join(';')}`;
      const tried = new Set(routed.map(key));
      const found: Array<{ floorplan: Floorplan; area: number; wire: number; key: string }> = [];
      for (const rotate of rotateModes) {
        const { planner, layouts } = layoutsOf(tier, rotate, packing);
        const starts = layouts.map(({ placed }) => placed)
          .filter((placed, index, all) => all.findIndex((other) => layoutKey(other) === layoutKey(placed)) === index);
        for (const { placed, measure } of searchLayouts(planner, starts, packingNodeBudget).best) {
          const floorplan = toFloorplan(normalized, planner, placed, 0);
          found.push({ floorplan, area: measure.area, wire: measure.wire, key: key(floorplan) });
        }
      }
      const limiters = this.lastLimiters;
      let chosen: { result: typeof current; limiters: typeof limiters; routed?: CompactBlueprint; floorplan?: Floorplan } = { result: current, limiters };
      const candidates = found
        .filter(({ floorplan, area, key: id }) => area < current.spatial.width * current.spatial.height && !tried.has(id)
          && area <= floorplanArea && fluidSpansFit(floorplan, ctx))
        .sort((a, b) => a.area - b.area || a.wire - b.wire || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .filter(({ key: id }, index, all) => all.findIndex((other) => other.key === id) === index)
        .slice(0, packingRoutes);
      for (const { floorplan } of candidates) {
        try {
          const routedAlternative = routeLimited(floorplan, routeOptions, new SearchBudget(Math.ceil(attemptBudget / 4)), stats.routing);
          // Validation decides nothing when neither the routing nor its compaction would win.
          const compacted = chooseCompacted(routedAlternative);
          if (!leaner(compacted, chosen.result.spatial) && !leaner(routedAlternative, chosen.result.spatial)) continue;
          const alternative = validate(routedAlternative, compacted);
          if (!alternative.issues.some(({ severity }) => severity === 'error') && leaner(alternative.spatial, chosen.result.spatial)) {
            chosen = { result: alternative, limiters: this.lastLimiters, routed: routedAlternative, floorplan };
          }
        } catch (error) {
          if (!(error instanceof CompactRoutingError)) throw error;
        }
      }
      this.lastLimiters = chosen.limiters;
      return chosen;
    };
    /** The first valid routing, tightened, searched around and narrowed. */
    const finish = ({ floorplan, options, routed: firstRouted, spent, attemptBudget, total, tier, packing, rotateModes, floorplans }: Attempt,
      result: Verdict): Verdict => {
      const tighter = options.protectEscapes && normalized.length > 4
        ? tightenFloorplan(floorplan, Math.max(2, tier.base - 1)) : floorplan;
      let best = result;
      let bestRouted = firstRouted;
      let bestFloorplan = floorplan;
      if (tighter !== floorplan && fluidSpansFit(tighter, ctx)) {
        try {
          // A single, cheap follow-up after the first valid routing. The selected layout remains available.
          const routed = routeLimited(tighter, options, new SearchBudget(12_000, total), stats.routing);
          const compacted = chooseCompacted(routed);
          if (score(compacted) > score(best.spatial)) {
            const alternative = validate(routed, compacted);
            if (score(alternative.spatial) > score(best.spatial)
              && !alternative.issues.some(({ severity }) => severity === 'error')) {
              best = alternative;
              bestRouted = routed;
              bestFloorplan = tighter;
            }
          }
        } catch (error) {
          if (!(error instanceof CompactRoutingError)) throw error;
        }
      }
      if (this.packingSearch && !fastBudget && !consolidate) {
        const searched = searchPlacement(best, tier, rotateModes, packing, options, attemptBudget, floorplans);
        if (searched.routed && searched.floorplan) {
          best = searched.result;
          bestRouted = searched.routed;
          bestFloorplan = searched.floorplan;
        }
      }
      if (this.channelsFromRoutes && !fastBudget && (this.channelsInWorkshops || !consolidate)) {
        best = narrowChannels(best, bestRouted, bestFloorplan, tier, options, attemptBudget, spent);
      }
      if (this.traceFloorplans) {
        const routeOptions = options;
        this.floorplanTrace.push({ top: splitAtBlocks, consolidate, fastBudget, built: normalized, plan, tier,
          rotateModes, packing, floorplans, chosen: floorplan, tightened: bestFloorplan !== floorplan,
          result: { width: best.spatial.width, height: best.spatial.height, entities: best.spatial.entities.length },
          route: (candidate) => {
            try {
              const routed = validate(routeLimited(candidate, routeOptions, new SearchBudget(attemptBudget), emptyStats()));
              return { width: routed.spatial.width, height: routed.spatial.height, entities: routed.spatial.entities.length,
                errors: routed.issues.filter(({ severity }) => severity === 'error').length };
            } catch (error) {
              if (error instanceof CompactRoutingError) return error.message;
              throw error;
            }
          } });
      }
      stats.nodes += total.spent;
      stats.tier = tier;
      report(planned);
      return best;
    };
    // On a surface that freezes, routings with entities no heat pipe reaches are kept. Only when nothing else is left to
    // try are their belts moved aside for the pipes (`heatRepair.ts`): a factory that builds without it keeps its layout.
    const coldAttempts: Array<Attempt & { limiters: CompactFactoryComposer['lastLimiters'] }> = [];
    let repairing = false;
    const repairCold = (): Verdict | undefined => {
      repairing = true;
      for (const attempt of [...coldAttempts].sort((a, b) => smaller(a.routed, b.routed)).slice(0, repairedAttempts)) {
        this.lastLimiters = attempt.limiters;
        const result = validate(attempt.routed);
        if (!result.issues.some(({ severity }) => severity === 'error')) return finish(attempt, result);
      }
      return undefined;
    };
    for (const [phaseIndex, phase] of phases.entries()) {
      if (overall?.exhausted) break;
      stats.phase = phaseIndex;
      const total = new SearchBudget(phase.budget, overall);
      let phaseInvalid: typeof invalid;
      layouts: for (const tier of phase.tiers) {
        const packing = { clustered: !phase.singleCluster, keep: phase.keep ?? (phase.singleCluster ? 4 : 2),
          portFacing: phase.protectEscapes ?? false };
        const rotateModes = allowRotate ? [true, false] : [false];
        const candidates = rotateModes.flatMap((rotate) => layoutFloorplans(normalized, layoutsOf(tier, rotate, packing)))
          .filter((floorplan) => floorplan.width * floorplan.height <= floorplanArea && fluidSpansFit(floorplan, ctx));
        if (phase.singleCluster) candidates.sort((a, b) => a.width * a.height - b.width * b.height || a.cost - b.cost);
        else candidates.sort((a, b) => a.cost - b.cost);
        const unique = new Set<string>();
        const floorplans = candidates.filter((candidate) => {
          if (!phase.protectEscapes) return true;
          const key = candidate.blocks.map(({ spatial, tx, ty }) =>
            `${tx},${ty},${spatial.width},${spatial.height},${spatial.ports![0]?.side}`).join(';');
          if (unique.has(key)) return false;
          unique.add(key);
          return true;
        }).slice(0, phase.floorplans);
        if (phase.preferArea && !phase.singleCluster) floorplans.sort((a, b) => a.width * a.height - b.width * b.height);
        for (const floorplan of floorplans) {
          // Trunks are dropped for the rest of a floorplan once a splitter tap or a trunk segment finds no room.
          let trunked = !phase.startWithoutTrunks;
          // Strategies: 0 fluids first, 1 belts first, 2 fluids reversed with shortest belts first and mirrored junctions.
          for (let index = 0; index < phase.strategies.length; index++) {
            const strategy = phase.strategies[index]!;
            if (!fluids && strategy === 0 && !phase.protectEscapes) continue;
            stats.attempts++;
            try {
              const crossable = tier.lanesPerBundle ? 'landing-gaps' : phase.crossable;
              const options = { strategy, trunked, crossable, protectEscapes: phase.protectEscapes ?? false, consolidate,
                splitAtBlocks, portSides, priorityConsumers } as const;
              const firstBudget = new SearchBudget(phase.attemptBudget, total);
              const firstRouted = routeLimited(floorplan, options, firstBudget, stats.routing);
              const attempt: Attempt = { floorplan, options, routed: firstRouted, spent: firstBudget.spent, attemptBudget: phase.attemptBudget, total,
                tier, packing, rotateModes, floorplans };
              const result = validate(firstRouted);
              if (!result.issues.some(({ severity }) => severity === 'error')) return finish(attempt, result);
              if (result.issues.some(({ code, severity }) => severity === 'error' && code === heatingRuleCode)) {
                coldAttempts.push({ ...attempt, limiters: this.lastLimiters });
              }
              phaseInvalid ??= result;
            } catch (error) {
              if (!(error instanceof CompactRoutingError)) throw error;
              if (error.code === 'COMPACT_ROUTING_BUDGET' || !failure) failure = error;
              if (total.exhausted || overall?.exhausted) break layouts;
              if (error.prepare && trunked) {
                trunked = false;
                index--;
              } else if (error.prepare) break;
            } finally {
              report(spentBefore + total.spent);
            }
          }
        }
      }
      spentBefore += total.spent;
      stats.nodes += total.spent;
      invalid ??= phaseInvalid;
      if (phaseInvalid && standardPhases.includes(phase)) break;
    }
    const repaired = repairCold();
    if (repaired) return repaired;
    if (invalid) return invalid;
    throw failure ?? new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'No floorplan admits all routes');
  }

  private route(floorplan: Floorplan, plan: FactoryPlanIR, ctx: BuildContext, options: RouteOptions,
    budget: SearchBudget, stats: RoutingStats): CompactBlueprint {
    const { catalog, intent } = ctx;
    const { beltTier } = intent.options;
    const corridor = new CompactCorridor(floorplan, catalog, catalog.getBeltEntityId(beltTier),
      catalog.getUndergroundBeltEntityId(beltTier), this.routeKernel);
    try {
      return this.routeOnCorridor(corridor, plan, ctx, options, budget, stats);
    } finally {
      corridor.disposeRouteKernel();
    }
  }

  private routeOnCorridor(corridor: CompactCorridor, plan: FactoryPlanIR, { catalog, intent }: BuildContext,
    { strategy, trunked, crossable, protectEscapes, consolidate, splitAtBlocks, portSides, priorityConsumers }: RouteOptions,
    budget: SearchBudget, stats: RoutingStats): CompactBlueprint {
    const { beltTier } = intent.options;
    const { layout: floorplan, belts: { surface: belt } } = corridor;
    corridor.crossable = crossable;
    corridor.preferTunnels = protectEscapes;
    let flows: CompactFlows;
    try {
      flows = prepareFlows(corridor, plan, catalog.getBeltThroughput(beltTier), belt,
        catalog.getSplitterEntityId(beltTier), strategy === 2, trunked, protectEscapes, consolidate, splitAtBlocks, portSides,
        priorityConsumers);
    } catch (error) {
      if (error instanceof CompactRoutingError) error.prepare = true;
      throw error;
    }
    const router = new CompactRouter(corridor, budget, stats);
    if (protectEscapes) reserveFluidEscapes(corridor, flows);
    const trunks = trunkRequests(flows.trunks, protectEscapes ? corridor : undefined);
    const requests = beltRequests(flows, strategy === 2, protectEscapes ? corridor : undefined);
    const placedBefore = stats.stages.reduce((sum, count) => sum + count, 0);
    let beltFlows: ReturnType<typeof routeBelts>;
    try {
      if (strategy !== 1) routeFluids(corridor, router, flows, strategy === 2, protectEscapes);
      if (!trunks.every((request) => router.place(request))) {
        const error = new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'Cannot route a shared trunk');
        // Retried without trunks like a preparation failure.
        error.prepare = true;
        throw error;
      }
      beltFlows = routeBelts(router, flows, requests);
      if (strategy === 1) routeFluids(corridor, router, flows, false, protectEscapes);
    } catch (error) {
      // A net that found no path names its mouths, for the channel widening.
      if (error instanceof CompactRoutingError && !error.points.length && router.lastStop) {
        error.points = [...router.lastStop.net.sources, ...router.lastStop.net.targets].map(({ tx, ty }) => ({ tx, ty }));
      }
      if (this.captureFailures && error instanceof CompactRoutingError) {
        const placed = stats.stages.reduce((sum, count) => sum + count, 0) - placedBefore;
        if (!this.bestFailure || placed > this.bestFailure.placed) {
          const stop = router.lastStop;
          this.bestFailure = { placed, floorplan, corridor: corridor.entities.map((entity) => ({ ...entity })),
            ...(stop && { stop: { kind: stop.kind, name: stop.net.group ?? stop.net.resource,
              sources: [...stop.net.sources], targets: [...stop.net.targets] } }) };
        }
      }
      throw error;
    }
    // At most 20 windows of 450 expansions, independent of the routing fallback budget.
    corridor.cleanBelts(new SearchBudget(10_000), intent.options.optimizationProfile ?? 'compact');
    corridor.buryStraightRuns();

    const entities: WiredBlueprint['entities'] = [];
    const wires: NonNullable<WiredBlueprint['wires']>[number][] = [];
    const copper: NonNullable<WiredBlueprint['powerConnections']>[number][] = [];
    // Workshops unfold here: their stamps join the stamp range in block order, their own corridors follow every stamp.
    const nested: Array<NestedPlacement & { ids: Map<number, number> }> = [];
    const blocks = floorplan.blocks.flatMap(({ spec, spatial, tx, ty }) => {
      const inner = workshopLayout(spec, spatial);
      if (inner) {
        const ids = new Map<number, number>();
        nested.push({ prefix: `${spec.id}/`, inner, tx, ty, ids });
        return inner.composition.blocks.map((packed) => {
          const firstEntityId = entities.length + 1;
          for (const entity of inner.entities) {
            if (entity.id < packed.firstEntityId || entity.id >= packed.firstEntityId + packed.entityCount) continue;
            const id = entities.length + 1;
            ids.set(entity.id, id);
            entities.push({ ...entity, id, tx: entity.tx + tx, ty: entity.ty + ty });
          }
          return { ...packed, tx: packed.tx + tx, ty: packed.ty + ty, firstEntityId,
            ports: packed.ports.map((port) => ({ ...port, tx: port.tx + tx, ty: port.ty + ty })) };
        });
      }
      const firstEntityId = entities.length + 1;
      const ids = new Map<number, number>();
      for (const entity of spatial.entities) {
        const id = entities.length + 1;
        ids.set(entity.id, id);
        entities.push({ ...entity, id, tx: entity.tx + tx, ty: entity.ty + ty });
      }
      for (const [a, ca, b, cb] of spatial.wires ?? []) wires.push([ids.get(a)!, ca, ids.get(b)!, cb]);
      for (const [a, b] of (spatial as WiredBlueprint).powerConnections ?? []) copper.push([ids.get(a)!, ids.get(b)!]);
      const ports = spatial.ports!.map((port) => ({
        ...port, id: `${spec.id}/${port.id}`, tx: port.tx + tx, ty: port.ty + ty
      }));
      return [{ id: spec.id, tx, ty, width: spatial.width, height: spatial.height,
        firstEntityId, entityCount: spatial.entities.length, ports, production: spec.nodes }];
    });
    for (const { inner, tx, ty, ids } of nested) {
      for (const entity of inner.entities) {
        if (ids.has(entity.id)) continue;
        const id = entities.length + 1;
        ids.set(entity.id, id);
        entities.push({ ...entity, id, tx: entity.tx + tx, ty: entity.ty + ty });
      }
      for (const [a, ca, b, cb] of inner.wires ?? []) wires.push([ids.get(a)!, ca, ids.get(b)!, cb]);
      for (const [a, b] of inner.powerConnections ?? []) copper.push([ids.get(a)!, ids.get(b)!]);
    }
    const powerConnections = stitchPower(corridor, entities, copper, budget);
    for (const entity of corridor.entities) entities.push({ ...entity, id: entities.length + 1 });

    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const entity of entities) {
      const size = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      left = Math.min(left, entity.tx);
      top = Math.min(top, entity.ty);
      right = Math.max(right, entity.tx + size.width);
      bottom = Math.max(bottom, entity.ty + size.height);
    }
    const translate = <T extends { tx: number; ty: number }>(point: T): T => ({ ...point, tx: point.tx - left, ty: point.ty - top });
    const ports = flows.ports.map(translate);
    const descriptions = [...new Set(floorplan.blocks.flatMap(({ spatial }) => spatial.description ? [spatial.description] : []))];
    const routed = beltFlows.map(({ source, target, rate }) => ({ source, target, rate }));
    const groups = [...flows.fluids.values()].map((group) => [...group].map(({ port }) => port));
    const composed = nested.length ? joinNestedFlows(routed, groups, nested) : { beltFlows: routed, fluidGroups: groups };
    const blueprint: CompactBlueprint = {
      id: 'compact-factory', label: 'Single factory', width: right - left, height: bottom - top,
      ...(descriptions.length > 0 && { description: descriptions.join('\n') }),
      entities: entities.map(translate), ports, wires, powerConnections,
      inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
      outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec),
      composition: {
        blocks: blocks.map((block) => ({ ...translate(block), ports: block.ports.map(translate) })),
        beltFlows: composed.beltFlows.map(({ source, target, rate }) => ({ source: translate(source), target: translate(target), rate })),
        fluidGroups: composed.fluidGroups.map((group) => group.map(translate))
      }
    };
    this.routeOrigins.set(blueprint, { left, top });
    return blueprint;
  }
}

/**
 * What starts each ring of blocks of a single-blueprint factory, in its description (the Main Bus adds
 * it per ring superblock, so a description that names the ring already is left as it is). A plan without a ring keeps
 * its bytes.
 */
function withRingSeeds<T extends { spatial: CompactBlueprint }>(verdict: T, plan: FactoryPlanIR, ctx: BuildContext): T {
  const rings = blockRings(plan).filter((ring) => isProductionRing(ring, plan));
  if (!rings.length) return verdict;
  const lines = rings.filter((ring) => !verdict.spatial.description?.includes(`Ring of blocks (${ring.join(', ')})`))
    .map((ring) => ringDescription(ring, ringSeeds(ring, plan, verdict.spatial, ctx.catalog), ctx.catalog));
  if (!lines.length) return verdict;
  // In place: the composer keys its own records by the blueprint object.
  verdict.spatial.description = [verdict.spatial.description, ...lines].filter(Boolean).join('\n');
  return verdict;
}
