import type {
  BlockSpec, BuildContext, FactoryPlanIR, IGameDataCatalog, ISegmentationPolicy,
  OptimizationProfile, ProductionEdge, ProductionGraphIR, ProductionIntent, ProductionNode,
  SpatialBlueprintIR, ValidationIssue
} from '@fbs/ir';
import type { BlueprintMetrics } from '../blueprintMetrics.js';
import { computeBlueprintMetrics } from '../blueprintMetrics.js';
import { evaluateBlueprintQuality } from '../blueprintQualityEvaluator.js';
import { nodeAtBeaconDensity } from '../beacons/beaconDensity.js';
import type { SandwichDensity } from '../beacons/beaconDensity.js';
import { defaultBlockFusionRules } from '../stamps/blockFusion.js';
import type { BlockFusionRule } from '../stamps/blockFusion.js';
import { buildBlockSpec, buildFactoryPlan, fuseProducer, scaleNode } from './simpleSegmenter.js';
import type { FusionState } from './simpleSegmenter.js';

const epsilon = 1e-9;

export interface StampSelector {
  select(block: BlockSpec, ctx: BuildContext): {
    strategy: { id: string };
    score: number;
    spatial: SpatialBlueprintIR;
    issues: ValidationIssue[];
    metrics: BlueprintMetrics;
  };
}

export interface FusionDecision {
  producerId: string;
  consumerId: string;
  itemId: string;
  share: number;
  ratePerSec: number;
  eliminatedLanes: number;
  addedExternalPorts: number;
  netLanesSaved: number;
  accepted: boolean;
  reason: string;
  fused: {
    stampId: string;
    beaconCount: number;
    area: number;
    entityCount: number;
    machineCount: number;
    buildCostIndex: number;
    upsCost: number;
  };
  separateBest: {
    producerDensity: number;
    consumerDensity: number;
    area: number;
    entityCount: number;
    machineCount: number;
    buildCostIndex: number;
    upsCost: number;
    routingArea: number;
    routingEntities: number;
    routingBuildCost: number;
    routingUps: number;
  };
}

interface BuildSummary {
  stampId: string;
  beaconCount: number;
  area: number;
  entityCount: number;
  machineCount: number;
  machineDensity: number;
  buildCostIndex: number;
  upsCost: number;
  inputPorts: number;
  outputPorts: number;
  inPortsByItem: ReadonlyMap<string, number>;
}

interface EvaluatedCandidate {
  producer: ProductionNode;
  consumer: ProductionNode;
  edge: ProductionEdge;
  share: number;
  pFused: ProductionNode;
  cFused: ProductionNode;
  netSaving: number;
  decision: FusionDecision;
}

function specSignature(spec: BlockSpec, profile: OptimizationProfile, beltTier: string): string {
  return JSON.stringify([
    profile,
    beltTier,
    spec.nodes.map((n) => [
      n.recipeId, n.machineId, Math.round(n.exactMachineCount * 1e6), n.ceilMachineCount, n.beaconCount ?? 0,
      n.items ?? null,
      n.inputs.map((f) => [f.itemId, Math.round(f.ratePerSec * 1e6), f.isFluid]),
      n.outputs.map((f) => [f.itemId, Math.round(f.ratePerSec * 1e6), f.isFluid])
    ]),
    spec.inputs.map((p) => [p.itemId, Math.round(p.ratePerSec * 1e6), p.isFluid, p.laneCount]),
    spec.outputs.map((p) => [p.itemId, Math.round(p.ratePerSec * 1e6), p.isFluid, p.laneCount])
  ]);
}

function compareBuildByProfile(a: BuildSummary, b: BuildSummary, profile: OptimizationProfile): number {
  if (profile === 'compact') {
    return a.area - b.area || b.machineDensity - a.machineDensity || a.entityCount - b.entityCount;
  }
  if (profile === 'cheap') {
    return a.machineCount - b.machineCount || a.buildCostIndex - b.buildCostIndex || a.entityCount - b.entityCount || a.area - b.area;
  }
  return a.upsCost - b.upsCost || a.entityCount - b.entityCount || a.area - b.area;
}

function separateDensitiesFor(intent: ProductionIntent): ReadonlyArray<0 | 1 | SandwichDensity> {
  if (intent.options.modulePreset !== 'beaconed-t3') return [0];
  const requested = intent.options.beaconDensity ?? 1;
  if (requested === 'auto' || requested === 8) return [1, 4, 8];
  if (requested === 4) return [1, 4];
  return [1];
}

function estimateRoutingSavings(
  intent: ProductionIntent,
  netLanesSaved: number,
  share: number,
  multiTarget: boolean,
  producerOverProvisioned: boolean
) {
  const mode = intent.layoutMode;
  if (mode !== 'compact-factory' && mode !== 'main-bus') {
    return { routingArea: 0, routingEntities: 0, routingBuildCost: 0, routingUps: 0 };
  }
  if (mode === 'compact-factory') {
    if (netLanesSaved <= 0) {
      const routingEntities = 35 * netLanesSaved;
      const routingArea = 110 * netLanesSaved;
      return {
        routingArea,
        routingEntities,
        routingBuildCost: 1.5 * routingEntities,
        routingUps: 0.25 * routingEntities
      };
    }
    const routingEntities = 35 * netLanesSaved + 10;
    const routingArea = 110 * netLanesSaved + 40;
    return {
      routingArea,
      routingEntities,
      routingBuildCost: 1.5 * routingEntities,
      routingUps: 0.25 * routingEntities
    };
  }
  if (netLanesSaved <= 0) {
    const routingEntities = 110 * netLanesSaved;
    const routingArea = 140 * netLanesSaved;
    return {
      routingArea,
      routingEntities,
      routingBuildCost: 1.4 * routingEntities,
      routingUps: 0.25 * routingEntities
    };
  }
  const fullRemoval = share > 1 - epsilon ? 1 : 0;
  const combinatorsSaved = multiTarget && producerOverProvisioned ? 2 : 0;
  const routingEntities = 110 * netLanesSaved + combinatorsSaved;
  const routingArea = 140 * netLanesSaved + 60 * fullRemoval;
  return {
    routingArea,
    routingEntities,
    routingBuildCost: 1.4 * routingEntities + 10 * combinatorsSaved,
    routingUps: 0.25 * routingEntities
  };
}

/**
 * Layout-cost-aware segmentation policy: applies legacy fusion rules first, then discovers generalized
 * producer→consumer fusion pairs and evaluates each candidate by comparing the 1-beacon (or unmoduled)
 * fused layout against the best valid separate layouts across all permitted beacon densities (1, 4, 8)
 * plus estimated inter-block routing cost for the active optimization profile.
 */
export class LayoutAwareSegmenter implements ISegmentationPolicy {
  readonly id = 'layout-aware-segmenter';

  /** Diagnostic decisions recorded on the last `segment()` call, in deterministic evaluation order. */
  lastDecisions: FusionDecision[] = [];

  private readonly legacyRules: readonly BlockFusionRule[];
  private readonly generalizedRules: readonly BlockFusionRule[];

  constructor(
    private readonly selector?: StampSelector,
    fusionRules: readonly BlockFusionRule[] = defaultBlockFusionRules
  ) {
    this.legacyRules = fusionRules.filter((rule) => rule.legacy !== false);
    this.generalizedRules = fusionRules.filter((rule) => rule.legacy === false);
  }

  segment(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog): FactoryPlanIR {
    this.lastDecisions = [];
    const ctx: BuildContext = { intent, catalog };
    const state: FusionState = { nodes: [...graph.nodes], edges: graph.edges, locals: new Map() };

    for (const producer of graph.nodes) {
      fuseProducer(state, producer, this.legacyRules, ctx);
    }

    if (!this.selector || this.generalizedRules.length === 0) {
      return buildFactoryPlan(state, intent, catalog);
    }

    const profile: OptimizationProfile = intent.options.optimizationProfile ?? 'compact';
    const isBeaconedT3 = intent.options.modulePreset === 'beaconed-t3';
    const fusedDensity: 0 | 1 = isBeaconedT3 ? 1 : 0;
    const sepDensities = separateDensitiesFor(intent);
    const beltCap = catalog.getBeltThroughput(intent.options.beltTier);

    const terminalTargets = new Set<string>();
    for (const edge of graph.edges) {
      if (edge.toNodeId === 'FINAL_OUTPUT') terminalTargets.add(`${edge.fromNodeId}:${edge.itemId}`);
    }
    for (const node of graph.nodes) {
      if (node.machineId && catalog.getEntity(node.machineId).retainsProducts) terminalTargets.add(node.id);
    }
    const multiTarget = terminalTargets.size >= 2;

    const buildCache = new Map<string, BuildSummary | undefined>();
    const buildSummary = (spec: BlockSpec): BuildSummary | undefined => {
      const key = specSignature(spec, profile, intent.options.beltTier);
      if (buildCache.has(key)) return buildCache.get(key);
      let summary: BuildSummary | undefined;
      try {
        const res = this.selector!.select(spec, ctx);
        if (!res.issues.some((issue) => issue.severity === 'error')) {
          const quality = evaluateBlueprintQuality(res.spatial, catalog, { profile });
          const metrics = computeBlueprintMetrics(res.spatial, catalog);
          const inPortsByItem = new Map<string, number>();
          for (const port of res.spatial.inputs) {
            inPortsByItem.set(port.itemId, (inPortsByItem.get(port.itemId) ?? 0) + 1);
          }
          summary = {
            stampId: res.strategy.id,
            beaconCount: spec.nodes[0]?.beaconCount ?? 0,
            area: metrics.area,
            entityCount: metrics.entityCount,
            machineCount: metrics.machineCount,
            machineDensity: metrics.machineDensity,
            buildCostIndex: quality.buildCostIndex,
            upsCost: quality.upsCost,
            inputPorts: res.spatial.inputs.length,
            outputPorts: res.spatial.outputs.length,
            inPortsByItem
          };
        }
      } catch {
        summary = undefined;
      }
      buildCache.set(key, summary);
      return summary;
    };

    const bestSeparate = (node: ProductionNode): BuildSummary | undefined => {
      let best: BuildSummary | undefined;
      for (const density of sepDensities) {
        const scaled = density === 0 ? node : nodeAtBeaconDensity(node, density, intent, catalog);
        if (!scaled) continue;
        const spec = buildBlockSpec(scaled, undefined, intent, catalog);
        const built = buildSummary(spec);
        if (!built) continue;
        if (!best || compareBuildByProfile(built, best, profile) < 0) {
          best = built;
        }
      }
      return best;
    };

    const nodeMap = new Map(state.nodes.map((node) => [node.id, node]));
    const evaluated: EvaluatedCandidate[] = [];
    const seenPairs = new Set<string>();

    for (const producer of state.nodes) {
      const [output, ...extraOutputs] = producer.outputs;
      if (!producer.machineId || !output || extraOutputs.length || state.locals.has(producer.id)) continue;

      for (const edge of state.edges) {
        if (edge.fromNodeId !== producer.id || edge.itemId !== output.itemId) continue;
        const consumer = nodeMap.get(edge.toNodeId);
        if (!consumer?.machineId || consumer === producer || state.locals.has(consumer.id)) continue;
        if (catalog.getEntity(consumer.machineId).retainsProducts) continue;
        if (!consumer.inputs.some((f) => f.itemId === edge.itemId && Math.abs(f.ratePerSec - edge.ratePerSec) <= epsilon)) {
          continue;
        }
        const pairKey = `${producer.id}->${consumer.id}`;
        if (seenPairs.has(pairKey)) continue;

        const share = edge.ratePerSec / output.ratePerSec;
        const pShare = scaleNode(producer, share);
        const pFused = isBeaconedT3 ? nodeAtBeaconDensity(pShare, 1, intent, catalog) : pShare;
        const cFused = isBeaconedT3 ? nodeAtBeaconDensity(consumer, 1, intent, catalog) : consumer;
        if (!pFused || !cFused) continue;

        const matchingRule = this.generalizedRules.find((rule) =>
          share >= (rule.minShare ?? 1) - epsilon && rule.canFuse(pFused, cFused, ctx)
        );
        if (!matchingRule) continue;
        seenPairs.add(pairKey);

        const fusedSpec = buildBlockSpec(cFused, pFused, intent, catalog);
        const fusedBuilt = buildSummary(fusedSpec);
        const sepP = bestSeparate(pShare);
        const sepC = bestSeparate(consumer);
        if (!fusedBuilt || !sepP || !sepC) continue;

        const eliminatedLanes = edge.isFluid ? 1 : Math.ceil(edge.ratePerSec / beltCap);
        const sepExtIn = sepP.inputPorts + Math.max(0, sepC.inputPorts - (sepC.inPortsByItem.get(edge.itemId) ?? 0));
        const addedExternalPorts = (fusedBuilt.inputPorts - sepExtIn) + (fusedBuilt.outputPorts - sepC.outputPorts);
        const netLanesSaved = eliminatedLanes - Math.max(0, addedExternalPorts);
        const routing = estimateRoutingSavings(
          intent,
          netLanesSaved,
          share,
          multiTarget,
          pShare.ceilMachineCount > pShare.exactMachineCount + 1e-6
        );

        const sepArea = sepP.area + sepC.area + routing.routingArea;
        const sepEntities = sepP.entityCount + sepC.entityCount + routing.routingEntities;
        const sepMachines = sepP.machineCount + sepC.machineCount;
        const sepBuildCost = sepP.buildCostIndex + sepC.buildCostIndex + routing.routingBuildCost;
        const sepUps = sepP.upsCost + sepC.upsCost + routing.routingUps;

        let wins = false;
        let netSaving = 0;
        let reason = '';

        if (profile === 'compact') {
          const areaDelta = sepArea - fusedBuilt.area;
          const entityDelta = sepEntities - fusedBuilt.entityCount;
          wins = areaDelta > 0 || (areaDelta === 0 && entityDelta > 0);
          netSaving = areaDelta + entityDelta * 0.01;
          reason = wins
            ? `accepted(compact): area ${sepArea} (${sepP.beaconCount}b+${sepC.beaconCount}b+route) -> ${fusedBuilt.area} (${fusedDensity}b)`
            : `rejected(compact): separate ${sepP.beaconCount}b+${sepC.beaconCount}b area ${sepArea} <= fused ${fusedBuilt.area}`;
        } else if (profile === 'cheap') {
          const costDelta = sepBuildCost - fusedBuilt.buildCostIndex;
          const modularExtraMachines = routing.routingEntities === 0 && fusedBuilt.machineCount > sepMachines;
          wins = !modularExtraMachines && costDelta > epsilon;
          netSaving = costDelta;
          reason = wins
            ? `accepted(cheap): buildCost ${sepBuildCost.toFixed(1)} -> ${fusedBuilt.buildCostIndex.toFixed(1)}`
            : modularExtraMachines
              ? `rejected(cheap): modular extra machines (${fusedBuilt.machineCount} > ${sepMachines})`
              : `rejected(cheap): separate ${sepP.beaconCount}b+${sepC.beaconCount}b buildCost ${sepBuildCost.toFixed(1)} <= fused ${fusedBuilt.buildCostIndex.toFixed(1)}`;
        } else {
          const upsDelta = sepUps - fusedBuilt.upsCost;
          wins = upsDelta > epsilon;
          netSaving = upsDelta;
          reason = wins
            ? `accepted(ups): upsCost ${sepUps.toFixed(1)} -> ${fusedBuilt.upsCost.toFixed(1)}`
            : `rejected(ups): separate ${sepP.beaconCount}b+${sepC.beaconCount}b upsCost ${sepUps.toFixed(1)} <= fused ${fusedBuilt.upsCost.toFixed(1)}`;
        }

        const decision: FusionDecision = {
          producerId: producer.id,
          consumerId: consumer.id,
          itemId: edge.itemId,
          share,
          ratePerSec: edge.ratePerSec,
          eliminatedLanes,
          addedExternalPorts,
          netLanesSaved,
          accepted: wins,
          reason: `${reason} [net=${netLanesSaved}L, added=${addedExternalPorts}]`,
          fused: {
            stampId: fusedBuilt.stampId,
            beaconCount: fusedDensity,
            area: fusedBuilt.area,
            entityCount: fusedBuilt.entityCount,
            machineCount: fusedBuilt.machineCount,
            buildCostIndex: fusedBuilt.buildCostIndex,
            upsCost: fusedBuilt.upsCost
          },
          separateBest: {
            producerDensity: sepP.beaconCount,
            consumerDensity: sepC.beaconCount,
            area: sepArea,
            entityCount: sepEntities,
            machineCount: sepMachines,
            buildCostIndex: sepBuildCost,
            upsCost: sepUps,
            ...routing
          }
        };

        evaluated.push({ producer, consumer, edge, share, pFused, cFused, netSaving, decision });
      }
    }

    evaluated.sort((a, b) =>
      Number(b.decision.accepted) - Number(a.decision.accepted)
      || b.netSaving - a.netSaving
      || (a.producer.id < b.producer.id ? -1 : a.producer.id > b.producer.id ? 1 : 0)
      || (a.consumer.id < b.consumer.id ? -1 : a.consumer.id > b.consumer.id ? 1 : 0)
    );

    const committedNodes = new Set<string>();
    for (const cand of evaluated) {
      if (!cand.decision.accepted) {
        this.lastDecisions.push(cand.decision);
        continue;
      }
      if (committedNodes.has(cand.producer.id) || committedNodes.has(cand.consumer.id)
        || state.locals.has(cand.producer.id) || state.locals.has(cand.consumer.id)) {
        this.lastDecisions.push({
          ...cand.decision,
          accepted: false,
          reason: `rejected(conflict): node already fused with higher-saving partner`
        });
        continue;
      }
      committedNodes.add(cand.producer.id);
      committedNodes.add(cand.consumer.id);
      this.lastDecisions.push(cand.decision);

      // Commit this single fusion into `state` (preserving residual remote output when share < 1).
      const { producer, consumer, edge, share, pFused, cFused } = cand;
      state.locals.set(consumer.id, pFused);
      const residualShare = Math.max(0, 1 - share);
      const remote = residualShare > 1e-9 ? scaleNode(producer, residualShare) : undefined;
      state.edges = state.edges.flatMap((e) => {
        if (e === edge) return [];
        if (e.toNodeId !== producer.id) return [e];
        return [
          ...(remote ? [{ ...e, ratePerSec: e.ratePerSec * residualShare }] : []),
          { ...e, toNodeId: consumer.id, ratePerSec: e.ratePerSec * share }
        ];
      });
      state.nodes = state.nodes.flatMap((n) => {
        if (n.id === producer.id) return remote ? [remote] : [];
        if (n.id === consumer.id) return [cFused];
        return [n];
      });
    }

    return buildFactoryPlan(state, intent, catalog);
  }
}
