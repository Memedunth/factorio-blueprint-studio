import type { EntityPrototype, IGameDataCatalog, RecipePrototype, SpaceProfile, ThrusterProfile } from '@fbs/ir';
import { isBelt, isSplitter, isUndergroundBelt } from '../grid/entityRoles.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { logisticPalette } from '../logisticPalette.js';
import { ShipRequestError } from './types.js';

/** Crushing of one chunk kind: the recipe that yields `productId`. */
export interface CrushingPart {
  chunkId: string;
  productId: string;
  recipe: RecipePrototype;
  /** How much product one cycle gives and how much of the chunk it returns. */
  yield: number;
  returned: number;
}

/** Fuel or oxidizer: a recipe with a solid item and water. */
export interface PropellantPart {
  fluidId: string;
  recipe: RecipePrototype;
  solidId: string;
  crushing: CrushingPart;
}

/** Ship buildings and recipes, chosen from the catalog by their properties. */
export interface ShipParts {
  space: SpaceProfile;
  hub: EntityPrototype;
  bay: EntityPrototype;
  thruster: EntityPrototype & { thruster: ThrusterProfile };
  collector: EntityPrototype;
  turret: EntityPrototype;
  crusher: EntityPrototype;
  furnace: EntityPrototype;
  /** Ammo assembling machines, from the slowest. */
  assemblers: readonly EntityPrototype[];
  chemicalPlant: EntityPrototype;
  panel: EntityPrototype;
  accumulator: EntityPrototype;
  belt: EntityPrototype;
  /** Ship belts from the slowest; `belt` is the one that keeps up with the magazines. */
  belts: readonly EntityPrototype[];
  fastArm: EntityPrototype;
  /** The bulk inserter and how many items per swing it carries for a player who has just unlocked it. */
  bulkArm: EntityPrototype;
  bulkHand: number;
  longArm: EntityPrototype;
  pipe: EntityPrototype;
  pipeToGround: EntityPrototype;
  pump: EntityPrototype;
  tank: EntityPrototype;
  /** The pack with which the platform itself repairs damage; the catalog does not single it out in any way. */
  repairPackId: string;
  fuel: PropellantPart;
  oxidizer: PropellantPart;
  /** Ice -> water. */
  melting: { recipe: RecipePrototype; solidId: string; waterId: string; crushing: CrushingPart };
  ammo: { itemId: string; recipe: RecipePrototype; plate: RecipePrototype; plateId: string; oreId: string; crushing: CrushingPart };
}

const cache = new WeakMap<IGameDataCatalog, ShipParts>();

export function shipParts(catalog: IGameDataCatalog): ShipParts {
  let parts = cache.get(catalog);
  if (!parts) {
    parts = findParts(catalog);
    cache.set(catalog, parts);
  }
  return parts;
}

function findParts(catalog: IGameDataCatalog): ShipParts {
  const space = catalog.getSpace?.();
  if (!space) throw new ShipRequestError('SHIP_NO_SPACE_DATA', 'The data set has no space platforms');
  const entities = catalog.listEntities?.() ?? [];
  const need = <T>(found: T | undefined, what: string): T => {
    if (found === undefined) throw new ShipRequestError('SHIP_NO_PROTOTYPE', `The data set has no ${what}`, { what });
    return found;
  };
  const electric = (machine: EntityPrototype) => machine.energySourceType === 'electric';
  const machineFor = (recipe: RecipePrototype) =>
    need(catalog.getMachinesForRecipe(recipe).find(electric), `electric machine for ${recipe.id}`);

  const chunks = new Set(space.connections.flatMap(({ spawns }) => spawns).filter(({ isChunk }) => isChunk).map(({ asteroidId }) => asteroidId));
  /** The simplest crushing with the largest item yield. */
  const crushingOf = (productId: string): CrushingPart | undefined => {
    const found = catalog.getRecipesProducing(productId).flatMap((recipe): CrushingPart[] => {
      const [input] = recipe.ingredients;
      if (recipe.ingredients.length !== 1 || !input || !chunks.has(input.itemId)) return [];
      const amount = (itemId: string) => recipe.results.filter((result) => result.itemId === itemId).reduce((sum, result) => sum + result.amount, 0);
      return [{ chunkId: input.itemId, productId, recipe, yield: amount(productId), returned: amount(input.itemId) }];
    });
    return found.sort((a, b) => a.recipe.results.length - b.recipe.results.length || b.yield - a.yield)[0];
  };

  const thruster = need(entities.find((entity): entity is ShipParts['thruster'] => entity.thruster !== undefined), 'thruster');
  /** The recipe with the fewest ingredients whose solid ingredient comes from crushing. */
  const propellant = (fluidId: string): PropellantPart => need(catalog.getRecipesProducing(fluidId)
    .flatMap((recipe): PropellantPart[] => {
      const solids = recipe.ingredients.filter(({ isFluid }) => !isFluid);
      const crushing = solids.length === 1 ? crushingOf(solids[0]!.itemId) : undefined;
      return crushing && recipe.ingredients.length === 2 ? [{ fluidId, recipe, solidId: solids[0]!.itemId, crushing }] : [];
    })[0], `recipe for ${fluidId} from asteroid chunks`);
  const fuel = propellant(thruster.thruster.fuelFluidId);
  const oxidizer = propellant(thruster.thruster.oxidizerFluidId);

  const waterId = need(fuel.recipe.ingredients.find(({ isFluid }) => isFluid)?.itemId, 'water for propellant');
  const melting = need(catalog.getRecipesProducing(waterId).flatMap((recipe) => {
    const [input] = recipe.ingredients;
    const crushing = recipe.ingredients.length === 1 && input && !input.isFluid ? crushingOf(input.itemId) : undefined;
    return crushing && recipe.results.length === 1 ? [{ recipe, solidId: input!.itemId, waterId, crushing }] : [];
  })[0], `recipe for ${waterId} from asteroid chunks`);

  // Ammo the ship makes itself: one ingredient, smelted from asteroid ore.
  const gun = need((catalog.listAmmo?.() ?? []).flatMap((itemId) => {
    const turret = entities.find((entity) => entity.turret?.ammoCategory !== undefined
      && entity.turret.ammoCategory === catalog.getAmmo?.(itemId)?.category);
    return !turret ? [] : catalog.getRecipesProducing(itemId).flatMap((recipe) => {
      const [plate] = recipe.ingredients;
      if (recipe.ingredients.length !== 1 || !plate || plate.isFluid) return [];
      return catalog.getRecipesProducing(plate.itemId).flatMap((smelting) => {
        const [ore] = smelting.ingredients;
        const crushing = smelting.ingredients.length === 1 && ore && !ore.isFluid ? crushingOf(ore.itemId) : undefined;
        return crushing ? [{ turret, ammo: { itemId, recipe, plate: smelting, plateId: plate.itemId, oreId: ore!.itemId, crushing } }] : [];
      });
    });
  })[0], 'turret with ammunition made from asteroid chunks');

  const arms = entities.filter((entity) => isInserter(entity) && electric(entity) && inserterReach(entity.id) === 1)
    .sort((a, b) => (a.beltItemsPerSecond ?? 0) - (b.beltItemsPerSecond ?? 0) || (a.id < b.id ? -1 : 1));
  const bulkArm = need(arms[2], 'bulk inserter');
  const unlocking = catalog.getTechnologiesUnlockingRecipe?.(bulkArm.id) ?? [];
  const bulkHand = 1 + unlocking.flatMap(({ effects }) => effects ?? [])
    .reduce((sum, { type, modifier }) => sum + (type === 'bulk-inserter-capacity-bonus' && typeof modifier === 'number' ? modifier : 0), 0);
  // The bulk inserter is unlocked after the second belt, so the player has both.
  const belts = entities.filter(isBelt).sort((a, b) => (a.beltCapacity ?? 0) - (b.beltCapacity ?? 0)).slice(0, 2);
  const palette = logisticPalette(catalog);
  const source = (kind: string) => entities.find(({ powerSource }) => powerSource?.kind === kind);
  return {
    space,
    hub: need(entities.find(({ platformCargo }) => platformCargo?.kind === 'hub'), 'platform hub'),
    bay: need(entities.find(({ platformCargo }) => platformCargo?.kind === 'bay'), 'cargo bay'),
    thruster,
    collector: need(entities.find(({ asteroidCollector }) => asteroidCollector !== undefined), 'asteroid collector'),
    turret: gun.turret,
    crusher: machineFor(fuel.crushing.recipe),
    furnace: machineFor(gun.ammo.plate),
    assemblers: catalog.getMachinesForRecipe(gun.ammo.recipe).filter(electric),
    chemicalPlant: machineFor(fuel.recipe),
    panel: need(source('solar'), 'solar panel'),
    accumulator: need(source('accumulator'), 'accumulator'),
    belt: need(belts[0], 'belt'), belts,
    fastArm: need(arms[1], 'fast inserter'), bulkArm, bulkHand,
    longArm: need(entities.find((entity) => isInserter(entity) && electric(entity) && inserterReach(entity.id) === 2), 'long inserter'),
    pipe: palette.pipe, pipeToGround: palette.pipeToGround, pump: palette.pump, tank: palette.storageTank,
    repairPackId: 'repair-pack',
    fuel, oxidizer, melting, ammo: gun.ammo
  };
}

/** The splitter of the same speed. */
export function splitterOf(catalog: IGameDataCatalog, belt: EntityPrototype): EntityPrototype {
  const found = (catalog.listEntities?.() ?? []).find((entity) => isSplitter(entity) && entity.beltCapacity === belt.beltCapacity);
  if (!found) throw new ShipRequestError('SHIP_NO_PROTOTYPE', `The data set has no splitter for ${belt.id}`, { what: 'splitter' });
  return found;
}

/** The underground belt of the same speed. */
export function undergroundBeltOf(catalog: IGameDataCatalog, belt: EntityPrototype): EntityPrototype {
  const found = (catalog.listEntities?.() ?? []).find((entity) => isUndergroundBelt(entity) && entity.beltCapacity === belt.beltCapacity);
  if (!found) throw new ShipRequestError('SHIP_NO_PROTOTYPE', `The data set has no underground belt for ${belt.id}`, { what: 'underground belt' });
  return found;
}
