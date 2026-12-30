import type { BlockLink, BlockSpec, FactoryPlanIR, IGameDataCatalog, PortSpec, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { computeBlueprintMetrics } from '../blueprintMetrics.js';
import type { FactoryBlockView } from '../orchestrator/factoryGraphView.js';
import { relabel } from './relabel.js';
import type { Composed } from './factory.js';

/**
 * Block plan of a row factory for `trace.plan`, the block graph and the quality card: a block is a whole placement or a
 * workshop copy of a stack (`<workshop>#<copy>`), nodes are the machines of the row problem (one beacon per machine, the
 * real machine count), links are trunk belts and factory ports. The plan does not affect the blueprint bytes: stack
 * limiters are computed in `factory.ts` by its own plan.
 */

export interface RowPlan {
  plan: FactoryPlanIR;
  views: FactoryBlockView[];
}

const tagsOf = (nodes: readonly ProductionNode[], catalog: IGameDataCatalog) =>
  [...new Set(nodes.map(({ recipeId }) => catalog.getRecipe(recipeId).category))];

function blockOf(id: string, nodes: readonly ProductionNode[], blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog): BlockSpec {
  return {
    id, label: id, tags: tagsOf(nodes, catalog), nodes: nodes.map((node) => ({ ...node })),
    inputs: blueprint.inputs.map((port) => ({ ...port })), outputs: blueprint.outputs.map((port) => ({ ...port }))
  };
}

const boundary = (id: string, port: PortSpec, role: 'in' | 'out'): BlockLink => ({
  fromBlockId: role === 'in' ? 'RAW_INPUT' : id, toBlockId: role === 'in' ? id : 'FINAL_OUTPUT',
  itemId: port.itemId, ratePerSec: port.ratePerSec, laneCount: port.laneCount, isFluid: port.isFluid
});

/** A whole placement: one block, raw inputs from a port, product into a port. */
export function wholeRowPlan(id: string, production: readonly ProductionNode[], blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog): RowPlan {
  const block = blockOf(id, production, blueprint, catalog);
  return {
    plan: {
      blocks: [block],
      links: [...block.inputs.map((port) => boundary(id, port, 'in')), ...block.outputs.map((port) => boundary(id, port, 'out'))]
    },
    views: [{
      blockId: id, layoutId: blueprint.id, width: blueprint.width, height: blueprint.height,
      metrics: computeBlueprintMetrics(blueprint, catalog), valid: true
    }]
  };
}

/** A stack of workshops: a block per copy, a trunk belt is a link from every producer to the consumer, other ports are the factory boundary. */
export function stackRowPlan(composed: Composed, catalog: IGameDataCatalog, load?: (id: string) => number): RowPlan {
  const { instances, trunk, blueprint } = composed;
  const idOf = (index: number) => `${instances[index]!.workshop}#${instances[index]!.copy}`;
  const metrics = new Map<SpatialBlueprintIR, ReturnType<typeof computeBlueprintMetrics>>();
  const blocks: BlockSpec[] = [];
  const links: BlockLink[] = [];
  const views: FactoryBlockView[] = [];
  instances.forEach((instance, index) => {
    const id = idOf(index);
    const factor = load?.(id) ?? 1;
    const spatial = load ? relabel(instance.blueprint, factor) : instance.blueprint;
    blocks.push(blockOf(id, spatial.production ?? instance.problem.production, spatial, catalog));
    if (!metrics.has(instance.blueprint)) metrics.set(instance.blueprint, computeBlueprintMetrics(instance.blueprint, catalog));
    views.push({
      blockId: id, layoutId: blueprint.id, width: instance.blueprint.width, height: instance.blueprint.height,
      metrics: metrics.get(instance.blueprint)!, valid: true
    });
    const seen = new Set<number>();
    for (const { net, port, external } of instance.ports) {
      // A net with ports on both edges is one flow.
      if (!external || seen.has(net)) continue;
      seen.add(net);
      const isFluid = port.kind === 'fluid';
      links.push(port.direction === 'in'
        ? { fromBlockId: 'RAW_INPUT', toBlockId: id, itemId: port.resourceId, ratePerSec: port.ratePerSecond * factor, laneCount: 1, isFluid }
        : { fromBlockId: id, toBlockId: 'FINAL_OUTPUT', itemId: port.resourceId, ratePerSec: port.ratePerSecond * factor, laneCount: 1, isFluid });
    }
  });
  for (const { link, from, to } of trunk.belts) {
    for (const end of from) {
      // A port split by a splitter comes in with two ends; each carries its share.
      links.push({ fromBlockId: idOf(end.instance), toBlockId: idOf(to.instance), itemId: link.itemId, ratePerSec: link.rate * end.share * (load?.(idOf(end.instance)) ?? 1), laneCount: 1, isFluid: false });
    }
  }
  return { plan: { blocks, links }, views };
}
