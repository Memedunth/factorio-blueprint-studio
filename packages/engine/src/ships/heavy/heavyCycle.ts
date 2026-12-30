import type { IGameDataCatalog } from '@fbs/ir';
import { shipParts } from '../shipParts.js';
import type { HeavyLegUse } from './contract.js';
import { craftsPerSecond, heavyParts, ingredientOf, machineKW, resultOf } from './foundryChain.js';
import { fastChemistry, heavyPropellant, waterFloors } from './heavyLayout.js';
import type { HeavyModules, WaterFloors } from './heavyLayout.js';
import type { ShipModule } from './contract.js';
import type { HeavyOrbit } from './heavyLoads.js';

/** A heavy ship's lap: what the flights consume, what production manages to make, how long the ship stays at each stop. */

/** `melt` is water in the tanks; `cable` is wire for railgun shells, the explosives for them are shipped along with it. */
const kinds = ['metallic', 'carbonic', 'oxide', 'ore', 'carbon', 'melt', 'fuel', 'oxidizer', 'magazines', 'rockets', 'railRounds', 'cable'] as const;
type Kind = (typeof kinds)[number];
export type HeavyStock = Record<Kind, number>;
/** Stock limits; ships without railguns have none for shells and wire. */
export type HeavyLimits = Omit<HeavyStock, 'railRounds' | 'cable'> & Partial<Pick<HeavyStock, 'railRounds' | 'cable'>>;

/** What the ship does not depart without. */
export interface DepartureStock extends Pick<HeavyStock, 'magazines' | 'rockets' | 'fuel'>, Partial<Pick<HeavyStock, 'railRounds'>> {
  /** Stay until the foundries have processed the metallic chunks from the ring, but no longer than `longestDrainSec`. */
  drain?: boolean;
}

export interface HeavyCyclePlan {
  legs: ReadonlyArray<HeavyLegUse & { parts?: readonly HeavyLegUse[] }>;
  orbits: readonly HeavyOrbit[];
  /** Fuel in flight, units/s of each fluid. */
  propellantPerSecond: number;
  /** The most that fits. */
  limits: HeavyLimits;
  departures: readonly DepartureStock[];
  /** Solar panels above each planet of the route, kW. */
  solarKW: readonly number[];
  waterTanks: number;
  /** Ammo that the belts and turrets take first. */
  fill: { magazines: number; rockets: number; railRounds?: number };
  /** Water thresholds, when not the usual ones. */
  floors?: WaterFloors;
  /** The longest stop, when not the usual one. */
  longestStop?: number;
  /** After such a stop, other than the very first, the plan is of no use to anyone: do not compute it further. */
  hopelessStop?: number;
}

export interface HeavyCycle {
  stops: number[];
  /** The first stop with an empty hub and the whole first lap. */
  firstStop: number;
  firstRound: number;
  /** The longest stop of the first lap after the first one: rockets are still shortest there. */
  firstLater: number;
  lowest: HeavyStock;
  /** Stock at the start of each flight. */
  atDeparture: HeavyStock[];
  /** The same at the end of each part of a flight beyond the edge. */
  atPart: HeavyStock[];
  /** Calcite per lap. */
  flux: number;
  /** Shells made during a lap away from the first stop. */
  roundsAway: number;
  /** Energy from steam averaged over a lap, kW. */
  steamKW: number;
  seconds: number;
}

const step = 10;
const rounds = 4;
/** A longer stop makes the ship unusable; the first one has an empty hub, so it may last longer. */
export const longestStopSec = 3600;
const longestFirstStopSec = 6 * 3600;
export const longestDrainSec = 1500;
/** This few metallic chunks on the ring already counts as empty. */
const drained = 30;
export const shortestStopSec = 60;
/** Reactor water per kilowatt per second. */
const waterPerKW = 0.00104;
/** Collectors, inserters, turrets, ice and idle draw of the other machines (test stand 2.1.28: 820 kW without production). */
const idleKW = 1000;

/** Production rates, units per second, and what it takes. */
export function heavyRates(catalog: IGameDataCatalog, { chain, cell, edge }: HeavyModules) {
  const parts = shipParts(catalog);
  const heavy = heavyParts(catalog);
  const sum = (ports: HeavyModules['chain']['inlets'], id: string) => ports.reduce((all, { item, fluid, perSecond }) => (item === id || fluid === id ? all + perSecond : all), 0);
  const { ammo, melting, chemicalPlant, crusher } = parts;
  const plates = sum(chain.outlets, ammo.plateId);
  const magazines = sum(chain.outlets, ammo.itemId);
  const rockets = sum(cell.outlets, heavy.rocket.itemId);
  const platesEach = ingredientOf(ammo.recipe, ammo.plateId);
  const platesPerRocket = ingredientOf(heavy.rocket.recipe, ammo.plateId);
  const perPlate = 1 / (magazines * platesEach + plates);
  const { fuel, oxidizer } = heavyPropellant(catalog, heavy);
  const iceEach = resultOf(melting.recipe, melting.waterId);
  return {
    magazines, rockets, second: edge && secondRates(catalog, edge),
    /** Pure chunks, calcite and energy per magazine and per rocket. */
    metallicPerMagazine: sum(chain.inlets, heavy.ore.chunkId) * perPlate * platesEach,
    metallicPerRocket: sum(chain.inlets, heavy.ore.chunkId) * perPlate * platesPerRocket,
    fluxPerMagazine: sum(chain.inlets, heavy.fluxId) * perPlate * platesEach,
    fluxPerRocket: sum(chain.inlets, heavy.fluxId) * perPlate * platesPerRocket,
    kJPerMagazine: chain.averagePowerKW * perPlate * platesEach,
    kJPerRocket: chain.averagePowerKW * perPlate * platesPerRocket + cell.averagePowerKW / rockets,
    carbonicPerRocket: sum(cell.inlets, heavy.carbonic.chunkId) / rockets,
    waterPerRocket: sum(cell.inlets, melting.waterId) / rockets,
    /** Three melting chemical plants. */
    water: 3 * craftsPerSecond(chemicalPlant, melting.recipe) * iceEach,
    oxidePerWater: (1 - melting.crushing.returned) / melting.crushing.yield / iceEach,
    propellant: [fuel, oxidizer].map(({ recipe, fluidId, solidId, crushing }) => {
      const { speed, extraKW } = edge ? fastChemistry(catalog, heavy.ship) : { speed: 1, extraKW: 0 };
      const crafts = craftsPerSecond(chemicalPlant, recipe) * speed;
      const crushes = craftsPerSecond(crusher, crushing.recipe);
      const solid = ingredientOf(recipe, solidId);
      return {
        crafts, fluid: resultOf(recipe, fluidId), solid, water: ingredientOf(recipe, melting.waterId), flux: ingredientOf(recipe, heavy.fluxId),
        crushes, net: 1 - crushing.returned, yield: crushing.yield,
        kJ: (machineKW(chemicalPlant) + extraKW) / crafts + solid / crushing.yield * machineKW(crusher) / crushes
      };
    })
  };
}

/** The second foundry with shells: rates and cost per magazine and per shell. Metal is split according to molten iron. */
function secondRates(catalog: IGameDataCatalog, { steel, rail }: NonNullable<HeavyModules['edge']>) {
  const { ship: { ammo }, castPlate, castSteel, moltenId, steelId, fluxId, ore, rail: { itemId, recipe, cableId } } = heavyParts(catalog);
  const sum = (ports: ShipModule['inlets'], id: string) => ports.reduce((all, { item, fluid, perSecond }) => (item === id || fluid === id ? all + perSecond : all), 0);
  const [magazines, steelRate] = [sum(steel.outlets, ammo.itemId), sum(steel.outlets, steelId)];
  const moltenEach = {
    magazine: ingredientOf(ammo.recipe, ammo.plateId) * ingredientOf(castPlate, moltenId) / resultOf(castPlate, ammo.plateId),
    round: ingredientOf(recipe, steelId) * ingredientOf(castSteel, moltenId) / resultOf(castSteel, steelId)
  };
  const molten = magazines * moltenEach.magazine + steelRate / ingredientOf(recipe, steelId) * moltenEach.round;
  const rounds = Math.min(sum(rail.outlets, itemId), steelRate / ingredientOf(recipe, steelId));
  const per = (each: number) => ({
    metallic: sum(steel.inlets, ore.chunkId) / molten * each, flux: sum(steel.inlets, fluxId) / molten * each, kJ: steel.averagePowerKW / molten * each
  });
  const round = per(moltenEach.round);
  return {
    magazines, magazine: per(moltenEach.magazine), rounds,
    round: { ...round, cable: ingredientOf(recipe, cableId), kJ: round.kJ + rail.averagePowerKW / sum(rail.outlets, itemId) }
  };
}

/** `poor` is the share of the calculated catch. */
export function simulateHeavyCycle(catalog: IGameDataCatalog, plan: HeavyCyclePlan, modules: HeavyModules, poor = 1): HeavyCycle {
  const rates = heavyRates(catalog, modules);
  const parts = shipParts(catalog);
  const { legs, orbits, departures, solarKW, waterTanks, floors = waterFloors, longestStop = longestStopSec } = plan;
  const limits: HeavyStock = { railRounds: 0, cable: 0, ...plan.limits };
  const chunkOf = { metallic: parts.oxidizer.crushing.chunkId, carbonic: parts.fuel.crushing.chunkId, oxide: parts.melting.crushing.chunkId } as const;
  const chunks = Object.entries(chunkOf) as Array<[keyof typeof chunkOf, string]>;
  const stock = Object.fromEntries(kinds.map((kind) => [kind, 0])) as HeavyStock;
  stock.magazines = -plan.fill.magazines;
  stock.rockets = -plan.fill.rockets;
  stock.railRounds = -(plan.fill.railRounds ?? 0);
  const lowest = { ...limits };
  let flux = 0;
  let roundsMade = 0;
  let steamKJ = 0;

  const run = (used: { magazines: number; rockets: number; railRounds?: number }, caught: ReadonlyMap<string, number>, propellant: number, sunKW: number) => {
    for (const [kind, id] of chunks) stock[kind] += (caught.get(id) ?? 0) * poor * step;
    const melted = Math.max(0, Math.min(rates.water, stock.oxide / rates.oxidePerWater / step, (limits.melt - stock.melt) / step));
    stock.melt += melted * step;
    stock.oxide -= melted * rates.oxidePerWater * step;
    // Idle draw and production take panel energy first, the rest comes from water.
    let spareKJ = sunKW * step;
    const spend = (kJ: number) => {
      const solar = Math.min(spareKJ, kJ);
      spareKJ -= solar;
      stock.melt -= (kJ - solar) * waterPerKW;
      steamKJ += kJ - solar;
    };
    spend(idleKW * step);
    stock.melt = Math.max(0, stock.melt);
    /** How many units per step the water above the threshold allows. */
    const byWater = (floor: number, kJ: number, water: number) => {
      const wet = Math.max(0, stock.melt - floor * waterTanks);
      const alone = water > 0 ? wet / water : Infinity;
      const free = Math.min(alone, spareKJ / kJ);
      return Math.min(alone, free + Math.max(0, wet - free * water) / (water + kJ * waterPerKW));
    };

    const magazines = Math.max(0, Math.min(rates.magazines * step, stock.metallic / rates.metallicPerMagazine, limits.magazines - stock.magazines + used.magazines * step,
      byWater(floors.magazines, rates.kJPerMagazine, 0)));
    stock.metallic -= magazines * rates.metallicPerMagazine;
    stock.magazines += magazines - used.magazines * step;
    spend(magazines * rates.kJPerMagazine);

    ([['fuel', 'carbon', 'carbonic'], ['oxidizer', 'ore', 'metallic']] as const).forEach(([fluid, solid, chunk], index) => {
      const part = rates.propellant[index]!;
      stock[fluid] -= propellant * step;
      const wet = byWater(floors.propellant, part.kJ, part.water);
      const crushes = wet > 0 ? Math.max(0, Math.min(part.crushes * step, stock[chunk] / part.net, (limits[solid] - stock[solid]) / part.yield)) : 0;
      stock[solid] += crushes * part.yield;
      stock[chunk] -= crushes * part.net;
      const crafts = Math.max(0, Math.min(part.crafts * step, stock[solid] / part.solid, wet, (limits[fluid] - stock[fluid]) / part.fluid));
      stock[fluid] += crafts * part.fluid;
      stock[solid] -= crafts * part.solid;
      stock.melt -= crafts * part.water;
      spend(crafts * part.kJ);
      flux += crafts * part.flux;
    });

    const rockets = Math.max(0, Math.min(rates.rockets * step, stock.carbonic / rates.carbonicPerRocket, stock.metallic / rates.metallicPerRocket,
      byWater(floors.rockets, rates.kJPerRocket, rates.waterPerRocket), limits.rockets - stock.rockets + used.rockets * step));
    stock.carbonic -= rockets * rates.carbonicPerRocket;
    stock.metallic -= rockets * rates.metallicPerRocket;
    stock.melt -= rockets * rates.waterPerRocket;
    spend(rockets * rates.kJPerRocket);
    stock.rockets += rockets - used.rockets * step;
    flux += rockets * rates.fluxPerRocket + magazines * rates.fluxPerMagazine;
    stock.railRounds -= (used.railRounds ?? 0) * step;
    if (rates.second) {
      const { round, magazine, ...most } = rates.second;
      const rounds = Math.max(0, Math.min(most.rounds * step, stock.metallic / round.metallic, stock.cable / round.cable,
        byWater(floors.magazines, round.kJ, 0), limits.railRounds - stock.railRounds));
      stock.metallic -= rounds * round.metallic;
      stock.cable -= rounds * round.cable;
      stock.railRounds += rounds;
      roundsMade += rounds;
      spend(rounds * round.kJ);
      const more = Math.max(0, Math.min(most.magazines * step, stock.metallic / magazine.metallic, limits.magazines - stock.magazines, byWater(floors.magazines, magazine.kJ, 0)));
      stock.metallic -= more * magazine.metallic;
      stock.magazines += more;
      spend(more * magazine.kJ);
      flux += rounds * round.flux + more * magazine.flux;
    }
    // The ring throws out the excess only after the consumers have taken their share.
    for (const [kind] of chunks) stock[kind] = Math.min(stock[kind], limits[kind]);
    for (const kind of kinds) lowest[kind] = Math.min(lowest[kind], stock[kind]);
  };

  let stops: number[] = [];
  let firstStop = 0;
  let firstRound = 0;
  let firstLater = 0;
  let atDeparture: HeavyStock[] = [];
  let atPart: HeavyStock[] = [];
  let seconds = 0;
  let roundsAway = 0;
  let hopeless = false;
  for (let round = 0; round < rounds && !hopeless; round++) {
    const earlier = stops;
    stops = [];
    atDeparture = [];
    atPart = [];
    roundsAway = 0;
    flux = 0;
    steamKJ = 0;
    seconds = 0;
    Object.assign(lowest, limits);
    legs.forEach((leg, index) => {
      if (hopeless) return;
      const need = departures[index]!;
      const later = round > 0 || index > 0;
      const most = Math.min(round ? longestStop : Math.max(longestFirstStopSec, 2 * longestStop), later ? plan.hopelessStop ?? Infinity : Infinity);
      let waited = 0;
      const before = roundsMade;
      const drains = () => need.drain && waited < longestDrainSec && stock.metallic > drained
        && (stock.magazines < limits.magazines - 1 || stock.railRounds < limits.railRounds - 1);
      const short = () => stock.railRounds < (need.railRounds ?? -Infinity) || drains();
      while (waited < shortestStopSec || (waited <= most
        && (stock.magazines < need.magazines || stock.rockets < need.rockets || Math.min(stock.fuel, stock.oxidizer) < need.fuel || short()))) {
        // Wire is delivered at the first stop while the ship is there.
        if (!index) stock.cable = limits.cable;
        run(orbits[index]!, orbits[index]!.chunks, 0, solarKW[index]!);
        waited += step;
      }
      if (!round && !index) firstStop = waited;
      stops.push(waited);
      hopeless = later && waited > (plan.hopelessStop ?? Infinity);
      atDeparture.push({ ...stock });
      const sunKW = (solarKW[index]! + solarKW[(index + 1) % solarKW.length]!) / 2;
      const arrived = roundsMade;
      for (const part of leg.parts ?? [leg]) {
        const each = { magazines: part.magazines / part.seconds, rockets: part.rockets / part.seconds, railRounds: part.railRounds / part.seconds };
        const caught = new Map([...part.chunks].map(([id, count]) => [id, count / part.seconds]));
        for (let flown = 0; flown < part.seconds; flown += step) run(each, caught, plan.propellantPerSecond, sunKW);
        if ((leg.parts?.length ?? 0) > 1) atPart.push({ ...stock });
      }
      roundsAway += roundsMade - (index ? before : arrived);
      seconds += waited + leg.seconds;
    });
    if (!round) [firstRound, firstLater] = [seconds, Math.max(...stops.slice(1))];
    // The lap repeated or the stop is too long: nothing will change further on.
    if (round && (stops.every((stop, index) => stop === earlier[index]) || Math.max(...stops) > longestStop)) break;
  }
  return { stops, firstStop, firstRound, firstLater, lowest: { ...lowest }, atDeparture, atPart, flux, roundsAway, steamKW: steamKJ / seconds, seconds };
}
