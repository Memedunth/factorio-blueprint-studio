import type { FactoryGraphView } from '@fbs/engine';
import type { BlockPort, CardinalDir, SpatialBlueprintIR } from '@fbs/ir';

export interface PortRef {
  layoutId: string;
  resourceId: string;
  direction: 'in' | 'out';
  side: CardinalDir;
  tx: number;
  ty: number;
}

export interface StepFlow {
  itemId: string;
  isFluid: boolean;
  ratePerSec: number;
  /** Step number (from 1) the flow comes from or goes to; absent for raw materials and targets. */
  step?: number;
  /** Raw material from outside, a factory target or a surplus. */
  boundary?: 'raw' | 'target' | 'surplus';
}

export type BuildStep =
  | { kind: 'supply'; number: number; flow: StepFlow; ports: PortRef[] }
  | { kind: 'block'; number: number; blockId: string; layoutId: string; label: string; machines: number;
    inputs: StepFlow[]; outputs: StepFlow[]; ports: PortRef[] }
  | { kind: 'collect'; number: number; flow: StepFlow; surplus: boolean; ports: PortRef[] };

const portRef = (layoutId: string) => ({ resourceId, direction, side, tx, ty }: BlockPort): PortRef =>
  ({ layoutId, resourceId, direction, side, tx, ty });

/**
 * Build order for a newcomer by the factory graph: first bring the raw materials, then blocks so that each gets its inputs
 * from already built ones (topological order), and at the end collect targets and surpluses.
 * The order is deterministic: among ready blocks the one earlier in the engine's plan goes first. In a cycle (cracking)
 * the earliest remaining block is taken.
 *
 * Ports: in a modular book, the ports of each block's blueprint; in a single blueprint, the ports on its perimeter
 * for raw materials and outputs.
 */
export function buildOrder(factory: FactoryGraphView, layouts: readonly SpatialBlueprintIR[], singleDrawing: boolean): BuildStep[] {
  const byLayout = new Map(layouts.map((layout) => [layout.id, layout]));
  const single = singleDrawing ? layouts[0] : undefined;
  const nodes = new Map(factory.nodes.map((node) => [node.id, node]));
  const blocks = factory.nodes.filter((node) => node.kind === 'block');
  const order = new Map(blocks.map((node, index) => [node.id, index]));
  const incoming = new Map<string, Set<string>>(blocks.map((node) => [node.id, new Set()]));
  for (const { source, target } of factory.edges) {
    if (order.has(source) && order.has(target) && source !== target) incoming.get(target)!.add(source);
  }

  const sorted: string[] = [];
  const placed = new Set<string>();
  while (sorted.length < blocks.length) {
    const remaining = blocks.filter(({ id }) => !placed.has(id));
    const ready = remaining.find(({ id }) => [...incoming.get(id)!].every((from) => placed.has(from))) ?? remaining[0]!;
    placed.add(ready.id);
    sorted.push(ready.id);
  }

  const inputs = factory.nodes.filter((node) => node.kind === 'input');
  const outputs = factory.nodes.filter((node) => node.kind === 'output');
  const stepOf = new Map<string, number>();
  inputs.forEach((node, index) => stepOf.set(node.id, index + 1));
  sorted.forEach((id, index) => stepOf.set(id, inputs.length + index + 1));
  outputs.forEach((node, index) => stepOf.set(node.id, inputs.length + sorted.length + index + 1));

  const perimeter = (direction: 'in' | 'out', itemId: string) => (single?.ports ?? [])
    .filter((port) => port.direction === direction && port.resourceId === itemId).map(portRef(single!.id));

  const steps: BuildStep[] = [];
  for (const node of inputs) {
    if (node.kind !== 'input') continue;
    const blockPorts = singleDrawing ? perimeter('in', node.itemId) : [];
    steps.push({ kind: 'supply', number: stepOf.get(node.id)!, ports: blockPorts,
      flow: { itemId: node.itemId, isFluid: node.resourceType === 'fluid', ratePerSec: node.ratePerSec, boundary: 'raw' } });
  }
  for (const id of sorted) {
    const node = nodes.get(id)!;
    if (node.kind !== 'block') continue;
    const flow = (other: string, edge: FactoryGraphView['edges'][number]): StepFlow => {
      const peer = nodes.get(other);
      const boundary = peer?.kind === 'input' ? 'raw' : peer?.kind === 'output' ? (peer.surplus ? 'surplus' : 'target') : undefined;
      return { itemId: edge.itemId, isFluid: edge.resourceType === 'fluid', ratePerSec: edge.ratePerSec, step: stepOf.get(other),
        ...(boundary && { boundary }) };
    };
    const layout = singleDrawing ? undefined : byLayout.get(node.layoutId);
    steps.push({
      kind: 'block', number: stepOf.get(id)!, blockId: node.blockId, layoutId: node.layoutId, label: node.label,
      machines: node.metrics.machineCount,
      inputs: factory.edges.filter(({ target }) => target === id).map((edge) => flow(edge.source, edge)),
      outputs: factory.edges.filter(({ source }) => source === id).map((edge) => flow(edge.target, edge)),
      ports: layout?.ports?.map(portRef(layout.id)) ?? []
    });
  }
  for (const node of outputs) {
    if (node.kind !== 'output') continue;
    steps.push({ kind: 'collect', number: stepOf.get(node.id)!, surplus: Boolean(node.surplus),
      ports: singleDrawing ? perimeter('out', node.itemId) : [],
      flow: { itemId: node.itemId, isFluid: node.resourceType === 'fluid', ratePerSec: node.ratePerSec,
        boundary: node.surplus ? 'surplus' : 'target' } });
  }
  return steps;
}
