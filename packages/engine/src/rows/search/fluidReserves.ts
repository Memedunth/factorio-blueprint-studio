import type { ProductionGraphIR } from '@fbs/ir';
import type { FluidReserve } from '../replay.js';
import { safeCrackingShare } from '../../stamps/crackingControl.js';

/** 20 of a pipe's 100 units: the same as in recorded workshops (`FLUID_RESERVES` of the composer). */
const reserveLevel = 20;
/**
 * Not all of a fluid or product given outside is visible: the player's pipes and tanks may keep it above a small
 * threshold while the port itself falls short (stand: lubricant 28 % of plan). Then cracking takes only the surplus of the
 * shared fluid, when its pipe is almost full.
 */
const surplusLevel = 80;

/**
 * Fluid reserves of a workshop with own processing. Cracking takes the by-product fluid of processing and makes another
 * by-product of it; without a condition it also takes it from the recipe that needs it (lubricant is left without heavy
 * oil, stand: engines at 40 % of plan). So cracking waits while the pipe holds the product of that recipe, and if the
 * product is solid or the fluid is given outside, the shared fluid itself.
 */
export function fluidReserves({ nodes, edges }: Pick<ProductionGraphIR, 'nodes' | 'edges'>): FluidReserve[] {
  const found = new Map<string, { reserve: FluidReserve; share: number }>();
  for (const maker of nodes.filter(({ outputs }) => outputs.length > 1)) for (const { itemId } of maker.outputs.filter(({ isFluid }) => isFluid)) {
    const byproducts = new Set(maker.outputs.map((flow) => flow.itemId));
    const made = nodes.flatMap(({ outputs }) => outputs).filter((flow) => flow.itemId === itemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    const users = nodes.filter((node) => node !== maker && node.inputs.some((flow) => flow.itemId === itemId));
    const crackers = users.filter(({ outputs }) => outputs.every((flow) => byproducts.has(flow.itemId)));
    const exported = (id: string) => edges.filter((edge) => edge.toNodeId === 'FINAL_OUTPUT' && edge.itemId === id).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    const others = [
      ...users.filter((node) => !crackers.includes(node)).map((node) => ({
        share: node.inputs.find((flow) => flow.itemId === itemId)!.ratePerSec / made, fluid: node.outputs.find(({ isFluid }) => isFluid)?.itemId ?? itemId
      })),
      { share: exported(itemId) / made, fluid: itemId }
    ];
    if (others.reduce((sum, { share }) => sum + share, 0) <= safeCrackingShare) continue;
    for (const { recipeId } of crackers) for (const { share, fluid } of others) {
      // A machine has one condition: the largest consumer stays.
      if (share <= (found.get(recipeId)?.share ?? 0)) continue;
      const reserve = exported(fluid) > 0 ? { fluid: itemId, recipe: recipeId, above: surplusLevel } : { fluid, recipe: recipeId, above: reserveLevel };
      found.set(recipeId, { reserve, share });
    }
  }
  return [...found.values()].map(({ reserve }) => reserve);
}
