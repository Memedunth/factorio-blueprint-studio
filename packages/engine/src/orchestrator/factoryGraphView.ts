import type { FactoryPlanIR } from '@fbs/ir';
import type { BlueprintMetrics } from '../blueprintMetrics.js';

interface ResourceFlow {
  itemId: string;
  resourceType: 'item' | 'fluid';
  ratePerSec: number;
}

export interface BlockEdge extends ResourceFlow {
  id: string;
  source: string;
  target: string;
}

export interface FactoryBlockView {
  blockId: string;
  layoutId: string;
  width: number;
  height: number;
  metrics: BlueprintMetrics;
  valid: boolean;
}

type BoundaryNode = { kind: 'input' | 'output'; id: string; surplus?: true } & ResourceFlow;

export type FactoryGraphNode =
  | BoundaryNode
  | ({ kind: 'block'; id: string; label: string } & FactoryBlockView);

export interface FactoryGraphView {
  nodes: FactoryGraphNode[];
  edges: BlockEdge[];
}

export function buildFactoryGraphView(plan: FactoryPlanIR, built: readonly FactoryBlockView[]): FactoryGraphView {
  const views = new Map(built.map((block) => [block.blockId, block]));
  const blocks = new Map(plan.blocks.map(({ id, label }) => {
    const view = views.get(id);
    if (!view) throw new Error(`Missing factory graph layout for ${id}`);
    return [id, { ...view, id: `block:${id}`, kind: 'block' as const, label }];
  }));
  const inputs = new Map<string, BoundaryNode>();
  const outputs = new Map<string, BoundaryNode>();
  const edges = new Map<string, BlockEdge>();

  function boundary(kind: 'input' | 'output', flow: ResourceFlow, surplus?: true): string {
    const id = `${surplus ? 'surplus' : kind}:${flow.resourceType}:${flow.itemId}`;
    const nodes = kind === 'input' ? inputs : outputs;
    nodes.set(id, { ...flow, kind, id, ...(surplus && { surplus }), ratePerSec: (nodes.get(id)?.ratePerSec ?? 0) + flow.ratePerSec });
    return id;
  }

  for (const { fromBlockId, toBlockId, itemId, isFluid, ratePerSec } of plan.links) {
    if (ratePerSec <= 0 || fromBlockId === toBlockId) continue;
    const flow: ResourceFlow = { itemId, ratePerSec, resourceType: isFluid ? 'fluid' : 'item' };
    const source = fromBlockId === 'RAW_INPUT' ? boundary('input', flow) : blocks.get(fromBlockId)?.id;
    const target = toBlockId === 'SURPLUS_OUTPUT' ? boundary('output', flow, true)
      : toBlockId === 'FINAL_OUTPUT' ? boundary('output', flow) : blocks.get(toBlockId)?.id;
    if (!source || !target) throw new Error(`Unknown factory graph endpoint: ${fromBlockId} → ${toBlockId}`);
    const id = `${source}->${target}:${itemId}`;
    edges.set(id, { ...flow, id, source, target, ratePerSec: (edges.get(id)?.ratePerSec ?? 0) + ratePerSec });
  }

  return { nodes: [...inputs.values(), ...blocks.values(), ...outputs.values()], edges: [...edges.values()] };
}
