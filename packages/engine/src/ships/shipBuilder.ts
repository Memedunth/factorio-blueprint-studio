import type { IGameDataCatalog, PlatformWaitCondition } from '@fbs/ir';
import type { CodecPlacedEntity } from '../codec/blueprintCodec.js';
import { heavyFamily } from './heavy/heavyShip.js';
import { crusherPlaces } from './hubSection.js';
import { frame, maxFurnaces, maxPropellantPlants, maxThrusters, maxTurrets, narrowThrusters, pumpsFor, shipRows, thrusterRowWidth, turretPlaces } from './shipFrame.js';
import type { PropellantStores, RowSize, ShipSize } from './shipFrame.js';
import { layShip } from './shipLayout.js';
import type { ShipLayout } from './shipLayout.js';
import { feedLimit, legLoads, magazineSpare, maximumStopSec, mostPropellantLeft, minimumStopSec, orbitLoads, simulateCycle } from './shipLoads.js';
import type { CycleLoad, LegLoad, OrbitLoad } from './shipLoads.js';
import { cruiseSpeed, gunBonusLevels, requiredThrust, routeLegs, shipWeight, thrusterOfQuality, thrusterWork } from './shipModel.js';
import { fastestShip } from './maxSpeed.js';
import type { MaxShipSpeed } from './maxSpeed.js';
import { shipParts } from './shipParts.js';
import type { ShipParts } from './shipParts.js';
import { validateShip } from './shipRule.js';
import { tankVolume } from './sternSection.js';
import { checkShipNumbers, shipLimits, ShipRequestError } from './types.js';
import type { ShipBuild, ShipFamily, ShipPlan, ShipRequest } from './types.js';

export { shipLimits };

/** Speed is taken with a margin: thrust and mass do not match exactly. */
const speedMargin = 1.03;
/** Up to this fill share thrusters are economical; above it only when there is no room for one more. */
const thriftyFill = 0.45;
const minimumFill = 0.15;
const powerMargin = 1.1;
/** Magazine margin for swarms above the average need. */
const magazineMargin = 1.3;
const propellantMargin = 1.1;
/** Share of pump throughput: the wire switches it off for a tick or two. Probe on 2.1.28: the full 1200 per second while the tank is above 6 %. */
const pumpShare = 0.95;
/** How far above the departure threshold the chemistry still runs, units. */
const propellantSpare = 1500;
/** How many tiles a second of stop and a storage slot are worth when choosing machines. */
const tilesPerStopSecond = 1;
const tilesPerSlot = 0.8;
const collectorsOf = ({ armedBow, flankCollectors }: Pick<ShipSize, 'armedBow' | 'flankCollectors'>) => (armedBow ? 0 : 2) + 2 * flankCollectors;
const oreStocks = [250, 500, 1000, 1500];
const storeChoices: readonly PropellantStores[] = [1, 2, 4];
const upTo = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
const plantChoices = upTo(maxPropellantPlants).flatMap((plants) => upTo(maxFurnaces).flatMap((furnaces) => oreStocks.map((ore) => [plants, furnaces, ore] as const)));
const hullWidth = frame.hullRight - frame.hullLeft + 1;

/** A ship of fixed size: weight, thrust and route load. */
interface Hull {
  /** The width by which asteroid spawn is counted. */
  width: number;
  weightKg: number;
  thrusters: number;
  fill: number;
  /** Thruster tank fill at which the speed drops to the requested one. */
  slowestFill: number;
  cruise: number;
  fluidPerSecond: number;
  legs: LegLoad[];
  orbits: OrbitLoad[];
  turrets: number;
}

interface Draft {
  size: ShipSize;
  cycle: CycleLoad;
  /** A cycle in which fewer chunks are caught than calculated. */
  poorCycle: (drySince: number) => CycleLoad;
  solarShareKW: number;
  departures: number[];
  /** Magazines without which a new ship will not survive the first stop. */
  startMagazines: number;
  propellant: number[];
}

/** Ships between the inner planets: magazines are enough against every asteroid. */
const innerFamily: ShipFamily = {
  id: 'inner', serves: () => true,
  attempt(request, catalog) {
    const built = tryShip(request, catalog);
    if (isShip(built)) return built;
    // When the narrow one lacks thrust, the wide one tells the real limit.
    throw built.narrow.code === 'SHIP_TOO_FAST' ? built.wide : built.narrow;
  },
  build(request, catalog) {
    const built = tryShip(request, catalog);
    if (isShip(built)) return built;
    const top = fastestShip(request, catalog);
    // Success is not monotonic: sometimes only a slightly faster ship assembles. It satisfies the request too.
    for (let faster = Math.floor(request.speedKmPerSec) + 1; top && faster <= top.speedKmPerSec; faster++) {
      const ship = attempt({ ...request, speedKmPerSec: faster }, catalog);
      if (!(ship instanceof ShipRequestError)) return ship;
    }
    // A refusal that does not advise research names the highest speed.
    throw top && built.narrow.code === 'SHIP_STOPS_TOO_LONG' ? reachable(built.narrow, request, catalog, top) : provenAdvice(built.narrow, request, catalog, top);
  }
};

/** Refusals of the narrow and the wide ship. */
interface Refusals { narrow: ShipRequestError; wide: ShipRequestError }
const isShip = (built: ShipBuild | Refusals): built is ShipBuild => 'plan' in built;

/**
 * A narrow ship, and when it does not assemble, one with a wider thruster row: that one is heavier and meets more
 * asteroids. A quality thruster even barely open pulls harder than a normal one, so a ship too slow for it has normal
 * ones.
 */
function tryShip(asked: ShipRequest, catalog: IGameDataCatalog): ShipBuild | Refusals {
  const parts = shipParts(catalog);
  checkRequest(asked, parts, catalog);
  const plain = { ...asked, thrusterQualityId: undefined };
  const request = asked.thrusterQualityId && catalog.getQuality!(asked.thrusterQualityId)!.level > 0 ? asked : plain;
  const within = (most: number) => {
    try {
      return shipWithin(request, parts, catalog, most);
    } catch (error) {
      if (error instanceof ShipRequestError) return error;
      throw error;
    }
  };
  const narrow = within(narrowThrusters);
  if (!(narrow instanceof ShipRequestError)) return narrow;
  const wide = within(maxThrusters);
  if (!(wide instanceof ShipRequestError)) return wide;
  const ordinary = request === plain ? undefined : tryShip(plain, catalog);
  return ordinary && isShip(ordinary) ? ordinary : { narrow, wide };
}

// The list is built only on call: the heavy kind looks for advice through `maxSpeed.ts`, so the modules reference each other.
const familyOf = (request: ShipRequest, catalog: IGameDataCatalog) => [heavyFamily, innerFamily].find((family) => family.serves(request, catalog))!;

export function buildShip(request: ShipRequest, catalog: IGameDataCatalog): ShipBuild {
  return familyOf(request, catalog).build(request, catalog);
}

/** A ship or the first reason for refusal, without checked advice. */
export function attemptShip(request: ShipRequest, catalog: IGameDataCatalog): ShipBuild | ShipRequestError {
  try {
    return familyOf(request, catalog).attempt(request, catalog);
  } catch (error) {
    if (error instanceof ShipRequestError) return error;
    throw error;
  }
}

const researchText = (damage: unknown, shooting: unknown) => `research damage ${damage} and shooting speed ${shooting}`;

const supplyText = (bays: number) => `The ship's own supplies need at least ${bays} cargo bays`;

const attempt = (request: ShipRequest, catalog: IGameDataCatalog): ShipBuild | ShipRequestError => {
  const built = tryShip(request, catalog);
  return isShip(built) ? built : built.narrow;
};

/**
 * A refusal's advice is computed from the mass of the rejected ship, so it may lead to the next refusal. Here research
 * and bays are raised until the ship really assembles; if the speed itself is in the way, the refusal names the highest
 * reachable one.
 */
function provenAdvice(refusal: ShipRequestError, request: ShipRequest, catalog: IGameDataCatalog, top: MaxShipSpeed | undefined): ShipRequestError {
  if (refusal.code === 'SHIP_TOO_FAST') return reachable(refusal, request, catalog, top);
  const levels = gunBonusLevels(catalog, shipParts(catalog).turret.id);
  let raised = request;
  for (let last = refusal; ;) {
    const advice = last.params as { damage?: number; shooting?: number; bays?: number };
    const { bays = raised.cargoBays } = advice;
    let { damage = raised.projectileDamageLevel, shooting = raised.shootingSpeedLevel } = advice;
    const same = () => damage === raised.projectileDamageLevel && shooting === raised.shootingSpeedLevel && bays === raised.cargoBays;
    if (same()) {
      // More research means fewer turrets and ammo, so the ship is lighter.
      damage = Math.max(damage, Math.min(damage + 1, levels.damage));
      shooting = Math.max(shooting, Math.min(shooting + 1, levels.speed));
    }
    if (same() || bays > shipLimits.cargoBays.max) return reachable(last, request, catalog, top);
    raised = { ...raised, projectileDamageLevel: damage, shootingSpeedLevel: shooting, cargoBays: bays };
    const result = attempt(raised, catalog);
    if (result instanceof ShipRequestError) {
      last = result;
      continue;
    }
    const studied = damage > request.projectileDamageLevel || shooting > request.shootingSpeedLevel;
    if (bays === request.cargoBays) {
      const { damage: first, shooting: second } = refusal.params;
      const params = { ...refusal.params, damage, shooting };
      // No research would save the rejected ship, but with it a different one assembles.
      if (refusal.code === 'SHIP_STOPS_TOO_LONG') return new ShipRequestError('SHIP_AMMO_NOT_RESTORED', `${refusal.message}: ${researchText(damage, shooting)}`, params);
      return new ShipRequestError(refusal.code, refusal.message.replace(researchText(first, second), researchText(damage, shooting)), params);
    }
    return studied
      ? new ShipRequestError('SHIP_NEEDS_RESEARCH_AND_BAYS', `${supplyText(bays)}, and ${researchText(damage, shooting)}, or fly slower`, { bays, damage, shooting })
      : new ShipRequestError('SHIP_NEEDS_BAYS', supplyText(bays), { bays });
  }
}

/** The highest speed of this same request, the one `maxShipSpeed` finds. */
function reachable(
  refusal: ShipRequestError, request: ShipRequest, catalog: IGameDataCatalog, top: MaxShipSpeed | undefined
): ShipRequestError {
  if (top) {
    const max = top.speedKmPerSec;
    const tons = Math.round(top.build.plan.weightKg / 1000);
    return new ShipRequestError('SHIP_TOO_FAST', `With these cargo bays and research the ship reaches at most ${max} km/s and weighs ${tons} t`,
      { speed: request.speedKmPerSec, max, tons });
  }
  // Does not assemble at any speed: bays or research are needed first, and even with them the wanted speed is too high.
  const slowest = { ...request, speedKmPerSec: shipLimits.speedKmPerSec.min };
  const lowest = attempt(slowest, catalog);
  if (request.speedKmPerSec <= slowest.speedKmPerSec || !(lowest instanceof ShipRequestError)) return refusal;
  const { damage = request.projectileDamageLevel, shooting = request.shootingSpeedLevel, bays = request.cargoBays } =
    provenAdvice(lowest, slowest, catalog, undefined).params as { damage?: number; shooting?: number; bays?: number };
  if (damage === request.projectileDamageLevel && shooting === request.shootingSpeedLevel && bays === request.cargoBays) return refusal;
  const raised = { ...request, projectileDamageLevel: damage, shootingSpeedLevel: shooting, cargoBays: bays };
  const { max } = reachable(refusal, raised, catalog, fastestShip(raised, catalog)).params;
  return max === undefined ? refusal : new ShipRequestError('SHIP_NEEDS_RESEARCH_AND_SLOWER',
    `The ship needs ${researchText(damage, shooting)} and ${bays} cargo bays, and even then reaches at most ${max} km/s`, { damage, shooting, bays, max });
}

/** A ship with no more than `most` thrusters. */
function shipWithin(request: ShipRequest, base: ShipParts, catalog: IGameDataCatalog, most: number): ShipBuild {
  let parts = base;
  if (request.thrusterQualityId) {
    const profile = thrusterOfQuality(parts.thruster.thruster, catalog.getQuality!(request.thrusterQualityId)!);
    parts = { ...parts, thruster: { ...parts.thruster, thruster: profile } };
  }
  let tiles = 1000;
  let height = 55;
  for (;;) {
    const hull = hullFor(request, parts, catalog, tiles, height, most);
    const magazines = Math.max(...hull.legs.map((leg) => leg.peakMagazines));
    parts = { ...parts, belt: parts.belts.find((belt) => feedLimit(parts, belt) >= magazines)! };
    const draft = bestDraft(request, parts, catalog, hull);
    const layout = layShip(parts, catalog, draft.size);
    // A ship smaller than assumed flies no slower and consumes no more, so the loop is done.
    if (layout.tiles.length <= tiles) {
      const weightKg = shipWeight(parts.space, parts.hub.platformCargo!.weightKg ?? 0, layout.tiles.length);
      const { thrust } = thrusterWork(parts.thruster.thruster, hull.fill);
      return finish(request, parts, catalog, layout, draft, { ...hull, weightKg, cruise: cruiseSpeed(parts.space, weightKg, hull.thrusters * thrust) });
    }
    tiles = layout.tiles.length;
    height = layout.rows.thrusterRail - layout.rows.bow + 12;
  }
}

function hullFor(request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, tiles: number, height: number, most: number): Hull {
  const weightKg = shipWeight(parts.space, parts.hub.platformCargo!.weightKg ?? 0, tiles);
  const { count, fill, slowestFill } = thrustersFor(parts, weightKg, request.speedKmPerSec, most);
  const { thrust, fluidPerSecond } = thrusterWork(parts.thruster.thruster, fill);
  const cruise = cruiseSpeed(parts.space, weightKg, count * thrust);
  // Seven normal thrusters stick out past the sides by three tiles, and the test stand accepted such ships computed by the sides.
  const width = count > narrowThrusters || request.thrusterQualityId ? Math.max(hullWidth, thrusterRowWidth(count)) : hullWidth;
  const legs = legLoads(parts, catalog, request, width, height, cruise);
  const turrets = Math.max(...legs.map((leg) => leg.turrets));
  if (!defended(parts, legs)) throw undefendable(request, parts, catalog, legs, width, height, cruise);
  return {
    width, weightKg, thrusters: count, fill, slowestFill, cruise, fluidPerSecond: count * fluidPerSecond, legs, turrets,
    orbits: orbitLoads(parts, catalog, request, width, height)
  };
}

/** Chemistry, furnaces and storage with which the ship is smallest and the stops short. */
function bestDraft(request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, hull: Hull): Draft {
  let best: Draft | undefined;
  let bestCost = Infinity;
  let missingSlots = Infinity;
  let dry = false;
  const lowest = tankVolume * hull.slowestFill;
  const runsDry = ({ lowestPropellant }: CycleLoad) => lowestPropellant < lowest;
  // Where ammo only decreases in every orbit, the ship eventually runs out of it.
  if (!hull.orbits.some(({ restores }) => restores)) throw unsustainable(request, parts, catalog, hull);
  // More storage tanks only when with fewer there is not enough fuel for a flight.
  for (const stores of storeChoices) {
    if (best || (stores > 1 && !dry)) break;
    dry = false;
    // When the pumps cannot keep up with the thrusters, or even full tanks with the most chemistry are not enough, no machines will help.
    const { propellantStock } = propellantStore(hull, stores);
    if (hull.fluidPerSecond > pumpsFor(stores) * pumpShare * (parts.pump.fluidCapacity ?? 0)
      || mostPropellantLeft(parts, hull.legs, propellantStock + tankVolume * hull.fill, hull.fluidPerSecond, maxPropellantPlants) < lowest) {
      dry = true;
      continue;
    }
    for (const [propellantPlants, furnaces, ore] of plantChoices) {
      if (best && leastCost(request, parts, catalog, hull, propellantPlants, furnaces, ore, stores) >= bestCost) continue;
      // Whether there is enough fuel matters only until the first shortage: that already says a second tank is needed.
      const draft = draftOf(request, parts, catalog, hull, propellantPlants, furnaces, ore, stores, best || dry ? lowest : -Infinity);
      const { stops } = draft.cycle;
      const free = cargoSlots(parts, draft.size) - usedSlots(parts, catalog, draft.size);
      if (!endures(draft.cycle, maximumStopSec)) continue;
      // An empty storage means the working tank drops and the ship slows down in mid-flight.
      if (runsDry(draft.cycle)) {
        dry = true;
        continue;
      }
      if (free < 0) {
        missingSlots = Math.min(missingSlots, -free);
        continue;
      }
      const cost = hullTiles(draft.size) + tilesPerStopSecond * Math.max(...stops) - tilesPerSlot * free;
      if (cost >= bestCost) continue;
      const poor = draft.poorCycle(best || dry ? lowest : -Infinity);
      if (!endures(poor, 2 * maximumStopSec)) continue;
      if (runsDry(poor)) {
        dry = true;
        continue;
      }
      best = draft;
      bestCost = cost;
    }
  }
  if (!best && missingSlots < Infinity) {
    const bays = request.cargoBays + Math.ceil(missingSlots / parts.bay.platformCargo!.slots);
    throw new ShipRequestError('SHIP_NEEDS_BAYS', supplyText(bays), { bays });
  }
  if (!best && dry) {
    throw new ShipRequestError('SHIP_TOO_FAST', `At ${request.speedKmPerSec} km/s the thrusters burn more propellant than the tanks hold and the pumps carry`, { speed: request.speedKmPerSec });
  }
  if (!best) throw unsustainable(request, parts, catalog, hull);
  return best;
}

/** A lower bound on cost: without panels and magazines, with the shortest stop. Machines worse than the found ship are not worth computing a cycle for. */
function leastCost(
  request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, hull: Hull, propellantPlants: number, furnaces: number, ore: number, propellantStores: PropellantStores
): number {
  const size = { cargoBays: request.cargoBays, thrusters: hull.thrusters, propellantPlants, propellantStores, furnaces, ...turretPlaces(hull.turrets), panels: 0, stock: solidStock(parts, hull, ore) };
  return hullTiles(size) + tilesPerStopSecond * minimumStopSec - tilesPerSlot * (cargoSlots(parts, size) - usedSlots(parts, catalog, size));
}

/** Stock of ore, coal and ice for the longest flight. */
function solidStock({ fuel, oxidizer, melting }: ShipParts, { fluidPerSecond, legs }: Hull, ore: number): Map<string, number> {
  const perLeg = fluidPerSecond * Math.max(...legs.map(({ seconds }) => seconds));
  const crafts = (part: typeof fuel) => perLeg / part.recipe.results[0]!.amount;
  const solid = (part: typeof fuel) => part.recipe.ingredients.find(({ itemId }) => itemId === part.solidId)!.amount;
  const waterPerIce = melting.recipe.results[0]!.amount;
  const water = [fuel, oxidizer].reduce((sum, part) =>
    sum + crafts(part) * part.recipe.ingredients.find(({ itemId }) => itemId === melting.waterId)!.amount, 0);
  return new Map([
    [oxidizer.solidId, ore], [fuel.solidId, stockFor(crafts(fuel) * solid(fuel))], [melting.solidId, stockFor(water / waterPerIce)]
  ]);
}

/** The stops are finite, and magazines never run out. */
const endures = ({ stops, lowestMagazines }: CycleLoad, longest: number) => Math.max(...stops) <= longest && lowestMagazines > 0;

function draftOf(
  request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, hull: Hull, propellantPlants: number, furnaces: number, ore: number, stores: PropellantStores, drySince: number
): Draft {
  const { ammo } = parts;
  const { legs, orbits, fill } = hull;
  const assemblerIndex = assemblerFor(parts, furnaces);
  const magazinesPerSecond = furnaces * (parts.furnace.craftingSpeed ?? 1) / ammo.plate.craftTimeSec / ammo.recipe.ingredients[0]!.amount;
  const { propellant, propellantStock } = propellantStore(hull, stores);
  const stock = solidStock(parts, hull, ore);
  const collectors = collectorsOf(turretPlaces(hull.turrets));
  const plant = (departures: number[], needs: number[]) => ({
    propellantPlants, furnaces, assemblerIndex, collectors, departures, magazineStock: Math.max(...needs) + magazineSpare, stock,
    propellantPerSecond: hull.fluidPerSecond, propellantCapacity: propellantStock + tankVolume * fill,
    propellantDepartures: propellant.map((store) => store + tankVolume * fill)
  });
  const legNeeds = legMagazines(legs, magazinesPerSecond);
  let needs = untilQuiet(legNeeds, orbits);
  let departures = departureMagazines(needs, orbits);
  const spends = orbits.some(({ restores }) => !restores);
  // The first of the two calculations is not discarded: with a stock for the stop a failed cycle occasionally becomes viable.
  let cycle = simulateCycle(parts, legs, orbits, plant(departures, needs), false, spends ? undefined : drySince);
  if (spends) {
    // Where magazines only decrease, the stop itself uses them too: the ship takes the stock for it earlier.
    const spent = orbits.map(({ restores, magazines }, i) => restores ? 0 : magazines * cycle.stops[i]! * longStop);
    needs = untilQuiet(legNeeds.map((need, i) => need + spent[(i + 1) % spent.length]!), orbits);
    departures = departureMagazines(needs, orbits);
    cycle = simulateCycle(parts, legs, orbits, plant(departures, needs), false, drySince);
  }
  const most = Math.max(...needs);
  const sun = request.route.map((id) => parts.space.locations.find((location) => location.id === id)!.solarMultiplier);
  // The panels must power every stop and every flight near the darker of the two planets.
  const solarShareKW = Math.max(...cycle.stopPowerKW.map((load, i) => load / sun[i]!),
    ...cycle.legPowerKW.map((load, i) => load / Math.min(sun[i]!, sun[(i + 1) % sun.length]!)));
  return {
    cycle, poorCycle: (dry) => simulateCycle(parts, legs, orbits, plant(departures, needs), true, dry), solarShareKW, departures, propellant,
    startMagazines: orbits[0]!.quiet ? 0 : most + orbits[0]!.magazines * firstStopSec,
    size: {
      cargoBays: request.cargoBays, thrusters: hull.thrusters, thrusterQualityId: request.thrusterQualityId, thrusterFill: fill, propellantPlants, furnaces,
      assembler: parts.assemblers[assemblerIndex]!, ...turretPlaces(hull.turrets),
      panels: Math.ceil(solarShareKW * powerMargin / panelPeakKW(parts)),
      stock: new Map([...stock, [ammo.itemId, most + magazineSpare]]), propellantStock, propellantStores: stores
    }
  };
}

/** Departure thresholds and the largest stock in the storage tanks. */
function propellantStore(hull: Hull, stores: PropellantStores): { propellant: number[]; propellantStock: number } {
  const propellant = departurePropellant(hull.legs, hull.orbits, hull, tankVolume * stores);
  return { propellant, propellantStock: Math.min(tankVolume * stores, Math.max(...propellant) + propellantSpare) };
}

/** Storage for a flight: in full stacks, but no more than eight. */
const stockFor = (perLeg: number) => Math.min(400, Math.max(100, Math.ceil(perLeg / 50) * 50));

/** Magazines each flight uses beyond what is made on the way. */
function legMagazines(legs: readonly LegLoad[], magazinesPerSecond: number): number[] {
  return legs.map(({ magazines, seconds }) => {
    const used = magazines * seconds * magazineMargin;
    return Math.max(used - magazinesPerSecond * seconds / 2, used / 3);
  });
}

/** What to depart with. Where a stop only uses up magazines, waiting for them is pointless: the ship departs as soon as there is fuel. */
const departureMagazines = (needs: readonly number[], orbits: readonly OrbitLoad[]) =>
  needs.map((need, i) => orbits[i]!.restores ? Math.ceil(need / 10) * 10 : 0);

/** A stop can be longer than calculated; the first one, with empty storage, is the longest. */
const longStop = 1.5;
const firstStopSec = 1800;

const magazinesPerTile = 4;
const magazinesPerTurret = 10;

/** Full magazine lanes along the bow and both sides, the supply belt and the turrets. */
function magazinesOnBelts({ rows, turrets }: ShipLayout): number {
  const river = 2 * (rows.chemistryBottom - rows.bow) + frame.riverRight - frame.riverLeft + 1;
  return magazinesPerTile * (river - rows.bow) + magazinesPerTurret * turrets;
}

/**
 * Needs gathered for all flights up to the next orbit without asteroids, if the starting one is such; where ammo is
 * restored under fire, up to the next orbit that restores it.
 */
function untilQuiet(needs: readonly number[], orbits: readonly OrbitLoad[]): number[] {
  return needs.map((need, index) => {
    let sum = need;
    const { quiet, restores } = orbits[index]!;
    const covers = (at: number) => quiet ? orbits[at]!.quiet : orbits[at]!.restores;
    for (let next = 1; restores && next < needs.length && !covers((index + next) % needs.length); next++) {
      sum += needs[(index + next) % needs.length]!;
    }
    return sum;
  });
}

/** A rough tile count before the layout. */
function hullTiles(size: RowSize & Pick<ShipSize, 'panels'>): number {
  const { bow, thrusterRail } = shipRows(size, 0);
  return (thrusterRail - bow + 12) * hullWidth + size.panels;
}

const cargoSlots = ({ hub, bay }: ShipParts, { cargoBays }: Pick<ShipSize, 'cargoBays'>) => hub.platformCargo!.slots + cargoBays * bay.platformCargo!.slots;

function checkRequest(request: ShipRequest, { space }: ShipParts, catalog: IGameDataCatalog): void {
  checkShipNumbers(request);
  const { route } = request;
  if (new Set(route).size < 2) throw new ShipRequestError('SHIP_ROUTE_TOO_SHORT', 'The route needs two different planets');
  for (const id of route) {
    if (!space.locations.some((location) => location.id === id)) throw new ShipRequestError('SHIP_UNKNOWN_PLANET', `Unknown planet ${id}`, { planet: id });
    if (!catalog.getSurface?.(id)) throw new ShipRequestError('SHIP_UNKNOWN_PLANET', `${id} is not a planet`, { planet: id });
  }
  routeLegs(space, route);
  const { thrusterQualityId: quality } = request;
  if (quality && !catalog.getQuality?.(quality)) throw new ShipRequestError('SHIP_INVALID_FIELD', `Unknown quality ${quality}`, { field: 'thrusterQualityId', value: quality });
}

/** Fewer thrusters while they are economical; after that fuller tanks. */
function thrustersFor(parts: ShipParts, weightKg: number, speedKmPerSec: number, limit: number): { count: number; fill: number; slowestFill: number } {
  const profile = parts.thruster.thruster;
  const thrust = requiredThrust(parts.space, weightKg, speedKmPerSec * speedMargin);
  const most = thrusterWork(profile, profile.max.fill).thrust;
  if (thrust > limit * most) {
    throw new ShipRequestError('SHIP_TOO_FAST', `${limit} thrusters cannot push ${Math.round(weightKg / 1000)} t at ${speedKmPerSec} km/s`, {
      speed: speedKmPerSec, max: Math.floor(cruiseSpeed(parts.space, weightKg, limit * most) / speedMargin), tons: Math.round(weightKg / 1000)
    });
  }
  const count = Math.min(limit, Math.max(1, Math.ceil(thrust / thrusterWork(profile, thriftyFill).thrust)));
  return { count, fill: fillFor(parts, thrust / count), slowestFill: fillFor(parts, requiredThrust(parts.space, weightKg, speedKmPerSec) / count) };
}

/** The smallest tank fill at which a thruster gives thrust `thrust`. */
function fillFor({ thruster }: ShipParts, thrust: number): number {
  let low = minimumFill;
  let high = thruster.thruster.max.fill;
  for (let step = 0; step < 20; step++) {
    const middle = (low + high) / 2;
    if (thrusterWork(thruster.thruster, middle).thrust < thrust) low = middle;
    else high = middle;
  }
  return Math.ceil(high * 100) / 100;
}

function panelPeakKW({ panel }: ShipParts): number {
  const source = panel.powerSource;
  if (source?.kind !== 'solar') throw new Error(`${panel.id} is not a solar panel`);
  return source.peakKW;
}

/** The slowest assembling machine that keeps up with the furnaces. */
function assemblerFor({ assemblers, ammo, furnace }: ShipParts, furnaces: number): number {
  const plates = furnaces * (furnace.craftingSpeed ?? 1) / ammo.plate.craftTimeSec;
  const need = plates / ammo.recipe.ingredients[0]!.amount * ammo.recipe.craftTimeSec;
  const index = assemblers.findIndex(({ craftingSpeed }) => (craftingSpeed ?? 0) >= need);
  return index < 0 ? assemblers.length - 1 : index;
}

/** Storage tank thresholds; the working tank gives only what keeps the speed no lower than requested. In a quiet orbit the ship refuels for all flights up to the next one. */
function departurePropellant(legs: readonly LegLoad[], orbits: readonly OrbitLoad[], { fluidPerSecond, fill, slowestFill }: Hull, volume: number): number[] {
  const needs = legs.map(({ seconds }) => fluidPerSecond * seconds * propellantMargin);
  return untilQuiet(needs, orbits).map((need) =>
    Math.round(Math.min(volume * 0.95 - propellantSpare / 2, Math.max(volume * 0.1, need - tankVolume * (fill - slowestFill))) / 100) * 100);
}

/** The smallest research beyond the request at which `works`. */
function neededResearch(
  request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, works: (raised: ShipRequest) => boolean
): ShipRequest | undefined {
  const levels = gunBonusLevels(catalog, parts.turret.id);
  const { projectileDamageLevel: damage, shootingSpeedLevel: shooting } = request;
  for (let level = Math.min(damage, shooting) + 1; level <= shipLimits.projectileDamageLevel.max; level++) {
    const raised = {
      ...request, projectileDamageLevel: Math.max(damage, level),
      shootingSpeedLevel: Math.max(shooting, Math.min(level, levels.speed))
    };
    if (works(raised)) return raised;
  }
  return undefined;
}

/** Whether there is room for the turrets, and enough hub inserters for their magazines: otherwise turrets stay empty in a swarm. */
function defended(parts: ShipParts, legs: readonly LegLoad[]): boolean {
  const limit = feedLimit(parts, parts.belts.at(-1)!);
  return legs.every(({ turrets, peakMagazines }) => turrets <= maxTurrets && peakMagazines <= limit);
}

function undefendable(
  request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, legs: readonly LegLoad[], width: number, height: number, cruise: number
): ShipRequestError {
  const max = maxTurrets;
  const turrets = Math.max(...legs.map((leg) => leg.turrets));
  const magazines = Math.ceil(Math.max(...legs.map((leg) => leg.peakMagazines)) * 10) / 10;
  const crowded = turrets > maxTurrets;
  const limit = feedLimit(parts, parts.belts.at(-1)!);
  const text = crowded ? `This speed needs ${turrets} turrets, the ship has room for ${max}`
    : `This speed needs ${magazines} magazines per second, the hub gives ${limit.toFixed(1)}`;
  const params: Record<string, number> = crowded ? { turrets, max } : { magazines, limit: Math.floor(limit * 10) / 10 };
  const raised = neededResearch(request, parts, catalog, (other) => defended(parts, legLoads(parts, catalog, other, width, height, cruise)));
  if (!raised) return new ShipRequestError('SHIP_TOO_MANY_ASTEROIDS', text, params);
  const { projectileDamageLevel: damage, shootingSpeedLevel: shooting } = raised;
  return new ShipRequestError(crowded ? 'SHIP_RESEARCH_TOO_LOW' : 'SHIP_AMMO_TOO_SLOW', `${text}: ${researchText(damage, shooting)}, or fly slower`,
    { ...params, damage, shooting });
}

/** Ammo is not restored: more ore goes into asteroids than they give. */
function unsustainable(request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, hull: Hull): ShipRequestError {
  const raised = neededResearch(request, parts, catalog, (other) => {
    const height = 55;
    const legs = legLoads(parts, catalog, other, hull.width, height, hull.cruise);
    const orbits = orbitLoads(parts, catalog, other, hull.width, height);
    return orbits.some(({ restores }) => restores) && Math.max(...draftOf(other, parts, catalog, { ...hull, legs, orbits }, maxPropellantPlants, maxFurnaces, oreStocks.at(-1)!, 1, -Infinity).cycle.stops) <= maximumStopSec;
  });
  const text = `The ship cannot restore its ammunition and propellant within ${maximumStopSec} s in orbit`;
  if (!raised) return new ShipRequestError('SHIP_STOPS_TOO_LONG', text, { seconds: maximumStopSec });
  const { projectileDamageLevel: damage, shootingSpeedLevel: shooting } = raised;
  return new ShipRequestError('SHIP_AMMO_NOT_RESTORED', `${text}: ${researchText(damage, shooting)}`,
    { seconds: maximumStopSec, damage, shooting });
}

function finish(
  request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, layout: ShipLayout, { size, cycle, solarShareKW, departures, propellant, startMagazines }: Draft, hull: Hull
): ShipBuild {
  const { canvas, tiles, hub } = layout;
  const minX = Math.min(...tiles.map(([tx]) => tx));
  const maxX = Math.max(...tiles.map(([tx]) => tx));
  const sun = Math.min(...request.route.map((id) => parts.space.locations.find((location) => location.id === id)!.solarMultiplier));
  const slots = cargoSlots(parts, size);
  const plan: ShipPlan = {
    weightKg: hull.weightKg, foundationTiles: tiles.length, width: maxX - minX + 1, height: tiles.at(-1)![1] - tiles[0]![1] + 1,
    thrusters: size.thrusters, cruiseKmPerSec: hull.cruise, longestLegSec: Math.max(...hull.legs.map(({ seconds }) => seconds)),
    turrets: layout.turrets, collectors: collectorsOf(size),
    cargoSlots: slots, freeCargoSlots: slots - usedSlots(parts, catalog, size), departureMagazines: Math.max(...departures), stopsSec: cycle.stops,
    startMagazines: startMagazines && Math.ceil((magazinesOnBelts(layout) + startMagazines) / 100) * 100,
    averagePowerKW: solarShareKW * sun, solarPowerKW: layout.panels * panelPeakKW(parts) * sun
  };
  // Collectors stick out past the foundation, so the shift is computed from the entities.
  const bounds = canvas.grid.getBounds();
  const [dx, dy] = [-bounds.minX, -bounds.minY];
  const waitConditions = (magazines: number, store: number): PlatformWaitCondition[] => [
    { type: 'time', compareType: 'and', ticks: minimumStopSec * 60 },
    ...(magazines ? [{
      type: 'item_count' as const, compareType: 'and' as const,
      condition: { first_signal: { name: parts.ammo.itemId }, constant: magazines, comparator: '≥' as const }
    }] : []),
    ...[parts.fuel, parts.oxidizer].map(({ fluidId }): PlatformWaitCondition => ({
      type: 'circuit', compareType: 'and',
      condition: { first_signal: { type: 'fluid', name: fluidId }, constant: store, comparator: '≥' }
    }))
  ];
  const label = `Ship ${request.route.join('-')} ${request.speedKmPerSec} km/s, ${request.cargoBays} bays`;
  const spatial: ShipBuild['spatial'] = {
    id: 'ship', label, width: bounds.width, height: bounds.height,
    entities: canvas.grid.getEntities().map((entity): CodecPlacedEntity => ({ ...entity, tx: entity.tx + dx, ty: entity.ty + dy })),
    tiles: tiles.map(([tx, ty]) => ({ prototypeId: parts.space.foundationId, tx: tx + dx, ty: ty + dy })),
    wires: canvas.wires,
    platformSchedule: { hubEntityId: hub.id, records: request.route.map((station, index) => ({ station, waitConditions: waitConditions(departures[index]!, propellant[index]! / size.propellantStores) })) },
    inputs: [], outputs: []
  };
  const issues = validateShip(spatial, plan, catalog, parts);
  const error = issues.find(({ severity }) => severity === 'error');
  if (error) throw new ShipRequestError('SHIP_INTERNAL', `The ship failed its own check: ${error.code}: ${error.message}`, { check: error.code });
  return { plan, spatial, issues };
}

/** Slots taken by the ship's stock: full stacks, plus a stack each for inserter overshoot and returned chunks. */
function usedSlots(parts: ShipParts, catalog: IGameDataCatalog, { stock }: Pick<ShipSize, 'stock'>): number {
  let slots = 0;
  for (const [itemId, count] of stock) slots += Math.ceil(count / (catalog.getStackSize?.(itemId) ?? 1)) + 1;
  return slots + 5 * new Set(crusherPlaces(parts).map(({ crushing }) => crushing.chunkId)).size;
}
