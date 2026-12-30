import type { IGameDataCatalog } from '@fbs/ir';

/** Locomotives in front, wagons, locomotives at the back that face the other way. Only the front ones pull. */
export interface TrainConsist {
  readonly front: number;
  readonly wagons: number;
  readonly rear: number;
}

/** Forces of one kind of rail vehicle, in the units of the prototypes of the game. */
export interface RailStockForces {
  readonly frictionForce: number;
  readonly brakingForce: number;
}

/**
 * What moves a train and is not in the catalogue. Weights, the power and the top speed come from `getRailway`; the rest
 * is here, so that the engine has no numbers of the game of its own.
 */
export interface TrainPhysics {
  readonly locomotive: RailStockForces & { readonly airResistance: number; readonly fuelSlots: number };
  readonly wagon: RailStockForces;
  readonly fuel: {
    readonly itemId: string;
    readonly accelerationMultiplier: number;
    readonly topSpeedMultiplier: number;
    readonly stackSize: number;
  };
  /** Sum of the researched bonuses: 0 without research. */
  readonly brakingBonus: number;
}

/** Times in seconds, distances in tiles. */
export interface TrainMotion {
  readonly consist: TrainConsist;
  readonly tiles: number;
  /** From standing to standing. */
  tripSeconds(distance: number): number;
  /** From standing until the front has covered a distance, without braking. */
  coverSeconds(distance: number): number;
  /** Energy that each pulling locomotive burns on a trip between two stops. */
  tripEnergyMJ(distance: number): number;
}

const TICKS_PER_SECOND = 60;
/**
 * The last centimetres of a trip: the train no longer brakes at the full force but creeps up to the stop. Measured in
 * Factorio 2.1.25 on 120 trips: about 10 ticks more than at constant braking for 1-1 to 2-4, coal to nuclear fuel.
 */
const CREEP_TICKS = 10;

export const trainName = ({ front, wagons, rear }: TrainConsist): string => [front, wagons, ...(rear ? [rear] : [])].join('-');

export function trainLengthTiles({ front, wagons, rear }: TrainConsist, catalog: IGameDataCatalog): number {
  return requireLocomotive(catalog).lengthTiles * (front + wagons + rear);
}

function requireLocomotive(catalog: IGameDataCatalog) {
  const stock = (catalog.listRailways?.() ?? []).find(({ type }) => type === 'locomotive')?.rollingStock;
  if (!stock?.maxPowerKW || !stock.maxSpeedTilesPerSecond) throw new Error('Catalog has no locomotive with a power and a top speed');
  return { ...stock, maxPowerKW: stock.maxPowerKW, maxSpeedTilesPerSecond: stock.maxSpeedTilesPerSecond };
}

/**
 * Motion of a train the way the game moves it, tick by tick: friction, then the push of the locomotives, then the air.
 * Braking is constant. Cargo has no weight.
 */
export function createTrainMotion(
  consist: TrainConsist, wagonId: string, physics: TrainPhysics, catalog: IGameDataCatalog
): TrainMotion {
  const { front, wagons, rear } = consist;
  for (const count of [front, wagons, rear]) if (!Number.isSafeInteger(count) || count < 0) throw new Error(`Invalid train: ${trainName(consist)}`);
  if (!front) throw new Error('A train needs a locomotive in front');
  const engine = requireLocomotive(catalog);
  const wagon = catalog.getRailway?.(wagonId)?.rollingStock;
  if (!wagon) throw new Error(`Unknown wagon: ${wagonId}`);
  const { locomotive, fuel, brakingBonus } = physics;
  const engines = front + rear;
  const weight = engine.weight * engines + wagon.weight * wagons;
  const friction = (locomotive.frictionForce * engines + physics.wagon.frictionForce * wagons) / weight;
  const brake = friction + (locomotive.brakingForce * engines + physics.wagon.brakingForce * wagons) * (1 + brakingBonus) / weight;
  const push = front * (engine.maxPowerKW / TICKS_PER_SECOND) * fuel.accelerationMultiplier / weight;
  const drag = 1 - locomotive.airResistance / (weight / 1000);
  const top = engine.maxSpeedTilesPerSecond / TICKS_PER_SECOND * fuel.topSpeedMultiplier;
  if (!(push > friction) || !(brake > 0)) throw new Error(`The train ${trainName(consist)} cannot move`);

  /** Speed and distance after every tick from rest; grows on demand and ends when the speed stays the same. */
  const speeds = [0];
  const distances = [0];
  let steady = false;
  const extend = (): boolean => {
    if (steady) return false;
    const speed = speeds[speeds.length - 1]!;
    const following = Math.min(top, (Math.max(0, speed - friction) + push) * drag);
    if (following - speed < 1e-7) {
      steady = true;
      return false;
    }
    speeds.push(following);
    distances.push(distances[distances.length - 1]! + following);
    return true;
  };
  const brakingTiles = (speed: number) => speed * speed / (2 * brake);
  /** Ticks with the engine on and the speed at their end; the cruise at a steady speed comes on top. */
  const drive = (distance: number, stops: boolean) => {
    if (!(distance >= 0) || !Number.isFinite(distance)) throw new Error(`Invalid distance: ${distance}`);
    let tick = 0;
    while (tick + 1 < speeds.length || extend()) {
      if (distances[tick + 1]! + (stops ? brakingTiles(speeds[tick + 1]!) : 0) > distance) return { tick, speed: speeds[tick]!, cruise: 0 };
      tick++;
    }
    const speed = speeds[tick]!;
    return { tick, speed, cruise: (distance - distances[tick]! - (stops ? brakingTiles(speed) : 0)) / speed };
  };
  /** Part of the full power that holds the steady speed. */
  const holding = () => Math.min(1, (speeds[speeds.length - 1]! / drag - speeds[speeds.length - 1]! + friction) / push);
  return {
    consist, tiles: engine.lengthTiles * (engines + wagons),
    tripSeconds(distance) {
      if (distance === 0) return 0;
      const { tick, speed, cruise } = drive(distance, true);
      return (tick + cruise + speed / brake + CREEP_TICKS) / TICKS_PER_SECOND;
    },
    coverSeconds(distance) {
      const { tick, speed, cruise } = drive(distance, false);
      const rest = cruise || !speed ? 0 : (distance - distances[tick]!) / speed;
      return (tick + cruise + rest) / TICKS_PER_SECOND;
    },
    tripEnergyMJ(distance) {
      const { tick, cruise } = drive(distance, true);
      return (tick + (cruise && cruise * holding())) * engine.maxPowerKW / TICKS_PER_SECOND / 1000;
    }
  };
}
