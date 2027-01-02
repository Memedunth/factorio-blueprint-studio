import type { ContainerProfile, EntityPrototype, IGameDataCatalog, RoboportProfile, RobotPrototype } from '@fbs/ir';
import type { LogisticRequestFiltersDTO } from '../codec/blueprintCodec.js';
import { inserterReach, isInserter, mixedInserterEfficiency } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';

/** The request cannot be built; `code` is stable for the UI, the message explains what to change. */
export class RobotRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'RobotRequestError';
  }
}

export const robotEpsilon = 1e-9;

/**
 * Machines of one factory. The work grows with the square of this number, through the flights from every provider to every
 * requester. Busy recipes stop far below it, where the roboports no longer fit beside the machines; only slow ones come near.
 */
export const mostRobotMachines = 16_000;

/** Roboport with its logistic area and chargers. */
export type Roboport = EntityPrototype & { roboport: RoboportProfile };
/** A one-tile chest of the logistic network. */
export type LogisticChest = EntityPrototype & { container: ContainerProfile & { logisticMode: string } };

/** Logistic modes the factory uses, as the catalog names them (`ContainerProfile.logisticMode`). */
export const requesterMode = 'requester';
export const passiveProviderMode = 'passive-provider';
/** Chests whose content robots take away: every provider mode of the game. */
export const providerModes: ReadonlySet<string> = new Set([passiveProviderMode, 'active-provider']);

/**
 * Robots spend time the model does not see: they wait for a dispatch, queue at chargers, fly detours to recharge and
 * do not always take the nearest provider. The fleet is sized this many times over the flight time that the model counts.
 */
export const fleetSafety = 1.5;
/**
 * How busy the chargers may be on paper. Measured in Factorio 2.1.28: above that, factories lost 6 to 22 % of their output to the queues
 * at the chargers (12 gears/s, 12 walls/s, 20 plastic bars/s, 3 fast belts/s), and more robots only made the queues longer. With one item for every requester
 * 63 % kept to the plan and 73 % did not; with several 61 % did and 62.5 % did not always. Large fleets never leave such a queue
 * again: with 957 to 1681 robots 59 to 62 % lost up to 46 % of the output, and 50 % kept to the plan.
 */
export const chargingLoad = { single: 0.63, mixed: 0.62, large: 0.5 } as const;
export const largeFleet = 600;
/**
 * A requester holds what it uses during this many robot round trips from its farthest source, so a delivery dispatched
 * when the stock falls below the request arrives before the machine runs dry.
 */
export const requestCover = 2;
/** On top of that, two crafts per machine: a machine starts the next craft while the robot is on its way. */
export const requestCrafts = 2;

/** Entities of the catalog in dataset order, filtered; `id` asks for one after the same check. */
function pick<T extends EntityPrototype>(
  catalog: IGameDataCatalog, fits: (entity: EntityPrototype) => entity is T, id: string | undefined, code: string, what: string
): T[] {
  if (id !== undefined) {
    const entity = catalog.getEntity(id);
    if (!fits(entity)) throw new RobotRequestError(code, `${id} is not ${what}`);
    return [entity];
  }
  const found = (catalog.listEntities?.() ?? []).filter(fits);
  if (!found.length) throw new RobotRequestError(code, `Catalog has no ${what}`);
  return found;
}

const oneTile = (entity: EntityPrototype) => {
  const { width, height } = getEntityFootprint(entity, 'N');
  return width === 1 && height === 1;
};

/** The one-tile chest of a logistic mode, or the requested one; ties go to dataset order. */
export function selectLogisticChest(catalog: IGameDataCatalog, mode: string, chestId?: string): LogisticChest {
  return pick(catalog, (entity): entity is LogisticChest => entity.container?.logisticMode === mode && oneTile(entity),
    chestId, 'ROBOTS_CHEST_UNSUITABLE', `a one-tile ${mode} chest`)[0]!;
}

/** An electric roboport with a logistic area and chargers, or the requested one. */
export function selectRoboport(catalog: IGameDataCatalog, roboportId?: string): Roboport {
  return pick(catalog, (entity): entity is Roboport => !!entity.roboport && entity.energySourceType === 'electric'
    && entity.roboport.logisticsRadius > 0 && entity.roboport.chargingStations > 0 && entity.roboport.chargingKW > 0,
  roboportId, 'ROBOTS_ROBOPORT_UNSUITABLE', 'a roboport with a logistic area and chargers')[0]!;
}

/** The logistic robot of the catalog, or the requested one. */
export function selectLogisticRobot(catalog: IGameDataCatalog, robotId?: string): RobotPrototype {
  const robots = (catalog.listRobots?.() ?? []).filter(({ kind, id }) => kind === 'logistic' && (robotId === undefined || id === robotId));
  const [robot] = robots;
  if (!robot) throw new RobotRequestError('ROBOTS_ROBOT_UNSUITABLE', robotId === undefined ? 'Catalog has no logistic robot' : `${robotId} is not a logistic robot`);
  if (!(robot.tilesPerSecond > 0 && robot.payload > 0)) throw new RobotRequestError('ROBOTS_ROBOT_UNSUITABLE', `${robot.id} has no speed or payload`);
  return robot;
}

/** Electric poles of one tile in dataset order, or only the requested one. */
export function robotPoleCandidates(catalog: IGameDataCatalog, poleId?: string): EntityPrototype[] {
  return pick(catalog, (entity): entity is EntityPrototype => entity.category === 'power-pole' && oneTile(entity)
    && (entity.powerSupplyRadius ?? 0) > 0 && (entity.wireReach ?? 0) > 0,
  poleId, 'ROBOTS_POLE_UNSUITABLE', 'a one-tile electric pole');
}

/** Electric arms of reach one that move items between chests and machines, slowest first; ties go to the ID. */
export function chestArms(catalog: IGameDataCatalog, inserterId?: string): EntityPrototype[] {
  // The catalog has no reach yet, so the engine's reach table stands in for it.
  const arms = pick(catalog, (entity): entity is EntityPrototype => isInserter(entity) && entity.energySourceType === 'electric'
    && inserterReach(entity.id) === 1 && (entity.directItemsPerSecond ?? 0) > 0,
  inserterId, 'ROBOTS_INSERTER_UNSUITABLE', 'an electric arm of reach one with a chest-to-chest rate');
  return [...arms].sort((a, b) => a.directItemsPerSecond! - b.directItemsPerSecond! || (a.id < b.id ? -1 : 1));
}

/** Items per second one arm moves between a chest and a machine; one arm carrying several items switches between them. */
export function armRate(arm: EntityPrototype, itemKinds: number): number {
  return (arm.directItemsPerSecond ?? 0) * (itemKinds > 1 ? mixedInserterEfficiency : 1);
}

/** What research changes: robot speed and cargo, as sums of the researched technologies' effects. */
export interface RobotBonuses {
  speed: number;
  payload: number;
}

export function robotBonuses(catalog: IGameDataCatalog, researched: readonly string[] = []): RobotBonuses {
  const set = new Set(researched);
  return {
    speed: catalog.getResearchBonus?.('worker-robot-speed', set) ?? 0,
    payload: catalog.getResearchBonus?.('worker-robot-storage', set) ?? 0
  };
}

/** A robot after research, in the units the fleet model uses. */
export interface RobotRates {
  tilesPerSecond: number;
  payload: number;
  energyPerTileKJ: number;
  energyPerSecondKW: number;
}

export function robotRates(robot: RobotPrototype, bonuses: RobotBonuses): RobotRates {
  return {
    tilesPerSecond: robot.tilesPerSecond * (1 + bonuses.speed),
    payload: robot.payload + bonuses.payload,
    energyPerTileKJ: robot.energyPerTileKJ,
    energyPerSecondKW: robot.energyPerSecondKW
  };
}

/** A point on the map in tiles: the centre of a chest or of a roboport. */
export interface Point {
  x: number;
  y: number;
}

/** Items a requester gets from a set of chests; `share` of each source sums to 1. */
export interface Delivery {
  itemId: string;
  ratePerSecond: number;
  to: Point;
  from: ReadonlyArray<Point & { share: number }>;
}

export interface FleetNeed {
  /** Robots in flight on average: trips per second times the time of one trip. */
  flyingRobots: number;
  /** Robots on a charger on average: the power they spend over the power of one charger. */
  chargingRobots: number;
  /** Power the fleet spends and the chargers give back, kW. */
  chargingKW: number;
  /** Robots to put into the network: both of the above, `fleetSafety` times over. */
  robots: number;
  /** Roboports whose chargers are at most `chargingLoad` busy. */
  roboports: number;
}

// Not `hypot`: the specification lets engines approximate it, while `Math.sqrt` is correctly rounded and the sum of
// squares of half-integer offsets is exact, so every engine gets the same fleet.
const distance = (a: Point, b: Point) => {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
};

/** Roboports that stand in one square of the plane, by their index. */
interface RoboportSquare {
  row: number;
  column: number;
  ports: number[];
}

/**
 * Roboports by squares of one and a half radiuses. A roboport that reaches a point stands in one of the nine squares around it,
 * and roboports of one square always join. A large factory has thousands of roboports, and every shelf width asks about all its chests.
 */
export class RoboportSquares {
  readonly all: RoboportSquare[] = [];
  private readonly rows = new Map<number, Map<number, RoboportSquare>>();
  private readonly side: number;

  constructor(private readonly roboports: readonly Point[], radius: number) {
    this.side = 1.5 * radius;
    roboports.forEach((port, index) => {
      const { row, column } = this.at(port);
      const squares = this.rows.get(row) ?? this.rows.set(row, new Map()).get(row)!;
      let square = squares.get(column);
      if (!square) {
        squares.set(column, square = { row, column, ports: [] });
        this.all.push(square);
      }
      square.ports.push(index);
    });
  }

  at({ x, y }: Point): { row: number; column: number } {
    return { row: Math.floor(y / this.side), column: Math.floor(x / this.side) };
  }

  /** Squares with roboports at most `span` rows and columns away. */
  around({ row, column }: { row: number; column: number }, span: number): RoboportSquare[] {
    const found: RoboportSquare[] = [];
    for (let y = row - span; y <= row + span; y++) {
      const squares = this.rows.get(y);
      for (let x = column - span; squares && x <= column + span; x++) {
        const square = squares.get(x);
        if (square) found.push(square);
      }
    }
    return found;
  }

  /** Distance from a point to the nearest roboport. */
  nearest(point: Point): number {
    const near = this.around(this.at(point), 1).flatMap(({ ports }) => ports.map((port) => distance(point, this.roboports[port]!)));
    const found = Math.min(...near);
    // A roboport outside the nine squares is at least one side away.
    return found <= this.side ? found : Math.min(...this.roboports.map((port) => distance(point, port)));
  }
}

/**
 * The fleet a set of deliveries keeps busy. A robot starts at the roboport nearest to the source, carries one payload to
 * the requester and returns to the roboport nearest to it; every tile costs `energyPerTileKJ` and every second in the
 * air `energyPerSecondKW`, which chargers give back at `chargingKW` per charging place.
 */
export function fleetNeed(deliveries: readonly Delivery[], roboports: readonly Point[], robot: RobotRates, roboport: RoboportProfile): FleetNeed {
  const squares = new RoboportSquares(roboports, roboport.logisticsRadius);
  // The deliveries of an item share their list of sources, and a large factory has millions of pairs.
  const fromSources = new Map<Delivery['from'], number[]>();
  let flyingRobots = 0;
  let chargingKW = 0;
  let busiestKW = 0;
  // With mixed requests one missing ingredient can stall a machine while robots fetch the other.
  // Reserve return trips across the shared fleet in that case. Single-item requesters can
  // reuse robots at the nearest port without reserving a return to the same source.
  const mixedRequests = new Set(deliveries.map(({ to }) => `${to.x},${to.y}`)).size < deliveries.length;
  for (const { ratePerSecond, to, from } of deliveries) {
    const trips = ratePerSecond / robot.payload;
    const fromTarget = squares.nearest(to);
    const toPorts = fromSources.get(from) ?? from.map((source) => squares.nearest(source));
    fromSources.set(from, toPorts);
    for (let index = 0; index < from.length; index++) {
      const source = from[index]!;
      const loaded = distance(source, to);
      const empty = toPorts[index]! + fromTarget;
      const tiles = loaded + (mixedRequests ? Math.max(loaded, empty) : empty);
      const seconds = tiles / robot.tilesPerSecond;
      flyingRobots += trips * source.share * seconds;
      chargingKW += trips * source.share * (tiles * robot.energyPerTileKJ + seconds * robot.energyPerSecondKW);
      // The robots of a busy requester fly back to the source all the same, so the chargers always have room for the return.
      busiestKW += trips * source.share * (loaded + Math.max(loaded, empty)) * (robot.energyPerTileKJ + robot.energyPerSecondKW / robot.tilesPerSecond);
    }
  }
  const chargingRobots = chargingKW / roboport.chargingKW;
  const robots = Math.ceil((flyingRobots + chargingRobots) * fleetSafety - robotEpsilon);
  const load = chargingLoad[robots > largeFleet ? 'large' : mixedRequests ? 'mixed' : 'single'];
  return {
    flyingRobots, chargingRobots, chargingKW, robots,
    roboports: Math.ceil(busiestKW / (load * roboport.chargingKW * roboport.chargingStations) - robotEpsilon)
  };
}

/** Items a requester asks for: enough for `requestCover` round trips from its farthest source plus `requestCrafts` crafts. */
export function requestCount(ratePerSecond: number, farthestTiles: number, robot: RobotRates, perCraft: number): number {
  const roundTrip = 2 * farthestTiles / robot.tilesPerSecond;
  return Math.max(1, Math.ceil(ratePerSecond * requestCover * roundTrip - robotEpsilon) + Math.ceil(requestCrafts * perCraft - robotEpsilon));
}

/** Square logistic area of a roboport: robots serve a chest whose centre lies in it. */
export function inLogisticArea(center: Point, radius: number, point: Point): boolean {
  return Math.abs(point.x - center.x) <= radius + robotEpsilon && Math.abs(point.y - center.y) <= radius + robotEpsilon;
}

/**
 * Two roboports join one network when their logistic areas overlap or touch (the game's connection distance defaults to
 * the logistic radius, and the catalog carries no other).
 */
export function roboportsJoin(a: Point, b: Point, radius: number): boolean {
  return Math.abs(a.x - b.x) <= 2 * radius + robotEpsilon && Math.abs(a.y - b.y) <= 2 * radius + robotEpsilon;
}

/** Requests of a chest in the form of the blueprint: one section, normal quality. */
export const requestSection = (requests: ReadonlyArray<{ itemId: string; count: number }>): LogisticRequestFiltersDTO => ({
  sections: [{
    index: 1,
    filters: requests.map(({ itemId, count }, index) => ({ index: index + 1, name: itemId, quality: 'normal', comparator: '=', count }))
  }]
});
