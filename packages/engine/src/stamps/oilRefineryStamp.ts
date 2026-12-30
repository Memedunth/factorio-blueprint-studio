import type { BlockSpec, BuildContext, IStampStrategy } from '@fbs/ir';
import { buildMachineRowsOrPairs } from './machineRowLayout.js';
import { fluidProcessorDirection } from './machineCapabilities.js';

/** A special machine with fluid boxes whose input fluids enter from the south (vanilla: oil refinery): the row is turned around. */
export class OilRefineryStamp implements IStampStrategy {
  readonly id = 'oil-refinery';

  score({ nodes }: BlockSpec, { catalog }: BuildContext): number {
    const [node] = nodes;
    return nodes.length === 1 && node && fluidProcessorDirection(catalog.getEntity(node.machineId), catalog) === 'S' ? 2 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    return buildMachineRowsOrPairs(block, ctx, { direction: 'S', widePole: true, useFluidManifolds: true });
  }
}
