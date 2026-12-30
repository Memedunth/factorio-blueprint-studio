import type { IGameDataCatalog, PlatformWaitCondition, SpaceConnection, SpaceProfile } from '@fbs/ir';
import type { CodecPlacedEntity, LogisticRequestFiltersDTO } from '../../codec/blueprintCodec.js';
import { cruiseSpeed, routeLegs, shipWeight, thrusterOfQuality, thrusterWork } from '../shipModel.js';
import { shipParts } from '../shipParts.js';
import type { ShipParts } from '../shipParts.js';
import { tankVolume } from '../sternSection.js';
import { ShipRequestError } from '../types.js';
import type { ShipBuild, ShipPlan, ShipRequest } from '../types.js';
import { maxStoreRows, storeCapacity, storeRowsFor } from './chunkStore.js';
import { heavyResearch } from './contract.js';
import type { HeavyLeg, HeavyLegUse, HeavyVoyage, WeaponSet } from './contract.js';
import { edgeFlankRows, edgeModules, edgeRingLimits, edgeRows, edgeShipWidth, feedBelt, feedHands, layEdgeShip, maxEdgeTanks } from './edgeLayout.js';
import type { EdgeModules } from './edgeLayout.js';
import { heavyParts, ingredientOf } from './foundryChain.js';
import { railShotKJ, railShotsPerSecond } from './heavyBow.js';
import { cargoSlots, enginesFor, fullRoute, panelKW, repairSlots, repairStock, rocketLoad, startPanels, sunOf } from './heavyBasics.js';
import type { Engines } from './heavyBasics.js';
import { heavyRates, shortestStopSec, simulateHeavyCycle } from './heavyCycle.js';
import type { DepartureStock, HeavyCycle, HeavyLimits, HeavyStock } from './heavyCycle.js';
import { chunkStock, reactorItems } from './heavyLayout.js';
import type { HeavyLayout, HeavySize } from './heavyLayout.js';
import { heavyLoads, heavyOrbit } from './heavyLoads.js';
import type { HeavyOrbit } from './heavyLoads.js';
import { validateHeavyShip } from './heavyRule.js';
import { checkHeavyRequest, mostEdgeBays } from './heavyShip.js';
import { edgeResearch, weaponsFor } from './weapons.js';

/**
 * The ship for promethium. The route is the same as to Aquilo, and from Aquilo a flight past the system edge without
 * stopping: the ship turns around on the way and returns to Aquilo. It makes ammo for the whole loop at home, on the first
 * planet of the route, and on the way; at the other stops it only processes what it carried on the ring.
 */

/** Limits the weapons are measured for. */
const turnBack = { min: 20_000, max: 100_000 } as const;
/**
 * The only speed: only at it were flights clean. Stand 2.1.28: at 40 km/s 10 ships of 14 lost something and three stopped
 * forever near Aquilo without ore; at 60–76 km/s 9–14 % of railgun ammo remained.
 */
const edgeSpeed = 100;
/** There are no planets past Aquilo: going there the game subtracts 10 km/s the whole way, going back it adds it (stand 2.1.28). */
const farDrift = 10;

/** Collectors PER side: ordinary and promethium only. */
const collectors = { ordinary: 6, promethium: 4 } as const;
const ammoMargin = 1.2;
/** Margin for the way home at which the ship turns around earlier. */
const homeMargin = 1.1;
const madeInFlight = 0.6;
const propellantMargin = 1.1;
const importMargin = 1.2;
/** Without cable the ship only makes ammo longer, and it takes many slots. */
const cableMargin = 1.1;
const poorCatch = 0.9;
const rowsPerFlankGun = 18;
const waterTanks = 5;
const tankShare = 0.95;
const solidStock = 200;
/** Share of the fuel for a transit that must be in the tanks before departure. */
const leastFuel = 0.15;
const thriftyFill = 0.3;
/** No point standing at home longer: the ship cannot produce the ammo. */
const longestHomeStopSec = 5 * 3600;
const handShare = 0.95;
/** Railgun shots are spread unevenly. */
const railPeak = 1.1;
/** Fewer chunks than this are not worth carrying. */
const leastHold = 20;
/** After this many slots the promethium store drains into the hub when all supplies are already full. */
const drainSlots = 5;

type Ammo = 'magazines' | 'rockets' | 'railRounds';
/** A smaller share of the home stock on arrival at Aquilo is already a danger. */
const shareBack = 0.1;
const ammoKinds: readonly Ammo[] = ['magazines', 'rockets', 'railRounds'];
/** Stock limits need not be rounder than this. */
const ammoUnits: ReadonlyArray<readonly [Ammo, number]> = [['magazines', 100], ['rockets', 10], ['railRounds', 10]];
/**
 * Share of the home stock that must remain at the worst moment of the worst trip. The spread of consumption grows as its
 * root: stand, 20,000 km, level 10: 11,477–12,898 magazines, 1304–1589 rockets and 1889–2087 ammo over nine trips.
 */
const leastAmmo = 0.17;
const spread: Record<Ammo, number> = { magazines: 12, rockets: 14, railRounds: 5 };
/**
 * Next to railguns the ammo used differs from what `heavyLoads` counts. Stand 2.1.28, 100 km/s, 226 trips with research
 * 8–16: between a planet and Aquilo railguns also shoot large asteroids, 60–70 ammo, and rockets use 14–34 % of the
 * estimate; to the system edge fast railguns use up to 14 % more, past the edge all use 7 % less. `near` and `past` are
 * 3 % above the measured values. Up to railgun speed level 15 this is enough (19 ships, smallest margin 16 %), while at
 * level 30 a ship at 20,000 km returned with 6–15 %: `quickest` adds ammo above level 15.
 */
const besideRailguns = { roundsPerSec: 0.22, rockets: 0.3, near: 1.03, quick: { share: 0.14, level: 6 }, quickest: { share: 0.3, from: 15, to: 30 }, past: 0.96, far: { rockets: 0.8, more: 50 } } as const;
/** A stock smaller than this share of the loop consumption would rely too much on production in flight. */
const leastStock = 0.5;
const usualShare = 0.75;

interface Draft {
  route: string[];
  /** Number of the stop from which the ship flies past the edge. */
  gate: number;
  parts: ReadonlyArray<readonly HeavyLegUse[]>;
  weapons: WeaponSet;
  engines: Engines;
  size: HeavySize;
  departures: DepartureStock[];
  /** Less ammo past the turnaround would not be enough for the way to Aquilo. */
  reserve: Record<Ammo, number>;
  cycle: HeavyCycle;
  imports: ReadonlyMap<string, number>;
  orbits: readonly HeavyOrbit[];
  promethium: number;
  usedSlots: number;
}

type Known = Pick<HeavyLayout, 'fill' | 'panels' | 'rows'>;

/** System edge, the farthest station and the planet before them. */
function edgeOf({ connections, locations }: SpaceProfile, planets: ReadonlySet<string>): { far: SpaceConnection; near: SpaceConnection; gate: string } {
  for (const far of connections) {
    if (planets.has(far.from) || planets.has(far.to) || !locations.some(({ id }) => id === far.from)) continue;
    const near = connections.find(({ from, to }) => to === far.from && planets.has(from));
    if (near) return { far, near, gate: near.from };
  }
  throw new ShipRequestError('SHIP_NO_PROTOTYPE', 'The data set has no way past the edge of the system', { what: 'way past the edge' });
}

/** Largest underground store by attempts: a ship with a store is heavier, so sometimes fuel and supplies fit only with a smaller one. */
const storeTries = [maxStoreRows, 4, 2, 0] as const;
const storeRefusals = ['SHIP_TOO_FAST', 'SHIP_NEEDS_BAYS', 'SHIP_STOPS_TOO_LONG'];

/** The ship or the first reason for refusal, without verified advice. */
export function attemptEdgeShip(asked: ShipRequest, catalog: IGameDataCatalog): ShipBuild {
  for (const mostStoreRows of storeTries) {
    try {
      return finish(fitEdgeShip(asked, catalog, mostStoreRows), catalog);
    } catch (error) {
      if (!mostStoreRows || !(error instanceof ShipRequestError) || !storeRefusals.includes(error.code)) throw error;
    }
  }
  throw new Error('Edge ship: no store size left to try');
}

/** The same, but the refusal numbers are verified: a request with everything named changed does compose. This may take seconds. */
export function buildEdgeShip(asked: ShipRequest, catalog: IGameDataCatalog): ShipBuild {
  try {
    return attemptEdgeShip(asked, catalog);
  } catch (error) {
    throw error instanceof ShipRequestError ? provenEdgeAdvice(error, asked, catalog) : error;
  }
}

/** Planets with no asteroids in orbit: only there a new ship survives until the first magazines are in its turrets. */
const calmPlanets = ({ locations }: SpaceProfile, planets: ReadonlySet<string>) =>
  locations.filter(({ id, spawns }) => planets.has(id) && spawns.every(({ isChunk }) => isChunk)).map(({ id }) => id);

const planetIds = (catalog: IGameDataCatalog) => new Set((catalog.listSurfaces?.() ?? []).map(({ id }) => id));

interface Advice { level?: number; shooting?: number; rocket?: number; railgunSpeed?: number; bays?: number; km?: number }

const researchOf = (request: ShipRequest, catalog: IGameDataCatalog) => {
  const { level, shooting, rocket, railgunSpeed } = edgeResearch(catalog, request.turnBackKm!);
  const { rocketDamageLevel = 0, railgunSpeedLevel = 0 } = request;
  return {
    enough: request.projectileDamageLevel >= level && request.shootingSpeedLevel >= shooting && rocketDamageLevel >= rocket && railgunSpeedLevel >= railgunSpeed,
    raised: {
      ...request, projectileDamageLevel: Math.max(request.projectileDamageLevel, level), shootingSpeedLevel: Math.max(request.shootingSpeedLevel, shooting),
      rocketDamageLevel: Math.max(rocketDamageLevel, rocket), railgunSpeedLevel: Math.max(railgunSpeedLevel, railgunSpeed)
    },
    missing: { level, ...(request.shootingSpeedLevel < shooting && { shooting }), ...(rocketDamageLevel < rocket && { rocket }), ...(railgunSpeedLevel < railgunSpeed && { railgunSpeed }) }
  };
};

/**
 * Numbers with which the ship really composes. Besides its own, a refusal names everything else this same request lacks:
 * `level` (bullet damage), `shooting`, `rocket`, `railgunSpeed` are research, `bays` cargo bays, `km` turnaround distance.
 */
function provenEdgeAdvice(refused: ShipRequestError, asked: ShipRequest, catalog: IGameDataCatalog): ShipRequestError {
  const fixable = ['SHIP_HEAVY_START', 'SHIP_HEAVY_SPEED', 'SHIP_TURNBACK_RANGE', 'SHIP_HEAVY_RESEARCH', 'SHIP_STOPS_TOO_LONG', 'SHIP_NEEDS_BAYS'];
  if (!fixable.includes(refused.code)) return refused;
  const attempt = (request: ShipRequest) => {
    try {
      attemptEdgeShip(request, catalog);
      return undefined;
    } catch (error) {
      if (error instanceof ShipRequestError) return error;
      throw error;
    }
  };
  const { space } = shipParts(catalog);
  const [home] = calmPlanets(space, planetIds(catalog));
  const rest = asked.route.filter((id) => id !== home);
  const km = Math.min(turnBack.max, Math.max(turnBack.min, asked.turnBackKm!));
  const start: ShipRequest = { ...asked, route: refused.code === 'SHIP_HEAVY_START' ? [home!, ...rest] : asked.route, speedKmPerSec: edgeSpeed, turnBackKm: km };
  const found = mended(researchOf(start, catalog).raised, attempt) ?? farthest(start, attempt, catalog);
  if (!found) return refused;
  const max = refused.code === 'SHIP_TURNBACK_RANGE' || found.turnBackKm !== km ? farthest(found, attempt, catalog)!.turnBackKm! : 0;
  const { missing, enough } = researchOf({ ...asked, turnBackKm: found.turnBackKm }, catalog);
  const advice: Advice = {
    ...(!enough && missing), ...(found.rocketDamageLevel! > Math.max(asked.rocketDamageLevel ?? 0, missing.rocket ?? 0) && { rocket: found.rocketDamageLevel! }),
    ...(found.cargoBays > asked.cargoBays && { bays: found.cargoBays })
  };
  const code = refused.code === 'SHIP_NEEDS_BAYS' && found.turnBackKm !== km ? 'SHIP_TURNBACK_RANGE' : refused.code;
  if (code === 'SHIP_TURNBACK_RANGE') return rangeError(max, asked.turnBackKm!, advice);
  const further = { ...advice, ...(found.turnBackKm !== asked.turnBackKm && { km: found.turnBackKm! }) };
  const listed = Object.entries(further).map(([name, value]) => `${name} ${value}`).join(', ');
  return new ShipRequestError(code, listed ? `${refused.message}; this request builds with ${listed}` : refused.message, { ...refused.params, ...further });
}

type Attempt = (request: ShipRequest) => ShipRequestError | undefined;

/** The smallest change of bays or rocket research with which the ship composes. */
function mended(request: ShipRequest, attempt: Attempt): ShipRequest | undefined {
  const refused = attempt(request);
  if (!refused) return request;
  if (refused.code === 'SHIP_NEEDS_BAYS') {
    // More bays mean a longer ship and larger stocks, so the estimated need may be off by several bays.
    for (let cargoBays = Math.max(request.cargoBays + 1, Number(refused.params.bays) - 2); cargoBays <= mostEdgeBays; cargoBays++) {
      const next = { ...request, cargoBays };
      const error = attempt(next);
      if (!error) return next;
      if (error.code !== refused.code) return mended(next, attempt);
    }
  } else if (refused.code === 'SHIP_STOPS_TOO_LONG') {
    for (let rocketDamageLevel = (request.rocketDamageLevel ?? 0) + 1; rocketDamageLevel <= request.projectileDamageLevel; rocketDamageLevel++) {
      const next = { ...request, rocketDamageLevel };
      const error = attempt(next);
      if (!error) return next;
      if (error.code !== refused.code) return mended(next, attempt);
    }
  }
  return undefined;
}

/** The farthest turnaround with which this same ship composes. */
function farthest(request: ShipRequest, attempt: Attempt, catalog: IGameDataCatalog): ShipRequest | undefined {
  const at = (turnBackKm: number) => ({ ...request, turnBackKm });
  const builds = (turnBackKm: number) => researchOf(at(turnBackKm), catalog).enough && !attempt(at(turnBackKm));
  let [near, far]: [number, number] = [turnBack.min, turnBack.max];
  if (builds(far)) return at(far);
  if (!builds(near)) return undefined;
  while (far - near > farStep) {
    const middle = Math.round((near + far) / 2 / farStep) * farStep;
    if (builds(middle)) near = middle;
    else far = middle;
  }
  return at(near);
}
const farStep = 1000;

interface Fitted { request: ShipRequest; parts: ShipParts; draft: Draft; layout: HeavyLayout; far: string }

const rangeError = (max: number, value: number, advice: Advice = {}) => new ShipRequestError(
  'SHIP_TURNBACK_RANGE', `The ship can turn back between ${turnBack.min} and ${max} km past the edge, not at ${value}`, { min: turnBack.min, max, value, ...advice }
);

export function fitEdgeShip(asked: ShipRequest, catalog: IGameDataCatalog, mostStoreRows: number = maxStoreRows): Fitted {
  let parts = shipParts(catalog);
  const planets = planetIds(catalog);
  const { far, near, gate } = edgeOf(parts.space, planets);
  for (const id of asked.route) if (id === far.from || id === far.to) throw new ShipRequestError('SHIP_EDGE_STOP', `The ship does not stop at ${id}`, { planet: id });
  checkHeavyRequest(asked, parts, catalog);
  const [start] = asked.route;
  if (!calmPlanets(parts.space, planets).includes(start!)) throw new ShipRequestError('SHIP_HEAVY_START', `The ship cannot start at ${start}: asteroids reach it before its turrets are loaded`, { planet: start! });
  const km = asked.turnBackKm!;
  if (!Number.isFinite(km)) throw new ShipRequestError('SHIP_INVALID_FIELD', `turnBackKm must be a number, got ${km}`, { field: 'turnBackKm', ...turnBack, value: km });
  if (asked.speedKmPerSec !== edgeSpeed) {
    throw new ShipRequestError('SHIP_HEAVY_SPEED', `Past the edge the ship is proven only at ${edgeSpeed} km/s`, { max: edgeSpeed, min: edgeSpeed, level: asked.projectileDamageLevel });
  }
  if (!(km >= turnBack.min && km <= turnBack.max)) throw rangeError(turnBack.max, km);
  const { enough, missing } = researchOf(asked, catalog);
  if (!enough) {
    throw new ShipRequestError('SHIP_HEAVY_RESEARCH', `Turning back ${km} km past the edge needs research levels: ${Object.entries(missing).map(([name, value]) => `${name} ${value}`).join(', ')}`, missing);
  }
  const quality = asked.thrusterQualityId ? catalog.getQuality!(asked.thrusterQualityId)! : undefined;
  const request = quality?.level ? asked : { ...asked, thrusterQualityId: undefined };
  if (quality?.level) parts = { ...parts, thruster: { ...parts.thruster, thruster: thrusterOfQuality(parts.thruster.thruster, quality) } };

  const asking = request.route.includes(gate) ? request.route : [...request.route, gate];
  const around = fullRoute(parts.space, asking, planets);
  const index = around.indexOf(gate);
  const route = [...around.slice(0, index + 1), ...around.slice(index)];
  const modules = edgeModules(catalog);
  let tiles = 4000;
  let known: Known = {
    fill: { magazines: 1500, rockets: 400, railRounds: 300 }, panels: 30,
    rows: edgeRows({ cargoBays: request.cargoBays, propellantTanks: 4, waterTanks }, 20, parts, modules.strip.height)
  };
  for (;;) {
    const draft = draftOf(request, parts, catalog, modules, { route, gate: index, far, near, share: km / far.lengthKm, chunkId: promethiumChunk(parts.space), mostStoreRows }, tiles, known);
    const layout = layEdgeShip(parts, catalog, draft.size);
    if (layout.tiles.length <= tiles) return { request, parts, draft, layout, far: far.to };
    tiles = layout.tiles.length;
    known = layout;
  }
}

/**
 * How many chunks to promise: almost every three trips in a row take 80 % of this number. Stand, 207 trips: the catch is
 * on average 7 % above the estimate, near 20,000 km 35 % above, but the variance there is thirteen times the mean itself,
 * and on a short trip the three-trip average fell to half.
 */
const steadyCatch = (expected: number) => Math.min(expected, 1.5 * expected - 5.7 * Math.sqrt(expected));

interface Way { route: string[]; gate: number; far: SpaceConnection; near: SpaceConnection; share: number; chunkId: string; mostStoreRows: number }

function draftOf(request: ShipRequest, parts: ShipParts, catalog: IGameDataCatalog, modules: EdgeModules, { route, gate, far, near, share, chunkId, mostStoreRows }: Way, tiles: number, { fill, panels, rows }: Known): Draft {
  const { space, ammo } = parts;
  const heavy = heavyParts(catalog);
  const speed = request.speedKmPerSec;
  const engines = enginesFor(parts, shipWeight(space, parts.hub.platformCargo!.weightKg ?? 0, tiles), speed, thriftyFill);
  const frame: Omit<HeavyVoyage, 'legs'> = { hullWidth: edgeShipWidth, hullHeight: rows.last - rows.bow + 1, speedKmPerSec: speed, research: heavyResearch(request) };
  // One flag per transit between planets; past the edge, four parts.
  const whole = (connection: SpaceConnection): HeavyLeg => ({ connection, start: 0, end: 1 });
  const past: HeavyLeg = { connection: far, start: 0, end: share };
  const planetLegs = routeLegs(space, [...route.slice(0, gate + 1), ...route.slice(gate + 2)]).map(whole);
  const measured = weaponsFor(catalog, { ...frame, legs: [...planetLegs, whole(near), past], turnBackKm: request.turnBackKm });
  const weapons: WeaponSet = { ...measured, flankGuns: Math.max(measured.flankGuns, Math.ceil(edgeFlankRows(rows) / rowsPerFlankGun)) };
  const caught = { ordinary: 2 * collectors.ordinary, promethium: 2 * collectors.promethium };
  const { near: slowShare, quick: faster, quickest } = besideRailguns;
  const { railgunSpeed } = frame.research;
  const quick = slowShare + faster.share * Math.min(1, railgunSpeed / faster.level)
    + quickest.share * Math.min(1, Math.max(0, railgunSpeed - quickest.from) / (quickest.to - quickest.from));
  const loads = (legs: HeavyLeg[], drift: number) => heavyLoads(catalog, { ...frame, legs, speedKmPerSec: speed + drift }, weapons, caught).map((use): HeavyLegUse => {
    if (!use.rockets) return use;
    if (!use.railRounds) return { ...use, rockets: use.rockets * besideRailguns.rockets, railRounds: use.seconds * besideRailguns.roundsPerSec };
    const { rockets, more } = besideRailguns.far;
    return { ...use, rockets: use.rockets * rockets + more, railRounds: use.railRounds * (use.promethium ? besideRailguns.past : quick) };
  });
  const flights = loads(planetLegs, 0).map((use) => [use]);
  const parts4 = [...loads([whole(near), past], -farDrift), ...loads([past, whole(near)], farDrift)];
  const uses: HeavyLegUse[][] = [...flights.slice(0, gate), parts4, ...flights.slice(gate)];
  const orbits = route.map((id) => heavyOrbit(catalog, frame, id));
  const rates = heavyRates(catalog, modules);
  const second = rates.second!;
  const total = (list: readonly HeavyLegUse[], kind: Ammo | 'seconds') => list.reduce((sum, use) => sum + use[kind], 0);
  const perSecond: Record<Ammo, number> = { magazines: rates.magazines + second.magazines, rockets: rates.rockets, railRounds: second.rounds };
  /** Ammo per transit on top of what the ship surely makes on the way. */
  const need = (list: readonly HeavyLegUse[], kind: Ammo, margin: number) => {
    const use = total(list, kind);
    return Math.max(use / 3, use * margin - madeInFlight * Math.min(perSecond[kind] * total(list, 'seconds'), use));
  };
  const onward = (index: number, kind: Ammo, margin: number) => uses.slice(index).reduce((sum, list) => sum + need(list, kind, margin), 0);

  const perFluid = uses.map((list) => engines.fluidPerSecond * total(list, 'seconds') * propellantMargin);
  const chemistry = rates.propellant[0]!.crafts * rates.propellant[0]!.fluid;
  const fuelNeeds = perFluid.map((all, index) => Math.max(all * leastFuel, all - 0.9 * chemistry * total(uses[index]!, 'seconds')));
  const propellantTanks = Math.max(3, Math.ceil(Math.max(...fuelNeeds) / (tankVolume * tankShare)));
  if (propellantTanks > maxEdgeTanks) throw new ShipRequestError('SHIP_TOO_FAST', `At ${speed} km/s the thrusters burn more propellant than the tanks hold`, { speed });
  const capacity = tankVolume * propellantTanks;

  const departures = route.map((_, index): DepartureStock => {
    // At home the ship loads for the whole loop, later it only checks whether it has enough to get home.
    const margin = index ? 1 : ammoMargin;
    const [magazines, rockets, railRounds] = ammoUnits.map(([kind, unit]) => Math.ceil(onward(index, kind, margin) / unit) * unit);
    return { magazines: magazines!, rockets: rockets!, railRounds: railRounds!, fuel: Math.ceil(fuelNeeds[index]! / 500) * 500, drain: index > 0 };
  });
  const home = departures[0]!;
  const ring = edgeRingLimits(rows);
  const flown = uses.map((list) => ({ ...list[0]!, magazines: total(list, 'magazines'), rockets: total(list, 'rockets'), railRounds: total(list, 'railRounds'), seconds: total(list, 'seconds'), parts: list }));
  const solarKW = route.map((id) => panels * panelKW(parts) * sunOf(space, id));
  const plan = (cable: number, drain: boolean) => {
    const limits: HeavyLimits = {
      metallic: ring.metallic, carbonic: ring.carbonic, oxide: ring.oxide, ore: solidStock, carbon: solidStock, melt: tankVolume * waterTanks, fuel: capacity, oxidizer: capacity,
      magazines: home.magazines + 100, rockets: home.rockets + 50, railRounds: home.railRounds! + 20, cable
    };
    return { limits, cycle: simulateHeavyCycle(catalog, {
      legs: flown, orbits, propellantPerSecond: engines.fluidPerSecond, limits, departures: departures.map((stop) => ({ ...stop, drain: drain && stop.drain })), solarKW, waterTanks, fill,
      longestStop: longestHomeStopSec
    }, modules, poorCatch) };
  };
  const cableEach = ingredientOf(heavy.rail.recipe, heavy.rail.cableId);
  // Hub slots are expensive: the home stock is such that at the worst moment of the flight its set share remains.
  for (let round = 0; round < 3; round++) {
    const { atPart, atDeparture } = plan(1e6, false).cycle;
    for (const [kind, unit] of ammoUnits) {
      const low = Math.min(...[...atPart, ...atDeparture.slice(gate + 1)].map((stock) => stock[kind]));
      const spent = uses.reduce((sum, list) => sum + total(list, kind), 0);
      const enough = Math.ceil(Math.max((home[kind]! - low + spread[kind] * Math.sqrt(spent)) / (1 - leastAmmo), spent * leastStock) / unit) * unit;
      if (enough < home[kind]!) home[kind] = enough;
    }
  }
  // There are few chunks at intermediate stops: waiting there pays off only when ammo is noticeably below what it should be.
  const wanted = departures.map((stop) => ({ ...stop }));
  for (const stop of departures.slice(1)) for (const [kind] of ammoUnits) stop[kind] = 0;
  const usual = plan(1e6, false).cycle.atDeparture;
  departures.forEach((stop, index) => {
    if (index) for (const [kind, unit] of ammoUnits) stop[kind] = Math.max(0, Math.min(wanted[index]![kind]!, Math.floor(usual[index]![kind] * usualShare / unit) * unit));
  });
  // Waiting at intermediate stops until the ring empties pays off only when it shortens the loop.
  const drain = [false, true].map((on) => ({ on, seconds: plan(1e6, on).cycle.seconds })).reduce((a, b) => b.seconds < a.seconds * 0.95 ? b : a).on;
  const cablePerTrip = Math.ceil(Math.max(100, plan(1e6, drain).cycle.roundsAway) * cableEach * cableMargin / 1000) * 1000;
  const { limits, cycle } = plan(cablePerTrip, drain);

  const { fuelId } = reactorItems(catalog);
  const blastPerTrip = Math.ceil(cablePerTrip / cableEach * ingredientOf(heavy.rail.recipe, heavy.explosivesId) / 100) * 100;
  const imports = new Map([
    [heavy.fluxId, Math.ceil(cycle.flux * importMargin / 50) * 50], [fuelId, Math.ceil(modules.strip.cellsPerHour * cycle.seconds / 3600 * importMargin)], [heavy.rail.cableId, cablePerTrip],
    [heavy.explosivesId, blastPerTrip]
  ]);
  const loadsOf = new Map<string, number>([[heavy.fluxId, rocketLoad.flux], [fuelId, rocketLoad.cells], [heavy.rail.cableId, rocketLoad.cable], [heavy.explosivesId, rocketLoad.explosives]]);
  const ordered = new Map([...imports].map(([itemId, count]) => [itemId, count + loadsOf.get(itemId)!]));
  const stock = new Map([
    [ammo.itemId, limits.magazines], [heavy.rocket.itemId, limits.rockets], [heavy.rail.itemId, limits.railRounds!], [parts.oxidizer.solidId, solidStock], [parts.fuel.solidId, solidStock]
  ]);
  const slotsOf = (itemId: string, count: number) => Math.ceil(count / (catalog.getStackSize?.(itemId) ?? 1)) + 1;
  const small = repairSlots + 2 * (chunkStock + 1) + slotsOf(parts.oxidizer.solidId, solidStock) + slotsOf(parts.fuel.solidId, solidStock) + slotsOf(heavy.fluxId, ordered.get(heavy.fluxId)!) + slotsOf(fuelId, ordered.get(fuelId)!);
  const held = ({ magazines, rockets, railRounds, cable }: Pick<HeavyStock, Ammo | 'cable'>) => small + slotsOf(ammo.itemId, Math.max(0, magazines)) + slotsOf(heavy.rocket.itemId, Math.max(0, rockets))
    + slotsOf(heavy.rail.itemId, Math.max(0, railRounds)) + slotsOf(heavy.rail.cableId, cable) + slotsOf(heavy.explosivesId, cable * blastPerTrip / cablePerTrip);
  const usedSlots = held({ magazines: limits.magazines, rockets: limits.rockets, railRounds: limits.railRounds!, cable: ordered.get(heavy.rail.cableId)! });
  // Past the turnaround half the ammo is already spent: its slots are taken by promethium.
  const slots = cargoSlots(parts, request.cargoBays);
  const free4 = slots - held(cycle.atPart[1]!);
  const expected = parts4.reduce((sum, { promethium }) => sum + promethium, 0);
  const wish = Math.floor((expected * 1.6 + 20) / 10) * 10;
  const hold = Math.min(Math.floor(free4 / 10) * 10, wish);
  // When the hub cannot hold everything, underground belts keep the rest.
  const storeRows = hold < wish ? Math.min(mostStoreRows, storeRowsFor(wish - hold)) : 0;
  // The store drains into the hub only into free slots, so they must remain even when all supplies are full at home.
  const taken = Math.max(usedSlots + (storeRows && drainSlots), slots - free4 + leastHold);
  const room = hold + (storeRows && storeCapacity(storeRows));

  const requests: LogisticRequestFiltersDTO = { sections: [{
    index: 1, filters: [...ordered, ...repairStock(parts)].map(([name, count], index) => ({ index: index + 1, name, quality: 'normal', comparator: '=', count, import_from: route[0]! }))
  }] };
  // This much the ship spends from the turnaround to the worst moment of the way back.
  const { atPart } = cycle;
  const reserve = Object.fromEntries(ammoUnits.map(([kind, unit]) => {
    const turning = atPart[1]![kind];
    const spent = turning - Math.min(atPart[2]![kind], atPart[3]![kind]);
    return [kind, Math.floor(Math.min(turning * 0.85, spent * homeMargin + home[kind]! * shareBack) / unit) * unit];
  })) as Record<Ammo, number>;
  return {
    route, gate, parts: uses, weapons, engines, departures, cycle, imports, orbits, reserve, promethium: Math.min(Math.floor(steadyCatch(expected)), room), usedSlots: taken,
    size: {
      weapons, cargoBays: request.cargoBays, collectors: collectors.ordinary, propellantTanks, waterTanks, thrusters: engines.count, thrusterQualityId: request.thrusterQualityId,
      thrusterFill: engines.fill, panels: startPanels(parts, modules, route[0]!), stock, requests,
      promethium: { itemId: chunkId, collectors: collectors.promethium, hold, storeRows }
    }
  };
}

/** A chunk that does not fly in space by itself: it remains only from asteroids past the system edge. */
function promethiumChunk({ asteroids, connections }: SpaceProfile): string {
  const loose = new Set(connections.flatMap(({ spawns }) => spawns.map(({ asteroidId }) => asteroidId)));
  const found = asteroids.flatMap(({ fragments }) => fragments ?? []).find(({ id, isChunk }) => isChunk && !loose.has(id));
  if (!found) throw new ShipRequestError('SHIP_NO_PROTOTYPE', 'The data set has no chunks found only past the edge', { what: 'chunk past the edge' });
  return found.id;
}

function finish(fitted: Fitted, catalog: IGameDataCatalog): ShipBuild {
  const { plan, spatial, budget } = describeEdgeShip(fitted, catalog);
  const issues = validateHeavyShip(spatial, plan, budget, catalog, fitted.parts);
  const error = issues.find(({ severity }) => severity === 'error');
  if (error) throw new ShipRequestError('SHIP_INTERNAL', `The ship failed its own check: ${error.code}: ${error.message}`, { check: error.code });
  return { plan, spatial, issues };
}

/** Plan, blueprint and schedule of a not yet checked ship. */
export function describeEdgeShip({ request, parts, draft, layout, far }: Fitted, catalog: IGameDataCatalog): Pick<ShipBuild, 'plan' | 'spatial'> & { budget: Parameters<typeof validateHeavyShip>[2] } {
  const { route, gate, parts: uses, weapons, engines, size, departures, cycle, imports, reserve, usedSlots, promethium, orbits } = draft;
  const { canvas, tiles, hub, strip } = layout;
  const longestStopSec = Math.max(cycle.firstLater, ...cycle.stops);
  if (longestStopSec > longestHomeStopSec) {
    throw new ShipRequestError('SHIP_STOPS_TOO_LONG', `The ship cannot restore its ammunition within ${longestHomeStopSec} s in orbit`, { seconds: longestHomeStopSec });
  }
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
  const cruise = cruiseSpeed(space, weightKg, engines.count * thrusterWork(parts.thruster.thruster, engines.fill).thrust);
  const legs = uses.flat();
  // The bow counts railguns by the most frequent shooting measured; here it is known how many shots this very flight needs.
  const railShots = Math.max(...legs.map(({ railRounds, seconds }) => railRounds / seconds)) * railPeak;
  const powerKW = layout.powerKW + Math.min(0, railShots - weapons.railguns * railShotsPerSecond) * railShotKJ;
  const plan: ShipPlan = {
    weightKg, foundationTiles: tiles.length, width: maxX - minX + 1, height: tiles.at(-1)![1] - tiles[0]![1] + 1,
    thrusters: engines.count, cruiseKmPerSec: cruise, longestLegSec: Math.max(...uses.map((list) => list.reduce((sum, { seconds }) => sum + seconds, 0))),
    turrets: weapons.guns + weapons.rockets + weapons.railguns + 2 * (weapons.flankGuns + weapons.flankRockets), collectors: 2 * (size.collectors + size.promethium!.collectors),
    cargoSlots: slots, freeCargoSlots: slots - usedSlots, departureMagazines: Math.max(...departures.map(({ magazines }) => magazines)),
    stopsSec: cycle.stops, startMagazines: orbits[0]!.magazines ? Math.ceil((layout.fill.magazines + orbits[0]!.magazines * 3600) / 100) * 100 : 0,
    averagePowerKW: powerKW, solarPowerKW: layout.panels * panelKW(parts) * Math.min(...route.map((id) => sunOf(space, id))),
    rocketTurrets: weapons.rockets + 2 * weapons.flankRockets, railguns: weapons.railguns, cycleSec: cycle.seconds, firstStopSec: cycle.firstStop, longestStopSec, imports, spares: repairStock(parts),
    reactorCellsPerHour: strip.cellsPerHour, promethiumPerTrip: promethium,
    ...(size.promethium!.storeRows && { promethiumStore: storeCapacity(size.promethium!.storeRows) })
  };
  const handsPerSecond = (fastArm.beltItemsPerSecond ?? 0) * bulkHand * handShare;
  const lane = (feedBelt(catalog).beltCapacity ?? 0) / 2;
  const budget = {
    producedKW: strip.producedKW, neededKW: powerKW, startKW: strip.startPowerKW, solarKW: layout.panels * panelKW(parts) * sunOf(space, route[0]!),
    // One lane `A` feeds the whole bow.
    peakMagazines: Math.max(...legs.map(({ peakMagazines }) => peakMagazines)), hubMagazines: Math.min(lane, feedHands.bow * handsPerSecond)
  };
  const bounds = canvas.grid.getBounds();
  const [dx, dy] = [-Math.min(bounds.minX, minX), -Math.min(bounds.minY, layout.rows.bow)];
  type Compare = NonNullable<PlatformWaitCondition['condition']>['comparator'];
  const count = (itemId: string, comparator: Compare, constant: number, compareType: 'and' | 'or' = 'and'): PlatformWaitCondition =>
    ({ type: 'item_count', compareType, condition: { first_signal: { name: itemId }, constant, comparator } });
  const items: Record<Ammo, string> = { magazines: ammo.itemId, rockets: heavy.rocket.itemId, railRounds: heavy.rail.itemId };
  const { itemId: chunkId, hold, storeRows } = size.promethium!;
  const waits = (index: number): PlatformWaitCondition[] => {
    const stop = departures[index]!;
    const seconds = index ? Math.max(shortestStopSec, Math.round(cycle.stops[index]! / 10) * 10) : shortestStopSec;
    return [
      { type: 'time', compareType: 'and', ticks: seconds * 60 },
      ...ammoKinds.flatMap((kind) => stop[kind] ? [count(items[kind], '≥', stop[kind])] : []),
      ...(index ? [] : [...imports].map(([itemId, amount]) => count(itemId, '≥', amount))),
      ...(index ? [] : [count(chunkId, '=', 0)]),
      // The store drains into the hub gradually: an empty hub does not yet mean everything is unloaded.
      ...(index || !storeRows ? [] : [{ type: 'circuit', compareType: 'and', condition: { first_signal: { name: chunkId }, constant: 0, comparator: '=' } } satisfies PlatformWaitCondition]),
      ...[parts.fuel, parts.oxidizer].map(({ fluidId }): PlatformWaitCondition => ({
        type: 'circuit', compareType: 'and', condition: { first_signal: { type: 'fluid', name: fluidId }, constant: Math.round(stop.fuel / size.propellantTanks), comparator: '≥' }
      }))
    ];
  };
  // Time is counted from entering past the system edge. A full hold or little ammo turns the ship back earlier.
  const turn: PlatformWaitCondition[] = [
    { type: 'time', compareType: 'and', ticks: Math.floor(request.turnBackKm! / (cruise - farDrift) * 60) },
    ...(storeRows ? [] : [count(chunkId, '≥', hold, 'or')]), ...ammoKinds.map((kind) => count(items[kind], '<', reserve[kind], 'or'))
  ];
  const records = route.flatMap((station, index) => [{ station, waitConditions: waits(index) }, ...(index === gate ? [{ station: far, waitConditions: turn }] : [])]);
  const width = Math.max(bounds.minX + bounds.width, maxX + 1) + dx;
  const spatial: ShipBuild['spatial'] = {
    id: 'ship', label: `Ship ${request.route.join('-')} +${request.turnBackKm} km, ${request.speedKmPerSec} km/s, ${request.cargoBays} bays`, width, height: bounds.minY + bounds.height + dy,
    entities: canvas.grid.getEntities().map((entity): CodecPlacedEntity => ({ ...entity, tx: entity.tx + dx, ty: entity.ty + dy })),
    tiles: tiles.map(([tx, ty]) => ({ prototypeId: space.foundationId, tx: tx + dx, ty: ty + dy })),
    wires: canvas.wires, platformSchedule: { hubEntityId: hub.id, records }, inputs: [], outputs: []
  };
  return { plan, spatial, budget };
}
