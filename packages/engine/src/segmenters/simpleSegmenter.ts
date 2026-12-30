import type {
  BuildContext, FactoryPlanIR, IGameDataCatalog, ISegmentationPolicy, PortSpec, ProductionEdge, ProductionGraphIR,
  ProductionIntent, ProductionNode
} from '@fbs/ir';
import { defaultBlockFusionRules } from '../stamps/blockFusion.js';
import type { BlockFusionRule } from '../stamps/blockFusion.js';

export function scaleNode(node: ProductionNode, fraction: number): ProductionNode {
  const scaleFlows = (flows: ProductionNode['inputs']) =>
    flows.map((flow) => ({ ...flow, ratePerSec: flow.ratePerSec * fraction }));
  const exactMachineCount = node.exactMachineCount * fraction;
  return {
    ...node, exactMachineCount, ceilMachineCount: Math.max(1, Math.ceil(exactMachineCount - 1e-9)),
    inputs: scaleFlows(node.inputs), outputs: scaleFlows(node.outputs)
  };
}

export interface FusionState {
  /** Graph nodes; a merged producer is replaced by the remainder for external consumers or removed. */
  nodes: ProductionNode[];
  edges: ProductionEdge[];
  /** The producer share moved into the consumer block, by consumer ID. */
  locals: Map<string, ProductionNode>;
}

/**
 * Moves a share of a single-product producer into the blocks of the consumers that have a merge rule.
 * The rest of the output stays a separate block for external consumers.
 */
export function fuseProducer(state: FusionState, producer: ProductionNode, rules: readonly BlockFusionRule[], ctx: BuildContext) {
  const [output, ...extraOutputs] = producer.outputs;
  if (!producer.machineId || !output || extraOutputs.length || state.locals.has(producer.id)) return;
  const nodes = new Map(state.nodes.map((node) => [node.id, node]));
  const transfers = state.edges.flatMap((edge) => {
    if (edge.fromNodeId !== producer.id || edge.itemId !== output.itemId) return [];
    const consumer = nodes.get(edge.toNodeId);
    // A block holds one local producer, and the consumer must take exactly this flow entirely.
    if (!consumer?.machineId || consumer === producer || state.locals.has(consumer.id) || !consumer.inputs.some(({ itemId, ratePerSec }) =>
      itemId === edge.itemId && Math.abs(ratePerSec - edge.ratePerSec) <= 1e-9)) return [];
    if (!rules.some((rule) => rule.canFuse(producer, consumer, ctx))) return [];
    return [{ edge, share: edge.ratePerSec / output.ratePerSec }];
  });
  if (!transfers.length) return;
  for (const { edge, share } of transfers) state.locals.set(edge.toNodeId, scaleNode(producer, share));
  const internals = new Set(transfers.map(({ edge }) => edge));
  const residualRate = state.edges.filter((edge) =>
    edge.fromNodeId === producer.id && edge.itemId === output.itemId && !internals.has(edge))
    .reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
  const residualShare = residualRate / output.ratePerSec;
  const remote = residualShare > 0 ? scaleNode(producer, residualShare) : undefined;
  state.edges = state.edges.flatMap((edge) => {
    if (internals.has(edge)) return [];
    if (edge.toNodeId !== producer.id) return [edge];
    return [
      ...(remote ? [{ ...edge, ratePerSec: edge.ratePerSec * residualShare }] : []),
      ...transfers.map(({ edge: { toNodeId }, share }) => ({ ...edge, toNodeId, ratePerSec: edge.ratePerSec * share }))
    ];
  });
  state.nodes = state.nodes.flatMap((node) => node !== producer ? [node] : remote ? [remote] : []);
}

export function buildBlockSpec(
  node: ProductionNode,
  local: ProductionNode | undefined,
  intent: ProductionIntent,
  catalog: IGameDataCatalog
): FactoryPlanIR['blocks'][number] {
  const throughput = catalog.getBeltThroughput(intent.options.beltTier);
  const laneCount = ({ isFluid, ratePerSec }: { isFluid: boolean; ratePerSec: number }) =>
    isFluid ? 1 : Math.ceil(ratePerSec / throughput);
  const ports = (flows: typeof node.inputs, side: PortSpec['side'], kind: string): PortSpec[] =>
    flows.map((flow, index) => ({
      ...flow, id: `${node.id}-${kind}-${index + 1}`, side, laneCount: laneCount(flow)
    }));

  const localItem = local?.outputs[0]?.itemId;
  const inputs = local
    ? [...node.inputs.filter((flow) => flow.itemId !== localItem), ...local.inputs]
    : node.inputs;
  // A lab and a rocket silo keep the product inside: the block has no physical outputs.
  const terminal = !local && node.machineId && catalog.getEntity(node.machineId).retainsProducts === true;
  return {
    id: node.id,
    label: node.recipeId,
    tags: [catalog.getRecipe(node.recipeId).category],
    nodes: local ? [local, node] : [node],
    inputs: ports(inputs, 'top', 'in'),
    outputs: terminal ? [] : ports(node.outputs, 'bottom', 'out')
  };
}

export function buildFactoryPlan(state: FusionState, intent: ProductionIntent, catalog: IGameDataCatalog): FactoryPlanIR {
  const throughput = catalog.getBeltThroughput(intent.options.beltTier);
  const laneCount = ({ isFluid, ratePerSec }: { isFluid: boolean; ratePerSec: number }) =>
    isFluid ? 1 : Math.ceil(ratePerSec / throughput);
  const blocks = state.nodes.map((node) => buildBlockSpec(node, state.locals.get(node.id), intent, catalog));
  return {
    blocks,
    links: state.edges.map(({ fromNodeId, toNodeId, ...flow }) => ({
      ...flow, fromBlockId: fromNodeId, toBlockId: toNodeId, laneCount: laneCount(flow)
    }))
  };
}

export class SimpleSegmenter implements ISegmentationPolicy {
  readonly id = 'simple-segmenter';

  constructor(
    private readonly fusionRules: readonly BlockFusionRule[] = defaultBlockFusionRules.filter((rule) => rule.legacy !== false)
  ) {}

  segment(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog): FactoryPlanIR {
    const state: FusionState = { nodes: [...graph.nodes], edges: graph.edges, locals: new Map() };
    for (const producer of graph.nodes) fuseProducer(state, producer, this.fusionRules, { intent, catalog });
    return buildFactoryPlan(state, intent, catalog);
  }
}
