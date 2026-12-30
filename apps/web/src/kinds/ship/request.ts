import { shipLimits } from '@fbs/engine';
import type { SpaceProfile } from '@fbs/ir';
import { isRecord } from '../requestFields';

/** Request of the "Ship" kind: planets without order, `shortestRoute` computes the flight order. */
export interface ShipKindRequest {
  /** Route planets in `heavyPlanets` order, at least two. */
  readonly planets: readonly string[];
  readonly cargoBays: number;
  /** A number or `max`: the fastest ship that composes. The engine decides how fast that is. */
  readonly speedKmPerSec: number | 'max';
  readonly projectileDamageLevel: number;
  readonly shootingSpeedLevel: number;
  /** Without the field, normal quality. */
  readonly thrusterQualityId?: string;
  /** Promethium flight: how many kilometres beyond the system edge to turn back. The route is then fixed, planets do not matter. */
  readonly turnBackKm?: number;
  /** Rocket and railgun research, 0 without the field. Needed only for large asteroids. */
  readonly rocketDamageLevel?: number;
  readonly railgunDamageLevel?: number;
  readonly railgunSpeedLevel?: number;
}

/** 2 — "Maximum" speed, thruster quality, Aquilo and promethium flight. Version 1 records are read unchanged. */
export const shipSchema = 2;

/**
 * Whether to show Aquilo and the promethium flight. While there are no ships for large asteroids, the site does not offer
 * them and does not accept links with them.
 */
export const heavyShipsReady: boolean = true;

/** Planets between which a ship with gun turrets flies: further on large asteroids occur. */
export const shipPlanets: readonly string[] = ['nauvis', 'vulcanus', 'gleba', 'fulgora'];
/** Together with Aquilo, where rockets are also needed. */
export const heavyPlanets: readonly string[] = [...shipPlanets, 'aquilo'];
export const planetsOf = (heavy: boolean) => (heavy ? heavyPlanets : shipPlanets);
export const minPlanets = 2;

/** Qualities from normal; for thrusters only. */
export const thrusterQualities: readonly string[] = ['normal', 'uncommon', 'rare', 'epic', 'legendary'];

/** Route of the promethium flight. The system edge is not mentioned in it: the ship does not stop there. */
export const promethiumRoute: readonly string[] = ['nauvis', 'aquilo'];
/** The turn-back the form sets when the promethium flight is enabled. */
export const defaultTurnBackKm = 60_000;

export type ShipArea = 'inner' | 'aquilo' | 'promethium';
export const shipArea = ({ planets, turnBackKm }: Pick<ShipKindRequest, 'planets' | 'turnBackKm'>): ShipArea =>
  turnBackKm !== undefined ? 'promethium' : planets.some((id) => !shipPlanets.includes(id)) ? 'aquilo' : 'inner';

interface Range { readonly min: number; readonly max: number }

/** Bays: beyond the system edge the ship carries more of its own ammo, so more bays are allowed there. */
export const cargoBayLimits = (area: ShipArea): Range => shipLimits[area === 'promethium' ? 'edgeCargoBays' : 'cargoBays'];

/** Simple mode speeds, km/s. */
export const shipSpeeds = { calm: 100, normal: 160, fast: 215 } as const;
export type ShipSpeed = keyof typeof shipSpeeds;
const speedNames = Object.keys(shipSpeeds) as ShipSpeed[];

type Research = Pick<ShipKindRequest, 'projectileDamageLevel' | 'shootingSpeedLevel' | 'rocketDamageLevel'>;
type SpeedRequest = Research & Pick<ShipKindRequest, 'planets' | 'turnBackKm'>;

/** The highest speed through large asteroids at the lowest level of the three researches: bullets, shooting speed, explosives. */
const heavySpeeds = [{ level: 0, max: 100 }, { level: 5, max: 150 }, { level: 6, max: 200 }] as const;
const slowest = heavySpeeds[0].max;

/** Route speed limits: up to Aquilo and beyond the system edge, only those verified by flights. */
export function speedRange(request: SpeedRequest): Range {
  const area = shipArea(request);
  if (area === 'inner') return shipLimits.speedKmPerSec;
  const { projectileDamageLevel, shootingSpeedLevel, rocketDamageLevel = 0 } = request;
  const lowest = area === 'aquilo' ? Math.min(projectileDamageLevel, shootingSpeedLevel, rocketDamageLevel) : 0;
  return { min: slowest, max: Math.max(...heavySpeeds.filter(({ level }) => level <= lowest).map(({ max }) => max)) };
}

/** Ready route speeds within `speedRange`. */
export function speedPresets(request: SpeedRequest): Readonly<Partial<Record<ShipSpeed, number>>> {
  const { max } = speedRange(request);
  const own = shipArea(request) === 'inner' ? shipSpeeds : { calm: slowest, normal: 150, fast: 200 };
  return Object.fromEntries(speedNames.flatMap((name) => own[name] <= max ? [[name, own[name]]] : []));
}

/** Whether the route has the "Maximum" choice: where only one speed is allowed there is nothing to search. */
export function hasMaximum(request: SpeedRequest): boolean {
  const { min, max } = speedRange(request);
  return min < max;
}

/** The speed request `to` allows: a ready one is replaced by its namesake, a number is clamped to the limits. */
export function fitSpeed(speed: number | 'max', from: SpeedRequest, to: SpeedRequest): number | 'max' {
  const { min, max } = speedRange(to);
  if (speed === 'max') return hasMaximum(to) ? speed : max;
  const presets = speedPresets(from);
  const preset = speedNames.find((name) => presets[name] === speed);
  return (preset && speedPresets(to)[preset]) ?? Math.min(max, Math.max(min, speed));
}

/**
 * The smallest values the form suggests for a heavy route. Up to Aquilo only explosives, and only when its level is not yet
 * given: the player has already entered the other research. Beyond the system edge, everything with which a ship at
 * `defaultTurnBackKm` composes.
 */
const proposals = {
  aquilo: { rocketDamageLevel: 4 },
  promethium: { cargoBays: 40, projectileDamageLevel: 10, shootingSpeedLevel: 6, rocketDamageLevel: 10, railgunDamageLevel: 4, railgunSpeedLevel: 4 }
} as const;
const proposedFields = [
  'cargoBays', 'speedKmPerSec', 'projectileDamageLevel', 'shootingSpeedLevel', 'rocketDamageLevel', 'railgunDamageLevel', 'railgunSpeedLevel'
] as const;
type ProposedFields = Pick<ShipKindRequest, typeof proposedFields[number]>;

/** What the form changed itself along with the route: shows it to the player and restores it when the route differs again. */
export interface ShipProposal { readonly before: ProposedFields; readonly after: ProposedFields }

/** Whether the request holds something suggested that the player has not edited. Speed does not count: the switch shows it. */
export const isProposed = (value: ShipKindRequest, { before, after }: ShipProposal) =>
  proposedFields.some((field) => field !== 'speedKmPerSec' && before[field] !== after[field] && value[field] === after[field]);

function fitted(from: ShipKindRequest, to: ShipKindRequest): ShipKindRequest {
  const { min, max } = cargoBayLimits(shipArea(to));
  return { ...to, cargoBays: Math.min(max, Math.max(min, to.cargoBays)), speedKmPerSec: fitSpeed(to.speedKmPerSec, from, to) };
}

/**
 * The request after a form change. When the route type changes, the suggestion for the old one is undone where the player
 * did not edit it, and a suggestion for the new one is made.
 */
export function changeRequest(value: ShipKindRequest, patch: Partial<ShipKindRequest>, last?: ShipProposal): { request: ShipKindRequest; proposal?: ShipProposal } {
  const changed = { ...value, ...patch };
  const area = shipArea(changed);
  if (area === shipArea(value)) return { request: fitted(value, changed), ...(last && { proposal: last }) };
  const undone = Object.fromEntries(last ? proposedFields.flatMap((field) => changed[field] === last.after[field] ? [[field, last.before[field]]] : []) : []);
  const own: ShipKindRequest = { ...changed, ...undone };
  const raised = area === 'inner' ? [] : Object.entries(proposals[area]).filter(([field, least]) => {
    const now = own[field as keyof typeof proposals.promethium] ?? 0;
    return area === 'aquilo' ? now === 0 : now < least;
  });
  // The restored speed is still from the route between inner planets.
  const next = fitted('speedKmPerSec' in undone ? { ...defaultShipRequest(), speedKmPerSec: own.speedKmPerSec } : value, { ...own, ...Object.fromEntries(raised) });
  const request = Object.fromEntries(Object.entries(next).filter(([, field]) => field !== undefined)) as unknown as ShipKindRequest;
  return { request, ...(area !== 'inner' && { proposal: { before: own, after: request } }) };
}

const within = (value: unknown, { min, max }: { min: number; max: number }): value is number => typeof value === 'number' && value >= min && value <= max;
const isLevel = (value: unknown, limits: { min: number; max: number }): value is number => Number.isInteger(value) && within(value, limits);

export function defaultShipRequest(): ShipKindRequest {
  return {
    planets: shipPlanets.slice(0, minPlanets), cargoBays: 4, speedKmPerSec: shipSpeeds.normal, projectileDamageLevel: 4, shootingSpeedLevel: 4
  };
}

/** Optional fields of version 2: `q` — thruster quality, `t` — turn-back, `r` — rocket damage, `g` and `h` — railgun damage and speed. */
interface ShipRecord { p: string[]; c: number; v: number | 'max'; d: number; s: number; q?: string; t?: number; r?: number; g?: number; h?: number }

export function encodeShipRequest(request: ShipKindRequest): ShipRecord {
  const { planets, cargoBays, speedKmPerSec, projectileDamageLevel, shootingSpeedLevel, thrusterQualityId, turnBackKm } = request;
  const { rocketDamageLevel, railgunDamageLevel, railgunSpeedLevel } = request;
  return {
    p: [...planets], c: cargoBays, v: speedKmPerSec, d: projectileDamageLevel, s: shootingSpeedLevel, ...(thrusterQualityId && { q: thrusterQualityId }),
    ...(turnBackKm !== undefined && { t: turnBackKm }), ...(rocketDamageLevel && { r: rocketDamageLevel }),
    ...(railgunDamageLevel && { g: railgunDamageLevel }), ...(railgunSpeedLevel && { h: railgunSpeedLevel })
  };
}

export function decodeShipRequest(value: unknown, schema: number, heavy = heavyShipsReady): ShipKindRequest | undefined {
  if (!(schema === 1 || schema === shipSchema) || !isRecord(value)) return undefined;
  const { p, c, v, d, s } = value;
  // The first version knew neither Aquilo nor the other fields: its record means the same as then.
  const planets = planetsOf(heavy && schema > 1);
  if (!Array.isArray(p) || new Set(p).size !== p.length || p.length < minPlanets || !p.every((id) => planets.includes(id))) return undefined;
  const area = shipArea({ planets: p as string[], ...(schema > 1 && value.t !== undefined && { turnBackKm: value.t as number }) });
  if (!isLevel(c, cargoBayLimits(area)) || !(within(v, shipLimits.speedKmPerSec) || (schema > 1 && v === 'max'))) return undefined;
  if (!isLevel(d, shipLimits.projectileDamageLevel) || !isLevel(s, shipLimits.shootingSpeedLevel)) return undefined;
  const base = {
    planets: planets.filter((id) => p.includes(id)), cargoBays: c, speedKmPerSec: v as number | 'max', projectileDamageLevel: d, shootingSpeedLevel: s
  };
  if (schema === 1) return base;
  const { q, t, r, g, h } = value;
  if (q !== undefined && !(typeof q === 'string' && thrusterQualities.includes(q))) return undefined;
  if (t !== undefined && !(heavy && within(t, shipLimits.turnBackKm))) return undefined;
  if (r !== undefined && !isLevel(r, shipLimits.rocketDamageLevel)) return undefined;
  if (g !== undefined && !isLevel(g, shipLimits.railgunDamageLevel)) return undefined;
  if (h !== undefined && !isLevel(h, shipLimits.railgunSpeedLevel)) return undefined;
  const request = {
    ...base, ...(q !== undefined && q !== thrusterQualities[0] && { thrusterQualityId: q as string }), ...(t !== undefined && { turnBackKm: t }),
    ...(r && { rocketDamageLevel: r }), ...(g && { railgunDamageLevel: g }), ...(h && { railgunSpeedLevel: h })
  };
  // A link gives no speed that the form does not give on this route.
  return area === 'inner' ? request : { ...request, speedKmPerSec: fitSpeed(request.speedKmPerSec, request, request) };
}

/** Flight between two planets: length and the planets along the way up to and including `to`. */
interface Leg { lengthKm: number; stops: readonly string[] }

/**
 * Shortest flights between the ship's planets. Where there is no direct route, the ship stops at a planet on the way;
 * it flies through Aquilo only when it is selected.
 */
function shortestLegs({ connections }: SpaceProfile, planets: readonly string[]): (from: string, to: string) => Leg | undefined {
  const legs = new Map<string, Leg>();
  const get = (from: string, to: string) => legs.get(`${from}>${to}`);
  const offer = (from: string, to: string, leg: Leg) => {
    if (leg.lengthKm < (get(from, to)?.lengthKm ?? Infinity)) legs.set(`${from}>${to}`, leg);
  };
  for (const { from, to, lengthKm } of connections) {
    if (!planets.includes(from) || !planets.includes(to)) continue;
    offer(from, to, { lengthKm, stops: [to] });
    offer(to, from, { lengthKm, stops: [from] });
  }
  for (const via of planets) for (const from of planets) for (const to of planets) {
    const [first, second] = [get(from, via), get(via, to)];
    if (from !== to && first && second) offer(from, to, { lengthKm: first.lengthKm + second.lengthKm, stops: [...first.stops, ...second.stops] });
  }
  return get;
}

/**
 * The shortest loop through all the request's planets; for equal lengths, the first in order. Starts above Nauvis if the loop
 * misses it: only there are no asteroids, and a new ship stocks up calmly. `stops` are all stops of the loop including
 * intermediate ones, without repeating the first at the end. `undefined` — the planets are not connected.
 */
export function shortestRoute(planets: readonly string[], space: SpaceProfile): { stops: readonly string[]; lengthKm: number } | undefined {
  const legBetween = shortestLegs(space, heavyPlanets.filter((id) => shipPlanets.includes(id) || planets.includes(id)));
  const [start] = planets;
  if (start === undefined) return undefined;
  let best: Leg | undefined;
  const visit = (at: string, rest: readonly string[], { stops, lengthKm }: Leg) => {
    for (const next of rest.length ? rest : [start]) {
      const leg = legBetween(at, next);
      if (!leg) continue;
      const path: Leg = { stops: [...stops, ...leg.stops], lengthKm: lengthKm + leg.lengthKm };
      if (rest.length) visit(next, rest.filter((id) => id !== next), path);
      else if (!best || path.lengthKm < best.lengthKm) best = { ...path, stops: path.stops.slice(0, -1) };
    }
  };
  visit(start, planets.slice(1), { stops: [start], lengthKm: 0 });
  const first = best?.stops.indexOf(shipPlanets[0]!) ?? -1;
  return best && first > 0 ? { ...best, stops: [...best.stops.slice(first), ...best.stops.slice(0, first)] } : best;
}
