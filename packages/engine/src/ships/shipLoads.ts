import type { EntityPrototype, IGameDataCatalog, RecipePrototype } from '@fbs/ir';
import { crusherPlaces } from './hubSection.js';
import { frame } from './shipFrame.js';
import { asteroidCost, gunBonus, legSpawns, orbitSpawns, routeLegs, spawnMarginX } from './shipModel.js';
import type { AsteroidCounts, GunBonus } from './shipModel.js';
import type { ShipParts } from './shipParts.js';
import type { ShipRequest } from './types.js';

/** Route needs: ammo and turrets for a flight, stocks per cycle. The constants were measured on test stand 2.1.28. */

/** Asteroids the turrets fire at in flight: the hull band and this many tiles together on both sides. */
const engagedMargin = 30;
/** In orbit asteroids fly from all sides, so the turrets reach almost all of them. */
const engagedInOrbit = 0.8;
/** Missed bullets and extra hits beyond the calculated ones. */
const shotWaste = 1.15;
/** Turrets per one needed on average, and a margin for swarms. */
const turretPeak = 3.2;
const turretReserve = 4;
/**
 * Swarm: all turrets must destroy this many of the route's toughest asteroids, with their fragments, per second; the
 * larger of two rules applies. Test stand at the limit of rule `fast` (88 and 136 km/s at levels 1 and 2): 24 flights,
 * 320 legs, no losses. At 62 km/s without research it lost turrets in 1 flight of 8: at low speed the swarm is sparser
 * but more uneven, hence rule `slow`; at its limit, 52 km/s, 16 flights and 320 legs without losses.
 */
const swarm = { fast: { base: 0.68, perKmPerSec: 0.0287 }, slow: { base: 1.369, perKmPerSec: 0.0209 } };
/** Into how many segments to split a flight to find the densest one. */
const peakParts = 5;
/** The share of spawn that the collectors catch: spawned chunks and those left from destroyed asteroids. */
const caughtInFlight = { chunks: 0.2, debris: 0.2 };
const caughtInOrbit = { chunks: 0.6, debris: 0.3 };
/** The inserter from a crusher waits for a cycle. */
const armShare = 0.85;

/** Flows per second: used magazines and caught chunks of each kind. */
interface Flow { magazines: number; chunks: ReadonlyMap<string, number> }

export interface LegLoad extends Flow {
  seconds: number;
  turrets: number;
  /** Magazines per second in the densest part of a flight. */
  peakMagazines: number;
}

function flowOf(
  { space, ammo }: ShipParts, catalog: IGameDataCatalog, { damage }: GunBonus, perSecond: AsteroidCounts, engaged: number, caught: typeof caughtInOrbit
): Flow & { shots: number; toughest: number } {
  const chunks = new Map<string, number>();
  let shots = 0;
  let toughest = 0;
  const add = (id: string, count: number) => chunks.set(id, (chunks.get(id) ?? 0) + count);
  for (const [asteroidId, count] of perSecond) {
    if (!space.asteroids.some(({ id }) => id === asteroidId)) {
      add(asteroidId, count * caught.chunks);
      continue;
    }
    const cost = asteroidCost(space, catalog, asteroidId, ammo.itemId, damage);
    shots += count * engaged * cost.shots;
    toughest = Math.max(toughest, cost.shots);
    for (const [chunkId, amount] of cost.chunks) add(chunkId, count * amount * caught.debris);
  }
  return { shots, toughest, chunks, magazines: shots * shotWaste / catalog.getAmmo!(ammo.itemId)!.shotsPerItem };
}

const bonusOf = (parts: ShipParts, catalog: IGameDataCatalog, request: ShipRequest) =>
  gunBonus(catalog, parts.turret.id, request.projectileDamageLevel, request.shootingSpeedLevel);

/** Route flights at cruising speed. */
export function legLoads(
  parts: ShipParts, catalog: IGameDataCatalog, request: ShipRequest, width: number, height: number, speedKmPerSec: number
): LegLoad[] {
  const bonus = bonusOf(parts, catalog, request);
  return routeLegs(parts.space, request.route).map((leg) => {
    const seconds = leg.lengthKm / speedKmPerSec;
    /** The flow on a route segment between shares `from` and `to`. */
    const flowOn = (from: number, to: number) => {
      const perSecond = new Map([...legSpawns(parts.space, leg, width, height, speedKmPerSec, from, to)].map(([id, count]) => [id, count / seconds / (to - from)]));
      return flowOf(parts, catalog, bonus, perSecond, (width + engagedMargin) / (width + spawnMarginX), caughtInFlight);
    };
    const { shots, toughest, ...flow } = flowOn(0, 1);
    const inSwarm = Math.max(...Object.values(swarm).map(({ base, perKmPerSec }) => base + perKmPerSec * speedKmPerSec)) * toughest;
    const peakMagazines = Math.max(...Array.from({ length: peakParts }, (_, i) => flowOn(i / peakParts, (i + 1) / peakParts).magazines));
    return { ...flow, seconds, peakMagazines, turrets: Math.ceil(Math.max(turretPeak * shots + turretReserve * bonus.shotsPerSecond, inSwarm) / bonus.shotsPerSecond) };
  });
}

/** An orbit: `restores` means the turrets do not fire or the caught ore gives noticeably more magazines than they use. */
export interface OrbitLoad extends Flow { quiet: boolean; restores: boolean }

/** When unlucky, this share of the calculated catch is caught; magazines must arrive at least this many times more than they go. */
const poorCatch = 0.7;
/** Test stand: in the worst flights chemistry gave 60 % of calculated, and a ship at 204 km/s slowed to 180. */
const poorChemistry = 0.5;
const restoreMargin = 1.2;

/** Flows in the orbits of the route. */
export function orbitLoads(parts: ShipParts, catalog: IGameDataCatalog, request: ShipRequest, width: number, height: number): OrbitLoad[] {
  const bonus = bonusOf(parts, catalog, request);
  return request.route.map((id) => {
    const { magazines, chunks } = flowOf(parts, catalog, bonus, orbitSpawns(parts.space, id, width, height), engagedInOrbit, caughtInOrbit);
    const { chunkId, returned } = parts.oxidizer.crushing;
    const made = (chunks.get(chunkId) ?? 0) / (1 - returned) * parts.oxidizer.crushing.yield / orePerMagazine(parts);
    const quiet = magazines < 1e-9;
    return { magazines, chunks, quiet, restores: quiet || made * poorCatch >= magazines * restoreMargin };
  });
}

/** Magazines per second that the hub feeds to the turrets: three inserters on one lane and a fourth on the second. */
export function feedLimit({ fastArm, bulkHand }: ShipParts, belt: EntityPrototype): number {
  const arm = feedShare * (fastArm.beltItemsPerSecond ?? 0) * bulkHand;
  return Math.min(frame.feedArms.length * arm, feedShare * (belt.beltCapacity ?? 0) / 2) + arm;
}

/** Test stand: three hub inserters with two items per swing gave 13.2 magazines per second. */
const feedShare = 0.95;

const perCraft = (recipe: RecipePrototype, itemId: string) =>
  [...recipe.ingredients, ...recipe.results].find((entry) => entry.itemId === itemId)!.amount;

const orePerMagazine = ({ ammo }: ShipParts) => perCraft(ammo.recipe, ammo.plateId) * perCraft(ammo.plate, ammo.oreId) / perCraft(ammo.plate, ammo.plateId);

/** The foundry leaves this much ore for the oxidizer: otherwise when ore is short ammo eats all of it, and the ship does not depart. */
export const oreReserve = 100;

/** Fuel (and oxidizer) cycles per second of one chemical plant. */
const propellantCrafts = ({ chemicalPlant, fuel }: ShipParts) => (chemicalPlant.craftingSpeed ?? 1) / fuel.recipe.craftTimeSec;

/** The most fuel that will be left: tanks full, and during a whole failed flight the chemistry does not wait for raw material. */
export function mostPropellantLeft(parts: ShipParts, legs: readonly LegLoad[], capacity: number, perSecond: number, plants: number): number {
  const made = plants * propellantCrafts(parts) * poorChemistry * perCraft(parts.fuel.recipe, parts.fuel.fluidId);
  return Math.min(...legs.map(({ seconds }) => capacity + (made - perSecond) * Math.ceil(seconds / step) * step));
}

/** Machines and storage that the stops depend on. */
export interface CyclePlant {
  propellantPlants: number;
  furnaces: number;
  assemblerIndex: number;
  collectors: number;
  /** Magazines in the hub with which the ship departs from each stop; 0 means it does not wait for them. */
  departures: readonly number[];
  /** The most magazines in the hub. */
  magazineStock: number;
  /** Storage of ore, coal and ice. */
  stock: ReadonlyMap<string, number>;
  /** Fuel: consumption in flight per second, the largest stock and departure thresholds together with the working tank. */
  propellantPerSecond: number;
  propellantCapacity: number;
  propellantDepartures: readonly number[];
}

export interface CycleLoad {
  /** The stop at each station, s. */
  stops: number[];
  /** The fewest magazines in the hub over flight and stops. */
  lowestMagazines: number;
  /** The least of each fluid over the flight together with the working tank. */
  lowestPropellant: number;
  /** Average consumption at each stop and on each flight, kW. */
  stopPowerKW: number[];
  legPowerKW: number[];
}

const step = 5;
/** How many metallic chunks the rivers and collectors hold together with the rest. */
const queueLimit = 150;
/** The shortest stop: that is how long unloading takes. */
export const minimumStopSec = 30;
/** A longer stop makes the ship unusable. */
export const maximumStopSec = 3600;
/** The first laps fill the storage. */
const warmupRounds = 3;

/** A cycle that does not work: a stop longer than allowed, magazines or fuel ran out. It is not computed further. */
const failedCycle: CycleLoad = { stops: [Infinity], lowestMagazines: -Infinity, lowestPropellant: -Infinity, stopPowerKW: [], legPowerKW: [] };

/**
 * The steady cycle of a route: what crushers, chemistry and foundry manage in flight and in orbit. `poor` means there are
 * fewer chunks everywhere, so stops are longer. With `drySince` the calculation is dropped as soon as the cycle does not
 * work; `drySince` is the fuel stock at which this is already so.
 */
export function simulateCycle(
  parts: ShipParts, legs: readonly LegLoad[], orbits: readonly Flow[], plant: CyclePlant, poor = false, drySince?: number
): CycleLoad {
  const longest = poor ? maximumStopSec * 2 : maximumStopSec;
  const { fuel, oxidizer, melting, ammo, crusher, furnace, chemicalPlant, fastArm, bulkHand, longArm, collector } = parts;
  const assembler = parts.assemblers[plant.assemblerIndex]!;
  const speed = (machine: { craftingSpeed?: number }) => machine.craftingSpeed ?? 1;
  const power = (machine: { electricPowerKW?: number }) => machine.electricPowerKW ?? 0;
  const solids = [oxidizer.solidId, fuel.solidId, melting.solidId];
  const [ore, ice] = [solids.indexOf(ammo.oreId), solids.indexOf(melting.solidId)];
  const places = crusherPlaces(parts);
  const crushers = [...new Set(places.map(({ crushing }) => crushing))].map((part) => {
    const own = places.filter(({ crushing }) => crushing === part);
    const arms = own.map(({ out }) => out.length * (fastArm.directItemsPerSecond ?? 0) * bulkHand * armShare / (part.yield + part.returned));
    return {
      product: solids.indexOf(part.productId), chunkId: part.chunkId, waits: part === oxidizer.crushing, kept: 1 - part.returned, yield: part.yield,
      most: arms.reduce((sum, arm) => sum + Math.min(speed(crusher) / part.recipe.craftTimeSec, arm), 0),
      /** The share of the two rivers that has a crusher of this kind. */
      rivers: new Set(own.map(({ river }) => river)).size / 2,
      energy: part.recipe.craftTimeSec / speed(crusher) * power(crusher), limit: plant.stock.get(part.productId)!
    };
  });
  const oreEach = orePerMagazine(parts);
  const plates = perCraft(ammo.recipe, ammo.plateId);
  const magazineRate = Math.min(
    plant.furnaces * speed(furnace) / ammo.plate.craftTimeSec * perCraft(ammo.plate, ammo.plateId) / plates,
    speed(assembler) / ammo.recipe.craftTimeSec, longArm.directItemsPerSecond ?? 0
  );
  const magazineEnergy = plates / perCraft(ammo.plate, ammo.plateId) * ammo.plate.craftTimeSec / speed(furnace) * power(furnace)
    + ammo.recipe.craftTimeSec / speed(assembler) * power(assembler);
  const propellantRate = plant.propellantPlants * propellantCrafts(parts);
  const chemistry = [fuel, oxidizer].map(({ recipe, fluidId, solidId }) => {
    const iceEach = perCraft(recipe, melting.waterId) / perCraft(melting.recipe, melting.waterId);
    return {
      solid: solids.indexOf(solidId), solidEach: perCraft(recipe, solidId), fluidEach: perCraft(recipe, fluidId), iceEach,
      energy: (recipe.craftTimeSec + iceEach * melting.recipe.craftTimeSec) / speed(chemicalPlant) * power(chemicalPlant)
    };
  });

  const baseLoad = plant.collectors * power(collector) * collectorDuty + armsKW;
  const caughtOf = ({ magazines, chunks }: Flow, share: number) =>
    ({ used: magazines, caught: crushers.map(({ chunkId, rivers }) => (chunks.get(chunkId) ?? 0) * rivers * share) });
  const stopFlows = orbits.map((flow) => caughtOf(flow, poor ? poorCatch : 1));
  const legFlows = legs.map((flow) => caughtOf(flow, poor ? poorCatch : 1));
  const stock = solids.map(() => 0);
  let magazines = plant.magazineStock - magazineSpare;
  const tanks = [plant.propellantDepartures[0]!, plant.propellantDepartures[0]!];
  /** Metallic chunks waiting for crushers in the rivers and collectors. */
  let queued = 0;
  /** A production step; returns the consumption, kW. */
  const run = ({ used, caught: flow }: ReturnType<typeof caughtOf>, flying: boolean): number => {
    // This step is computed tens of thousands of times per ship, so plain loops instead of closures.
    let load = baseLoad;
    for (let index = 0; index < crushers.length; index++) {
      const { product, waits, kept, most, limit, energy, yield: given } = crushers[index]!;
      if (stock[product]! >= limit) continue;
      const caught = flow[index]! + (waits ? queued / step : 0);
      const crafts = Math.min(most, caught / kept);
      if (waits) queued = Math.min(queueLimit, (caught - crafts * kept) * step);
      stock[product]! += crafts * given * step;
      load += crafts * energy;
    }
    for (let index = 0; index < chemistry.length; index++) {
      const { solid, solidEach, fluidEach, iceEach, energy } = chemistry[index]!;
      if (flying) tanks[index]! -= plant.propellantPerSecond * step;
      const crafts = Math.max(0, Math.min(
        propellantRate * (poor && flying ? poorChemistry : 1), (plant.propellantCapacity - tanks[index]!) / fluidEach / step, stock[solid]! / solidEach / step, stock[ice]! / iceEach / step
      ));
      tanks[index]! += crafts * fluidEach * step;
      stock[solid]! -= crafts * solidEach * step;
      stock[ice]! -= crafts * iceEach * step;
      load += crafts * energy;
    }
    const made = Math.max(0, Math.min(magazineRate, (plant.magazineStock - magazines) / step + used, (stock[ore]! - oreReserve) / oreEach / step));
    stock[ore]! -= made * oreEach * step;
    magazines += (made - used) * step;
    return load + made * magazineEnergy;
  };

  const result: CycleLoad = { stops: [], lowestMagazines: Infinity, lowestPropellant: Infinity, stopPowerKW: [], legPowerKW: [] };
  let failed = false;
  for (let round = 0; round < warmupRounds; round++) {
    result.stops = legs.map((leg, index) => {
      if (failed) return Infinity;
      let seconds = 0;
      let energy = 0;
      while (seconds < minimumStopSec || (seconds <= longest
        && (magazines < plant.departures[index]! || Math.min(tanks[0]!, tanks[1]!) < plant.propellantDepartures[index]!))) {
        energy += run(stopFlows[index]!, false);
        seconds += step;
        result.lowestMagazines = Math.min(result.lowestMagazines, magazines);
      }
      // Stops of the first laps are not counted: the storage is still empty.
      if (drySince !== undefined && (result.lowestMagazines <= 0 || (round === warmupRounds - 1 && seconds > longest))) {
        failed = true;
        return Infinity;
      }
      result.stopPowerKW[index] = energy / (seconds / step);
      energy = 0;
      const steps = Math.ceil(leg.seconds / step);
      for (let i = 0; i < steps; i++) {
        energy += run(legFlows[index]!, true);
        result.lowestMagazines = Math.min(result.lowestMagazines, magazines);
        result.lowestPropellant = Math.min(result.lowestPropellant, tanks[0]!, tanks[1]!);
      }
      result.legPowerKW[index] = energy / steps;
      failed = drySince !== undefined && (result.lowestMagazines <= 0 || result.lowestPropellant < drySince);
      return seconds;
    });
    if (failed) return failedCycle;
  }
  return result;
}

/** The assembling machine's inserter stops slightly above the largest departure threshold. */
export const magazineSpare = 100;
/** The ship's inserters together: only part of them work (test stand). */
const armsKW = 300;
/** A collector draws the most only while its arm reaches out. */
const collectorDuty = 0.6;
