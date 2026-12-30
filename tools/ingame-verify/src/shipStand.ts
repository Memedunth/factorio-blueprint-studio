import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SpaceAgeCatalog } from '../../../packages/data/src/spaceAgeCatalog.js';
import type { SpaceProfile } from '@fbs/ir';
import { RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from './factorio.js';
import { toLua } from './job.js';
import { TOOL_DIR, luaList } from './stand.js';

/**
 * Ship flight stand. Scenario — `lua/shipStand.lua`.
 *
 * `flyShips` builds each ship from a blueprint string above the first planet of the route and lets it fly by the schedule
 * from the same blueprint, at the normal asteroid rate. The stand fills hub requests by rocket from a planet that may
 * supply them. `flyHulls` flies empty rectangles: checks of speed and asteroid spawn formulas and choice of turrets.
 */

const WORK_ROOT = path.join(TOOL_DIR, '.work', 'ships');
const MAX_GAMES = 8;
const DEFAULT_GAMES = 6;
const TICKS_PER_SEC = 60;
/** Length for planets without a connection between them: such a ship will not fly anyway. */
const UNKNOWN_LEG_KM = 15_000;
/** A promethium ship flies there but does not arrive: it turns back on the way. */
export const FAR_STATION = 'shattered-planet';
export const PROMETHIUM = 'promethium-asteroid-chunk';
const MAGAZINE = 'firearm-magazine';
/** Ammunition of the three turrets of a heavy ship: the stand always watches them. */
export const AMMO_ITEMS = [MAGAZINE, 'rocket', 'railgun-ammo'] as const;
/** One rocket per platform every this many seconds: one launch site serves it. */
const ROCKET_EVERY_SEC = 30;

// ---------------------------------------------------------------- cases and reports

export interface ShipCase {
  id: string;
  blueprintString: string;
  /** Schedule stations in visiting order. The far station (`FAR_STATION`) is a turn in flight, not a stop. */
  route: readonly string[];
  /** Planned cruise speed, km/s. */
  speedKmPerSec: number;
  projectileDamageLevel: number;
  shootingSpeedLevel: number;
  /** Levels by the game's numbering; absent field — 0. */
  rocketDamageLevel?: number;
  railgunDamageLevel?: number;
  railgunSpeedLevel?: number;
  /** Turn distance beyond the system edge, km: the stand computes the trip time limit from it. Required with a far station. */
  turnBackKm?: number;
  roundTrips: number;
  /**
   * `minimal` — the hub has only `startItems`; `full` — also full turrets and engine tanks and 1.02 of every `item_count`
   * threshold of the schedule (more does not fit a heavy ship). The stand adds nothing more in either case.
   */
  start: 'minimal' | 'full';
  /** How many hub slots to fill with cargo `cargoItem`. */
  cargoFill?: number;
  cargoItem?: string;
  startItems?: Readonly<Record<string, number>>;
  /** Do not stop the flight after the first loss (to analyse causes). */
  keepGoing?: boolean;
  /** Repeats of one ship share a group and fly in one game: games with adjacent seeds partly share the asteroid stream. */
  group?: string;
  /** Items whose stock the report shows on every trip, besides ammunition and promethium. */
  tracked?: readonly string[];
  /** Without asteroids and with full engine tanks: check of schedule and delivery. Says nothing about defence and fuel. */
  calm?: boolean;
  /** Extra verdict conditions. */
  limits?: ShipLimits;
}

export interface ShipLimits {
  /** Longest stop after the first trip, s. */
  laterStopSec?: number;
  /** Share of each ammunition kind that must stay in the hub at the worst moment between stops. */
  ammoReserve?: number;
  /** Promethium chunks per lap, on average. */
  promethiumPerTrip?: number;
}

export interface FlyOptions {
  /** Folder in `.work/ships`; two simultaneous launches must have different ones. */
  name?: string;
  /** Games at once: default 6, at most 8. */
  games?: number;
  /** How many seconds between import rockets for one platform. */
  rocketEverySec?: number;
  /** How many game seconds a ship may stay in orbit before the stand declares it stuck. */
  departLimitSec?: number;
  timeoutMs?: number;
  /** Random state of the first game; each next one has its own. Repeating a ship with the same state proves nothing. */
  seed?: number;
}

type Counts = Record<string, number>;

export interface ShipLeg {
  from: string;
  /** None — the ship did not arrive. */
  to?: string;
  startTick: number;
  ticks: number;
  /** Speed every second, km/s. */
  speeds: number[];
  magazinesAtDeparture: number;
  magazinesAtArrival: number;
  minTurretAmmo?: number;
  fuelAtDeparture?: number;
  oxidizerAtDeparture?: number;
  minFuel?: number;
  minOxidizer?: number;
  spawned: Counts;
  /** Further fields are absent from older saved reports. Connections in flight order. */
  connections?: string[];
  /** Game correction to speed every second: −1 — subtracts 10 km/s (first half of a connection by travel, and all the way to beyond Aquilo), +1 — adds. */
  halves?: number[];
  /** Farthest beyond the system edge, km. */
  farKm?: number;
  /** Least ammunition in one turret by turret name. */
  turretAmmo?: Counts;
  /** Hub stocks per item: at start, lowest during the trip, at end; made (chunks — caught) and used. */
  stockAtDeparture?: Counts;
  lowestStock?: Counts;
  stockAtArrival?: Counts;
  made?: Counts;
  spent?: Counts;
  /** Lowest temperature of the hottest reactor. */
  minReactor?: number;
}

export interface ShipStop {
  planet: string;
  startTick: number;
  ticks: number;
  magazines?: number;
  /** Unmet departure condition → how many seconds it held the ship. */
  blocked: Counts;
  /** Delivered by rockets and taken to the planet. */
  delivered?: Counts;
  rockets?: number;
  unloaded?: Counts;
  /** Did not fit the hub; was lacking but less than the smallest rocket. */
  rejected?: Counts;
  unserved?: Counts;
}

export interface ShipFlight {
  id: string;
  /** Random state of the game in which the ship flew. */
  seed?: number;
  finished: boolean;
  reason?: string;
  problems: string[];
  endTick?: number;
  weightKg?: number;
  build?: { planned: number; built: number; tiles: number; plannedTiles: number; starterTiles: number; lostTiles: number; missingPlans: number };
  schedule?: Array<{ station: string; waits: number }>;
  legs: ShipLeg[];
  stops: ShipStop[];
  died: Array<{ name: string; x: number; y: number; tick: number; leg: number; cause?: string; distance?: number; planet?: string }>;
  tilesLost?: number;
  tilesAtStart?: number;
  tilesAtEnd?: number;
  firstTileLost?: { tick: number; leg: number; distance?: number; planet?: string };
  /** How many hub request groups the stand switched on after building. */
  sectionsSwitchedOn?: number;
  /** Hub and turret stocks at the moment of the first loss. */
  atLoss?: { tick: number; stock: Counts; turretAmmo: Counts };
  entityDamage?: number;
  tileDamage?: number;
  damageByName?: Counts;
  /** First hits on buildings: position relative to the hub and where the ship was. */
  hits?: Array<{ name: string; x: number; y: number; tick: number; cause?: string; planet?: string; distance?: number }>;
  minHubFreeSlots?: number;
  /** Fill share of machine buffers: 1 — enough power. */
  minSatisfaction?: number;
  satisfactionSum?: number;
  satisfactionSamples?: number;
  minAccumulator?: number;
  hub?: Counts;
  crafts?: Counts;
  /** Platform production statistics: including caught chunks and used magazines. */
  produced?: Counts;
  consumed?: Counts;
  statuses?: Record<string, Counts>;
  lastStatuses?: Record<string, Counts>;
}

export interface LegReport extends Omit<ShipLeg, 'speeds'> {
  seconds: number;
  meanSpeed: number;
  maxSpeed: number;
  /** Average after acceleration; undefined — the ship never reached a constant speed. */
  cruiseSpeed?: number;
  /** Lowest five-second average after acceleration, without the game's ±10 km/s correction on trip halves. */
  lowestSpeed?: number;
}

/** One full lap: from departure from the first station to the next such departure (the last one — to arrival). */
export interface TripReport {
  seconds: number;
  /** Promethium chunks caught. */
  promethium: number;
  /** Smallest share of ammunition stock with which the ship left the last stop, by kind. */
  ammoReserve: Counts;
  ammoSpent: Counts;
}

export interface ShipReport extends Omit<ShipFlight, 'legs'> {
  passed: boolean;
  /** Why it failed; an empty list means passed. */
  failures: string[];
  legs: LegReport[];
  trips: TripReport[];
}

export interface HullCase {
  id: string;
  w: number;
  h: number;
  /** Game route ID. */
  connection: string;
  ticks: number;
  warmupTicks?: number;
  /** The scenario sets the speed, km/s. */
  speed?: number;
  /** Or the engines give it with tanks filled to the share `fill`. */
  thrusters?: number;
  fill?: number;
  /** Two points of the route at which the ship stays for the first and second half of the time. */
  distances?: readonly [number, number];
  /** Count and remove everything that appears; otherwise turrets shoot and the stand counts hits on the hull. */
  countSpawns?: boolean;
  /** Upper left tiles of turrets from the upper left corner of the hull. */
  turrets?: ReadonlyArray<readonly [number, number]>;
  projectileDamageLevel?: number;
  shootingSpeedLevel?: number;
  stopAfterHits?: number;
  /** Stay in orbit of the route's final planet. */
  orbit?: boolean;
}

export interface HullFlight {
  id: string;
  weightKg: number;
  spawned: Counts;
  expected: number;
  chunks: number;
  expectedChunks: number;
  hits: number;
  firstHitTick?: number;
  tileDamage: number;
  entityDamage: number;
  magazines: number;
  km: number;
  speedSum: number;
  speedTicks: number;
  firstHalf: { sum: number; ticks: number };
  secondHalf: { sum: number; ticks: number };
  endTick: number;
}

// ---------------------------------------------------------------- pure part

/** Speed from mass and thrust, km/s (`fill` — tank fill share); `half` — route half: −1 first, +1 second. */
export function platformSpeed(weightKg: number, thrusters: number, fill: number, half: -1 | 0 | 1 = 0): number {
  const at = Math.min(1, Math.max(0, (fill - 0.1) / 0.7));
  const thrustShare = fill < 0.1 ? 0 : ((0.1 + 1.9 * at) * (1 - 0.49 * at)) / 1.02;
  const force = (thrusters * thrustShare * 3.672e8) / (1 + weightKg / 1e7) - 3.6e7;
  return force <= 0 ? 0 : Math.sqrt(force / (90 * (weightKg / 200) ** 0.8)) + 10 * half;
}

/** Seconds during which speed must stop growing to consider acceleration finished. */
const STEADY_WINDOW = 5;

const steadyFrom = (speeds: readonly number[]) => speeds.findIndex((speed, i) =>
  speed > 0 && i + STEADY_WINDOW < speeds.length && speeds[i + STEADY_WINDOW]! <= speed * 1.01);

/** Average speed after acceleration: from the first second after which speed grew under 1 % over five seconds. */
export function cruiseSpeed(speeds: readonly number[]): number | undefined {
  const start = steadyFrom(speeds);
  if (start < 0) return undefined;
  const steady = speeds.slice(start);
  return steady.reduce((sum, speed) => sum + speed, 0) / steady.length;
}

/** Game correction to speed: minus in the first half of a trip, plus in the second. */
const HALF_KM_PER_SEC = 10;

/**
 * Lowest speed after acceleration: a ship that ran short of fuel on the way loses it at the end, and the average does not
 * show this. Up to mid-trip the game subtracts 10 km/s, then adds it; the seconds nearest the middle are skipped.
 */
export function lowestSpeed(speeds: readonly number[]): number | undefined {
  const start = steadyFrom(speeds);
  if (start < 0) return undefined;
  const total = speeds.reduce((sum, speed) => sum + speed, 0);
  let flown = speeds.slice(0, start).reduce((sum, speed) => sum + speed, 0);
  let lowest: number | undefined;
  for (let i = start; i + STEADY_WINDOW <= speeds.length; i++) {
    const mean = speeds.slice(i, i + STEADY_WINDOW).reduce((sum, speed) => sum + speed, 0) / STEADY_WINDOW;
    const half = flown / total;
    flown += speeds[i]!;
    if (half > 0.4 && half < 0.6) continue;
    lowest = Math.min(lowest ?? Infinity, mean + (half < 0.5 ? HALF_KM_PER_SEC : -HALF_KM_PER_SEC));
  }
  return lowest;
}

/** How many seconds after a change of half or connection the speed is still moving to the new one. */
const HALF_SETTLE_SEC = 30;

/**
 * The same for a trip over several connections or with a turn beyond the system edge: there each connection counts its
 * halves separately, so the correction is removed using the stand's marks.
 */
export function plainSpeeds(speeds: readonly number[], halves: readonly number[]): { cruise?: number; lowest?: number } {
  const plain = speeds.map((speed, i) => speed - HALF_KM_PER_SEC * (halves[i] ?? 0));
  const start = steadyFrom(plain);
  if (start < 0) return {};
  let settled = start;
  let lowest: number | undefined;
  for (let i = start; i + STEADY_WINDOW <= plain.length; i++) {
    if (i > 0 && halves[i] !== halves[i - 1]) settled = i + HALF_SETTLE_SEC;
    const window = halves.slice(i, i + STEADY_WINDOW);
    if (i < settled || window.some((half) => half !== halves[i])) continue;
    lowest = Math.min(lowest ?? Infinity, plain.slice(i, i + STEADY_WINDOW).reduce((sum, speed) => sum + speed, 0) / STEADY_WINDOW);
  }
  const cruise = cruiseSpeed(plain);
  return { ...(cruise !== undefined && { cruise }), ...(lowest !== undefined && { lowest }) };
}

/**
 * Flight laps: usage, smallest ammunition share between stops and promethium chunks: unloaded at home, and after the last
 * lap, without unloading yet, the caught ones. A full hub lost a third of the catch, which the catch alone did not show.
 */
export function tripReports(route: readonly string[], legs: readonly LegReport[], stops: readonly ShipStop[] = []): TripReport[] {
  const trips: TripReport[] = [];
  const home = stops.filter(({ planet }) => planet === route[0]);
  for (let first = 0; first + route.length <= legs.length; first += route.length) {
    const own = legs.slice(first, first + route.length);
    const last = own.at(-1)!;
    if (last.to === undefined) break;
    const ammoReserve: Counts = {};
    const ammoSpent: Counts = {};
    let loaded: Counts = {};
    for (const leg of own) {
      // After a turn the ship flies with what is left: count the stock from the last real stop.
      if (leg.from !== FAR_STATION) loaded = leg.stockAtDeparture ?? {};
      for (const id of AMMO_ITEMS) {
        if (leg.spent?.[id]) ammoSpent[id] = (ammoSpent[id] ?? 0) + leg.spent[id];
        const base = loaded[id] ?? 0;
        if (base > 0) ammoReserve[id] = Math.min(ammoReserve[id] ?? 1, (leg.lowestStock?.[id] ?? base) / base);
      }
    }
    trips.push({
      seconds: ((legs[first + route.length]?.startTick ?? last.startTick + last.ticks) - own[0]!.startTick) / TICKS_PER_SEC,
      promethium: home[trips.length + 1]?.unloaded?.[PROMETHIUM] ?? own.reduce((total, leg) => total + (leg.made?.[PROMETHIUM] ?? 0), 0), ammoReserve, ammoSpent
    });
  }
  return trips;
}

const MIN_SPEED_SHARE = 0.95;

function limitFailures(limits: ShipLimits, stops: readonly ShipStop[], trips: readonly TripReport[]): string[] {
  const { laterStopSec, ammoReserve, promethiumPerTrip } = limits;
  const failures: string[] = [];
  const longest = Math.max(0, ...stops.slice(1).map(({ ticks }) => ticks / TICKS_PER_SEC));
  if (laterStopSec !== undefined && longest > laterStopSec) failures.push(`a later stop took ${longest.toFixed(0)}s, limit ${laterStopSec}s`);
  if (ammoReserve !== undefined) trips.forEach((trip, i) => {
    for (const [id, share] of Object.entries(trip.ammoReserve)) {
      if (share < ammoReserve) failures.push(`trip ${i + 1}: ${id} fell to ${(share * 100).toFixed(0)} % of the stock at departure`);
    }
  });
  if (promethiumPerTrip !== undefined && trips.length) {
    const mean = trips.reduce((total, trip) => total + trip.promethium, 0) / trips.length;
    if (mean < promethiumPerTrip) failures.push(`${mean.toFixed(0)} promethium chunks per trip, expected at least ${promethiumPerTrip.toFixed(0)}`);
  }
  return failures;
}

/** Stand verdict: all trips done, nothing lost, speed after acceleration nowhere below 95 % of the request. */
export function judgeShip(ship: Pick<ShipCase, 'speedKmPerSec' | 'roundTrips' | 'route' | 'limits'>, flight: ShipFlight): ShipReport {
  const legs = luaList(flight.legs).map(({ speeds: raw, halves: rawHalves, ...leg }): LegReport => {
    const speeds = luaList(raw);
    const connections = luaList(leg.connections ?? []);
    const long = connections.length > 1 || leg.farKm !== undefined;
    const plain = long ? plainSpeeds(speeds, luaList(rawHalves ?? [])) : { cruise: cruiseSpeed(speeds), lowest: lowestSpeed(speeds) };
    return {
      ...leg, ...(leg.connections && { connections }),
      seconds: leg.ticks / TICKS_PER_SEC,
      meanSpeed: speeds.length ? speeds.reduce((sum, speed) => sum + speed, 0) / speeds.length : 0,
      maxSpeed: Math.max(0, ...speeds),
      cruiseSpeed: plain.cruise,
      lowestSpeed: plain.lowest
    };
  });
  const died = luaList(flight.died);
  const problems = luaList(flight.problems);
  const failures = [...problems];
  if (!flight.finished) failures.push(flight.reason ?? 'not finished');
  const flown = legs.filter(({ to }) => to !== undefined).length;
  const planned = ship.roundTrips * ship.route.length;
  if (flown < planned) failures.push(`${flown} of ${planned} legs flown`);
  if (flight.tilesLost) {
    const at = flight.firstTileLost;
    failures.push(`${flight.tilesLost} tiles lost, first at tick ${at?.tick}, leg ${at?.leg}, ${at?.planet ?? `distance ${at?.distance?.toFixed(3)}`}`);
  }
  if (died.length) {
    const first = died[0]!;
    failures.push(`${died.length} entities lost, first ${first.name} at (${first.x}, ${first.y}), tick ${first.tick}, leg ${first.leg}, ${first.planet ?? `distance ${first.distance?.toFixed(3)}`}${first.cause ? `, by ${first.cause}` : ''}`);
  }
  legs.forEach((leg, i) => {
    if (leg.to === undefined) return;
    if (leg.cruiseSpeed === undefined) failures.push(`leg ${i + 1}: never reached steady speed`);
    else if (leg.cruiseSpeed < ship.speedKmPerSec * MIN_SPEED_SHARE) {
      failures.push(`leg ${i + 1} ${leg.from}-${leg.to}: cruise ${leg.cruiseSpeed.toFixed(1)} of ${ship.speedKmPerSec} km/s`);
    } else if ((leg.lowestSpeed ?? Infinity) < ship.speedKmPerSec * MIN_SPEED_SHARE) {
      failures.push(`leg ${i + 1} ${leg.from}-${leg.to}: slows down to ${leg.lowestSpeed!.toFixed(1)} of ${ship.speedKmPerSec} km/s`);
    }
  });
  const stops = luaList(flight.stops);
  const trips = tripReports(ship.route, legs, stops);
  if (ship.limits) failures.push(...limitFailures(ship.limits, stops, trips));
  return { ...flight, legs, trips, stops, died, problems, failures, passed: failures.length === 0 };
}

/** Splits cases between games in turn: neighbouring cases are usually equally heavy. Cases of one group go to one game. */
export function dealCases<T>(cases: readonly T[], games: number, groupOf?: (item: T) => string | undefined): T[][] {
  const groups = [...new Set(cases.map((item, i) => groupOf?.(item) ?? i))];
  const count = Math.max(1, Math.min(games, MAX_GAMES, groups.length));
  const gameOf = new Map(groups.map((group, i) => [group, i % count]));
  return Array.from({ length: count }, (_, game) => cases.filter((item, i) => gameOf.get(groupOf?.(item) ?? i) === game));
}

/**
 * Trip length between schedule stations, km. Where there is no direct connection, the game routes through a planet
 * without stopping. A trip to or from the far station goes only to the turn beyond the system edge.
 */
export function legKm({ connections }: Pick<SpaceProfile, 'connections'>, from: string, to: string, turnBackKm?: number): number {
  const edgeOf = connections.find((connection) => connection.to === FAR_STATION || connection.from === FAR_STATION);
  if (turnBackKm !== undefined && edgeOf && (from === FAR_STATION || to === FAR_STATION)) {
    const edge = edgeOf.to === FAR_STATION ? edgeOf.from : edgeOf.to;
    const near = from === FAR_STATION ? to : from;
    return turnBackKm + (near === edge ? 0 : legKm({ connections }, near, edge));
  }
  const distance = new Map([[from, 0]]);
  for (let changed = true; changed;) {
    changed = false;
    for (const connection of connections) for (const [a, b] of [[connection.from, connection.to], [connection.to, connection.from]] as const) {
      const reached = (distance.get(a) ?? Infinity) + connection.lengthKm;
      if (reached < (distance.get(b) ?? Infinity)) {
        distance.set(b, reached);
        changed = true;
      }
    }
  }
  return distance.get(to) ?? UNKNOWN_LEG_KM;
}

/**
 * 2×2 turrets evenly along the nose and `flank` on each side. Those that do not fit in one row go into
 * the next rows behind it.
 */
export function turretRow(w: number, h: number, bow: number, flank: number): Array<[number, number]> {
  const rows = Math.ceil(bow / Math.floor(w / 2));
  const front = Array.from({ length: rows }, (_, row) => {
    const count = Math.floor(bow / rows) + (row < bow % rows ? 1 : 0);
    return Array.from({ length: count }, (__, i): [number, number] => [count === 1 ? Math.floor(w / 2) - 1 : Math.round((i * (w - 2)) / (count - 1)), row * 2]);
  }).flat();
  const sides = Array.from({ length: flank }, (_, i) => rows * 2 + Math.round(((i + 1) * (h - rows * 2)) / (flank + 1)) - 1);
  return [...front, ...sides.flatMap((y): Array<[number, number]> => [[0, y], [w - 2, y]])];
}

// ---------------------------------------------------------------- game launch

async function runGame<T>(name: string, cases: readonly object[], maxTicks: number, timeoutMs: number, seed: number): Promise<T[]> {
  const install = locateFactorio();
  if (!install.hasSpaceAge) throw new Error(`Factorio ${install.version} has no Space Age`);
  const files = prepareWorkDir(
    path.join(WORK_ROOT, name), install, path.join(TOOL_DIR, 'lua', 'shipStand.lua'),
    `return ${toLua({ outputFile: RESULT_FILE, maxTicks: maxTicks - 60, seed, cases })}\n`, modsForGameVersion('space-age')
  );
  const outcome = await runTestScenario(install, files, maxTicks, timeoutMs);
  if (!existsSync(files.resultFile)) {
    throw new Error(`${name}: Factorio wrote no result (exit=${outcome.exitCode}, timedOut=${outcome.timedOut})\n${outcome.logTail}`);
  }
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as { cases: T[]; fatal?: string };
  if (raw.fatal) throw new Error(`${name}: ${raw.fatal}`);
  return luaList(raw.cases);
}

async function runAll<C extends { id: string; group?: string }, T extends { id: string }>(
  cases: readonly C[], toJob: (item: C) => object, maxTicks: number, options: FlyOptions
): Promise<T[]> {
  const ids = new Set(cases.map(({ id }) => id));
  if (ids.size !== cases.length) throw new Error('Ship stand: case ids must be unique');
  if (!cases.length) return [];
  const name = options.name ?? 'fly';
  const games = dealCases(cases, options.games ?? DEFAULT_GAMES, ({ group }) => group);
  const results = await Promise.all(games.map((part, i) => runGame<T>(`${name}-${i + 1}`, part.map(toJob), maxTicks, options.timeoutMs ?? 30 * 60_000, (options.seed ?? 1) + i)));
  const byId = new Map(results.flat().map((result) => [result.id, result]));
  return cases.map(({ id }) => byId.get(id)!);
}

/** Flies all ships and returns reports in the order of the cases. */
export async function flyShips(cases: readonly ShipCase[], options: FlyOptions = {}): Promise<ShipReport[]> {
  const departLimitTicks = (options.departLimitSec ?? 600) * TICKS_PER_SEC;
  const space = new SpaceAgeCatalog().getSpace()!;
  const legLimitTicks = ({ route, turnBackKm, speedKmPerSec }: ShipCase) => route.map((from, i) =>
    Math.ceil(((2 * legKm(space, from, route[(i + 1) % route.length]!, turnBackKm)) / speedKmPerSec + 60) * TICKS_PER_SEC));
  const maxTicks = Math.max(0, ...cases.map((ship) => ship.roundTrips * legLimitTicks(ship).reduce((sum, ticks) => sum + ticks + departLimitTicks, 0))) + 600;
  const flights = await runAll<ShipCase, ShipFlight>(cases, ({ limits: _limits, group: _group, tracked = [], ...ship }) => {
    const farStation = ship.route.includes(FAR_STATION) ? FAR_STATION : undefined;
    return {
      cargoItem: 'processing-unit', magazine: MAGAZINE, ...ship, ammo: AMMO_ITEMS, farStation,
      tracked: [...new Set([...AMMO_ITEMS, ...(farStation ? [PROMETHIUM] : []), ...tracked])],
      rocketTicks: (options.rocketEverySec ?? ROCKET_EVERY_SEC) * TICKS_PER_SEC, departLimitTicks, legLimitTicks: legLimitTicks(ship)
    };
  }, maxTicks, options);
  return flights.map((flight, i) => judgeShip(cases[i]!, flight));
}

export const flyHulls = (cases: readonly HullCase[], options: FlyOptions = {}): Promise<HullFlight[]> =>
  runAll<HullCase, HullFlight>(cases, (hull) => ({ fill: 1, ...hull }), Math.max(0, ...cases.map(({ ticks }) => ticks)) + 600, { name: 'hulls', ...options });

// ---------------------------------------------------------------- check of the stand itself

const CONNECTIONS = ['nauvis-vulcanus', 'nauvis-gleba', 'nauvis-fulgora', 'vulcanus-gleba', 'gleba-fulgora'] as const;

const sum = (counts: Counts) => Object.values(counts).reduce((total, value) => total + value, 0);
const percent = (fact: number, plan: number) => `${((fact / plan - 1) * 100).toFixed(2)} %`;

/** Speed (1 %) and asteroid spawn (5 %) formulas on five routes of the inner planets. */
async function prove(): Promise<number> {
  const speeds = CONNECTIONS.flatMap((connection, i): HullCase[] => [[20, 50, 4, 1], [50, 20, 3, 0.45], [40, 60, 6, 0.6]].map(([w, h, thrusters, fill]) => ({
    id: `speed ${connection} ${w}x${h} n${thrusters} fill ${fill}`, w: w! + i, h: h!, thrusters, fill, connection, ticks: 9000, distances: [0.25, 0.75], countSpawns: true
  })));
  const spawns = CONNECTIONS.flatMap((connection): HullCase[] => [[24, 40, 160], [34, 54, 160], [44, 60, 220]].map(([w, h, speed]) => ({
    id: `spawn ${connection} ${w}x${h} v${speed}`, w: w!, h: h!, speed, connection, ticks: 34_200, warmupTicks: 60, countSpawns: true
  })));
  const flights = await flyHulls([...speeds, ...spawns], { name: 'prove' });
  let failed = 0;
  const check = (id: string, text: string, ok: boolean) => {
    if (!ok) failed++;
    console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${id}: ${text}`);
  };
  speeds.forEach((hull, i) => {
    const flight = flights[i]!;
    for (const [half, measured] of [[-1, flight.firstHalf], [1, flight.secondHalf]] as const) {
      const plan = platformSpeed(flight.weightKg, hull.thrusters!, hull.fill!, half);
      const fact = measured.sum / measured.ticks;
      check(`${hull.id} half ${half}`, `${fact.toFixed(2)} km/s, formula ${plan.toFixed(2)} (${percent(fact, plan)})`, Math.abs(fact / plan - 1) <= 0.01);
    }
  });
  for (const connection of CONNECTIONS) {
    const own = flights.slice(speeds.length).filter((_, i) => spawns[i]!.connection === connection);
    const total = (pick: (flight: HullFlight) => number) => own.reduce((all, flight) => all + pick(flight), 0);
    for (const [kind, fact, plan] of [['asteroids', total((f) => sum(f.spawned)), total((f) => f.expected)], ['chunks', total((f) => f.chunks), total((f) => f.expectedChunks)]] as const) {
      check(`${connection} ${kind}`, `${fact}, formula ${plan.toFixed(0)} (${percent(fact, plan)})`, Math.abs(fact / plan - 1) <= 0.05);
    }
  }
  return failed ? 1 : 0;
}

// ---------------------------------------------------------------- command line

const seconds = (ticks: number) => `${(ticks / TICKS_PER_SEC).toFixed(0)}s`;

/** Three ammunition kinds and imports over a trip: "stock at start > lowest > at end, used, made". */
function stockLine(leg: LegReport): string {
  const parts = Object.keys(leg.stockAtDeparture ?? {}).flatMap((id) => {
    const [start, low, end, made, spent] = [leg.stockAtDeparture, leg.lowestStock, leg.stockAtArrival, leg.made, leg.spent].map((counts) => counts?.[id] ?? 0);
    return start || end || made || spent ? [`${id} ${start} > ${low} > ${end} (spent ${spent}, made ${made})`] : [];
  });
  return [...parts, ...(leg.minReactor === undefined ? [] : [`reactor min ${leg.minReactor.toFixed(0)} C`])].join(', ');
}

const counted = (label: string, counts: Counts | undefined) => (counts && sum(counts) ? ` ${label} ${JSON.stringify(counts)}` : '');

export function describeShip(report: ShipReport): string {
  const lines = [`${report.passed ? 'OK  ' : 'FAIL'} ${report.id} (seed ${report.seed ?? '-'})${report.passed ? '' : `: ${report.failures.join('; ')}`}`];
  report.legs.forEach((leg, i) => lines.push(
    `    leg ${i + 1} ${leg.from} -> ${leg.to ?? '?'}: ${leg.seconds.toFixed(0)}s, cruise ${leg.cruiseSpeed?.toFixed(1) ?? '-'} low ${leg.lowestSpeed?.toFixed(1) ?? '-'} max ${leg.maxSpeed.toFixed(1)} km/s, `
    + `magazines ${leg.magazinesAtDeparture} -> ${leg.magazinesAtArrival}, turret min ${leg.minTurretAmmo ?? '-'}${Object.keys(leg.turretAmmo ?? {}).length > 1 ? ` ${JSON.stringify(leg.turretAmmo)}` : ''}, `
    + `fuel min ${leg.minFuel?.toFixed(0) ?? '-'}/${leg.minOxidizer?.toFixed(0) ?? '-'}, asteroids ${JSON.stringify(leg.spawned)}`
    + `${leg.farKm === undefined ? '' : `, ${leg.farKm.toFixed(0)} km past the edge`}${stockLine(leg) && `\n        ${stockLine(leg)}`}`
  ));
  lines.push(`    stops: ${report.stops.map((stop) => `${stop.planet} ${seconds(stop.ticks)}${sum(stop.blocked) ? ` ${JSON.stringify(stop.blocked)}` : ''}`
    + `${stop.rockets ? ` ${stop.rockets} rockets` : ''}${counted('delivered', stop.delivered)}${counted('unloaded', stop.unloaded)}${counted('no room', stop.rejected)}${counted('below one rocket', stop.unserved)}`).join(', ')}`);
  const shares = (trip: TripReport) => Object.entries(trip.ammoReserve).map(([id, share]) => `${id} ${(share * 100).toFixed(0)} %`).join(', ');
  report.trips.forEach((trip, i) => lines.push(`    trip ${i + 1}: ${trip.seconds.toFixed(0)}s, lowest stock ${shares(trip) || '-'}${trip.promethium ? `, promethium ${trip.promethium}` : ''}`));
  if (!report.passed) lines.push(`    hub ${JSON.stringify(report.hub)}`, `    last statuses ${JSON.stringify(report.lastStatuses)}`);
  if (report.atLoss) lines.push(`    at the first loss, tick ${report.atLoss.tick}: hub ${JSON.stringify(report.atLoss.stock)}, turrets ${JSON.stringify(report.atLoss.turretAmmo)}`);
  return lines.join('\n');
}

async function main(args: readonly string[]): Promise<number> {
  const option = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const [command] = args;
  if (command === 'prove') return prove();
  if (!command || command.startsWith('--')) {
    console.log('usage: verify:ships <cases.json> [--out=report.json] [--games=N] [--name=dir] | prove');
    return 2;
  }
  const cases = JSON.parse(readFileSync(command, 'utf8')) as ShipCase[];
  const reports = await flyShips(cases, { name: option('name'), games: option('games') ? Number(option('games')) : undefined });
  for (const report of reports) console.log(describeShip(report));
  const out = option('out') ?? path.join(WORK_ROOT, 'report.json');
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(reports, null, 1));
  console.log(`${reports.filter(({ passed }) => passed).length} of ${reports.length} passed; ${out}`);
  return reports.every(({ passed }) => passed) ? 0 : 1;
}

// Other scenarios import the module too, and vite-node removes the file path from argv, so a flag marks a console launch.
if (process.argv.includes('--cli')) process.exitCode = await main(process.argv.slice(2).filter((arg) => arg !== '--cli'));
