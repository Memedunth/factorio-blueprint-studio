import type { SpaceProfile } from '@fbs/ir';
import { cruiseSpeed, requiredThrust, thrusterWork } from '../shipModel.js';
import type { ShipParts } from '../shipParts.js';
import { ShipRequestError } from '../types.js';
import type { HeavyModules } from './heavyLayout.js';

/** Shared by ships to Aquilo and for promethium: route, thrusters, solar panels, rocket cargo. */

/** The route with stops at the planets the shortest path goes through: some pairs have no direct connection. */
export function fullRoute({ connections }: SpaceProfile, route: readonly string[], planets: ReadonlySet<string>): string[] {
  const path = (from: string, to: string): string[] => {
    const best = new Map<string, { km: number; via: string[] }>([[from, { km: 0, via: [] }]]);
    const queue = [from];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i]!;
      const { km, via } = best.get(id)!;
      for (const connection of connections) {
        const next = connection.from === id ? connection.to : connection.to === id ? connection.from : undefined;
        if (!next || !planets.has(next) || (id !== from && id === to)) continue;
        const length = km + connection.lengthKm;
        if (length >= (best.get(next)?.km ?? Infinity)) continue;
        best.set(next, { km: length, via: [...via, next] });
        queue.push(next);
      }
    }
    return best.get(to)?.via ?? [to];
  };
  const full = route.flatMap((id, index) => path(id, route[(index + 1) % route.length]!));
  // The lap starts at the first planet of the request.
  return [full.at(-1)!, ...full.slice(0, -1)];
}

/** Speed is taken with a margin: thrust and mass do not match exactly. */
const speedMargin = 1.03;
/** Up to this fill share thrusters are economical; above it only when there is no room for one more. */
const thriftyFill = 0.45;
const minimumFill = 0.15;
/** A row of eight thrusters sticks out past the sides by two tiles on each side. */
const mostThrusters = 8;

export interface Engines { count: number; fill: number; slowestFill: number; fluidPerSecond: number; cruise: number }

export function enginesFor({ space, thruster: { thruster: profile } }: ShipParts, weightKg: number, speedKmPerSec: number, thrifty = thriftyFill): Engines {
  const thrust = requiredThrust(space, weightKg, speedKmPerSec * speedMargin);
  const most = thrusterWork(profile, profile.max.fill).thrust;
  if (thrust > mostThrusters * most) {
    const max = Math.floor(cruiseSpeed(space, weightKg, mostThrusters * most) / speedMargin);
    throw new ShipRequestError('SHIP_TOO_FAST', `${mostThrusters} thrusters cannot push ${Math.round(weightKg / 1000)} t at ${speedKmPerSec} km/s`,
      { speed: speedKmPerSec, max, tons: Math.round(weightKg / 1000) });
  }
  const count = Math.min(mostThrusters, Math.max(1, Math.ceil(thrust / thrusterWork(profile, thrifty).thrust)));
  const fillFor = (wanted: number) => {
    let low = minimumFill;
    let high = profile.max.fill;
    for (let round = 0; round < 20; round++) {
      const middle = (low + high) / 2;
      if (thrusterWork(profile, middle).thrust < wanted) low = middle;
      else high = middle;
    }
    return Math.ceil(high * 100) / 100;
  };
  const fill = fillFor(thrust / count);
  const work = thrusterWork(profile, fill);
  return {
    count, fill, slowestFill: fillFor(requiredThrust(space, weightKg, speedKmPerSec) / count), fluidPerSecond: count * work.fluidPerSecond,
    cruise: cruiseSpeed(space, weightKg, count * work.thrust)
  };
}

/** Cargo of one rocket: a tonne divided by the item weight (game files 2.1.28). The hub receives only full rockets. */
export const rocketLoad = { flux: 500, cells: 10, cable: 4000, explosives: 500, repairPacks: 100, turrets: 50, foundation: 50 } as const;

/**
 * Repair stock, one rocket of each item. Probe on 2.1.28: with repair packs in the hub the platform repairs scratched
 * buildings and foundation within 20 seconds, in orbit and in flight, and rebuilds destroyed gun turrets and tiles from
 * what is in the hub, once Construction robotics is researched. Without packs the scratches stay, and the hub itself
 * requests 50 of them.
 */
export const repairStock = ({ turret, space, repairPackId }: ShipParts): ReadonlyMap<string, number> => new Map([
  [repairPackId, rocketLoad.repairPacks], [turret.id, rocketLoad.turrets], [space.foundationId, rocketLoad.foundation + starterTiles]
]);
/** A new hub carries this many tiles: requesting just one rocket would leave a shortage smaller than a rocket, which would not be shipped. */
const starterTiles = 10;
/** Hub slots for this stock: a stack of each of three items and a spare. */
export const repairSlots = 4;

export function panelKW({ panel }: ShipParts): number {
  const source = panel.powerSource;
  if (source?.kind !== 'solar') throw new Error(`${panel.id} is not a solar panel`);
  return source.peakKW;
}

export const sunOf = ({ locations }: SpaceProfile, planet: string) => locations.find(({ id }) => id === planet)!.solarMultiplier;

/** Solar panels with which the ship collects ice and heats the reactor at the start. */
export const startPanels = (parts: ShipParts, { strip }: HeavyModules, planet: string) => Math.ceil(strip.startPowerKW / (panelKW(parts) * sunOf(parts.space, planet)));

export const cargoSlots = ({ hub, bay }: ShipParts, cargoBays: number) => hub.platformCargo!.slots + cargoBays * bay.platformCargo!.slots;
