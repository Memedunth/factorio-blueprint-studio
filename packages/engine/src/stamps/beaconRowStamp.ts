import type { BlockSpec, BuildContext, IStampStrategy } from '@fbs/ir';
import { buildMachineRows } from './machineRowLayout.js';
import { controlledCrackingFluid } from './crackingControl.js';
import { machineRowDirection } from './machineCapabilities.js';

export class BeaconRowStamp implements IStampStrategy {
  readonly id = 'shared-beacon-row';

  score({ nodes, inputs, outputs }: BlockSpec): number {
    const [node] = nodes;
    return nodes.length === 1 && node?.beaconCount === 1
      && inputs.filter(({ isFluid }) => !isFluid).length <= 4
      && outputs.filter(({ isFluid }) => !isFluid).length <= 1 ? 4 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    const node = block.nodes[0]!;
    // A machine whose fluid inlets face south (vanilla: the refinery) turns around and taps its fluids from manifolds.
    const direction = machineRowDirection(ctx.catalog.getEntity(node.machineId));
    return buildMachineRows(block, ctx, {
      sharedBeacons: true, widePole: true, direction,
      useFluidManifolds: direction === 'S', controlledFluid: controlledCrackingFluid(ctx.catalog, node.recipeId)
    });
  }
}
