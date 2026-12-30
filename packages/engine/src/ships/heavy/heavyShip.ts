import type { IGameDataCatalog, PlatformWaitCondition, SpaceConnection, SpaceProfile } from '@fbs/ir';
import type { CodecPlacedEntity, LogisticRequestFiltersDTO } from '../../codec/blueprintCodec.js';
import { cruiseSpeed, routeLegs, shipWeight, thrusterOfQuality, thrusterWork } from '../shipModel.js';
import { shipParts } from '../shipParts.js';
import type { ShipParts } from '../shipParts.js';
import { tankVolume } from '../sternSection.js';
import { checkShipNumbers, shipLimits, ShipRequestError } from '../types.js';
import type { ShipBuild, ShipFamily, ShipPlan, ShipRequest } from '../types.js';
import { heavyResearch } from './contract.js';
import type { HeavyLegUse, HeavyVoyage, WeaponSet } from './contract.js';
import { provenHeavyAdvice } from './heavyAdvice.js';
import { attemptEdgeShip, buildEdgeShip } from './edgeShip.js';
import { heavyParts } from './foundryChain.js';
import { cargoSlots, enginesFor, fullRoute, panelKW, repairSlots, repairStock, rocketLoad, startPanels, sunOf } from './heavyBasics.js';
import type { Engines } from './heavyBasics.js';
import { shortestStopSec, simulateHeavyCycle, heavyRates } from './heavyCycle.js';
import type { DepartureStock, HeavyCycle, HeavyLimits } from './heavyCycle.js';
import { aquiloFloors, chunkStock, flankRows, heavyModules, heavyRows, heavyShipWidth, layHeavyShip, maxPropellantTanks, reactorItems, ringLimits } from './heavyLayout.js';
import type { HeavyLayout, HeavyModules, HeavySize } from './heavyLayout.js';
import { heavyLoads, heavyOrbit } from './heavyLoads.js';
import type { HeavyOrbit } from './heavyLoads.js';
import { validateHeavyShip } from './heavyRule.js';
import type { HeavyBudget } from './heavyRule.js';
import { weaponsFor } from './weapons.js';

/** Asteroids that magazines do not harm: resistance absorbs all of a bullet's damage. */
function hardAsteroids(space: SpaceProfile, catalog: IGameDataCatalog): ReadonlySet<string> {
  const damage = catalog.getAmmo?.(shipParts(catalog).ammo.itemId)?.damage ?? [];
  return new Set(space.asteroids.filter(({ resistances }) => damage.every(({ type, amount }) =>
    (resistances.find((entry) => entry.type === type)?.decrease ?? 0) >= amount)).map(({ id }) => id));
}

/** Connections on which magazines are not enough, and planets with no other connections. */
function roughSpace(space: SpaceProfile, catalog: IGameDataCatalog): { isRough: (connection: SpaceConnection) => boolean; remote: ReadonlySet<string> } {
  const hard = hardAsteroids(space, catalog);
  const isRough = ({ spawns }: SpaceConnection) => spawns.some(({ asteroidId }) => hard.has(asteroidId));
  const calm = new Set(space.connections.filter((entry) => !isRough(entry)).flatMap(({ from, to }) => [from, to]));
  return { isRough, remote: new Set(space.connections.filter(isRough).flatMap(({ from, to }) => [from, to]).filter((id) => !calm.has(id))) };
}

/** Whether the route goes where magazines are not enough: beyond the edge of the system, through big asteroids or to a planet unreachable without them. */
function needsHeavyShip({ route, turnBackKm }: ShipRequest, catalog: IGameDataCatalog): boolean {
  if (turnBackKm !== undefined) return true;
  const space = catalog.getSpace?.();
  if (!space) return false;
  const { isRough, remote } = roughSpace(space, catalog);
  const roughPair = (a: string, b: string | undefined) => space.connections.some((entry) =>
    isRough(entry) && ((entry.from === a && entry.to === b) || (entry.from === b && entry.to === a)));
  return route.some((id, index) => remote.has(id) || roughPair(id, route[(index + 1) % route.length]));
}

export const mostEdgeBays = shipLimits.edgeCargoBays.max;

export function checkHeavyRequest(request: ShipRequest, { space }: ShipParts, catalog: IGameDataCatalog): void {
  checkShipNumbers(request);
  if (new Set(request.route).size < 2) throw new ShipRequestError('SHIP_ROUTE_TOO_SHORT', 'The route needs two different planets');
  for (const id of request.route) {
    if (!space.locations.some((location) => location.id === id) || !catalog.getSurface?.(id)) {
      throw new ShipRequestError('SHIP_UNKNOWN_PLANET', `Unknown planet ${id}`, { planet: id });
    }
  }
  const { thrusterQualityId: quality } = request;
  if (quality && !catalog.getQuality?.(quality)) throw new ShipRequestError('SHIP_INVALID_FIELD', `Unknown quality ${quality}`, { field: 'thrusterQualityId', value: quality });
}

/** Collectors on each side: in flight more add almost nothing, and in orbit six catch an eighth more than four. */
const collectorsPerSide = 6;
/** Ammo margin for swarms and uneven consumption; fuel margin for acceleration. */
const ammoMargin = 1.3;
const propellantMargin = 1.1;
/** Test stand: from Aquilo the ship flies through a denser field than on the way there, and together the flights take a tenth more than calculated. */
const roughLeg = 1.1;
/** The schedule avoids longer stops: a real one may be one and a half times longer (test stand, 40 stops: up to 3579 s for a calculated 2730). */
const plannedStopSec = 2400;
/** And a ship with stops longer than this is not handed out: in the game such a stop would exceed `longestStopSec`. */
const riskyStopSec = 2600;
/** The game subtracts this many km/s in the first half of a flight and adds them in the second: in total a flight takes longer than at a constant speed. */
const halfDrift = 10;
const flightSec = (km: number, speed: number) => km / 2 / (speed - halfDrift) + km / 2 / (speed + halfDrift);
/** The share of ammo made on the way that can be relied on. */
const madeInFlight = 0.6;
/** The number of side gun turrets was measured on shorter sides; a longer one gets more of them so that the gaps do not grow. */
const rowsPerFlankGun = 18;
/** How many laps to compute together with the first one when the ship starts with an empty hub. */
const usualTrips = 4;
/** A stop can be longer than calculated. */
const longStop = 1.5;
/** With this share of the calculated catch the lap must stay within limits. */
const poorCatch = 0.9;
/** Restocking is worthwhile where at least this share of the largest catch is caught. */
const worthyCatch = 0.25;
const importMargin = 1.3;
/** Stock of ore and coal for fuel. */
const solidStock = 200;
/** A hub inserter with several items per swing. Test stand: 0.95 of calculated. */
const handShare = 0.95;
const waterTanks = 5;
const tankShare = 0.95;
const powerMargin = 1.1;
/** Chunks in the hub have a stack size of 1. */
const chunkKinds = 2;

interface Draft {
  route: string[];
  legs: SpaceConnection[];
  uses: HeavyLegUse[];
  orbits: HeavyOrbit[];
  weapons: WeaponSet;
  engines: Engines;
  size: HeavySize;
  departures: DepartureStock[];
  cycle: HeavyCycle;
  stock: ReadonlyMap<string, number>;
  imports: ReadonlyMap<string, number>;
  importStop: number;
  usedSlots: number;
}

/** What is known from the previous layout attempt. */
type Known = Pick<HeavyLayout, 'fill' | 'panels' | 'rows'> & { panelRows: number };

/** A ship of fixed size: weapons, thrusters, storage and the lap. */
function draftOf(request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, modules: HeavyModules, route: string[], tiles: number, { fill, panels, rows, panelRows }: Known): Draft {
  const { space, ammo } = parts;
  const heavy = heavyParts(catalog);
  const legs = routeLegs(space, route);
  const engines = enginesFor(parts, shipWeight(space, parts.hub.platformCargo!.weightKg ?? 0, tiles), request.speedKmPerSec);
  const voyage: HeavyVoyage = {
    legs: legs.map((connection) => ({ connection, start: 0, end: 1 })), hullWidth: heavyShipWidth, hullHeight: rows.last - rows.bow + 1, speedKmPerSec: request.speedKmPerSec,
    research: heavyResearch(request)
  };
  const measured = weaponsFor(catalog, voyage);
  const weapons: WeaponSet = { ...measured, flankGuns: Math.max(measured.flankGuns, Math.ceil(flankRows(rows) / rowsPerFlankGun)) };
  const ring = ringLimits(rows);
  const uses = heavyLoads(catalog, voyage, weapons, { ordinary: 2 * collectorsPerSide, promethium: 0 });
  const orbits = route.map((id) => heavyOrbit(catalog, voyage, id));
  const rates = heavyRates(catalog, modules);

  const metallic = heavy.ore.chunkId;
  const carbonic = heavy.carbonic.chunkId;
  const made = (chunks: ReadonlyMap<string, number>, id: string, each: number, rate: number, seconds = 1) => Math.min(rate * seconds, (chunks.get(id) ?? 0) / each);
  // How much is needed for a flight beyond what the ship will certainly produce on the way.
  const single = uses.map((use) => ({
    magazines: Math.max(use.magazines / 3, use.magazines * ammoMargin - madeInFlight * made(use.chunks, metallic, rates.metallicPerMagazine, rates.magazines, use.seconds)),
    rockets: Math.max(use.rockets / 3, use.rockets * ammoMargin - madeInFlight * made(use.chunks, carbonic, rates.carbonicPerRocket, rates.rockets, use.seconds))
  }));
  /** Stock for the rest of the lap up to the planet `base`, where the ship restocks this ammo. */
  const onward = (index: number, base: number, kind: 'magazines' | 'rockets'): number => {
    let sum = single[index]![kind];
    for (let next = (index + 1) % route.length; next !== base; next = (next + 1) % route.length) sum += single[next]![kind] + orbits[next]![kind] * longStop * calmStopSec;
    return sum;
  };
  // Fuel for the whole flight: the chemistry stands when water is short, and how much ice will be caught is not known in advance.
  const fuelNeeds = legs.map(({ lengthKm }) => engines.fluidPerSecond * flightSec(lengthKm, request.speedKmPerSec) * propellantMargin);
  const propellantTanks = Math.max(2, Math.ceil(Math.max(...fuelNeeds) / (tankVolume * tankShare)));
  if (propellantTanks > maxPropellantTanks) {
    throw new ShipRequestError('SHIP_TOO_FAST', `At ${request.speedKmPerSec} km/s the thrusters burn more propellant than the tanks hold`, { speed: request.speedKmPerSec });
  }
  const capacity = tankVolume * propellantTanks;
  const solarKW = route.map((id) => panels * panelKW(parts) * sunOf(space, id));
  const flown = uses.map((use) => ({ ...use, magazines: use.magazines * roughLeg, rockets: use.rockets * roughLeg }));
  const planFor = (gunBase: number, rocketBase: number, early: number) => {
    /** Before the base the ship may already make a share `early` of its stock: one long stop becomes two. */
    const target = (index: number, base: number, kind: 'magazines' | 'rockets') =>
      Math.max(onward(index, base, kind), (index + 1) % route.length === base ? early * onward(base, base, kind) : 0);
    const departures = route.map((_, index): DepartureStock => ({
      magazines: Math.ceil(target(index, gunBase, 'magazines') / 50) * 50, rockets: Math.ceil(target(index, rocketBase, 'rockets') / 10) * 10,
      fuel: Math.ceil(fuelNeeds[index]! / 500) * 500
    }));
    const limits: HeavyLimits = {
      metallic: ring.metallic, carbonic: ring.carbonic, oxide: ring.oxide, ore: solidStock, carbon: solidStock,
      melt: tankVolume * waterTanks, fuel: capacity, oxidizer: capacity, magazines: departures[gunBase]!.magazines + 100, rockets: departures[rocketBase]!.rockets + 50
    };
    return { departures, limits, cycle: simulateHeavyCycle(catalog, { legs: flown, orbits, propellantPerSecond: engines.fluidPerSecond, limits, departures, solarKW, waterTanks, fill, floors: aquiloFloors, hopelessStop: riskyStopSec }, modules, poorCatch) };
  };
  // It is best to restock where the lap comes out shortest: there is more ore above one planet, more carbon above another.
  const longest = ({ stops, firstLater }: HeavyCycle) => Math.max(plannedStopSec, ...stops, firstLater);
  const flownIn = ({ firstRound, seconds }: HeavyCycle) => firstRound + usualTrips * seconds;
  const basesFor = (chunkId: string) => {
    const caught = orbits.map(({ chunks }) => chunks.get(chunkId) ?? 0);
    return caught.flatMap((count, index) => count >= worthyCatch * Math.max(...caught) ? [index] : []);
  };
  const [gunBases, rocketBases] = [basesFor(metallic), basesFor(carbonic)];
  const plansWith = (early: number) => gunBases.flatMap((gunBase) => rocketBases.map((rocketBase) => planFor(gunBase, rocketBase, early)));
  let plans = plansWith(0);
  if (plans.every(({ cycle }) => longest(cycle) > plannedStopSec)) plans = [...plans, ...plansWith(0.5), ...plansWith(0.75)];
  const best = plans.reduce((found, next) => {
    const [a, b] = [longest(found.cycle), longest(next.cycle)];
    return b < a || (a === b && flownIn(next.cycle) < flownIn(found.cycle)) ? next : found;
  });
  const { departures, limits: { magazines: magazineStock, rockets: rocketStock }, cycle } = best;
  const { fuelId } = reactorItems(catalog);
  const cellsPerTrip = Math.ceil(modules.strip.cellsPerHour * cycle.seconds / 3600 * importMargin);
  const fluxPerTrip = Math.ceil(cycle.flux * importMargin / 50) * 50;
  const imports = new Map([[heavy.fluxId, fluxPerTrip], [fuelId, cellsPerTrip]]);
  const stock = new Map([[ammo.itemId, magazineStock], [heavy.rocket.itemId, rocketStock], [parts.oxidizer.solidId, solidStock], [parts.fuel.solidId, solidStock]]);
  const ordered = new Map([[heavy.fluxId, fluxPerTrip + rocketLoad.flux], [fuelId, cellsPerTrip + rocketLoad.cells]]);
  let usedSlots = chunkKinds * (chunkStock + 1) + repairSlots;
  for (const [itemId, count] of [...stock, ...ordered]) usedSlots += Math.ceil(count / (catalog.getStackSize?.(itemId) ?? 1)) + 1;

  // The ship does not ask where imports come from: the planet where the route starts can launch rockets.
  const importStop = 0;
  const requests: LogisticRequestFiltersDTO = { sections: [{
    index: 1, filters: [...ordered, ...repairStock(parts)].map(([name, count], index) =>
      ({ index: index + 1, name, quality: 'normal', comparator: '=', count, import_from: route[importStop]! }))
  }] };
  return {
    route, legs, uses, orbits, weapons, engines, departures, cycle, stock, imports, importStop, usedSlots,
    size: {
      weapons, cargoBays: request.cargoBays, collectors: collectorsPerSide, propellantTanks, waterTanks, thrusters: engines.count, thrusterQualityId: request.thrusterQualityId,
      thrusterFill: engines.fill, panels: startPanels(parts, modules, route[0]!), panelRows, stock, requests
    }
  };
}

/** Heat of the reactor, heat exchangers and pipes from the new-cell threshold to 1000 °C, MJ: from consumption in 48 test stand flights. */
const heatStoreMJ = 5600;

/**
 * Average fuel cell consumption over a lap. The reactor burns a cell at full power and takes a new one once it cools
 * down: the less the ship consumes, the longer the heat lasts.
 */
function cellsPerHour(steamKW: number, full: number, cellMJ: number): number {
  const burnSec = 3600 / full;
  const steamMW = steamKW / 1000;
  const stored = Math.min(heatStoreMJ, cellMJ - steamMW * burnSec);
  return 3600 / (burnSec + Math.max(0, stored) / steamMW);
}

/** A stop at which the ship only refuels. */
const calmStopSec = 400;

/**
 * This is how long the ship at the start heated the reactor, gathered water and began making magazines (test stand:
 * 1900-2300 s). A stock for 3600 s above Vulcanus was barely enough: the hub ran empty for 5-28 minutes, and a player
 * delivers everything more slowly than the test stand.
 */
const startUpSec = 6000;

/** Magazines for a new ship: while it is being launched the gun turrets are already firing. Above a quiet orbit they are not needed. */
function startMagazines({ orbits }: Draft, { fill }: HeavyLayout): number {
  const spent = orbits[0]!.magazines * startUpSec;
  return spent && Math.ceil((fill.magazines + spent) / 100) * 100;
}

/** Lengthening the ship further is useless: three rows of solar panels already hold over a dozen of them. */
const mostPanelRows = 9;

interface Fitted { request: ShipRequest; parts: ShipParts; draft: Draft; layout: HeavyLayout }

const attemptHeavyShip = (asked: ShipRequest, catalog: IGameDataCatalog, edgeShip = attemptEdgeShip): ShipBuild => asked.turnBackKm === undefined
  ? finish(fitHeavyShip(asked, catalog), catalog) : edgeShip(asked, catalog);

/** A ship whose dimensions agree with its weight, not yet judged. */
export function fitHeavyShip(asked: ShipRequest, catalog: IGameDataCatalog): Fitted {
  let parts = shipParts(catalog);
  checkHeavyRequest(asked, parts, catalog);
  const plain = !asked.thrusterQualityId || catalog.getQuality!(asked.thrusterQualityId)!.level === 0;
  const request = plain ? { ...asked, thrusterQualityId: undefined } : asked;
  if (request.thrusterQualityId) {
    const profile = thrusterOfQuality(parts.thruster.thruster, catalog.getQuality!(request.thrusterQualityId)!);
    parts = { ...parts, thruster: { ...parts.thruster, thruster: profile } };
  }
  const planets = new Set((catalog.listSurfaces?.() ?? []).map(({ id }) => id));
  const [start] = request.route;
  if (roughSpace(parts.space, catalog).remote.has(start!)) {
    throw new ShipRequestError('SHIP_HEAVY_START', `A new ship cannot start at ${start}: its first stop there would take too long`, { planet: start! });
  }
  const route = fullRoute(parts.space, request.route, planets);
  const modules = heavyModules(catalog);
  let tiles = 2200;
  let known: Known = { fill: { magazines: 1000, rockets: 400 }, panels: 8, rows: heavyRows({ cargoBays: request.cargoBays, propellantTanks: 2, waterTanks }, 12, parts, modules.strip.height), panelRows: 0 };
  for (;;) {
    const draft = draftOf(request, parts, catalog, modules, route, tiles, known);
    const layout = layHeavyShip(parts, catalog, draft.size);
    const crowded = layout.panels < draft.size.panels && known.panelRows < mostPanelRows;
    if (!crowded && layout.tiles.length <= tiles) return { request, parts, draft, layout };
    tiles = Math.max(tiles, layout.tiles.length);
    known = { ...layout, panelRows: known.panelRows + (crowded ? parts.panel.baseHeight : 0) };
  }
}

function finish({ request, parts, draft, layout }: Fitted, catalog: IGameDataCatalog): ShipBuild {
  const { route, uses, weapons, engines, size, departures, cycle, imports, importStop, usedSlots } = draft;
  const { canvas, tiles, hub, strip } = layout;
  const longest = Math.max(...cycle.stops, cycle.firstLater);
  if (longest > riskyStopSec) throw new ShipRequestError('SHIP_STOPS_TOO_LONG', `The ship cannot restore its ammunition within ${riskyStopSec} s in orbit`, { seconds: riskyStopSec });
  const slots = cargoSlots(parts, request.cargoBays);
  if (usedSlots > slots) {
    const bays = request.cargoBays + Math.ceil((usedSlots - slots) / parts.bay.platformCargo!.slots);
    throw new ShipRequestError('SHIP_NEEDS_BAYS', `The ship's own supplies need at least ${bays} cargo bays`, { bays });
  }
  const { space, ammo, bulkHand, fastArm } = parts;
  const heavy = heavyParts(catalog);
  const weightKg = shipWeight(space, parts.hub.platformCargo!.weightKg ?? 0, tiles.length);
  const minX = Math.min(...tiles.map(([tx]) => tx));
  const maxX = Math.max(...tiles.map(([tx]) => tx));
  const sun = Math.min(...route.map((id) => sunOf(space, id)));
  const startSun = sunOf(space, route[0]!);
  const plan: ShipPlan = {
    weightKg, foundationTiles: tiles.length, width: maxX - minX + 1, height: tiles.at(-1)![1] - tiles[0]![1] + 1,
    thrusters: engines.count, cruiseKmPerSec: cruiseSpeed(space, weightKg, engines.count * thrusterWork(parts.thruster.thruster, engines.fill).thrust),
    longestLegSec: Math.max(...uses.map(({ seconds }) => seconds)),
    turrets: weapons.guns + weapons.rockets + weapons.railguns + 2 * (weapons.flankGuns + weapons.flankRockets), collectors: 2 * size.collectors,
    cargoSlots: slots, freeCargoSlots: slots - usedSlots, departureMagazines: Math.max(...departures.map(({ magazines }) => magazines)),
    stopsSec: cycle.stops, startMagazines: startMagazines(draft, layout), averagePowerKW: layout.powerKW, solarPowerKW: layout.panels * panelKW(parts) * sun,
    rocketTurrets: weapons.rockets + 2 * weapons.flankRockets, railguns: weapons.railguns, cycleSec: cycle.seconds, firstStopSec: cycle.firstStop, longestStopSec: longest,
    imports, spares: repairStock(parts), reactorCellsPerHour: cellsPerHour(cycle.steamKW, strip.cellsPerHour, catalog.getFuelValueMJ!(reactorItems(catalog).fuelId)!)
  };
  const handsPerSecond = (fastArm.beltItemsPerSecond ?? 0) * bulkHand * handShare;
  const lane = (parts.belts.at(-1)!.beltCapacity ?? 0) / 2;
  const budget: HeavyBudget = {
    producedKW: strip.producedKW, neededKW: layout.powerKW * powerMargin, startKW: strip.startPowerKW, solarKW: layout.panels * panelKW(parts) * startSun,
    peakMagazines: Math.max(...uses.map(({ peakMagazines }) => peakMagazines)), hubMagazines: 3 * handsPerSecond + Math.min(lane, 3 * handsPerSecond)
  };
  const bounds = canvas.grid.getBounds();
  const [dx, dy] = [-Math.min(bounds.minX, minX), -Math.min(bounds.minY, layout.rows.bow)];
  const atLeast = (itemId: string, count: number): PlatformWaitCondition =>
    ({ type: 'item_count', compareType: 'and', condition: { first_signal: { name: itemId }, constant: count, comparator: '≥' } });
  const waitConditions = (index: number): PlatformWaitCondition[] => {
    const { magazines, rockets, fuel } = departures[index]!;
    return [
      { type: 'time', compareType: 'and', ticks: shortestStopSec * 60 },
      ...(magazines ? [atLeast(ammo.itemId, magazines)] : []), ...(rockets ? [atLeast(heavy.rocket.itemId, rockets)] : []),
      ...(index === importStop ? [...imports].map(([itemId, count]) => atLeast(itemId, count)) : []),
      ...[parts.fuel, parts.oxidizer].map(({ fluidId }): PlatformWaitCondition => ({
        type: 'circuit', compareType: 'and',
        condition: { first_signal: { type: 'fluid', name: fluidId }, constant: Math.round(fuel / size.propellantTanks), comparator: '≥' }
      }))
    ];
  };
  const width = Math.max(bounds.minX + bounds.width, maxX + 1) + dx;
  const spatial: ShipBuild['spatial'] = {
    id: 'ship', label: `Ship ${request.route.join('-')} ${request.speedKmPerSec} km/s, ${request.cargoBays} bays`, width, height: bounds.minY + bounds.height + dy,
    entities: canvas.grid.getEntities().map((entity): CodecPlacedEntity => ({ ...entity, tx: entity.tx + dx, ty: entity.ty + dy })),
    tiles: tiles.map(([tx, ty]) => ({ prototypeId: space.foundationId, tx: tx + dx, ty: ty + dy })),
    wires: canvas.wires,
    platformSchedule: { hubEntityId: hub.id, records: route.map((station, index) => ({ station, waitConditions: waitConditions(index) })) },
    inputs: [], outputs: []
  };
  const issues = validateHeavyShip(spatial, plan, budget, catalog, parts);
  const error = issues.find(({ severity }) => severity === 'error');
  if (error) throw new ShipRequestError('SHIP_INTERNAL', `The ship failed its own check: ${error.code}: ${error.message}`, { check: error.code });
  return { plan, spatial, issues };
}

/** The same, but the numbers of the refusal are checked by assembling. */
function buildHeavyShip(asked: ShipRequest, catalog: IGameDataCatalog): ShipBuild {
  if (asked.turnBackKm !== undefined) return buildEdgeShip(asked, catalog);
  try {
    return attemptHeavyShip(asked, catalog);
  } catch (error) {
    throw error instanceof ShipRequestError ? provenHeavyAdvice(error, asked, catalog) : error;
  }
}

/** Ships to Aquilo and for promethium: gun turrets, rocket turrets and railguns, foundries, reactor. */
export const heavyFamily: ShipFamily = { id: 'heavy', serves: needsHeavyShip, build: buildHeavyShip, attempt: (asked, catalog) => attemptHeavyShip(asked, catalog) };
