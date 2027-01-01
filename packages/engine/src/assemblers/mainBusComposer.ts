import type {
  BuildContext, ExportArtifact, FactoryPlanIR, IInterBlockAssembler, ValidationIssue
} from '@fbs/ir';
import { isSpoilageNode } from '../surfaces/spoilage.js';
import { BlueprintCodec } from '../codec/blueprintCodec.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { LaneFlowValidationRule } from '../validators/laneFlowRule.js';
import type { ValidationPipeline } from '../validators/validationPipeline.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import type { BuiltBlock } from './compactFloorplan.js';
import { CompactRoutingError } from './compactSearch.js';
import { balanceBuiltBlocks } from './mainBus/blockBalancing.js';
import { rankMainBusLayouts } from './mainBus/busLayout.js';
import type { BusLayout } from './mainBus/busLayout.js';
import { assembleMainBusFactory } from './mainBus/factoryAssembly.js';
import { createFluidSpanCheck } from './mainBus/fluidSpans.js';
import { KeptLayout, releaseOldest } from './mainBus/keptLayouts.js';
import { collectBoundaryRates } from './mainBus/laneAllocation.js';
import { PowerStitchMemo } from './mainBus/powerStitching.js';
import { maxMegabaseBlocks, maxMegabaseMachineTiles } from './mainBus/types.js';
import type { ProgressSpan } from '../orchestrator/progress.js';
import { reserveSharedFluid } from './sharedFluidReserve.js';
import { applySnapToGrid } from './snapToGrid.js';
import { heatComposedBlueprint, withHeatingFuelLinks } from './aquiloHeating.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { coProductFluidLimitsFromPlan, hasIngredientMeters, scarceSupplyLimits } from './workshopLimiters.js';
import { buildSuperblocks } from './superblocks.js';
import type { ClusterComposerFn } from './superblocks.js';

/**
 * Ranked main-bus layouts tried after the most compact one fails post-emission (power stitching or validation);
 * the legacy layout is always tried last on top of these. Bounded so a systematically invalid plan costs at most
 * `maxMainBusFallbacks + 1` full validations.
 */
export const maxMainBusFallbacks = 4;

/** Lane rule errors that a lane-safe merge entry (`LaneSafeMerges`) may cure. */
const laneIssueCodes: ReadonlySet<string> = new Set(['LANE_OVERLOAD', 'LANE_STARVATION', 'LANE_OUTPUT_SHORTFALL']);
/** Errors that still leave a rejected layout a lane-safe twin: lane errors and steady-state shortfalls. */
const laneTwinCodes: ReadonlySet<string> = new Set([...laneIssueCodes, 'STEADY_STATE_SHORTFALL']);
/** `LaneFlowValidationRule.code`: the rule that checks a candidate first. */
const laneRuleCode = 'LANE_FLOW';
/** `WarmupTimeRule.code` and `HeatingCoverageRule.code`: what a sturdier start (`assembleLayout`) may put right. */
const startCodes: ReadonlySet<string> = new Set(['WARMUP_SLOW', 'HEATING_COVERAGE']);
/** Layouts tried with the sturdier start, in the order they were rejected. */
const maxStarts = 2;
/**
 * Pairs of towers at the fuel inlet of that start. In the game a 128-tile bus with one pair delivered nothing in 110
 * minutes; with three it ran at the plan from the 70th, its inlet towers at their top temperature (more would not help).
 */
const starterPairs = 3;
/**
 * A valid heated bus wider than this takes that start too when it stays valid. In the game a 212-tile bus with one pair
 * (`rocket-fuel` 1/s) gave the plan only from the 101st minute: its fuel belt thaws from the inlet on. The widest bus that
 * ran at the plan with one pair has 124 tiles (`cryogenic-science-pack` 0.5/s).
 */
const maxPlainStartWidth = 124;

export { sameLayout } from './mainBus/keptLayouts.js';

/**
 * Candidate counters of the last `compose` call (diagnostics only, read by the compose profile probe).
 * `planned` — layouts planned by `rankMainBusLayouts`, `emitted` — of them emitted (entities built), `yielded` — handed to
 * factory assembly (ranked, reserve and lane-safe twins), `assembled` — assembled into a factory, `duplicates` — skipped as
 * the same layout as one already validated (`sameLayout`), `validated` — validated, `rejected` — rejected by the validator,
 * `twins` — lane-safe twins built, `overlong` — rejected before assembly for an overlong fluid segment (`createFluidSpanCheck`).
 */
export interface MainBusComposeStats {
  planned: number;
  emitted: number;
  yielded: number;
  assembled: number;
  duplicates: number;
  validated: number;
  rejected: number;
  twins: number;
  overlong: number;
}

/**
 * Lookup of the stationary flows of an analysed layout. Outside `compose`, so that no closure of its loop captures the
 * analysed object: closures of one scope share what they capture, and the kept verdicts would hold it.
 */
const flowsOf = (spatial: CompactBlueprint) => (tx: number, ty: number, itemId: string) => LaneFlowValidationRule.flowAt(spatial, tx, ty, itemId);

export class MainBusValidationError extends Error {
  constructor(readonly layout: CompactBlueprint, readonly issues: ValidationIssue[]) {
    super('Main bus factory validation failed');
  }
}

/** No bus layout is valid, and only the verdict was asked for (`MainBusComposer.verdictOnly`): the issues that decided it. */
export class MainBusRefusedError extends CompactRoutingError {
  constructor(readonly issues: ValidationIssue[]) {
    super('COMPACT_ROUTING_UNREACHABLE', 'No main-bus layout passes the checks');
  }
}

/**
 * Megabase composer: superblocks in a North and a South wing around one horizontal Main Bus.
 * The pipeline lives in `./mainBus/` (lane allocation → merge units → track packing → column assignment →
 * corridor planning → emission, evaluated per layout variant in `busLayout.ts` → power → assembly);
 * this class only sequences the stages.
 */
export class MainBusComposer implements IInterBlockAssembler {
  readonly id = 'main-bus';

  constructor(
    private readonly validation: ValidationPipeline = createStampValidation(),
    private readonly codec = new BlueprintCodec(),
    private readonly composeCluster?: ClusterComposerFn,
    /** Lane analysis of built blocks for balancing their outputs; with a validator kernel it runs there. */
    private readonly laneRule = new LaneFlowValidationRule()
  ) {}

  /**
   * Progress of `compose`, set by `EngineOrchestrator` (or the compact composer whose last rung this is):
   * superblocks take the first 40 %, every validated candidate a share of the rest. Diagnostics only.
   */
  progress: ProgressSpan | undefined;

  /**
   * The caller has something else for a request without a valid bus (a book of smaller factories) and shows no layout
   * then: `compose` throws `MainBusRefusedError` in place of building and checking an invalid factory for its report.
   */
  verdictOnly = false;

  /** Candidate counters of the last `compose` call; diagnostics only. */
  stats: MainBusComposeStats | undefined;

  checkSize(plan: FactoryPlanIR, { catalog }: BuildContext): void {
    const machineTiles = plan.blocks.reduce((sum, { nodes }) => sum + nodes.reduce((area, node) => {
      if (isSpoilageNode(node, catalog)) return area;
      const { baseWidth, baseHeight } = catalog.getEntity(node.machineId);
      return area + node.ceilMachineCount * baseWidth * baseHeight;
    }, 0), 0);
    if (plan.blocks.length > maxMegabaseBlocks || machineTiles > maxMegabaseMachineTiles) {
      throw new CompactRoutingError('COMPACT_ROUTING_BUDGET', 'The number of blocks or machine tiles exceeds the main-bus routing budget');
    }
  }

  assemble(
    built: Array<{ spec: BuiltBlock['spec']; spatial: BuiltBlock['spatial'] }>,
    plan: FactoryPlanIR,
    ctx: BuildContext,
    mode: ExportArtifact['mode'] = 'main-bus'
  ): ExportArtifact {
    const { spatial: rawSpatial, issues } = this.compose(built, plan, ctx, mode);
    if (issues.some(({ severity }) => severity === 'error')) throw new MainBusValidationError(rawSpatial, issues);
    const spatial = applySnapToGrid(this.withReserves(rawSpatial, ctx), ctx.intent.options.snapToGrid);
    const blueprintString = this.codec.encode(spatial, ctx.catalog);
    return {
      mode,
      blueprintString,
      blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }]
    };
  }

  /**
   * A *Space Age* factory that keeps light oil for the rocket fuel (`reserveSharedFluid`), if it still passes every rule. The buses of
   * the base game were measured without it and stay as they are; on Aquilo `rocket-fuel` 0.1/s and 0.3/s stood still for good in the
   * simulation as soon as less of it was taken than planned.
   */
  private withReserves(spatial: CompactBlueprint, { intent, catalog }: BuildContext): CompactBlueprint {
    const held = intent.options.gameVersion === 'vanilla-2.0' ? undefined : reserveSharedFluid(spatial, catalog);
    return held && !this.validation.run(held, catalog).some(({ severity }) => severity === 'error') ? held : spatial;
  }

  compose(
    built: readonly BuiltBlock[],
    plan: FactoryPlanIR,
    ctx: BuildContext,
    mode: ExportArtifact['mode'] = 'main-bus'
  ): { spatial: CompactBlueprint; issues: ValidationIssue[] } {
    if (!hasIngredientMeters(plan, ctx.catalog)) return this.composeMetered(built, plan, ctx, mode, false);
    // A meter on every branch of a spoiling ingredient may need more room than a large ring has. Such a factory is composed again without these meters.
    let metered: { spatial: CompactBlueprint; issues: ValidationIssue[] } | undefined;
    let failure: unknown;
    const sound = (result: { issues: readonly ValidationIssue[] }) => !result.issues.some(({ severity }) => severity === 'error');
    try {
      metered = this.composeMetered(built, plan, ctx, mode, true);
      if (sound(metered)) return metered;
    } catch (error) {
      if (!(error instanceof CompactRoutingError)) throw error;
      failure = error;
    }
    try {
      const plain = this.composeMetered(built, plan, ctx, mode, false);
      if (sound(plain)) return plain;
    } catch (error) {
      if (!(error instanceof CompactRoutingError)) throw error;
    }
    if (metered) return metered;
    throw failure;
  }

  private composeMetered(
    built: readonly BuiltBlock[],
    plan: FactoryPlanIR,
    ctx: BuildContext,
    mode: ExportArtifact['mode'],
    ingredientMeters: boolean
  ): { spatial: CompactBlueprint; issues: ValidationIssue[] } {
    if (!built.length) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'The plan has no blocks');
    this.checkSize(plan, ctx);
    const { catalog, intent } = ctx;
    // 1–9. Superblocks in North / South wings, then bus lanes, merge units, tracks, columns, corridors and
    // bus-side entities — every wing policy × bus layout variant, ranked by footprint then bus entity count.
    const beltCap = catalog.getBeltThroughput(intent.options.beltTier);
    // The passive step stays in the production graph. The bus routes its ports, but its inventory
    // must not be interpreted as a row of crafting machines by clusters, limiters or validators.
    const passive = new Map(plan.blocks.filter(({ nodes }) => nodes.some((node) => isSpoilageNode(node, catalog)))
      .map((spec) => [spec.id, { ...spec, nodes: [] }]));
    if (passive.size) {
      plan = { ...plan, blocks: plan.blocks.map((spec) => passive.get(spec.id) ?? spec) };
      built = built.map((block) => ({ ...block, spec: passive.get(block.spec.id) ?? block.spec }));
    }
    ({ built, plan } = withHeatingFuelLinks(built, plan, ctx));
    const fluidLimits = coProductFluidLimitsFromPlan(plan, catalog);
    const coProductLimits = { ...fluidLimits, outputLimits: [...fluidLimits.outputLimits, ...scarceSupplyLimits(plan)] };
    const cluster = this.composeCluster;
    const composeCluster: ClusterComposerFn | undefined = cluster && !ingredientMeters
      ? (members, subPlan, context, options) => cluster(members, subPlan, context, { ...options, ingredientMeters }) : cluster;
    const superblocks = buildSuperblocks(balanceBuiltBlocks(built, ctx, this.laneRule), plan, ctx, composeCluster, this.laneRule);
    const progress = this.progress;
    const stats: MainBusComposeStats = { planned: 0, emitted: 0, yielded: 0, assembled: 0, duplicates: 0, validated: 0, rejected: 0, twins: 0, overlong: 0 };
    this.stats = stats;
    let validated = 0;
    progress?.report(0.4, 'bus');
    let firstError: unknown;
    let firstInvalid: { layout: KeptLayout; issues: ValidationIssue[]; complete: boolean; lane: readonly ValidationIssue[] } | undefined;
    const ranked = rankMainBusLayouts(superblocks, plan, {
      rates: collectBoundaryRates(plan),
      beltCap,
      beltTier: intent.options.beltTier
    }, catalog, { maxRanked: maxMainBusFallbacks, onError: (error) => { firstError ??= error; }, stats });
    // 10–12. Flatten, stitch power, boundary ports and flows; then validate. A candidate that fails after emission
    // (power stitching or any `error` issue) deterministically falls back to the next ranked one, ending with the
    // legacy layout; if none is valid, the first invalid composition is returned for diagnostics.
    // Each candidate is tried with plain staircase merges first and, while only lane rules reject it, with
    // lane-safe merge entries (`LaneSafeMerges`), which cost a column or two and a corridor row per merge.
    // The twins read the lane rule's stationary flows of the rejected layout and give the lane-safe entries
    // first to the merge units that misbehave there (`BusLayout.laneSafeTwin`). A twin is larger than its layout, so
    // twins wait in the queue next to the remaining ranked layouts and the smallest footprint is validated first (a
    // ranked layout wins a tie).
    // The lane rule checks a candidate first (`ValidationPipeline.runFirst`). A candidate it rejects only with
    // lane errors gets its twin at once; whether the twin may exist at all (no error outside the twin codes
    // under every rule) is settled by the other rules only when that changes the outcome: before a twin is returned,
    // and before it counts as an earlier duplicate. A twin that may not exist is validated, but never returned, and no
    // duplicate is skipped for it, so the candidates and verdicts that decide the result are those of checking every
    // rule of every candidate first: twins keep their place in the queue, and the remaining ranked layouts and real
    // twins keep their order.
    const errorsOf = (sofar: readonly ValidationIssue[]) => sofar.filter(({ severity }) => severity === 'error');
    // A rejected candidate needs only the verdict for its lane-safe twin. The rules stop at the first
    // error outside the twin codes, and the steady-state rule (the most expensive one; it reports only shortfalls,
    // which keep the twin) is skipped once the lane rule has rejected the candidate; later rules still run.
    const stop = (sofar: readonly ValidationIssue[]) => !errorsOf(sofar).every(({ code }) => laneTwinCodes.has(code));
    const skip = (code: string, sofar: readonly ValidationIssue[]) => {
      if (code !== 'STEADY_STATE_SHORTFALL') return false;
      const errors = errorsOf(sofar);
      return errors.some(({ code: other }) => laneIssueCodes.has(other)) && errors.every(({ code: other }) => laneTwinCodes.has(other));
    };
    const twinCodesOnly = (errors: readonly ValidationIssue[]) =>
      errors.some(({ code }) => laneIssueCodes.has(code)) && errors.every(({ code }) => laneTwinCodes.has(code));
    interface Checked {
      layout: KeptLayout;
      /** The rejected candidate whose lane-safe twin this is; a twin exists only while that one may have it. */
      parent: Checked | undefined;
      /** Every rule's verdict (the lane rule's issues in their place), run once on demand. */
      verdict: () => { issues: ValidationIssue[]; complete: boolean };
      /** Whether this rejected candidate may have a lane-safe twin; `undefined` until the verdict is known. */
      twinned?: boolean;
    }
    const mayHaveTwin = (checked: Checked): boolean => checked.twinned ??= twinCodesOnly(errorsOf(checked.verdict().issues));
    const exists = (checked: Checked): boolean => !checked.parent || (exists(checked.parent) && mayHaveTwin(checked.parent));
    const seen: Checked[] = [];
    // Here and not in the loop, like `flowsOf`: a closure there that captures the layout would keep it with every verdict.
    const known = (layout: CompactBlueprint) => seen.some((other) => other.layout.same(layout) && exists(other));
    const stitchMemo = new PowerStitchMemo();
    const freezes = !!surfaceScopeOf(catalog)?.surface.requiresHeating;
    const slowStarts: BusLayout[] = [];
    /**
     * `sturdy`: every slow branch in front of a block is held to its plan, more towers stand at the fuel inlet and belts
     * may move aside for the heat pipes. Only for layouts nothing else is left for: the others keep their entities.
     */
    const assembleLayout = (layout: BusLayout, sturdy = false) => heatComposedBlueprint(assembleMainBusFactory({
      placedSuperblocks: layout.placedSuperblocks,
      northHeight: layout.northHeight,
      southTop: layout.southTop,
      busTop: layout.busTop,
      factoryWidth: layout.factoryWidth,
      factoryHeight: layout.factoryHeight,
      busEntities: layout.sink.entities,
      backbone: layout.backbone,
      busLanes: layout.busLanes,
      busEvents: layout.busEvents,
      bands: layout.bands,
      beltCap,
      fluidIds: layout.fluidIds,
      rawFluidPorts: layout.rawFluidPorts,
      finalFluidPorts: layout.finalFluidPorts,
      mode,
      stitchMemo,
      ingredientMeters,
      coProductLimits,
      limitSplits: sturdy
    }, catalog), catalog, sturdy, sturdy ? starterPairs : 1);
    const rebuilder = (again: BusLayout['again']) => () => assembleLayout(again());
    /** The layout with the sturdier start, if it passes every rule. */
    const sturdyStart = (layout: BusLayout) => {
      const spatial = assembleLayout(layout, true);
      const issues = this.validation.run(spatial, catalog);
      return errorsOf(issues).length ? undefined : { spatial, issues };
    };
    /**
     * Ranked layouts rejected before assembly, up to the first one rejected after it: the first of them that assembles is
     * the first invalid composition. `earlier` — the first routing error by then.
     */
    const overlong: Array<{ again: BusLayout['again']; earlier: unknown; issue: ValidationIssue }> = [];
    // The pipework of a heated factory is not final before heating.
    const fluidOverrun = freezes ? undefined : createFluidSpanCheck(this.validation, catalog);
    const areaOf = (layout: BusLayout) => layout.factoryWidth * layout.factoryHeight;
    const rankedLayouts = ranked[Symbol.iterator]();
    let next = rankedLayouts.next();
    const twins: Array<{ layout: BusLayout; parent: Checked }> = [];
    while (!next.done || twins.length) {
      let layout: BusLayout;
      let parent: Checked | undefined;
      if (!next.done && (!twins.length || areaOf(next.value) <= areaOf(twins[0]!.layout))) {
        layout = next.value;
        next = rankedLayouts.next();
      } else {
        ({ layout, parent } = twins.shift()!);
      }
      stats.yielded++;
      // An overlong fluid segment is an error outside the twin codes: such a layout is never returned and has no twin.
      const issue = fluidOverrun?.(layout);
      if (issue) {
        stats.overlong++;
        if (!parent && !firstInvalid) overlong.push({ again: layout.again, earlier: firstError, issue });
        continue;
      }
      let spatial: CompactBlueprint;
      try {
        spatial = assembleLayout(layout);
      } catch (error) {
        // A twin that may not exist was never assembled before: its failure is not one.
        if (parent && !(exists(parent) && mayHaveTwin(parent))) continue;
        if (!(error instanceof CompactRoutingError)) throw error;
        firstError ??= error;
        continue;
      }
      stats.assembled++;
      // A layout already validated failed (or it would have been returned), and its lane-safe twin is already queued.
      if (known(spatial)) {
        stats.duplicates++;
        continue;
      }
      stats.validated++;
      progress?.report(0.4 + 0.55 * Math.min(1, validated++ / (maxMainBusFallbacks + 2)), 'bus');
      const lane = this.validation.runFirst(spatial, catalog, laneRuleCode);
      let verdict: { issues: ValidationIssue[]; complete: boolean } | undefined;
      // The lane analysis lives as long as this blueprint object (hundreds of MB per candidate of a megabase): `seen`
      // keeps a copy of the object with the same entities, so the analysis goes once the candidate's twin is planned.
      const kept = new KeptLayout({ ...spatial }, rebuilder(layout.again));
      let rest: typeof lane.rest | undefined = lane.rest;
      const laneIssues = lane.issues;
      const checked: Checked = { layout: kept, parent,
        verdict: () => verdict ??= rest ? rest(stop, skip)
          : this.validation.runUntil(kept.blueprint(), catalog, stop, skip, { code: laneRuleCode, issues: laneIssues }) };
      seen.push(checked);
      releaseOldest(seen);
      const laneErrors = errorsOf(lane.issues);
      let issues = lane.issues;
      let complete = false;
      if (!laneErrors.length) {
        // The lane rule passes it: the other rules decide, as before.
        ({ issues, complete } = checked.verdict());
        const errors = errorsOf(issues);
        if (!errors.length) {
          if (exists(checked)) {
            const sturdy = freezes && spatial.width > maxPlainStartWidth ? sturdyStart(layout) : undefined;
            progress?.report(1, 'bus');
            return sturdy ?? { spatial, issues };
          }
          seen.pop();
          continue;
        }
        if (freezes && slowStarts.length < maxStarts && errors.every(({ code }) => startCodes.has(code)) && exists(checked)) {
          slowStarts.push(layout);
        }
        checked.twinned = twinCodesOnly(errors);
      } else if (!twinCodesOnly(laneErrors)) {
        // The run stops at this error, before or after the lane rule: no twin either way.
        checked.twinned = false;
      }
      stats.rejected++;
      // Twins come only after a rejected candidate, so the first rejected one is a ranked layout.
      if (!parent) firstInvalid ??= { layout: kept, issues, complete, lane: laneIssues };
      if (checked.twinned === false) {
        rest = undefined;
        continue;
      }
      let twin: BusLayout | undefined;
      try {
        twin = layout.laneSafeTwin(flowsOf(spatial));
      } catch (error) {
        if (exists(checked) && mayHaveTwin(checked)) throw error;
        continue;
      } finally {
        rest = undefined;
      }
      if (!twin) continue;
      stats.twins++;
      const area = areaOf(twin);
      twins.splice(twins.filter((other) => areaOf(other.layout) <= area).length, 0, { layout: twin, parent: checked });
    }
    for (const layout of slowStarts) {
      const sturdy = sturdyStart(layout);
      if (!sturdy) continue;
      progress?.report(1, 'bus');
      return sturdy;
    }
    // A shortfall of the steady state alone may still be disputed (`EngineOrchestrator.disputedShortfall`).
    const disputable = !!firstInvalid && errorsOf(firstInvalid.issues).every(({ code }) => code === 'STEADY_STATE_SHORTFALL');
    if (this.verdictOnly && !disputable && (overlong.length || firstInvalid)) {
      throw new MainBusRefusedError(overlong.length ? [overlong[0]!.issue] : firstInvalid!.issues);
    }
    // The first invalid composition is returned for diagnostics with every rule's issues; the lane rule has given its own.
    let replayError: unknown;
    for (const { again, earlier } of overlong) {
      try {
        const spatial = assembleLayout(again());
        return { spatial, issues: this.validation.run(spatial, catalog) };
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
        if (earlier === undefined) replayError ??= error;
      }
    }
    firstError = replayError ?? firstError;
    if (firstInvalid) {
      const { layout, issues, complete, lane } = firstInvalid;
      const spatial = layout.blueprint();
      return { spatial, issues: complete ? issues
        : this.validation.runUntil(spatial, catalog, () => false, undefined, { code: laneRuleCode, issues: lane }).issues };
    }
    throw firstError ?? new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'No main-bus layout candidate could be routed');
  }
}
