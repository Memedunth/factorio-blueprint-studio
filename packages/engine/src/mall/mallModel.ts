import type { BeltTier, ContainerProfile, EntityPrototype, IGameDataCatalog } from '@fbs/ir';
import type { ResearchState } from '../constraints/researchState.js';
import { inserterReach, isInserter, mixedInserterEfficiency } from '../grid/inserterGeometry.js';
import { isPowerPole } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';

/** The request cannot be built; `code` is stable for the UI, the message explains what to change. */
export class MallRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MallRequestError';
  }
}

/** One item the mall keeps in stock. */
export interface MallItem {
  itemId: string;
  /** Inventory slots of the chest the item may fill. */
  stacks: number;
}

/** A material the mall makes for itself. */
export interface MallMaker {
  itemId: string;
  /** Machines that make it; without the field, as many as the chests need to fill up in a sensible time. */
  machines?: number;
}

export interface MallRequest {
  items: readonly MallItem[];
  /** Materials made in the mall and put on its belts. What the machine cannot make from solid items is brought after all. */
  make?: readonly MallMaker[];
  /** Ingredients that come ready from outside although a neighbouring machine could make them. */
  bring?: readonly string[];
  /** Most machines on one side of a trunk; a longer chain of neighbours stays whole. Without the field, `usualRowLength`. */
  rowLength?: number;
  /** Machine of every item: an electric one that turns solid ingredients into the item. */
  machineId: string;
  /** Belts of the trunks; yellow without the field. */
  beltTier?: BeltTier;
  /** Science packs the player produces, as `UserConstraints.sciencePacks`; without the field everything is researched. */
  sciencePacks?: readonly string[];
  /** The fastest arm of reach one the mall may use; slower ones stand where they are enough. Without the field, the slowest. */
  inserterId?: string;
  /** Chest of the items; without the field, the smallest ordinary one that holds the largest limit. */
  chestId?: string;
  poleId?: string;
  /** Most trunks with chests, each with up to `trunkLanes` materials; what does not fit on them is refused. Without the field, no limit. */
  trunks?: number;
}

export const mallEpsilon = 1e-9;

/** Lanes of one trunk: two belts side by side, as far as a long arm reaches, with one material on each lane. */
export const trunkLanes = 4;
export const usualRowLength = 12;

export type MallChest = EntityPrototype & { container: ContainerProfile };
export type MallMachine = EntityPrototype & { craftingSpeed: number };

/** A chest with one of these logistic modes gives its items to robots and takes none from them. */
const providerModes: ReadonlySet<string> = new Set(['passive-provider', 'active-provider']);

const oneTile = (entity: EntityPrototype) => {
  const { width, height } = getEntityFootprint(entity, 'N');
  return width === 1 && height === 1;
};

/** A chest the mall may fill: an ordinary one, or a provider. Robots would bring foreign items into any other. */
export function isMallChest(entity: EntityPrototype): entity is MallChest {
  const mode = entity.container?.logisticMode;
  return entity.container !== undefined && oneTile(entity) && (mode === undefined || providerModes.has(mode));
}

/** Entities of the catalog that fit, in dataset order, researched ones only when there are any; `id` asks for one after the same check. */
function pick<T extends EntityPrototype>(
  catalog: IGameDataCatalog, research: ResearchState, fits: (entity: EntityPrototype) => entity is T, id: string | undefined, code: string, what: string
): T[] {
  if (id !== undefined) {
    const entity = catalog.getEntity(id);
    if (!fits(entity)) throw new MallRequestError(code, `${id} is not ${what}`);
    return [entity];
  }
  const found = (catalog.listEntities?.() ?? []).filter(fits);
  if (!found.length) throw new MallRequestError(code, `Catalog has no ${what}`);
  const open = found.filter((entity) => research.entityGap(entity.id) === undefined);
  return open.length ? open : found;
}

const byId = (a: EntityPrototype, b: EntityPrototype) => (a.id < b.id ? -1 : 1);

/** Whether a mall can be built of this machine. */
export function isMallMachine(catalog: IGameDataCatalog, machineId: string): boolean {
  try {
    selectMallMachine(catalog, machineId);
    return true;
  } catch {
    return false;
  }
}

/** The machine of the mall: electric, and high and wide enough for two arms next to each other and a pole beside it. */
export function selectMallMachine(catalog: IGameDataCatalog, machineId: string): MallMachine {
  const machine = catalog.getEntity(machineId);
  const { width, height } = getEntityFootprint(machine, 'N');
  if (!machine.craftingSpeed || !machine.craftingCategories?.length || machine.energySourceType !== 'electric' || width < 3 || height < 3) {
    throw new MallRequestError('MALL_MACHINE_UNSUITABLE', `${machineId} is not an electric crafting machine of at least 3×3 tiles`);
  }
  return machine as MallMachine;
}

export function selectMallChest(catalog: IGameDataCatalog, research: ResearchState, slots: number, chestId?: string): MallChest {
  const chests = pick(catalog, research, isMallChest, chestId, 'MALL_CHEST_UNSUITABLE', 'a one-tile chest that robots do not fill')
    .filter(({ container }) => chestId !== undefined || (container.inventorySize >= slots && container.logisticMode === undefined))
    .sort((a, b) => a.container.inventorySize - b.container.inventorySize || byId(a, b));
  if (!chests[0]) throw new MallRequestError('MALL_CHEST_UNSUITABLE', `No ordinary chest holds ${slots} stacks`);
  return chests[0];
}

/** Electric poles of one tile, the widest supply area first. */
export function mallPoles(catalog: IGameDataCatalog, research: ResearchState, poleId?: string): EntityPrototype[] {
  return pick(catalog, research, (entity): entity is EntityPrototype => isPowerPole(entity) && oneTile(entity)
    && (entity.powerSupplyRadius ?? 0) > 0 && (entity.wireReach ?? 0) > 0, poleId, 'MALL_POLE_UNSUITABLE', 'a one-tile electric pole')
    .sort((a, b) => b.powerSupplyRadius! - a.powerSupplyRadius! || byId(a, b));
}

/** Electric arms of a reach that move items from belts and between machines, slowest first. */
export function mallArms(catalog: IGameDataCatalog, research: ResearchState, reach: 1 | 2, inserterId?: string): EntityPrototype[] {
  // The catalog has no reach yet, so the engine's reach table stands in for it.
  const fits = (entity: EntityPrototype): entity is EntityPrototype => isInserter(entity) && entity.energySourceType === 'electric'
    && inserterReach(entity.id) === reach && (entity.beltItemsPerSecond ?? 0) > 0 && (entity.directItemsPerSecond ?? 0) > 0;
  const what = `an electric arm of reach ${reach}`;
  const arms = pick(catalog, research, fits, undefined, 'MALL_INSERTER_UNSUITABLE', what)
    .sort((a, b) => a.beltItemsPerSecond! - b.beltItemsPerSecond! || byId(a, b));
  if (reach === 2) return arms;
  const [fastest] = inserterId === undefined ? arms : pick(catalog, research, fits, inserterId, 'MALL_INSERTER_UNSUITABLE', what);
  return [...arms.filter(({ id, beltItemsPerSecond }) => id !== fastest!.id && beltItemsPerSecond! < fastest!.beltItemsPerSecond!), fastest!];
}

/** Items per second an arm takes from a belt; with several kinds it switches between them. */
export function beltArmRate(arm: EntityPrototype, itemKinds: number): number {
  return (arm.beltItemsPerSecond ?? 0) * (itemKinds > 1 ? mixedInserterEfficiency : 1);
}

/** The slowest arm that moves `need` items per second, or the fastest one when none does. */
export function enoughArm(arms: readonly EntityPrototype[], need: number, rateOf: (arm: EntityPrototype) => number): EntityPrototype {
  return arms.find((arm) => rateOf(arm) + mallEpsilon >= need) ?? arms.at(-1)!;
}
