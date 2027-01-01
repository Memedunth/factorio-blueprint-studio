import type { BlockLink, FactoryPlanIR } from '@fbs/ir';

/**
 * A surplus link that is the way out of a solid made together with a fluid while the factory uses that solid too (`lockedCoproducts`).
 * Every belt the solid leaves the block on needs its part of it: machines on a belt without one stop when that belt is full,
 * whatever room the others have.
 */
export function isCoproductOutlet({ blocks, links }: FactoryPlanIR, { fromBlockId, toBlockId, itemId, isFluid }: BlockLink): boolean {
  return !isFluid && toBlockId === 'SURPLUS_OUTPUT'
    && blocks.some(({ id, outputs }) => id === fromBlockId && outputs.some((port) => port.isFluid))
    && links.some((link) => link.itemId === itemId && link.fromBlockId !== 'RAW_INPUT' && link.toBlockId !== 'SURPLUS_OUTPUT');
}

/**
 * Blocks that make such a solid without an outlet of their own, next to one that has it: the product can do without their fluid, so
 * they run only for the solid, and the fluid leaves as surplus without a limit. They get belts of their own for what comes from
 * outside. On a shared belt the copper foundry, always hungry, took the calcite of the iron foundry, and `steel-furnace` 0.3/s on
 * Vulcanus fell to 83 % of the plan with exactly the planned input.
 */
export function fillerBlocks(plan: FactoryPlanIR): ReadonlySet<string> {
  const outlets = plan.links.filter((link) => isCoproductOutlet(plan, link));
  const has = (blockId: string, item: string) => outlets.some(({ fromBlockId, itemId }) => fromBlockId === blockId && itemId === item);
  return new Set(outlets.flatMap(({ itemId }) => plan.blocks.filter(({ id, outputs }) =>
    outputs.some((port) => port.itemId === itemId) && outputs.some(({ isFluid }) => isFluid) && !has(id, itemId)).map(({ id }) => id)));
}
