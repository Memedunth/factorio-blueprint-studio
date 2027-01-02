import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, RecipePrototype, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity, LogisticRequestFiltersDTO, WiredBlueprint } from '../codec/blueprintCodec.js';
import { ResearchState } from '../constraints/researchState.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, idWords, nameOfId, plainWords } from '../naming/playerNames.js';
import { pipeParts } from '../robots/fluidLanes.js';
import {
  armRate, chargingLoad, fleetNeed, fleetSafety, largeFleet, passiveProviderMode, requesterMode, requestSection, robotBonuses, robotRates, selectLogisticChest,
  selectLogisticRobot, selectRoboport
} from '../robots/robotModel.js';
import type { Delivery, LogisticChest, Point, Roboport, RobotRates } from '../robots/robotModel.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { connectPoles } from '../stamps/rowPower.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import type { MallStock, MallSupply } from './mallLayout.js';
import { mostMakers } from './mallMakers.js';
import { enoughArm, isMallChest, mallArms, mallEpsilon, mallPoles, MallRequestError, selectMallChest, selectMallMachine } from './mallModel.js';
import type { MallMachine, MallRequest } from './mallModel.js';
import { MallRecipes, productPerCraft, solidOf } from './mallPlan.js';
import type { MallRefusal } from './mallPlan.js';
import { centerOf, robotsFor, transportTimes } from './robotTransport.js';
import type { TransportGroup } from './robotTransport.js';

/** A mall that robots feed. `make` and `bring` mean the same as in the mall on belts. */
export interface RobotMallRequest extends Omit<MallRequest, 'beltTier' | 'trunks'> {
  requesterId?: string;
  /** Roboports of its own; without them the mall must stand in the network of the player. */
  roboports?: boolean;
  /** Technologies that make robots faster and let them carry more; without the field, none. */
  researched?: readonly string[];
  /** A requester asks for ingredients for this many seconds of work, and for two crafts at least and a quarter of the chest at most. Without the field, `usualRequestSeconds`. */
  requestSeconds?: number;
  /** Robots bring nothing out of the stock to other machines: it lies in buffer chests, and parts come from machines of their own. */
  keepStock?: boolean;
}

/** What the logistic network must have. */
export interface RobotMallNeed {
  itemId: string;
  /** Items that lie in the requesters all the time. */
  held: number;
  /** All of it that empty chests need, without what stays in the requesters. */
  total: number;
}

export interface RobotMall {
  blueprint: WiredBlueprint;
  machineId: string;
  machineCount: number;
  /** Machines that make a building only for other machines. */
  helperCount: number;
  chestId: string;
  requesterId: string;
  poleId: string;
  roboportCount: number;
  /** Logistic robots that keep up with the machines, or with the chargers if those are the limit. */
  robots: number;
  /** For a mall without roboports of its own: how many the network must have for the robots of this mall alone. */
  roboportsNeeded?: number;
  /** In the order the chests fill up. */
  stock: MallStock[];
  needs: RobotMallNeed[];
  /** Fluids, each in a pipe from the east edge. */
  pipes: MallSupply[];
  /** Materials of `make` that the mall makes for itself. */
  made: Array<{ itemId: string; machines: number }>;
  refused: MallRefusal[];
  fullAfterSeconds: number;
  /** Peak electric power of machines, arms and roboports with all their chargers. */
  powerKW: number;
  issues: ValidationIssue[];
}

export const usualRequestSeconds = 30;
const leastRequestCrafts = 2;
/** What a requester holds is carried on top of what the chest needs, so it is at most this part of it. */
const heldShare = 1 / 4;
/** More makers of a material than this time asks for would only take room. */
const sensibleSeconds = 600;
/** Roboports are added until robots stretch the filling time of the machines by no more than this, or the mall is full in `sensibleSeconds`. */
const patience = 1.25;
/** More roboports than one for so many machines would be a field of roboports with a mall in it. */
const machinesPerRoboport = 2;
/** The material chests of the player are taken to stand beside the middle of the north edge, so many tiles away. */
const sourceDistance = 2;
const bufferMode = 'buffer';
/** Free rows between two rows of cells: the player walks there, and the pipe of a fluid runs there. */
const aisle = 1;
/** Tiles of a cell beside its machine: the arms and the chests. */
const besideMachine = 2;
/** Rows of a cell, from its top: what comes in, what goes out, and the pole. */
const [inRow, outRow, poleRow] = [0, 1, 2];

const round = (value: number) => Number(value.toFixed(3));

/** Runs a selector of the robot factory; its refusal becomes one of the mall. */
function select<T>(code: string, choose: () => T): T {
  try {
    return choose();
  } catch (error) {
    throw new MallRequestError(code, error instanceof Error ? error.message : String(error));
  }
}

/** Ingredients a chest holds for so many crafts. */
const requestFor = (recipe: RecipePrototype, crafts: number) => solidOf(recipe).map(({ itemId, amount }) => ({ itemId, count: Math.ceil(amount * crafts) }));

function stackSizeOf(catalog: IGameDataCatalog, itemId: string): number {
  const items = catalog.getStackSize?.(itemId);
  if (!items) throw new MallRequestError('MALL_LIMIT', `Catalog has no stack size of ${itemId}`);
  return items;
}

export const requestSlots = (requests: ReadonlyArray<{ itemId: string; count: number }>, catalog: IGameDataCatalog) =>
  requests.reduce((sum, { itemId, count }) => sum + Math.ceil(count / stackSizeOf(catalog, itemId)), 0);

/** Which items a machine with a requester can make. */
class RobotRecipes {
  private readonly recipes: MallRecipes;

  constructor(
    private readonly catalog: IGameDataCatalog, readonly machine: MallMachine, research: ResearchState, private readonly requester: LogisticChest
  ) {
    this.recipes = new MallRecipes(catalog, machine, research, []);
  }

  examine(itemId: string): { recipe: RecipePrototype; refusal?: undefined } | { recipe?: undefined; refusal: Omit<MallRefusal, 'itemId'> } {
    const found = this.recipes.examine(itemId);
    if (!found.recipe || requestSlots(requestFor(found.recipe, 1), this.catalog) <= this.requester.container.inventorySize) return found;
    return { refusal: { code: 'MALL_ITEM_MATERIALS', items: solidOf(found.recipe).map(({ itemId: id }) => id) } };
  }
}

const requesterOf = (catalog: IGameDataCatalog, requesterId: string | undefined) =>
  select('MALL_REQUESTER_UNSUITABLE', () => selectLogisticChest(catalog, requesterMode, requesterId));

/** The items a mall on robots cannot make, and why. How many materials an item has matters only if the requester cannot hold them. */
export function robotMallRefusals(
  itemIds: readonly string[], { machineId, sciencePacks, requesterId }: Pick<RobotMallRequest, 'machineId' | 'sciencePacks' | 'requesterId' | 'make' | 'bring'>, catalog: IGameDataCatalog
): MallRefusal[] {
  const recipes = new RobotRecipes(catalog, selectMallMachine(catalog, machineId), new ResearchState(catalog, sciencePacks), requesterOf(catalog, requesterId));
  return itemIds.flatMap((itemId) => {
    const { refusal } = recipes.examine(itemId);
    return refusal ? [{ itemId, ...refusal }] : [];
  });
}

/** Why a machine is in the mall: its product is stock for the player, a material of `make`, or a building that others take. */
type Purpose = 'stock' | 'made' | 'part';

/** Machines with one product and one purpose. */
interface Group {
  itemId: string;
  purpose: Purpose;
  recipe: RecipePrototype;
  amount: number;
  stacks?: number;
  /** Items the chests of the player and the other machines take in all. */
  items: number;
  machines: number;
}

interface RobotPlan {
  /** Each group after those that make its ingredients. */
  groups: Group[];
  /** Ingredients that the network of the player gives. */
  fromNetwork: Set<string>;
  refused: MallRefusal[];
}

/** Arms and requests of the machines of one group. */
interface CellWork {
  group: Group;
  input?: EntityPrototype;
  output: EntityPrototype;
  craftsPerSecond: number;
  requests: Array<{ itemId: string; count: number }>;
  fluid?: { itemId: string; amount: number };
}

/**
 * Which machines stand in the mall. An ingredient comes from the stock if robots may take it, from a machine of its own if it is
 * a building or listed in `make`, and from the network of the player otherwise. In a ring of recipes the network brings the item
 * that closes it.
 */
function planCells(request: RobotMallRequest, recipes: RobotRecipes, catalog: IGameDataCatalog, servesStock: boolean): RobotPlan {
  const ids = request.items.map(({ itemId }) => itemId);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice !== undefined) throw new MallRequestError('MALL_ITEM_TWICE', `${twice} is listed twice`);
  const wrong = request.items.find(({ stacks }) => !Number.isInteger(stacks) || stacks < 1);
  if (wrong) throw new MallRequestError('MALL_LIMIT', `${wrong.itemId}: a chest limit is a whole number of stacks from 1`);
  const makers = new Map((request.make ?? []).map((maker) => [maker.itemId, maker]));
  for (const { itemId, machines } of makers.values()) {
    if (machines !== undefined && !(Number.isInteger(machines) && machines >= 1 && machines <= mostMakers)) {
      throw new MallRequestError('MALL_MAKERS', `${itemId} has 1 to ${mostMakers} machines, not ${machines}`);
    }
  }
  const refused = ids.flatMap((itemId): MallRefusal[] => {
    const { refusal } = recipes.examine(itemId);
    return refusal ? [{ itemId, ...refusal }] : [];
  });
  const chosen = new Map(request.items.filter(({ itemId }) => !refused.some((refusal) => refusal.itemId === itemId)).map(({ itemId, stacks }) => [itemId, stacks]));
  const brought = new Set(request.bring);
  const buildings = new Set([...(catalog.listEntities?.() ?? []), ...(catalog.listRailways?.() ?? [])].map(({ id }) => id));
  const isHere = (itemId: string) => !brought.has(itemId) && (makers.has(itemId) || buildings.has(itemId) || chosen.has(itemId)) && recipes.examine(itemId).recipe !== undefined;

  const closing = new Set<string>();
  const open = new Set<string>();
  const order: string[] = [];
  const visit = (itemId: string) => {
    if (open.has(itemId)) closing.add(itemId);
    if (open.has(itemId) || order.includes(itemId)) return;
    open.add(itemId);
    for (const ingredient of solidOf(recipes.examine(itemId).recipe!)) if (isHere(ingredient.itemId)) visit(ingredient.itemId);
    open.delete(itemId);
    order.push(itemId);
  };
  for (const itemId of chosen.keys()) visit(itemId);

  const fromStock = (itemId: string) => servesStock && chosen.has(itemId) && !makers.has(itemId);
  const fromNetwork = new Set<string>();
  /** Items that other machines take out of the mall, and how many. */
  const wanted = new Map<string, number>();
  const groups: Group[] = [];
  const add = (itemId: string, purpose: Purpose, items: number) => {
    const recipe = recipes.examine(itemId).recipe!;
    const amount = productPerCraft(recipes.machine, recipe);
    groups.push({ itemId, purpose, recipe, amount, items, machines: 1, ...(purpose === 'stock' && { stacks: chosen.get(itemId)! }) });
    for (const ingredient of solidOf(recipe)) {
      const taken = Math.ceil(items / amount - mallEpsilon) * ingredient.amount;
      if (!isHere(ingredient.itemId) || closing.has(ingredient.itemId)) fromNetwork.add(ingredient.itemId);
      else wanted.set(ingredient.itemId, (wanted.get(ingredient.itemId) ?? 0) + taken);
    }
  };
  // Those who take an item come before it, so all that is wanted of it is known by then.
  for (const itemId of order.reverse()) {
    const others = wanted.get(itemId) ?? 0;
    if (chosen.has(itemId)) add(itemId, 'stock', chosen.get(itemId)! * stackSizeOf(catalog, itemId) + (fromStock(itemId) ? others : 0));
    if (others > 0 && !fromStock(itemId)) add(itemId, makers.has(itemId) ? 'made' : 'part', others);
  }
  return { groups: groups.reverse(), fromNetwork, refused };
}

/** What a mall on robots takes from where, without drawing it. `next` are buildings that one machine makes for others. */
export function robotMallOutline(
  request: RobotMallRequest, catalog: IGameDataCatalog
): { brought: string[]; made: string[]; next: string[]; refused: MallRefusal[] } {
  const machine = selectMallMachine(catalog, request.machineId);
  const recipes = new RobotRecipes(catalog, machine, new ResearchState(catalog, request.sciencePacks), requesterOf(catalog, request.requesterId));
  const { groups, fromNetwork, refused } = planCells(request, recipes, catalog, !request.keepStock);
  const made = new Set(groups.filter(({ purpose }) => purpose === 'made').map(({ itemId }) => itemId));
  const taken = [...new Set(groups.flatMap(({ recipe }) => solidOf(recipe).map(({ itemId }) => itemId)))];
  const fluids = new Set(groups.flatMap(({ recipe }) => recipe.ingredients.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId)));
  return { brought: [...fromNetwork, ...fluids], made: [...made], next: taken.filter((itemId) => !made.has(itemId) && !fromNetwork.has(itemId)), refused };
}

/** Arms just fast enough for a machine, what its requester holds, and the crafts per second they allow. */
function workOf(group: Group, machine: MallMachine, arms: readonly EntityPrototype[], requester: LogisticChest, seconds: number, catalog: IGameDataCatalog): CellWork {
  const { recipe, amount } = group;
  const fullSpeed = machine.craftingSpeed / recipe.craftTimeSec;
  const solid = solidOf(recipe);
  const perCraft = solid.reduce((sum, ingredient) => sum + ingredient.amount, 0);
  const input = solid.length ? enoughArm(arms, fullSpeed * perCraft, (arm) => armRate(arm, solid.length)) : undefined;
  const fed = input ? Math.min(fullSpeed, armRate(input, solid.length) / perCraft) : fullSpeed;
  const output = enoughArm(arms, fed * amount, (arm) => armRate(arm, 1));
  const enough = group.purpose === 'stock' ? Math.ceil(group.items / amount * heldShare) : Infinity;
  let crafts = Math.max(leastRequestCrafts, Math.min(enough, Math.ceil(seconds * fullSpeed - mallEpsilon)));
  while (crafts > 1 && requestSlots(requestFor(recipe, crafts), catalog) > requester.container.inventorySize) crafts--;
  const fluid = recipe.ingredients.find(({ isFluid }) => isFluid);
  return {
    group, output, craftsPerSecond: Math.min(fed, armRate(output, 1) / amount), requests: requestFor(recipe, crafts),
    ...(input && { input }), ...(fluid && { fluid: { itemId: fluid.itemId, amount: fluid.amount } })
  };
}

/** Machines of every material of `make`: enough to keep up with the slowest chest, or with a sensible time. */
function countMakers(works: readonly CellWork[], request: RobotMallRequest): void {
  const busy = ({ group, craftsPerSecond }: CellWork) => group.items / (group.amount * craftsPerSecond);
  const seconds = Math.max(sensibleSeconds, ...works.filter(({ group }) => group.purpose !== 'made').map(busy));
  for (const work of works) {
    if (work.group.purpose !== 'made') continue;
    work.group.machines = request.make!.find(({ itemId }) => itemId === work.group.itemId)!.machines
      ?? Math.min(mostMakers, Math.max(1, Math.ceil(busy(work) / seconds - mallEpsilon)));
  }
}

/** The group that gives an item to the machines that take it. */
function giversOf(works: readonly CellWork[], fromNetwork: ReadonlySet<string>): Map<string, number> {
  const givers = new Map<string, number>();
  for (const [at, { group }] of works.entries()) {
    if (!fromNetwork.has(group.itemId) && (group.purpose !== 'stock' || !givers.has(group.itemId))) givers.set(group.itemId, at);
  }
  return givers;
}

/** Everything about the robots that does not depend on the layout. */
interface Fleet {
  rates: RobotRates;
  roboport: Roboport;
}

interface Transport {
  /** Seconds until the chest of each group is full. */
  seconds: Array<number | undefined>;
  fullAfter: number;
  /** All the energy of the robots until the mall is full, kJ. */
  energyKJ: number;
  robots: number;
}

/** Power the chargers of some roboports give back before queues build up, kW: a smaller part of it in a large fleet. */
function chargersPower(count: number, { rates, roboport: { roboport } }: Fleet): number {
  const all = count * roboport.chargingKW * roboport.chargingStations;
  const isLarge = robotsFor(chargingLoad.mixed * all, rates, roboport.chargingKW, fleetSafety) > largeFleet;
  return all * (isLarge ? chargingLoad.large : chargingLoad.mixed);
}

/** Follows every delivery of the finished layout: what it costs the robots and how long it takes with so many roboports. */
function transportOf(works: readonly CellWork[], laid: Laid, fleet: Fleet, fromNetwork: ReadonlySet<string>, count: number, catalog: IGameDataCatalog): Transport {
  const { rates, roboport } = fleet;
  const givers = giversOf(works, fromNetwork);
  const source = { x: laid.width / 2, y: -sourceDistance };
  // The roboports of the player are not known: as good as in the middle of the mall.
  const ports = laid.ports.length ? laid.ports : [{ x: laid.width / 2, y: laid.height / 2 }];
  const places = works.map((work) => laid.cells.get(work)!);
  const groups = works.map(({ group, requests, craftsPerSecond }, at): TransportGroup => {
    const { machines, recipe, amount, purpose, stacks } = group;
    const solid = solidOf(recipe);
    const deliveries = places[at]!.flatMap(({ requester }) => solid.map(({ itemId, amount: perCraft }): Delivery => {
      const from = givers.has(itemId) ? places[givers.get(itemId)!]!.map(({ chest }) => chest) : [source];
      return { itemId, ratePerSecond: perCraft / machines, to: requester, from: from.map((point) => ({ ...point, share: 1 / from.length })) };
    }));
    return {
      craftsPerSecond: craftsPerSecond * machines, amount, isStock: purpose === 'stock',
      heldCrafts: machines * Math.min(...requests.map(({ itemId, count: items }) => items / solid.find((ingredient) => ingredient.itemId === itemId)!.amount), Infinity),
      energyPerCraftKJ: deliveries.length ? fleetNeed(deliveries, ports, rates, roboport.roboport).chargingKW : 0,
      from: solid.flatMap(({ itemId, amount: perCraft }) => (givers.has(itemId) ? [{ giver: givers.get(itemId)!, amount: perCraft }] : [])),
      room: (stacks ?? machines) * stackSizeOf(catalog, group.itemId)
    };
  }).map((group) => (Number.isFinite(group.heldCrafts) ? group : { ...group, heldCrafts: 0 }));
  const capacity = chargersPower(count, fleet);
  const seconds = transportTimes(groups, capacity);
  const working = groups.reduce((sum, { craftsPerSecond, energyPerCraftKJ }) => sum + craftsPerSecond * energyPerCraftKJ, 0);
  return {
    seconds, fullAfter: Math.max(...seconds.map((value) => value ?? 0)),
    energyKJ: groups.reduce((sum, { amount, energyPerCraftKJ, heldCrafts }, at) => sum + (works[at]!.group.items / amount + heldCrafts) * energyPerCraftKJ, 0),
    robots: robotsFor(Math.min(capacity, working), rates, roboport.roboport.chargingKW, fleetSafety)
  };
}

interface Row {
  cells: CellWork[];
  fluidId?: string;
}

/** Rows of cells in the order the player asked for, helpers after them. Machines with the same fluid share rows, at the end where their pipe comes in. */
function rowsOf(works: readonly CellWork[], rowLength: number): Row[] {
  const cells = works.flatMap((work) => Array.from({ length: work.group.machines }, () => work));
  const dry = cells.filter(({ fluid }) => !fluid);
  const wet: Row[] = [];
  for (const fluidId of new Set(cells.flatMap(({ fluid }) => fluid?.itemId ?? []))) {
    const own = cells.filter(({ fluid }) => fluid?.itemId === fluidId);
    for (let from = 0; from < own.length; from += rowLength) {
      const taken = own.slice(from, from + rowLength);
      const room = rowLength - taken.length;
      wet.push({ cells: [...room ? dry.splice(-room) : [], ...taken], fluidId });
    }
  }
  const rows: Row[] = [];
  for (let from = 0; from < dry.length; from += rowLength) rows.push({ cells: dry.slice(from, from + rowLength) });
  return [...rows, ...wet];
}

/** Everything of the catalog a mall on robots is built of. */
interface Parts {
  machine: MallMachine;
  requester: LogisticChest;
  /** Chest of the stock. */
  chest: EntityPrototype;
  /** Chest of what other machines take. */
  provider: LogisticChest;
  roboport?: Roboport;
}

interface Laid {
  entities: CodecPlacedEntity[];
  width: number;
  height: number;
  connections: Array<[number, number]>;
  /** The chests of every machine of a group. */
  cells: Map<CellWork, Array<{ tx: number; ty: number; chest: Point; requester: Point }>>;
  /** Centres of the roboports. */
  ports: Point[];
  pipes: MallSupply[];
}

/**
 * Rows that one band of roboports serves above and below it, so that every chest lies in a logistic area and the next band joins
 * the network.
 */
function bandReach(radius: number, portHeight: number, rowPitch: number): { above: number; below: number } {
  const above = Math.floor((radius - portHeight / 2 + 0.5) / rowPitch);
  const below = Math.floor((radius - portHeight / 2 - aisle - outRow - 0.5) / rowPitch) + 1;
  const most = Math.floor((2 * radius - portHeight - aisle) / rowPitch);
  if (above < 0 || below < 1 || most < 1) throw new MallRequestError('MALL_ROBOPORT_UNSUITABLE', 'The logistic area of the roboport is smaller than a row of the mall');
  return { above: Math.min(above, most - 1), below: Math.min(below, most) };
}

/** The whole mall with one kind of pole and at least `least` roboports, if it has any, or why this pole does not fit. */
function layRows(rows: readonly Row[], least: number, { machine, requester, chest, provider, roboport }: Parts, pole: EntityPrototype, catalog: IGameDataCatalog): Laid | string {
  const size = getEntityFootprint(machine, 'N');
  const pitch = size.width + besideMachine;
  const rowPitch = size.height + aisle;
  const grid = new TileGrid(catalog);
  const reach = Math.floor(pole.wireReach!);
  const connections: Array<[number, number]> = [];
  const extra = new Map<number, { bar: number } | { requestFilters: LogisticRequestFiltersDTO }>();
  const cellsOf: Laid['cells'] = new Map();
  const portCenters: Point[] = [];
  /** Poles of each row of cells and of each band of roboports, in the order of their rows. */
  const poleGroups: PlacedEntity[][] = [];
  const pipeRows: Array<{ ty: number; itemId: string; users: Array<{ tx: number; work: CellWork }> }> = [];
  const cellsWidth = Math.max(...rows.map(({ cells }) => cells.length)) * pitch;
  let width = cellsWidth;
  let ty = 0;

  const putPole = (tx: number, row: number, powered: readonly PlacedEntity[]): PlacedEntity | string => {
    const missed = powered.find((entity) => !poleCoversEntity(pole, { tx, ty: row, dir: 'N' }, catalog.getEntity(entity.prototypeId), entity));
    return missed ? `its supply area does not cover the ${missed.prototypeId}` : grid.place({ prototypeId: pole.id, tx, ty: row, dir: 'N' });
  };

  const layBand = ({ id }: Roboport, ports: { width: number; height: number }, count: number): string | undefined => {
    const poles: PlacedEntity[] = [];
    for (let at = 0; at < count; at++) {
      const tx = Math.max(0, Math.floor((at + 0.5) * cellsWidth / count - ports.width / 2));
      const entity = grid.place({ prototypeId: id, tx, ty, dir: 'N' });
      const placed = putPole(tx + ports.width, ty + 1, [entity]);
      if (typeof placed === 'string') return placed;
      poles.push(placed);
      portCenters.push({ x: tx + ports.width / 2, y: ty + ports.height / 2 });
      width = Math.max(width, tx + ports.width + 1);
    }
    poleGroups.push(...poles.map((own) => [own]));
    ty += ports.height + aisle;
    return undefined;
  };

  const layRow = ({ cells, fluidId }: Row): string | undefined => {
    const poles: PlacedEntity[] = [];
    const users: Array<{ tx: number; work: CellWork }> = [];
    for (const [at, work] of cells.entries()) {
      const { group, input, output, requests, fluid } = work;
      const tx = at * pitch;
      const armX = tx + size.width;
      const put = (prototypeId: string, x: number, row: number, dir: CardinalDir) => grid.place({ prototypeId, tx: x, ty: ty + row, dir });
      const powered = [grid.place({ prototypeId: machine.id, tx, ty, dir: 'N', recipeId: group.recipe.id })];
      // An arm faces what it takes.
      if (input) {
        powered.push(put(input.id, armX, inRow, 'E'));
        extra.set(put(requester.id, armX + 1, inRow, 'N').id, { requestFilters: requestSection(requests) });
      }
      powered.push(put(output.id, armX, outRow, 'W'));
      const full = put(group.stacks === undefined ? provider.id : chest.id, armX + 1, outRow, 'N');
      extra.set(full.id, { bar: group.stacks ?? 1 });
      cellsOf.set(work, [...cellsOf.get(work) ?? [], { tx: full.tx, ty: full.ty, chest: centerOf(full.tx, full.ty), requester: centerOf(armX + 1, ty + inRow) }]);
      if (fluid) users.push({ tx: tx + getActiveFluidPorts(machine, group.recipe, 'N')[0]!.dx, work });
      const placed = putPole(armX + 1, ty + poleRow, powered);
      if (typeof placed === 'string') return placed;
      const last = poles.at(-1);
      if (last && placed.tx - last.tx > reach) return `its wires are too short for ${pitch} tiles`;
      if (last) connections.push([last.id, placed.id]);
      poles.push(placed);
    }
    poleGroups.push(poles);
    if (fluidId !== undefined) pipeRows.push({ ty: ty - 1, itemId: fluidId, users });
    ty += rowPitch;
    return undefined;
  };

  const ports = roboport && getEntityFootprint(roboport, 'N');
  const served = roboport && bandReach(roboport.roboport.logisticsRadius, ports!.height, rowPitch);
  /** Roboports of one band: as many as cover the width, and no more than fit with their poles. */
  const covering = roboport ? Math.ceil(cellsWidth / (2 * roboport.roboport.logisticsRadius)) : 0;
  const fitting = ports ? Math.max(covering, Math.floor(cellsWidth / (ports.width + 1))) : 0;
  const bands = served ? Math.min(rows.length, Math.max(Math.ceil(rows.length / (served.above + served.below)), Math.ceil(least / fitting))) : 1;
  const inBand = (band: number) => Math.min(fitting, Math.max(covering, Math.floor((band + 1) * least / bands) - Math.floor(band * least / bands)));
  // The pipe of the first row needs a row above it, unless roboports stand there.
  if (rows[0]!.fluidId !== undefined && !(served && Math.floor(rows.length / bands) < 2)) ty = aisle;
  for (let band = 0; band < bands; band++) {
    const own = rows.slice(Math.floor(band * rows.length / bands), Math.floor((band + 1) * rows.length / bands));
    const above = served ? Math.min(served.above, Math.floor(own.length / 2)) : own.length;
    for (const [at, row] of own.entries()) {
      const failed = (roboport && at === above ? layBand(roboport, ports!, inBand(band)) : undefined) ?? layRow(row);
      if (failed !== undefined) return failed;
    }
  }

  const pipes = pipeRows.map(({ ty: row, itemId, users }): MallSupply => {
    layPipe(grid, users.map(({ tx }) => tx), row, width, catalog);
    return {
      itemId, isFluid: true, offset: row, ratePerSecond: users.reduce((sum, { work }) => sum + work.craftsPerSecond * work.fluid!.amount, 0),
      total: users.reduce((sum, { work: { group, fluid } }) => sum + Math.ceil(group.items / group.amount - mallEpsilon) * fluid!.amount / group.machines, 0)
    };
  });

  // Every group hangs on the nearest pole of those before it.
  const joined = [...poleGroups[0]!];
  for (const group of poleGroups.slice(1)) {
    let best: { from: PlacedEntity; to: PlacedEntity; distance: number } | undefined;
    for (const from of joined) {
      for (const to of group) {
        const distance = (from.tx - to.tx) ** 2 + (from.ty - to.ty) ** 2;
        if (!best || distance < best.distance) best = { from, to, distance };
      }
    }
    try {
      connectPoles(grid, best!.from, best!.to, reach, connections);
    } catch {
      return 'its wires are too short from one row to the next';
    }
    joined.push(...group);
  }
  const bounds = grid.getBounds();
  return {
    entities: grid.getEntities().map((entity): CodecPlacedEntity => ({ ...entity, ...extra.get(entity.id) })), width: bounds.width, height: bounds.height,
    connections, cells: cellsOf, ports: portCenters, pipes
  };
}

/** A pipe from the east edge to every column of `at`, where it touches the machine below; underground between them. */
function layPipe(grid: TileGrid, at: readonly number[], ty: number, width: number, catalog: IGameDataCatalog): void {
  const { pipe, toGround } = pipeParts(catalog);
  const put = (prototypeId: string, tx: number, dir: CardinalDir) => grid.place({ prototypeId, tx, ty, dir });
  let from = width;
  for (const to of [...at].sort((a, b) => b - a)) {
    while (from - to > 2) {
      put(toGround.id, from - 1, 'E');
      from = Math.max(from - 1 - toGround.maxUndergroundDistance!, to + 1);
      put(toGround.id, from, 'W');
    }
    if (from - to === 2) put(pipe.id, from - 1, 'N');
    put(pipe.id, to, 'N');
    from = to;
  }
}

/** The chest of the stock. Robots take from a provider; they leave alone what lies in a buffer chest without requests, and in an ordinary one. */
function stockChest(request: RobotMallRequest, provider: LogisticChest, catalog: IGameDataCatalog): { chest: EntityPrototype; slots: number; servesStock: boolean } {
  const { chestId, keepStock = false } = request;
  const mode = chestId === undefined ? undefined : catalog.getEntity(chestId).container?.logisticMode;
  if (chestId === undefined || mode === bufferMode) {
    const chest = keepStock || mode === bufferMode ? select('MALL_CHEST_UNSUITABLE', () => selectLogisticChest(catalog, bufferMode, chestId)) : provider;
    return { chest, slots: chest.container.inventorySize, servesStock: chest === provider };
  }
  const chest = selectMallChest(catalog, new ResearchState(catalog, request.sciencePacks), 1, chestId);
  // Robots carry everything out of an active provider, so it would never fill up.
  if (!isMallChest(chest) || (mode !== undefined && (mode !== passiveProviderMode || keepStock))) {
    throw new MallRequestError('MALL_CHEST_UNSUITABLE', `${chestId} does not keep the stock of a mall on robots`);
  }
  return { chest, slots: chest.container.inventorySize, servesStock: mode === passiveProviderMode };
}

/**
 * A mall on robots: every machine has a requester for its ingredients and a chest with a limit for its product. No belt limits
 * how many materials an item has, and every cell works alone: what one machine needs of another's product, robots bring it.
 */
export function buildRobotMall(request: RobotMallRequest, catalog: IGameDataCatalog): RobotMall {
  const machine = selectMallMachine(catalog, request.machineId);
  const research = new ResearchState(catalog, request.sciencePacks);
  const seconds = request.requestSeconds ?? usualRequestSeconds;
  if (!(Number.isFinite(seconds) && seconds > 0)) throw new MallRequestError('MALL_REQUEST_TIME', `A requester holds ingredients for a positive time, not for ${seconds} s`);
  const requester = requesterOf(catalog, request.requesterId);
  const provider = select('MALL_CHEST_UNSUITABLE', () => selectLogisticChest(catalog, passiveProviderMode));
  const roboport = request.roboports ? select('MALL_ROBOPORT_UNSUITABLE', () => selectRoboport(catalog)) : undefined;
  const { chest, slots, servesStock } = stockChest(request, provider, catalog);

  const { groups, fromNetwork, refused } = planCells(request, new RobotRecipes(catalog, machine, research, requester), catalog, servesStock);
  const tooMany = groups.find(({ stacks }) => (stacks ?? 0) > slots);
  if (tooMany) throw new MallRequestError('MALL_LIMIT', `${chest.id} has ${slots} slots, not ${tooMany.stacks}`);
  if (!groups.length) throw new MallRequestError('MALL_EMPTY', 'None of the chosen items can be made here');
  const arms = mallArms(catalog, research, 1, request.inserterId);
  const works = groups.map((group) => workOf(group, machine, arms, requester, seconds, catalog));
  countMakers(works, request);

  const rank = new Map(request.items.map(({ itemId }, index) => [itemId, index]));
  const place = ({ group }: CellWork) => (group.purpose === 'stock' ? rank.get(group.itemId)! : request.items.length);
  const ordered = [...works].sort((a, b) => place(a) - place(b));
  const size = getEntityFootprint(machine, 'N');
  const cellCount = works.reduce((sum, { group }) => sum + group.machines, 0);
  const square = Math.ceil(Math.sqrt(cellCount * (size.height + aisle) / (size.width + besideMachine)));
  // A pipe may not be longer than the game lets one fluid segment be.
  const longest = works.some(({ fluid }) => fluid) ? Math.floor((catalog.fluidSegmentLimit ?? Infinity) / (size.width + besideMachine)) : Infinity;
  const rows = rowsOf(ordered, Math.max(1, Math.min(longest, Math.floor(request.rowLength ?? square))));
  const fleet: Fleet = {
    rates: robotRates(select('MALL_ROBOT_UNSUITABLE', () => selectLogisticRobot(catalog)), robotBonuses(catalog, request.researched)),
    roboport: roboport ?? select('MALL_ROBOPORT_UNSUITABLE', () => selectRoboport(catalog))
  };
  const most = Math.max(1, Math.ceil(cellCount / machinesPerRoboport));
  const parts = { machine, requester, chest, provider, ...(roboport && { roboport }) };
  const failures: string[] = [];
  for (const pole of mallPoles(catalog, research, request.poleId)) {
    let laid = layRows(rows, 1, parts, pole, catalog);
    if (typeof laid === 'string') {
      failures.push(`${pole.id}: ${laid}`);
      continue;
    }
    const goal = Math.max(sensibleSeconds, patience * transportOf(works, laid, fleet, fromNetwork, Infinity, catalog).fullAfter);
    let count = Math.max(1, laid.ports.length);
    let transport = transportOf(works, laid, fleet, fromNetwork, count, catalog);
    // More roboports move the rows apart, so each number is tried on its own layout.
    while (transport.fullAfter > goal && count < most) {
      const stretched = Number.isFinite(transport.fullAfter) ? Math.floor(count * transport.fullAfter / goal) : 2 * count;
      const next: Laid | string = roboport ? layRows(rows, Math.min(most, Math.max(count + 1, stretched)), parts, pole, catalog) : laid;
      const had: number = roboport && typeof next !== 'string' ? next.ports.length : Math.min(most, Math.max(count + 1, stretched));
      if (typeof next === 'string' || had <= count) break;
      laid = next;
      count = had;
      transport = transportOf(works, laid, fleet, fromNetwork, count, catalog);
    }
    return describe(request, {
      laid, works, machine, requester, chest, pole, fromNetwork, refused, rank, transport, roboports: count, isSlow: transport.fullAfter > goal, roboport: fleet.roboport
    }, catalog);
  }
  throw new MallRequestError('MALL_POLE_UNSUITABLE', `No pole fits the ${machine.id}: ${failures.join('; ')}`);
}

interface Built {
  laid: Laid;
  works: readonly CellWork[];
  machine: MallMachine;
  requester: LogisticChest;
  chest: EntityPrototype;
  pole: EntityPrototype;
  fromNetwork: ReadonlySet<string>;
  refused: MallRefusal[];
  rank: ReadonlyMap<string, number>;
  transport: Transport;
  /** Roboports of the mall, or those the network needs. */
  roboports: number;
  /** Even with them robots hold the machines up. */
  isSlow: boolean;
  roboport: Roboport;
}

/** The finished mall with its numbers and its description. */
function describe(
  request: RobotMallRequest, { laid, works, machine, requester, chest, pole, fromNetwork, refused, rank, transport, roboports, isSlow, roboport }: Built, catalog: IGameDataCatalog
): RobotMall {
  const stock = works.flatMap((work, at): MallStock[] => {
    const { itemId, stacks } = work.group;
    const { tx, ty } = laid.cells.get(work)![0]!;
    return stacks === undefined ? [] : [{ itemId, tx, ty, stacks, count: stacks * stackSizeOf(catalog, itemId), fullAfterSeconds: transport.seconds[at]! }];
  }).sort((a, b) => a.fullAfterSeconds - b.fullAfterSeconds || rank.get(a.itemId)! - rank.get(b.itemId)!);
  const needs = [...fromNetwork].map((itemId): RobotMallNeed => {
    let held = 0;
    let total = 0;
    for (const { group, requests } of works) {
      const { amount } = group.recipe.ingredients.find((ingredient) => ingredient.itemId === itemId) ?? { amount: 0 };
      held += group.machines * (requests.find((entry) => entry.itemId === itemId)?.count ?? 0);
      total += Math.ceil(group.items / group.amount - mallEpsilon) * amount;
    }
    return { itemId, held, total };
  }).sort((a, b) => b.total - a.total || (a.itemId < b.itemId ? -1 : 1));
  const made = works.flatMap(({ group }) => (group.purpose === 'made' ? [{ itemId: group.itemId, machines: group.machines }] : []));
  const machineCount = works.reduce((sum, { group }) => sum + group.machines, 0);
  const powerKW = laid.entities.reduce((sum, { prototypeId }) => {
    const { electricPowerKW = 0, electricDrainKW = 0 } = catalog.getEntity(prototypeId);
    return sum + electricPowerKW + electricDrainKW;
  }, laid.ports.length * roboport.roboport.chargingStations * roboport.roboport.chargingKW);
  const { fullAfter: fullAfterSeconds, robots } = transport;
  if (!Number.isFinite(fullAfterSeconds)) throw new MallRequestError('MALL_STALLED', `The chest of ${stock.at(-1)!.itemId} never fills up`);
  const hasPorts = laid.ports.length > 0;
  const id = 'mall';
  const warn = (code: string, message: string): ValidationIssue => ({ code, severity: 'warning', blockId: id, message });
  const issues = [
    warn('MALL_ROBOTS_CALCULATED', 'The time to fill the chests is calculated for robots that carry the materials from chests beside the mall'),
    hasPorts ? warn('MALL_ROBOTS_FLEET', `Put ${robots} logistic robots into the roboports, the blueprint brings none`)
      : warn('MALL_ROBOTS_NETWORK', `The mall has no roboports: the network around it must have ${robots} logistic robots and ${roboports} roboports to spare`),
    ...(isSlow ? [warn('MALL_ROBOTS_SLOW', 'Robots hold the machines up: research robot speed and cargo size, or bring more materials ready')] : [])
  ];
  const inputs = laid.pipes.map(({ itemId, offset, ratePerSecond }, index): PortSpec =>
    ({ id: `mall-pipe-${index + 1}-${itemId}`, itemId, isFluid: true, laneCount: 1, side: 'right', offsetTile: offset, ratePerSec: ratePerSecond }));
  const first = request.items.find(({ itemId }) => stock.some((entry) => entry.itemId === itemId))!.itemId;
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      id, label: `Mall: ${nameOfId(first)}${stock.length > 1 ? ` and ${stock.length - 1} more` : ''}`, width: laid.width, height: laid.height, entities: laid.entities,
      inputs, outputs: [], powerConnections: laid.connections,
      description: plainWords([
        ...flowLines({
          bring: needs.length ? `by robots ${needs.map(({ itemId }) => idWords(itemId)).join(', ')}` : 'nothing by robots',
          get: stock.length > 1 ? `${stock.length} kinds of items, each in its own chest` : idWords(stock[0]!.itemId)
        }),
        `${machineCount} × ${machine.id}, ${stock.length} chests with a limit: ${stock.map(({ itemId, stacks }) => `${itemId} ${stacks}`).join(', ')} stacks.`,
        ...(inputs.length ? [`Pipes on the east edge: ${inputs.map(({ itemId, ratePerSec, offsetTile }) => `${itemId} ${round(ratePerSec)}/s in row ${offsetTile! + 1}`).join(', ')}.`] : []),
        ...(made.length ? [`Made here: ${made.map(({ itemId, machines }) => `${itemId} by ${machines} × ${machine.id}`).join(', ')}.`] : []),
        `Peak power ${round(powerKW / 1000)} MW. All chests are full after about ${Math.ceil(fullAfterSeconds / 60)} min.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n'), catalog)
    }, catalog),
    machineId: machine.id, machineCount, helperCount: works.filter(({ group }) => group.purpose === 'part').length, chestId: chest.id, requesterId: requester.id, poleId: pole.id,
    roboportCount: laid.ports.length, robots, ...(!hasPorts && { roboportsNeeded: roboports }), stock, needs, pipes: laid.pipes, made, refused, fullAfterSeconds, powerKW, issues
  };
}
