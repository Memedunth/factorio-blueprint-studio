import type { BlueprintWire, IGameDataCatalog } from '@fbs/ir';
import { buildFluidNetwork } from '../grid/fluidNetwork.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import { gateByPipe } from './pipeGate.js';

/**
 * Rocket fuel takes light oil and solid fuel, and the latter is made both from light oil and from gas. After a stop
 * (red `nuclear-fuel` 1/s was waiting for uranium) the belt is full of solid fuel from light oil, the oil itself is gone,
 * the gas has nowhere to go, refining halts and the factory does not come back. Players leave light oil to rocket fuel;
 * the same is done here: a machine that makes from it what can be made from another fluid of the same refining works
 * only while the pipe holds a reserve (`gateByPipe`). `undefined` - there are no such machines.
 */
export function reserveSharedFluid(bp: CompactBlueprint, catalog: IGameDataCatalog): CompactBlueprint | undefined {
  const used = [...new Set(bp.entities.flatMap(({ recipeId }) => recipeId ?? []))].sort().map((id) => catalog.getRecipe(id));
  const takes = (recipe: (typeof used)[number], itemId: string) => recipe.ingredients.some((flow) => flow.itemId === itemId);
  const makes = (recipe: (typeof used)[number], itemId: string) => recipe.results.some((flow) => flow.itemId === itemId);
  const held = new Map<string, string>();
  for (const maker of used) {
    const together = maker.results.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId);
    for (const fluid of together) for (const user of used.filter((recipe) => takes(recipe, fluid))) {
      for (const { itemId } of user.ingredients.filter(({ isFluid }) => !isFluid)) {
        const rival = used.some((recipe) => makes(recipe, itemId) && together.some((other) => other !== fluid && takes(recipe, other)));
        if (rival) for (const recipe of used) if (makes(recipe, itemId) && takes(recipe, fluid)) held.set(recipe.id, fluid);
      }
    }
  }
  if (!held.size) return undefined;

  const network = buildFluidNetwork(bp, catalog);
  const wires: BlueprintWire[] = [];
  const entities = bp.entities.map((machine) => {
    const fluid = machine.recipeId && held.get(machine.recipeId);
    const inlet = fluid && !machine.controlBehavior && network.machines.find((at) => at.machine.id === machine.id && at.role === 'input' && at.itemId === fluid);
    const gate = inlet && gateByPipe(machine, inlet.node, fluid, catalog);
    if (!gate) return machine;
    wires.push(gate.wire);
    return gate.entity;
  });
  return wires.length ? { ...bp, entities, wires: [...bp.wires ?? [], ...wires] } : undefined;
}
