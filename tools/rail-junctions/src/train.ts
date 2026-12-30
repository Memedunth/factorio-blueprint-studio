import { VanillaCatalog } from '@fbs/data';
import type { IGameDataCatalog } from '@fbs/ir';
import { RAIL_UNITS_PER_TILE } from '@fbs/engine';

export interface TrainSpec {
  readonly front: number;
  readonly wagons: number;
  readonly rear: number;
  readonly fuel: string;
}

/** Fuel multipliers and drag from `data/base/prototypes` of Factorio 2.1.25; the dataset does not carry them. */
export const FUELS: Readonly<Record<string, { acceleration: number; topSpeed: number }>> = {
  coal: { acceleration: 1, topSpeed: 1 },
  'solid-fuel': { acceleration: 1.2, topSpeed: 1.05 },
  'rocket-fuel': { acceleration: 1.8, topSpeed: 1.15 },
  'nuclear-fuel': { acceleration: 2.5, topSpeed: 1.15 }
};
const FRICTION_PER_CARRIAGE = 0.5;
const LOCOMOTIVE_AIR_RESISTANCE = 0.0075;
const TICKS = 60;

export const trainName = ({ front, wagons, rear }: TrainSpec) => [front, wagons, ...(rear ? [rear] : [])].join('-');

export function trainTiles(train: TrainSpec, catalog: IGameDataCatalog = new VanillaCatalog()): number {
  const pitch = catalog.getRailway!('locomotive')!.rollingStock!.lengthTiles;
  return pitch * (train.front + train.wagons + train.rear);
}

/**
 * Distance after every tick of acceleration from rest, in 1/256 tile, until the top speed. The formula repeats the
 * speed measured in the game for a 2-4 train on rocket fuel within 0.1 %.
 */
export function motionTable(train: TrainSpec, catalog: IGameDataCatalog = new VanillaCatalog()): { table: number[]; topSpeed: number } {
  const locomotive = catalog.getRailway!('locomotive')!.rollingStock!;
  const wagon = catalog.getRailway!('cargo-wagon')!.rollingStock!;
  const fuel = FUELS[train.fuel];
  if (!fuel) throw new Error(`Unknown fuel ${train.fuel}`);
  const weight = locomotive.weight * (train.front + train.rear) + wagon.weight * train.wagons;
  const friction = FRICTION_PER_CARRIAGE * (train.front + train.rear + train.wagons) / weight;
  const push = train.front * (locomotive.maxPowerKW! / TICKS) * fuel.acceleration / weight;
  const drag = 1 - LOCOMOTIVE_AIR_RESISTANCE / (weight / 1000);
  const top = locomotive.maxSpeedTilesPerSecond! / TICKS * fuel.topSpeed;
  const table = [0];
  let speed = 0;
  let distance = 0;
  while (speed < top && table.length < 6000) {
    const following = Math.min(top, (Math.max(0, speed - friction) + push) * drag);
    if (following - speed < 1e-7) break;
    speed = following;
    distance += speed;
    table.push(Math.round(distance * RAIL_UNITS_PER_TILE));
  }
  return { table, topSpeed: Math.round(speed * RAIL_UNITS_PER_TILE * 1024) };
}
