import type { BlockSpec, CardinalDir, EntityPrototype, IGameDataCatalog, RecipePrototype } from '@fbs/ir';
import { getActiveFluidPorts, getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { EntityRole } from '../grid/entityRoles.js';
import { burnerFuel } from '../validators/burnerFuel.js';

/**
 * Machine capabilities by which stamps decide whether to take a block. A stamp asks not the editorial role of the
 * profile (`assembler`, `chemical-plant`, `oil-refinery`) nor the recipe category, but what is visible from the
 * prototype data:
 * - `general`: a general-purpose machine: shares a crafting category with the assemblers `defaults.assemblerTiers`
 *   (vanilla: assembling machines 1-3; a Space Age machine that can do categories like `metallurgy-or-assembling` too);
 * - `furnace`: a furnace (prototype type `furnace`): the recipe is chosen by the input item, it is not written into the
 *   blueprint;
 * - `fluid-processor`: a special machine with fluid boxes (vanilla: chemical plant and oil refinery);
 * - `solid-processor`: a special machine without fluid boxes (vanilla: centrifuge);
 * - `retainer`: the product stays in the machine (`retainsProducts`: lab, rocket silo).
 * On vanilla catalogs the split coincides with the former roles (test `stamp-capabilities`).
 */
export type MachineKind = 'general' | 'furnace' | 'fluid-processor' | 'solid-processor' | 'retainer';

const generalCategoriesCache = new WeakMap<IGameDataCatalog, ReadonlySet<string>>();

/** Crafting categories of the catalog's assemblers: from `defaults.assemblerTiers`, and without them from machines with the assembler role. */
function generalCategories(catalog: IGameDataCatalog): ReadonlySet<string> {
  const cached = generalCategoriesCache.get(catalog);
  if (cached) return cached;
  const tierIds = Object.values(catalog.defaults?.assemblerTiers ?? {});
  const tiers = tierIds.length ? tierIds.map((id) => catalog.getEntity(id))
    : (catalog.listEntities?.() ?? []).filter(({ category }) => category === EntityRole.assembler);
  const categories: ReadonlySet<string> = new Set(tiers.flatMap(({ craftingCategories = [] }) => craftingCategories));
  generalCategoriesCache.set(catalog, categories);
  return categories;
}

export function machineKind(machine: EntityPrototype, catalog: IGameDataCatalog): MachineKind | undefined {
  if (machine.retainsProducts) return 'retainer';
  if (machine.category === EntityRole.furnace) return 'furnace';
  const own = machine.craftingCategories;
  const general = generalCategories(catalog);
  // A catalog without crafting categories keeps the split by role.
  if (!own?.length || !general.size) return machine.category === EntityRole.assembler ? 'general' : undefined;
  if (own.some((category) => general.has(category))) return 'general';
  return machine.fluidBoxes?.length ? 'fluid-processor' : 'solid-processor';
}

export const isGeneralMachine = (machine: EntityPrototype, catalog: IGameDataCatalog): boolean =>
  machineKind(machine, catalog) === 'general';

/**
 * Whether the machine's recipe is written into the blueprint. A furnace (prototype type `furnace`) chooses the recipe by
 * the input item. `EntityPrototype` has no explicit field for this, so the sign is the role the catalog derives from the
 * prototype type.
 */
export const takesRecipe = (machine: EntityPrototype): boolean => machine.category !== EntityRole.furnace;

/**
 * A block in which a machine with fuel energy (`burnerPowerKW`) gets its fuel as one more solid row input. The solver
 * plan already carries fuel as a block input (`fuelDemand`): such a block, like a block of an electric machine, is
 * returned unchanged. A block without fuel (a synthetic single-recipe block) gets an input of the fuel the validators
 * count (`burnerFuel`: the plan's fuel, otherwise the default fuel of the machine's kind). Validators read a plan
 * without fuel as full burning in every machine, so the input carries the full burning of all machines in the row
 * (`machines`, `ceilMachineCount` by default; a row for a share of a machine places more of them). A furnace does not get
 * here: `SmelterStamp` handles fuel itself.
 */
export function withMachineFuel(block: BlockSpec, catalog: IGameDataCatalog, machines?: number): BlockSpec {
  const [node, ...rest] = block.nodes;
  if (!node || rest.length) return block;
  const fuel = burnerFuel(catalog.getEntity(node.machineId), catalog, node);
  if (!fuel || block.inputs.some(({ itemId, isFluid }) => !isFluid && itemId === fuel.itemId)) return block;
  const ratePerSec = fuel.perSecond * (machines ?? node.ceilMachineCount);
  return {
    ...block,
    inputs: [...block.inputs, { id: `${block.id}-fuel`, itemId: fuel.itemId, isFluid: false, ratePerSec, laneCount: 1, side: 'left' }]
  };
}

/** The plant direction (`N` or `S`) at which all the machine's input fluid boxes face north. */
export function northInletDirection(machine: EntityPrototype): 'N' | 'S' | undefined {
  const inlets = (machine.fluidBoxes ?? []).filter(({ role }) => role === 'input');
  if (!inlets.length) return undefined;
  return (['N', 'S'] as const).find((dir) => inlets.every((box) => getRotatedFluidBox(machine, box, dir).side === 'N'));
}

/**
 * The row direction of a special machine with fluid boxes: `N` if the input fluids enter from the north (vanilla:
 * chemical plant), `S` if from the south and the machine must be turned around (vanilla: oil refinery). For other
 * machines `undefined`.
 */
export function fluidProcessorDirection(machine: EntityPrototype, catalog: IGameDataCatalog): 'N' | 'S' | undefined {
  return machineKind(machine, catalog) === 'fluid-processor' ? northInletDirection(machine) : undefined;
}

/** The machine row direction: turned around (`S`) if the input fluids enter from the south, otherwise `N`. */
export const machineRowDirection = (machine: EntityPrototype): 'N' | 'S' => northInletDirection(machine) ?? 'N';

/**
 * The row direction for a recipe of a machine whose input fluid boxes are on different sides (Space Age: electromagnetic
 * plant, a box on each side). The row `buildMachineRows` runs fluids from the north and south faces and from one western
 * box; an eastern box would cross the output inserters. Of the four rotations, the one with no eastern boxes and at most
 * one western is chosen; then fewer western, then more inputs from the north, ties in the order `N`, `E`, `S`, `W`. A
 * recipe without fluids (boxes disabled) gives `N`.
 */
export function recipeRowDirection(machine: EntityPrototype, recipe: RecipePrototype): CardinalDir | undefined {
  let best: { dir: CardinalDir; west: number; turned: number } | undefined;
  for (const dir of ['N', 'E', 'S', 'W'] as const) {
    const ports = getActiveFluidPorts(machine, recipe, dir);
    const west = ports.filter(({ side }) => side === 'W').length;
    if (west > 1 || ports.some(({ side }) => side === 'E')) continue;
    const turned = ports.filter(({ role, side }) => role === 'input' && side !== 'N').length;
    if (!best || west < best.west || (west === best.west && turned < best.turned)) best = { dir, west, turned };
  }
  return best?.dir;
}
