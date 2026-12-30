import type { CardinalDir, EntityPrototype, FluidBoxOffset, RecipePrototype } from '@fbs/ir';

const directions = ['N', 'E', 'S', 'W'] as const;
export const directionStep: Record<CardinalDir, readonly [number, number]> = {
  N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0]
};
export const oppositeDirection: Record<CardinalDir, CardinalDir> = { N: 'S', E: 'W', S: 'N', W: 'E' };

type ActiveFluidPort = FluidBoxOffset & { itemId: string; role: 'input' | 'output' };

export function getRotatedFluidBox(prototype: EntityPrototype, box: FluidBoxOffset, dir: CardinalDir): FluidBoxOffset {
  const turns = directions.indexOf(dir);
  let { dx, dy } = box;
  let { baseWidth: width, baseHeight: height } = prototype;
  for (let turn = 0; turn < turns; turn++) {
    [dx, dy] = [height - 1 - dy, dx];
    [width, height] = [height, width];
  }
  return { ...box, dx, dy, side: directions[(directions.indexOf(box.side) + turns) % 4]! };
}

/**
 * Whether `getActiveFluidPorts` puts a fluid product of the recipe on a box whose role the catalog leaves open
 * (`input-output`; Space Age electromagnetic plant). Such boxes take the recipe's fluid inputs in order, as the game's
 * input boxes come first, but which of the rest the game fills with products depends on the box's production type,
 * which the catalog does not carry: a layout built on the order alone may pipe a product from an input box.
 */
export function productOnOpenFluidBox(prototype: EntityPrototype, recipe: RecipePrototype): boolean {
  const available = [...(prototype.fluidBoxes ?? [])];
  for (const role of ['input', 'output'] as const) {
    for (const { isFluid } of role === 'input' ? recipe.ingredients : recipe.results) {
      if (!isFluid) continue;
      const index = available.findIndex((box) => box.role === role || box.role === 'input-output');
      if (index < 0) return false;
      if (role === 'output' && available[index]!.role === 'input-output') return true;
      available.splice(index, 1);
    }
  }
  return false;
}

export function getActiveFluidPorts(prototype: EntityPrototype, recipe: RecipePrototype, dir: CardinalDir): ActiveFluidPort[] {
  const available = [...(prototype.fluidBoxes ?? [])];
  const ports: ActiveFluidPort[] = [];

  for (const role of ['input', 'output'] as const) {
    const flows = (role === 'input' ? recipe.ingredients : recipe.results).filter(({ isFluid }) => isFluid);
    // In Factorio 2.0/2.1, when a machine has 3 dedicated fluid boxes for a role and a recipe uses
    // 2 fluids of that role (e.g. cryogenic-plant), fluid #0 maps to boxes 0 and 1 while fluid #1
    // maps to box 2 (verified empirically in Factorio 2.1.28).
    const exactIndices = available.flatMap((box, idx) => (box.role === role ? [idx] : []));
    const useOuterPair = flows.length === 2 && exactIndices.length === 3;
    for (const [flowIdx, { itemId }] of flows.entries()) {
      let index: number;
      if (useOuterPair) {
        const pick = flowIdx === 0 ? 0 : 2;
        index = available.flatMap((box, idx) => (box.role === role ? [idx] : []))[flowIdx === 0 ? 0 : pick - 1]!;
      } else {
        index = available.findIndex((box) => box.role === role || box.role === 'input-output');
      }
      if (index < 0) throw new Error(`${prototype.id} has no ${role} fluid box for ${itemId}`);
      ports.push({ ...getRotatedFluidBox(prototype, available.splice(index, 1)[0]!, dir), itemId, role });
    }
  }
  return ports;
}
