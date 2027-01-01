import type {
  AsteroidSpawn, IGameDataCatalog, QualityPrototype, SpaceConnection, SpaceProfile, TechnologyPrototype, ThrusterProfile
} from '@fbs/ir';
import { nameOfId, shortNumber } from '../naming/playerNames.js';
import { ShipRequestError } from './types.js';
import type { ShipRequest } from './types.js';

/** Platform physics: speed, asteroid flow, bullets per asteroid. Checked against game 2.1.28. */

const ticksPerSecond = 60;
/** Thruster thrust in the units of the game's equation: consumption per tick × effectivity × this constant (2 × 0.51 -> 102 000). */
const thrustPerFluid = 1e5;

export interface ThrusterWork {
  /** Consumption of each fluid by one thruster per second. */
  fluidPerSecond: number;
  thrust: number;
}

/** Performance of one thruster at tank fill share `fill`. */
export function thrusterWork(profile: ThrusterProfile, fill: number): ThrusterWork {
  const { min, max } = profile;
  const share = Math.min(1, Math.max(0, (fill - min.fill) / (max.fill - min.fill)));
  const fluidPerSecond = min.fluidPerSecond + share * (max.fluidPerSecond - min.fluidPerSecond);
  const effectivity = min.effectivity + share * (max.effectivity - min.effectivity);
  return { fluidPerSecond, thrust: fluidPerSecond / ticksPerSecond * effectivity * thrustPerFluid };
}

/** Gain per quality level: `default_multiplier` of the quality prototype (game docs 2.1), unless the catalog gives another. */
const gainPerQualityLevel = 0.3;

/**
 * A thruster with quality: thrust and consumption grow equally, fuel efficiency is the same. Probe on 2.1.28, full tanks:
 * normal, rare and legendary take 120, 192 and 300 units of each fluid per second, and the speeds agree with thrust ×1,
 * ×1.6 and ×2.5.
 */
export function thrusterOfQuality(profile: ThrusterProfile, { level, multipliers }: QualityPrototype): ThrusterProfile {
  const gain = multipliers?.default ?? 1 + gainPerQualityLevel * level;
  const { min, max } = profile;
  return { ...profile, min: { ...min, fluidPerSecond: min.fluidPerSecond * gain }, max: { ...max, fluidPerSecond: max.fluidPerSecond * gain } };
}

function dragFactor({ drag }: SpaceProfile, weightKg: number): number {
  return drag.quadratic * (weightKg / drag.areaWeight) ** drag.exponent;
}

/** Steady speed, km/s, without the ±10 km/s correction for the halves of a route. */
export function cruiseSpeed(space: SpaceProfile, weightKg: number, thrust: number): number {
  const net = thrust / (1 + weightKg / space.drag.dampingWeight) - space.drag.constant;
  return net <= 0 ? 0 : ticksPerSecond * Math.sqrt(net / dragFactor(space, weightKg));
}

/** The thrust at which a platform of mass `weightKg` holds the speed `speedKmPerSec`. */
export function requiredThrust(space: SpaceProfile, weightKg: number, speedKmPerSec: number): number {
  const perTick = speedKmPerSec / ticksPerSecond;
  return (dragFactor(space, weightKg) * perTick * perTick + space.drag.constant) * (1 + weightKg / space.drag.dampingWeight);
}

export function shipWeight(space: SpaceProfile, hubKg: number, tiles: number): number {
  return hubKg + space.foundationWeightKg * tiles;
}

/** Spawn probability at route point 0…1; outside the outer points, as at the outer one. */
function probabilityAt(spawn: AsteroidSpawn, position: number): number {
  const { points } = spawn;
  let previous = points[0];
  if (!previous || position <= previous.position) return previous?.probability ?? 0;
  for (const point of points) {
    if (position <= point.position) {
      const share = (position - previous.position) / (point.position - previous.position || 1);
      return previous.probability + share * (point.probability - previous.probability);
    }
    previous = point;
  }
  return previous.probability;
}

/** The flights of the route around the loop. */
export function routeLegs(space: SpaceProfile, route: readonly string[]): SpaceConnection[] {
  return route.map((from, index) => {
    const to = route[(index + 1) % route.length]!;
    const found = space.connections.find((connection) => (connection.from === from && connection.to === to)
      || (connection.from === to && connection.to === from));
    if (!found) throw new ShipRequestError('SHIP_NO_CONNECTION', `No space connection between ${from} and ${to}`, { from, to });
    return found;
  });
}

/** Asteroids or chunks by their ID: how many. */
export type AsteroidCounts = ReadonlyMap<string, number>;

const spawnDivisor = 1024;
/** Margins around the ship's bounding box within which the game counts spawn, and the multiplier of the band per km per tick. */
export const spawnMarginX = 96;
const spawnMarginY = 120;
const spawnPerKmPerTick = 10;
const legSamples = 60;

/** Spawn per tick for probability 1. */
export function spawnScale(width: number, height: number, speedKmPerSec: number): number {
  const lane = width + spawnMarginX;
  return (lane + height + spawnMarginY + lane * speedKmPerSec / ticksPerSecond * spawnPerKmPerTick) / spawnDivisor;
}

/** Expected spawn on the part `start`…`end` of a flight: the definitions of the connection and of both planets at its ends. */
export function legSpawns(
  space: SpaceProfile, leg: SpaceConnection, width: number, height: number, speedKmPerSec: number, start = 0, end = 1
): AsteroidCounts {
  const counts = new Map<string, number>();
  const ticks = leg.lengthKm * (end - start) / speedKmPerSec * ticksPerSecond;
  const perSample = spawnScale(width, height, speedKmPerSec) * ticks / legSamples;
  const add = (spawns: readonly AsteroidSpawn[], position: number, share: number) => {
    for (const spawn of spawns) {
      counts.set(spawn.asteroidId, (counts.get(spawn.asteroidId) ?? 0) + probabilityAt(spawn, position) * share * perSample);
    }
  };
  const ends = [leg.from, leg.to].map((id) => space.locations.find((location) => location.id === id)?.spawns ?? []);
  for (let sample = 0; sample < legSamples; sample++) {
    const position = start + (end - start) * (sample + 0.5) / legSamples;
    add(leg.spawns, position, 1);
    add(ends[0]!, 0, 1 - position);
    add(ends[1]!, 0, position);
  }
  return counts;
}

/** Spawn in planet orbit per second; asteroid chunks in flight and in orbit are the same kinds. */
export function orbitSpawns(space: SpaceProfile, locationId: string, width: number, height: number): AsteroidCounts {
  const perSecond = spawnScale(width, height, 0) * ticksPerSecond;
  return new Map((space.locations.find(({ id }) => id === locationId)?.spawns ?? [])
    .map((spawn) => [spawn.asteroidId, probabilityAt(spawn, 0) * perSecond]));
}

export interface GunBonus {
  /** Shot damage multiplier: ammo bonus × turret bonus. */
  damage: number;
  shotsPerSecond: number;
}

/** Technologies of the bonus `effectType` for `target` in research order. */
function bonusTechnologies(catalog: IGameDataCatalog, effectType: string, target: string): TechnologyPrototype[] {
  const found = (catalog.listTechnologies?.() ?? [])
    .filter(({ effects }) => effects?.some((effect) => effect.type === effectType && effect.target === target));
  const ids = new Set(found.map(({ id }) => id));
  const depth = new Map(found.map(({ id }) => [id, (catalog.getRequiredTechnologies?.(id) ?? []).filter((other) => ids.has(other.id)).length]));
  return found.sort((a, b) => depth.get(a.id)! - depth.get(b.id)! || (a.id < b.id ? -1 : 1));
}

function bonusSum(technologies: readonly TechnologyPrototype[], level: number, effectType: string, target: string): number {
  let sum = 0;
  for (let done = 0; done < level; done++) {
    // Levels past the last technology are repeats of the infinite one.
    const technology = technologies[Math.min(done, technologies.length - 1)];
    for (const { type, target: aim, modifier } of technology?.effects ?? []) {
      if (type === effectType && aim === target && typeof modifier === 'number') sum += modifier;
    }
  }
  return sum;
}

const damageEffect = 'ammo-damage';
const turretEffect = 'turret-attack';
const speedEffect = 'gun-speed';

export function gunBonus(
  catalog: IGameDataCatalog, turretId: string, projectileDamageLevel: number, shootingSpeedLevel: number
): GunBonus {
  const turret = catalog.getEntity(turretId).turret;
  const category = turret?.ammoCategory;
  if (!turret || category === undefined) throw new Error(`${turretId} takes no ammunition`);
  const damage = bonusTechnologies(catalog, damageEffect, category);
  const speed = bonusTechnologies(catalog, speedEffect, category);
  return {
    damage: (1 + bonusSum(damage, projectileDamageLevel, damageEffect, category))
      * (1 + bonusSum(damage, projectileDamageLevel, turretEffect, turretId)),
    shotsPerSecond: turret.shotsPerSecond * (1 + bonusSum(speed, shootingSpeedLevel, speedEffect, category))
  };
}

/** The highest levels the form offers: the named technologies without repeats of the infinite one. */
export function gunBonusLevels(catalog: IGameDataCatalog, turretId: string): { damage: number; speed: number } {
  const category = catalog.getEntity(turretId).turret?.ammoCategory ?? '';
  return {
    damage: bonusTechnologies(catalog, damageEffect, category).length,
    speed: bonusTechnologies(catalog, speedEffect, category).length
  };
}

/** Shots that destroy an asteroid with all its fragments, and how many ore chunks will remain. */
export function asteroidCost(
  space: SpaceProfile, catalog: IGameDataCatalog, asteroidId: string, ammoId: string, damageFactor: number
): { shots: number; chunks: ReadonlyMap<string, number> } {
  const chunks = new Map<string, number>();
  let shots = 0;
  const visit = (id: string, count: number) => {
    const asteroid = space.asteroids.find((candidate) => candidate.id === id);
    if (!asteroid) return;
    let damage = 0;
    for (const { type, amount } of catalog.getAmmo?.(ammoId)?.damage ?? []) {
      const resistance = asteroid.resistances.find((entry) => entry.type === type);
      damage += Math.max(0, amount * damageFactor - (resistance?.decrease ?? 0)) * (1 - (resistance?.percent ?? 0) / 100);
    }
    if (damage <= 0) throw new ShipRequestError('SHIP_ASTEROID_TOO_HARD', `${ammoId} cannot damage ${id}`, { asteroid: id });
    shots += count * Math.ceil(asteroid.maxHealth / damage - 1e-9);
    for (const fragment of asteroid.fragments ?? []) {
      if (fragment.isChunk) chunks.set(fragment.id, (chunks.get(fragment.id) ?? 0) + count * fragment.count);
      else visit(fragment.id, count * fragment.count);
    }
  };
  visit(asteroidId, 1);
  return { shots, chunks };
}

/** The ship in the blueprint library: where it flies, how fast and how much it carries. */
export const shipName = ({ route, turnBackKm, speedKmPerSec, cargoBays }: ShipRequest): string =>
  `Ship ${route.map(nameOfId).join('-')}${turnBackKm === undefined ? '' : ` and ${turnBackKm} km beyond`}, ${shortNumber(speedKmPerSec)} km/s, ${cargoBays} cargo bay${cargoBays === 1 ? '' : 's'}`;
