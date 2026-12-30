import type { BlockPort, ProductionNode } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import type { CompactBlueprint } from '../assemblers/compactBlueprint.js';
import { asCompactBlueprint } from '../assemblers/compactBlueprint.js';

const scaleFlows = (flows: ProductionNode['inputs'], f: number) => flows.map((flow) => ({ ...flow, ratePerSec: flow.ratePerSec * f }));
const scaleNode = (node: ProductionNode, f: number): ProductionNode => ({ ...node, exactMachineCount: node.exactMachineCount * f, inputs: scaleFlows(node.inputs, f), outputs: scaleFlows(node.outputs, f) });

/** Sum of nodes by recipe, as in `emitFactory`. */
export function sumProduction(nodes: readonly ProductionNode[]): ProductionNode[] {
  const byRecipe = new Map<string, ProductionNode>();
  const add = (a: ProductionNode['inputs'], b: ProductionNode['inputs']) => [...a, ...b].reduce<ProductionNode['inputs']>((list, flow) => {
    const entry = list.find(({ itemId }) => itemId === flow.itemId);
    if (entry) entry.ratePerSec += flow.ratePerSec;
    else list.push({ ...flow });
    return list;
  }, []);
  for (const node of nodes) {
    const known = byRecipe.get(node.recipeId);
    byRecipe.set(node.recipeId, known
      ? { ...known, exactMachineCount: known.exactMachineCount + node.exactMachineCount, ceilMachineCount: known.ceilMachineCount + node.ceilMachineCount, inputs: add(known.inputs, node.inputs), outputs: add(known.outputs, node.outputs) }
      : { ...node, inputs: node.inputs.map((flow) => ({ ...flow })), outputs: node.outputs.map((flow) => ({ ...flow })) });
  }
  return [...byRecipe.values()];
}

/**
 * Relabelling of levels: every copy works at its group's level, so its ports, the production nodes of the composition
 * block, belt flows and the factory ports past it are scaled together, and the factory plan is recomputed as the sum.
 * Entities (and with them the blueprint bytes) do not change.
 */
export function relabel(bp: WiredBlueprint, load: number | ((block: string) => number)): WiredBlueprint {
  const check = (level: number) => {
    if (!Number.isFinite(level) || level < 0 || level > 1 + 1e-6) throw new RangeError(`Invalid row load: ${level}`);
    return level;
  };
  if (typeof load === 'number' && !asCompactBlueprint(bp)) {
    const f = check(load);
    return {
      ...bp,
      ports: bp.ports?.map((port) => ({ ...port, ratePerSecond: port.ratePerSecond * f })),
      inputs: bp.inputs.map((port) => ({ ...port, ratePerSec: port.ratePerSec * f })),
      outputs: bp.outputs.map((port) => ({ ...port, ratePerSec: port.ratePerSec * f })),
      production: bp.production?.map((node) => scaleNode(node, f))
    };
  }
  const compact = asCompactBlueprint(bp);
  if (!compact) throw new Error('Per-block loads require row composition');
  const { composition } = compact;
  const levels = new Map<string, number>();
  const blocks = composition.blocks.map((block) => {
    const f = check(typeof load === 'number' ? load : load(block.id));
    const ports = block.ports.map((port) => {
      levels.set(port.id, f);
      return { ...port, ratePerSecond: port.ratePerSecond * f };
    });
    return { ...block, ports, production: block.production.map((node) => scaleNode(node, f)) };
  });
  // An external boundary inherits the load of its workshop. Inside a stack several producers may give
  // different shares to one consumer.
  const inherit = (ports: readonly BlockPort[]) => {
    const inner = ports.find(({ id }) => levels.has(id));
    if (!inner) throw new Error('Unbound row ports');
    for (const { id } of ports) if (!levels.has(id)) levels.set(id, levels.get(inner.id)!);
  };
  /** Factory belts that feed several workshops: a port carries the sum of their flows, each at its own level. */
  const pooled = new Map<string, { count: number; rate: number; scaled: number }>();
  for (const { source, target, rate } of composition.beltFlows) for (const [outer, inner] of [[source, target], [target, source]] as const) {
    if (levels.has(outer.id) || !levels.has(inner.id)) continue;
    const sum = pooled.get(outer.id) ?? { count: 0, rate: 0, scaled: 0 };
    pooled.set(outer.id, { count: sum.count + 1, rate: sum.rate + rate, scaled: sum.scaled + rate * levels.get(inner.id)! });
  }
  const outside = new Set(pooled.keys());
  const flowLevels = composition.beltFlows.map(({ source, target }) => levels.get(outside.has(source.id) ? target.id : source.id));
  for (const [id, { count, rate, scaled: sum }] of pooled) if (count > 1 && rate > 0) levels.set(id, sum / rate);
  for (const { source, target } of composition.beltFlows) inherit([source, target]);
  for (const group of composition.fluidGroups) {
    const inner = group.filter(({ id }) => levels.has(id));
    const total = inner.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
    // A pipe shared by several workshops: the factory port carries the sum of their flows, each at its own level.
    if (inner.length > 1 && total > 0) {
      const mean = inner.reduce((sum, { id, ratePerSecond }) => sum + ratePerSecond * levels.get(id)!, 0) / total;
      for (const { id } of group) if (!levels.has(id)) levels.set(id, mean);
    } else inherit(group);
  }
  const portLevel = ({ id }: { id: string }) => {
    const value = levels.get(id);
    if (value === undefined) throw new Error(`Unbound row port ${id}`);
    return value;
  };
  const scalePort = (port: BlockPort): BlockPort => ({ ...port, ratePerSecond: port.ratePerSecond * portLevel(port) });
  const scaled: CompactBlueprint = {
    ...compact,
    ports: compact.ports.map(scalePort),
    inputs: bp.inputs.map((port) => ({ ...port, ratePerSec: port.ratePerSec * portLevel(port) })),
    outputs: bp.outputs.map((port) => ({ ...port, ratePerSec: port.ratePerSec * portLevel(port) })),
    production: sumProduction(blocks.flatMap(({ production }) => production)),
    composition: {
      blocks,
      beltFlows: composition.beltFlows.map((flow, index) => ({ ...flow, source: scalePort(flow.source), target: scalePort(flow.target), rate: flow.rate * (flowLevels[index] ?? portLevel(flow.source)) })),
      fluidGroups: composition.fluidGroups.map((group) => group.map(scalePort))
    }
  };
  return scaled;
}
