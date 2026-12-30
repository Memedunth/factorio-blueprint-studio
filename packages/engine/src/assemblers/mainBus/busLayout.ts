import type { BlockPort, FactoryPlanIR, IGameDataCatalog } from '@fbs/ir';
import { isLab, isRocketSilo } from '../../grid/entityRoles.js';
import { logisticPalette } from '../../logisticPalette.js';
import { surfaceScopeOf } from '../../surfaces/surfaceCatalog.js';
import { CompactRoutingError } from '../compactSearch.js';
import { layoutSuperblocks } from '../superblocks.js';
import type { PlacedSuperblock, Superblock, WingSidePolicy } from '../superblocks.js';
import { emitBusLanes } from './busEmitter.js';
import type { BusGeometry } from './busEmitter.js';
import {
  createBusEvents, defaultTrackGap, groupEventsByLane, layoutBusBands, orderBusFluids, packBusTracks
} from './busTracks.js';
import { assignBusColumns } from './columnAssignment.js';
import { emitSideCorridor } from './corridorEmitter.js';
import { fluidSpanLimits, planCorridors } from './corridorPlan.js';
import { BusEntitySink } from './entitySink.js';
import { emitFluidBus } from './fluidBus.js';
import { allocateBusLanes, cloneLaneAllocation, indexSuperblockPorts } from './laneAllocation.js';
import type { LaneAllocation, LaneMatching, MergeRepair, SuperblockPortIndex } from './laneAllocation.js';
import { allocateMergeUnits, laneSafeLevels, mergeKey } from './mergeUnits.js';
import type { LaneSafeMerges } from './mergeUnits.js';
import { placeBusPoleBackbone } from './powerColumns.js';
import type { BusPoleBackbone } from './powerColumns.js';
import { mergeSlotX } from './types.js';
import type { BoundaryRates, BusBand, BusEvent, BusLane, BusSide, MergeUnit } from './types.js';

/**
 * Independent layout strategies of the bus and its transition corridors (all keep every Factorio 2.0 rule).
 * - `shareExitColumns`: a bus exit may reuse another event's corridor column with vertically ordered jog tracks.
 * - `interleaveBands`: consecutive tracks go to different 4-lane bands, so taps of neighbouring lanes can sit in
 *   the same columns instead of being serialized inside one band.
 * - `trackGap`: estimated slack between lanes reusing one tapered track (smaller = fewer tracks, more eastward
 *   pushing of later feeds).
 */
export interface BusLayoutVariant {
  shareExitColumns: boolean;
  interleaveBands: boolean;
  trackGap: number;
  /** Consumer → bus lane matching (`allocateBusLanes`); `'best-fit'` is the original behaviour. */
  matching?: LaneMatching;
  /** Merge-invariant repair of the lane matching (`allocateBusLanes`); `'auto'` by default. */
  repair?: MergeRepair;
  /** Lane-safe merge entries (`MergeUnit.entry`, `LaneSafeMerges`) instead of the plain staircases. */
  laneSafeMerges?: LaneSafeMerges;
  /** Merged consumers (`mergeKey`) that get the `laneSafeMerges` entries; all of them when absent. */
  laneSafeUnits?: ReadonlySet<string>;
  /** Validator-guided round that chose `laneSafeUnits` (`BusLayout.laneSafeTwin`). */
  laneSafeRound?: number;
}

/** Rounds of validator-guided lane-safe entries (`BusLayout.laneSafeTwin`) before every unit gets them. */
export const maxGuidedLaneSafeRounds = 3;

/** The legacy layout first: it wins every tie, so no variant can regress the baseline. */
export const busLayoutVariants: readonly BusLayoutVariant[] = [defaultTrackGap, 8, 4].flatMap((trackGap) =>
  [false, true].flatMap((shareExitColumns) =>
    [false, true].map((interleaveBands) => ({ shareExitColumns, interleaveBands, trackGap }))));

/** Best ranked candidates re-planned with every forced merge repair mode (`MergeRepair`). */
const refinedCandidates = 2;

/**
 * Probe variants: the shared-exit + interleaved layouts that win on every megabase benchmark.
 * Each extra layout configuration is ranked by these first; only the best configurations get every variant.
 */
const probeVariantIndexes: readonly number[] = busLayoutVariants.flatMap((variant, index) =>
  variant.shareExitColumns && variant.interleaveBands && variant.trackGap !== 8 ? [index] : []);

export interface BusLayout {
  variant: BusLayoutVariant;
  placedSuperblocks: readonly PlacedSuperblock[];
  busLanes: BusLane[];
  busEvents: readonly BusEvent[];
  bands: readonly BusBand[];
  fluidIds: string[];
  northHeight: number;
  southTop: number;
  busTop: number;
  factoryWidth: number;
  factoryHeight: number;
  sink: BusEntitySink;
  backbone: BusPoleBackbone;
  rawFluidPorts: BlockPort[];
  finalFluidPorts: BlockPort[];
  /**
   * The same candidate with lane-safe merge entries (`LaneSafeMerges`), for when this one fails lane validation. With
   * `flowAt` (the stationary flows of this layout as the lane rule simulated them), the merge units whose drained inputs
   * back up or whose donor gives more than planned get the `'all'` entries on top of those this layout already has, for
   * up to `maxGuidedLaneSafeRounds` rounds, and then every unit gets them; without `flowAt` every unit gets the next level
   * that changes one. `undefined` when no further twin changes a unit or none can be routed.
   */
  laneSafeTwin(flowAt?: (tx: number, ty: number, itemId: string) => { arrived: number; used: number } | undefined): BusLayout | undefined;
  /** Plans and emits an equal layout; holds nothing of this one. */
  again(): BusLayout;
}

export interface BusLayoutInputs {
  placedSuperblocks: readonly PlacedSuperblock[];
  portIndex: SuperblockPortIndex;
  rates: BoundaryRates;
  beltCap: number;
  beltTier: Parameters<IGameDataCatalog['getBeltEntityId']>[0];
}

/** A planned (not yet emitted) variant: its footprint is final, its entities are produced by `emit()`. */
export interface PlannedBusLayout {
  variant: BusLayoutVariant;
  policy?: WingSidePolicy;
  area: number;
  emit(): BusLayout;
}

/**
 * Lane allocations by layout inputs and `matching`/`repair`. `allocateBusLanes` reads nothing else (the
 * variants of one configuration differ in track gap, exit sharing and band interleaving, which it ignores), so each
 * allocation is computed once per inputs object and every planned layout gets its own copy (`cloneLaneAllocation`).
 */
const laneAllocations = new WeakMap<BusLayoutInputs, Map<string, LaneAllocation>>();

function allocateLanesOnce(inputs: BusLayoutInputs, matching: LaneMatching | undefined, repair: MergeRepair | undefined): LaneAllocation {
  let byMode = laneAllocations.get(inputs);
  if (!byMode) laneAllocations.set(inputs, byMode = new Map());
  const key = `${matching ?? ''}|${repair ?? ''}`;
  let allocation = byMode.get(key);
  if (!allocation) {
    allocation = allocateBusLanes(inputs.portIndex, inputs.rates, inputs.beltCap, matching, repair);
    byMode.set(key, allocation);
  }
  return cloneLaneAllocation(allocation);
}

/** `BusLayout.again`, outside `planBusLayout` so that its closure captures the inputs alone. */
const planAgain = (inputs: BusLayoutInputs, variant: BusLayoutVariant, catalog: IGameDataCatalog) => () => planBusLayout(inputs, variant, catalog).emit();

/** Steps 2–6 for one variant (lanes, merge units, tracks, columns, corridors); emission (7–9) is deferred. */
export function planBusLayout(inputs: BusLayoutInputs, variant: BusLayoutVariant, catalog: IGameDataCatalog): PlannedBusLayout {
  const { placedSuperblocks, portIndex, rates, beltCap } = inputs;
  const { busLanes, mergeInputsByConsumer } = allocateLanesOnce(inputs, variant.matching, variant.repair);
  const mergeUnits = allocateMergeUnits(
    placedSuperblocks, mergeInputsByConsumer, portIndex, beltCap, catalog, variant.laneSafeMerges, variant.laneSafeUnits
  );
  const busEvents = createBusEvents(busLanes, mergeUnits.byConsumer);
  const tracks = packBusTracks(busLanes, busEvents, variant.trackGap);
  const fluidIds = orderBusFluids(portIndex, rates);
  const beltBandWidth = surfaceScopeOf(catalog)?.surface.requiresHeating ? 2 : 4;
  const { bands, totalBusHeight, fluidSlots } = layoutBusBands(busLanes, tracks.length, fluidIds, portIndex, variant.interleaveBands, beltBandWidth);
  const eventsByLane = groupEventsByLane(busEvents, tracks);

  const { fluidDropEvents, factoryWidth, jogOrder } = assignBusColumns(
    busLanes, busEvents, eventsByLane, bands, fluidIds, fluidSlots, portIndex, mergeUnits, placedSuperblocks,
    variant.shareExitColumns
  );

  const limits = fluidSpanLimits(catalog.fluidSegmentLimit);
  const corridors = planCorridors(
    {
      placedSuperblocks, busEvents, fluidDropEvents, mergeUnitsBySide: mergeUnits.bySide, jogAbove: jogOrder.pairs,
      pumpCapacity: logisticPalette(catalog).pump.fluidCapacity
    },
    fluidIds, rates.rawFluid, totalBusHeight, limits
  );
  const wingHeight = (side: BusSide) => Math.max(0, ...placedSuperblocks.filter((p) => p.side === side).map((p) => p.height));
  const northHeight = wingHeight('N');
  const busTop = northHeight + corridors.N.height;
  const busBottom = busTop + totalBusHeight;
  const southTop = busBottom + corridors.S.height;
  const factoryHeight = southTop + wingHeight('S');
  const geometry: BusGeometry = { bands, busTop, busBottom };

  const emit = (): BusLayout => {
    const sink = new BusEntitySink(catalog, inputs.beltTier);
    emitBusLanes(sink, geometry, busLanes, busEvents);
    const fluidBus = emitFluidBus(sink, {
      geometry, fluidIds, fluidSlots, fluidDropEvents, rates, factoryWidth,
      busJogs: { N: corridors.N.busJog, S: corridors.S.busJog },
      safeFluidSpan: limits.safeFluidSpan,
      pumpCapacity: logisticPalette(catalog).pump.fluidCapacity
    });
    emitSideCorridor(sink, corridors.N, northHeight, factoryWidth);
    emitSideCorridor(sink, corridors.S, busBottom, factoryWidth);
    const retainingTargets = new Set<string>();
    for (const p of placedSuperblocks) {
      for (const b of p.superblock.members) {
        for (const n of b.spec.nodes) {
          const machine = catalog.getEntity(n.machineId);
          if (isLab(machine) || isRocketSilo(machine)) retainingTargets.add(n.recipeId);
        }
      }
    }
    const denseRisers = rates.finalItem.size + retainingTargets.size >= 2;
    const backbone = placeBusPoleBackbone(sink, geometry, factoryWidth, fluidBus.placedPumps, denseRisers);
    sink.seal();
    const replan = (next: BusLayoutVariant): BusLayout | undefined => {
      try {
        return planBusLayout(inputs, next, catalog).emit();
      } catch (error) {
        if (!(error instanceof CompactRoutingError)) throw error;
        return undefined;
      }
    };
    const laneSafeTwin: BusLayout['laneSafeTwin'] = (flowAt) => {
      const guided = variant.laneSafeMerges === undefined || variant.laneSafeUnits !== undefined;
      if (flowAt && guided && (variant.laneSafeRound ?? 0) < maxGuidedLaneSafeRounds) {
        const units = new Set(variant.laneSafeUnits);
        for (const unit of misbehavingUnits(flowAt)) units.add(mergeKey(unit.consumer));
        if (units.size > (variant.laneSafeUnits?.size ?? 0) && mergeUnits.changesAt('all', units)) {
          const twin = replan({ ...variant, laneSafeMerges: 'all', laneSafeUnits: units, laneSafeRound: (variant.laneSafeRound ?? 0) + 1 });
          if (twin) return twin;
        }
      }
      // After guided rounds every unit gets the `'all'` entries at once.
      const levels = flowAt && guided ? ['all' as const] : laneSafeLevels.slice(laneSafeLevels.indexOf(variant.laneSafeMerges) + 1);
      for (const level of levels) {
        // A level that gives every unit the same entry as this layout would emit the same layout.
        if (!variant.laneSafeUnits && !mergeUnits.changesAt(level)) continue;
        const twin = replan({ ...variant, laneSafeMerges: level, laneSafeUnits: undefined, laneSafeRound: undefined });
        if (twin) return twin;
      }
      return undefined;
    };
    /**
     * Units whose plain or lane-safe entry fails in the simulated stationary state: an input lane that ends here backs up
     * (its producer stalls), or the donor gives more than planned (consumers further down its lane starve). Each slot is
     * read on the bus-side row next to the merge strip, where it is a plain belt of its own.
     */
    const misbehavingUnits = (flowAt: NonNullable<Parameters<BusLayout['laneSafeTwin']>[0]>) => {
      const found: MergeUnit[] = [];
      for (const unit of mergeUnits.byConsumer.values()) {
        const corridor = corridors[unit.side];
        const y = unit.side === 'N'
          ? northHeight + corridor.portJog.height + corridor.mergeStripHeight
          : busBottom + corridor.busJog.height - 1;
        const { rates, donors } = mergeUnits.slotPlan(unit.consumer);
        const itemId = unit.consumer.port.resourceId;
        const bad = rates.some((rate, slot) => {
          const flow = flowAt(mergeSlotX(unit, slot), y, itemId);
          if (!flow) return false;
          const tolerance = 1e-3 + 5e-3 * rate;
          return slot < rates.length - donors ? flow.arrived - flow.used > tolerance : flow.used > rate + tolerance;
        });
        if (bad) found.push(unit);
      }
      return found;
    };
    return {
      variant, placedSuperblocks, busLanes, busEvents, bands, fluidIds, northHeight, southTop, busTop, factoryWidth, factoryHeight, sink, backbone,
      rawFluidPorts: fluidBus.rawFluidPorts, finalFluidPorts: fluidBus.finalFluidPorts, laneSafeTwin,
      again: planAgain(inputs, variant, catalog)
    };
  };
  return { variant, area: factoryWidth * factoryHeight, emit };
}

/** Wing side policies whose every variant is planned (legacy first so it wins ties). */
export const wingSidePolicies: readonly WingSidePolicy[] = ['balance-width'];

/** One extra wing policy × lane matching configuration of the clustering search. */
export interface BusLayoutConfig {
  policy: WingSidePolicy;
  matching: LaneMatching;
}

/** Same-wing affinity weights tried by the clustering search (width-equivalent tiles per producer lane). */
export const wingAffinities: readonly number[] = [0, 8];
/** Number of tall-wing thresholds tried (the tallest superblock heights below the maximum). */
export const maxTallThresholds = 5;
/** Extra configurations that get every bus layout variant after the probe ranking. */
export const fullyPlannedConfigs = 2;

/**
 * Clustering configurations beyond the legacy one, in a fixed order: the `'skyline'` policy,
 * locality lane matching on the legacy wings, then every tall-wing threshold (`Infinity` = none, then the
 * `maxTallThresholds` tallest distinct superblock heights below the maximum) × same-wing affinity × lane matching.
 */
export function busLayoutConfigs(superblocks: readonly Superblock[]): BusLayoutConfig[] {
  const heights = [...new Set(superblocks.map(({ northVariant, southVariant }) =>
    Math.max(northVariant.spatial.height, southVariant.spatial.height)))].sort((a, b) => b - a);
  const thresholds = [Infinity, ...heights.slice(1, 1 + maxTallThresholds)];
  const configs: BusLayoutConfig[] = [
    { policy: 'skyline', matching: 'best-fit' },
    { policy: 'balance-width', matching: 'locality' }
  ];
  for (const tallHeight of thresholds) {
    for (const affinity of wingAffinities) {
      // `Infinity` × no affinity is exactly `'balance-width'`.
      if (tallHeight === Infinity && affinity === 0) continue;
      for (const matching of ['best-fit', 'locality'] as const) {
        configs.push({ policy: { kind: 'clustered', tallHeight, affinity }, matching });
      }
    }
  }
  return configs;
}

/**
 * Plans the main-bus layout candidates and yields the emitted layouts in strict preference order: ascending
 * footprint area, then fewest bus/corridor entities, then candidate order (so the legacy candidate wins every
 * tie). Candidates:
 * 1. the legacy `'balance-width'` wings with best-fit lanes × every bus layout variant;
 * 2. every `busLayoutConfigs` configuration × the probe variants;
 * 3. the remaining variants of the `fullyPlannedConfigs` configurations with the smallest probe area.
 * Candidates of 2–3 are skipped when they emit more bus/corridor entities than the best legacy layout.
 * Each area group is emitted lazily, only when every smaller candidate has been consumed, so the usual
 * "first candidate succeeds" path emits exactly the minimal-area group.
 * At most `maxRanked` ranked layouts are yielded; the legacy candidate (`balance-width` × first variant) then
 * always follows as the final reserve unless it was already yielded. Candidates that cannot be planned or emitted
 * (`CompactRoutingError`) are skipped and their errors are reported through `onError`; any other error (an emitter
 * collision such as `MainBus overlap`, a broken invariant) is a programming bug and propagates instead of being
 * masked by the fallback.
 * Deterministic: candidate order and comparison are fixed.
 */
export function* rankMainBusLayouts(
  superblocks: readonly Superblock[],
  plan: FactoryPlanIR,
  base: Omit<BusLayoutInputs, 'placedSuperblocks' | 'portIndex'>,
  catalog: IGameDataCatalog,
  { variants = busLayoutVariants, maxRanked = Infinity, onError = () => {}, configs = busLayoutConfigs(superblocks), stats }: {
    variants?: readonly BusLayoutVariant[];
    maxRanked?: number;
    onError?: (error: unknown) => void;
    configs?: readonly BusLayoutConfig[];
    /** Diagnostics only: counts planned and emitted candidates. */
    stats?: { planned: number; emitted: number };
  } = {}
): Generator<BusLayout, void, undefined> {
  /** Skips an infeasible candidate; rethrows anything that is not a routing failure. */
  const routingFailure = (error: unknown): void => {
    if (!(error instanceof CompactRoutingError)) throw error;
    onError(error);
  };
  const candidates: PlannedBusLayout[] = [];
  const inputsOf = new Map<PlannedBusLayout, BusLayoutInputs>();
  let legacy: PlannedBusLayout | undefined;
  /** Plans `indexes` of `variants` for one wing policy × lane matching; layout errors skip the whole config. */
  const planConfig = (policy: WingSidePolicy, matching: LaneMatching, indexes: readonly number[], known?: BusLayoutInputs) => {
    let inputs = known;
    if (!inputs) {
      try {
        const placedSuperblocks = layoutSuperblocks(superblocks, plan, policy);
        inputs = { ...base, placedSuperblocks, portIndex: indexSuperblockPorts(placedSuperblocks) };
      } catch (error) {
        routingFailure(error);
        return { planned: new Map<number, PlannedBusLayout>(), inputs };
      }
    }
    const planned = new Map<number, PlannedBusLayout>();
    for (const index of indexes) {
      try {
        const candidate: PlannedBusLayout = { ...planBusLayout(inputs, { ...variants[index]!, matching }, catalog), policy };
        if (stats) stats.planned++;
        planned.set(index, candidate);
        inputsOf.set(candidate, inputs);
      } catch (error) {
        routingFailure(error);
      }
    }
    return { planned, inputs };
  };

  const allIndexes = variants.map((_, index) => index);
  const legacyConfig = new Set<PlannedBusLayout>();
  for (const policy of wingSidePolicies) {
    const { planned } = planConfig(policy, 'best-fit', allIndexes);
    if (policy === wingSidePolicies[0]) legacy = planned.get(0);
    for (const candidate of planned.values()) legacyConfig.add(candidate);
    candidates.push(...planned.values());
  }

  const probes = probeVariantIndexes.filter((index) => index < variants.length);
  const probed = configs.map((config, order) => {
    const { planned, inputs } = planConfig(config.policy, config.matching, probes);
    candidates.push(...planned.values());
    return { config, order, inputs, best: Math.min(Infinity, ...[...planned.values()].map(({ area }) => area)) };
  });
  const rest = allIndexes.filter((index) => !probes.includes(index));
  for (const { config, inputs } of probed
    .filter(({ best }) => Number.isFinite(best))
    .sort((a, b) => a.best - b.best || a.order - b.order)
    .slice(0, fullyPlannedConfigs)) {
    candidates.push(...planConfig(config.policy, config.matching, rest, inputs).planned.values());
  }

  // Stable sort: equal areas keep the legacy-first candidate order.
  candidates.sort((a, b) => a.area - b.area);
  // The per-item merge repair cost only approximates the footprint: the best candidates are re-planned with the
  // forced repair modes too (same configuration, so a re-planned legacy candidate stays in the legacy configuration).
  for (const source of candidates.slice(0, refinedCandidates)) {
    for (const repair of ['east', 'none'] as const) {
      try {
        const candidate: PlannedBusLayout = { ...planBusLayout(inputsOf.get(source)!, { ...source.variant, repair }, catalog), policy: source.policy };
        if (stats) stats.planned++;
        candidates.push(candidate);
        if (legacyConfig.has(source)) legacyConfig.add(candidate);
      } catch (error) {
        routingFailure(error);
      }
    }
  }
  candidates.sort((a, b) => a.area - b.area);
  const emitted = new Map<PlannedBusLayout, BusLayout | undefined>();
  const emitOnce = (candidate: PlannedBusLayout): BusLayout | undefined => {
    if (!emitted.has(candidate)) {
      let layout: BusLayout | undefined;
      try {
        if (stats) stats.emitted++;
        layout = candidate.emit();
      } catch (error) {
        routingFailure(error);
      }
      emitted.set(candidate, layout);
    }
    return emitted.get(candidate);
  };
  // Entity guard: a clustering configuration candidate is only taken when it emits no more bus/corridor entities
  // than the best legacy configuration layout, so a smaller footprint never costs extra UPS.
  const legacyMinArea = Math.min(...[...legacyConfig].map(({ area }) => area));
  const legacyEntities = Math.min(...[...legacyConfig]
    .filter(({ area }) => area === legacyMinArea)
    .map((candidate) => emitOnce(candidate)?.sink.entities.length ?? Infinity));
  let yielded = 0;
  let legacyYielded = false;
  ranking: for (let start = 0; start < candidates.length;) {
    let end = start;
    while (end < candidates.length && candidates[end]!.area === candidates[start]!.area) end++;
    const group = candidates.slice(start, end)
      .map((candidate) => ({ candidate, layout: emitOnce(candidate) }))
      .filter((entry): entry is { candidate: PlannedBusLayout; layout: BusLayout } => !!entry.layout);
    // Stable sort: equal entity counts keep the candidate order.
    group.sort((a, b) => a.layout.sink.entities.length - b.layout.sink.entities.length);
    // A layout handed over is not needed here again, and one of a megabase takes a hundred megabytes.
    for (const { candidate } of group) emitted.delete(candidate);
    for (let entry = group.shift(); entry; entry = group.shift()) {
      const { candidate, layout } = entry;
      if (!legacyConfig.has(candidate) && layout.sink.entities.length > legacyEntities) continue;
      if (yielded >= maxRanked) {
        for (const left of [entry, ...group]) if (left.candidate === legacy) emitted.set(left.candidate, left.layout);
        break ranking;
      }
      yielded++;
      legacyYielded ||= candidate === legacy;
      yield layout;
    }
    start = end;
  }
  if (legacy && !legacyYielded) {
    const layout = emitOnce(legacy);
    if (layout) yield layout;
  }
}

/**
 * The preferred layout of `rankMainBusLayouts` (smallest footprint, then fewest bus/corridor entities).
 * If no candidate routes, the first error is thrown.
 */
export function chooseMainBusLayout(
  superblocks: readonly Superblock[],
  plan: FactoryPlanIR,
  base: Omit<BusLayoutInputs, 'placedSuperblocks' | 'portIndex'>,
  catalog: IGameDataCatalog,
  variants: readonly BusLayoutVariant[] = busLayoutVariants
): BusLayout {
  let firstError: unknown;
  const onError = (error: unknown) => { firstError ??= error; };
  for (const layout of rankMainBusLayouts(superblocks, plan, base, catalog, { variants, onError })) {
    return layout;
  }
  throw firstError;
}
