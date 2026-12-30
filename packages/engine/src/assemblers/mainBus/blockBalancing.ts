import type { BuildContext } from '@fbs/ir';
import { mergeSingleLaneOutputs } from '../../stamps/laneMerger.js';
import { LaneFlowValidationRule } from '../../validators/laneFlowRule.js';
import type { BuiltBlock } from '../compactFloorplan.js';

/**
 * Pre-merges stacked single-lane outputs of built blocks whose item is consumed faster than one belt lane,
 * so every bus lane fed by such a block can satisfy a full-belt consumer without lane overload.
 */
export function balanceBuiltBlocks(
  built: readonly BuiltBlock[], { catalog, intent }: BuildContext, rule = new LaneFlowValidationRule()
): BuiltBlock[] {
  const belt = catalog.getBeltEntityId(intent.options.beltTier);
  const lane = (catalog.getEntity(belt).beltCapacity ?? 0) / 2;
  const peak = new Map<string, number>();
  for (const { spatial } of built) {
    for (const { itemId, isFluid, ratePerSec } of spatial.inputs) {
      if (!isFluid) peak.set(itemId, Math.max(peak.get(itemId) ?? 0, ratePerSec));
    }
  }
  return built.map((block) => {
    const { spec, spatial } = block;
    if (!spatial.outputs.some(({ itemId, isFluid }) => !isFluid && (peak.get(itemId) ?? 0) > lane + 1e-9)) return block;
    const lanes = rule.portLanes(spatial, catalog);
    const merged = mergeSingleLaneOutputs(spatial, catalog, belt, ({ id, itemId }) => {
      const [right, left] = lanes(id);
      return (peak.get(itemId) ?? 0) > lane + 1e-9 && right + left > 1e-9 && Math.min(right, left) <= 1e-9;
    });
    return merged === spatial ? block : { spec, spatial: { ...merged, ports: undefined } };
  });
}
