import type { AmmoProfile, AsteroidPrototype, EntityPrototype, IGameDataCatalog } from '@fbs/ir';
import { legLoads } from '../shipLoads.js';
import type { GunBonus } from '../shipModel.js';
import { shipParts } from '../shipParts.js';
import { ShipRequestError } from '../types.js';
import { heavyHullWidth } from './contract.js';
import type { FindHeavyArms, HeavyArms, HeavyGun, HeavyLeg, HeavyResearch, HeavyVoyage, WeaponsFor } from './contract.js';

/** Heavy ship armament: turret choice from the catalog and quantities measured in game 2.1.28. */

/** This many hits per asteroid is the usability limit of a turret: beyond it its ammo is only wasted. */
const usefulHits = 200;

/** Hits that destroy an asteroid; `Infinity` means resistance absorbs all damage. */
export function hitsToKill(ammo: AmmoProfile, asteroid: AsteroidPrototype, damageFactor = 1): number {
  let damage = 0;
  for (const { type, amount } of ammo.damage) {
    const resistance = asteroid.resistances.find((entry) => entry.type === type);
    damage += Math.max(0, amount * damageFactor - (resistance?.decrease ?? 0)) * (1 - (resistance?.percent ?? 0) / 100);
  }
  return damage > 0 ? Math.ceil(asteroid.maxHealth / damage - 1e-9) : Infinity;
}

const cache = new WeakMap<IGameDataCatalog, HeavyArms>();

/**
 * Magazines destroy medium and small asteroids, rockets big ones, the railgun huge and big ones. The target lists are
 * those with which the quantities below were measured: each turret fires only at its own (`onlyListed`).
 */
export const heavyArms: FindHeavyArms = (catalog) => {
  let arms = cache.get(catalog);
  if (!arms) {
    arms = findArms(catalog);
    cache.set(catalog, arms);
  }
  return arms;
};

function findArms(catalog: IGameDataCatalog): HeavyArms {
  const parts = shipParts(catalog);
  const { asteroids } = parts.space;
  const useful = (ammoId: string) => asteroids.filter((asteroid) => hitsToKill(catalog.getAmmo!(ammoId)!, asteroid) <= usefulHits);
  /** Turret ammo from the simplest recipe. */
  const candidates = (catalog.listEntities?.() ?? []).flatMap((turret: EntityPrototype) => {
    const category = turret.turret?.ammoCategory;
    if (category === undefined) return [];
    const [ammoId] = (catalog.listAmmo?.() ?? []).filter((id) => catalog.getAmmo?.(id)?.category === category && catalog.getRecipesProducing(id).length)
      .map((id) => ({ id, parts: Math.min(...catalog.getRecipesProducing(id).map(({ ingredients }) => ingredients.length)) }))
      .sort((a, b) => a.parts - b.parts).map(({ id }) => id);
    return ammoId === undefined ? [] : [{ turret, ammoId, kills: useful(ammoId) }];
  });
  const gunKills = useful(parts.ammo.itemId);
  /** The weakest turret that adds targets beyond `known`; the list starts from the toughest. */
  const next = (known: readonly AsteroidPrototype[], what: string) => {
    const [found] = candidates.filter(({ kills }) => known.every((asteroid) => kills.includes(asteroid)) && kills.length > known.length)
      .sort((a, b) => a.kills.length - b.kills.length);
    if (!found) throw new ShipRequestError('SHIP_NO_PROTOTYPE', `The data set has no ${what}`, { what });
    return { ...found, added: found.kills.filter((asteroid) => !known.includes(asteroid)) };
  };
  const rocket = next(gunKills, 'turret against big asteroids');
  const railgun = next(rocket.kills, 'turret against huge asteroids');
  const gun = (turret: EntityPrototype, ammoId: string, targets: readonly AsteroidPrototype[]): HeavyGun => ({
    turret, ammoId, priority: { targets: [...targets].sort((a, b) => b.radius - a.radius).map(({ id }) => id), onlyListed: true }
  });
  return {
    gun: gun(parts.turret, parts.ammo.itemId, gunKills),
    rocket: gun(rocket.turret, rocket.ammoId, rocket.added),
    railgun: gun(railgun.turret, railgun.ammoId, [...railgun.added, ...rocket.added])
  };
}

// --- Measured thresholds -------------------------------------------------------------------------------------------

/** Gun turrets, rocket turrets, railguns on the bow. */
type Counts = readonly [guns: number, rockets: number, railguns: number];
interface Threshold {
  /** Bullet damage level; shooting speed is the same, but no more than `speedLevels`. */
  level: number;
  speedKmPerSec: number;
  /** For hulls `heavyHullWidth.min` and `heavyHullWidth.max` wide. */
  narrow: Counts;
  wide: Counts;
}

/**
 * Test stand 2.1.28: a bow fed by the belts themselves, hull 80 tiles long, on each side 4 gun turrets, a rocket turret
 * and 3-4 collectors. Explosives research is at the same level as bullets, railgun research 6 levels lower. Every
 * `bigAsteroids` row is at least 8 flights from Gleba and 8 from Fulgora on each of the two widths, all without
 * scratches. Full ships 28 wide added two corrections. Level 3 does not work: with 29 gun turrets and 17 rocket turrets
 * one ship of three lost a bow gun turret within five laps, with 33 and 20 two of sixteen did. The level 4 quantities for
 * 200 km/s (118 clean bow flights out of 120) lost gun turrets at level 4 itself on one ship of three at 200 km/s and one
 * of 34 at 150, so they apply from level 5: there 35 ships of 35 were clean. However, at 200 km/s on level 5 two ships of
 * 18 had a gun turret at the bow edge left without ammo although the hub had it; there were no losses, but no margin
 * either, so level 5 flies up to 150 km/s, and 200 needs level 6.
 */
const bigAsteroids: readonly Threshold[] = [
  { level: 4, speedKmPerSec: 100, narrow: [18, 10, 0], wide: [26, 10, 0] },
  { level: 6, speedKmPerSec: 100, narrow: [10, 5, 0], wide: [14, 6, 0] },
  { level: 6, speedKmPerSec: 150, narrow: [14, 6, 0], wide: [20, 8, 0] },
  { level: 5, speedKmPerSec: 150, narrow: [34, 14, 0], wide: [42, 16, 0] },
  { level: 6, speedKmPerSec: 200, narrow: [14, 6, 0], wide: [20, 8, 0] }
];
/**
 * Up to the edge of the system, 8 flights per number, nothing lost; scratches in 1 flight of 8 at level 5 and width 24.
 * At level 4 even 60 gun turrets, 26 rocket turrets and 5 railguns lost turrets in 2 flights of 8: one magazine lane is
 * not enough.
 */
const hugeAsteroids: readonly Threshold[] = [
  { level: 5, speedKmPerSec: 100, narrow: [34, 16, 3], wide: [48, 20, 5] },
  { level: 6, speedKmPerSec: 100, narrow: [22, 10, 3], wide: [34, 10, 4] }
];
/**
 * Beyond the edge of the system: 10 minutes at a point `km` away, valid for turn-backs no further. 8 flights each;
 * scratches only in 1 of 8 at 50 000 km on width 40. Lower levels do not work: at level six ammo goes faster than the hub
 * feeds it, and at level eight at 100 000 km the belt runs short of magazines and there are scratches within two minutes.
 * Beyond 100 000 km belts are untested: at level eight at 200 000 km 12 flights of 16 had losses within two and a half
 * minutes. Above 60 000 km a full ship 194 tiles long had too few with five railguns: in 2 trips of 3 a huge asteroid
 * reached the stern, so there are 8.
 */
const beyondEdge: ReadonlyArray<{ km: number; thresholds: readonly Threshold[] }> = [
  { km: 50_000, thresholds: [{ level: 8, speedKmPerSec: 100, narrow: [24, 8, 3], wide: [40, 10, 4] }] },
  { km: 60_000, thresholds: [{ level: 8, speedKmPerSec: 100, narrow: [44, 14, 4], wide: [56, 16, 5] }] },
  { km: 100_000, thresholds: [{ level: 10, speedKmPerSec: 100, narrow: [44, 14, 7], wide: [56, 16, 8] }] }
];
const speedLevels = 6;
/**
 * Faster than this, rocket turrets do not substitute for lagging rocket research. Test stand, 200 km/s, level 4, rockets
 * without research, width 24: 34 gun turrets and 24 rocket turrets gave 12 clean of 16, two flights lost gun turrets.
 */
const spareRocketsUpTo = 100;
/**
 * Without rocket damage research a ship to Aquilo cannot make them fast enough. Test stand, full ship at level 6,
 * 100 km/s, rockets without research: a flight took 1126 rockets instead of the calculated 600, and the stop lasted
 * 3625 s of the 3600 allowed.
 */
const rocketDamageNeeded = 4;
/**
 * Railguns instead of lagging rocket and railgun research. Test stand, 60 000 km, level 8, rockets and railguns without
 * research: 6 instead of 4 and 8 instead of 5 gave no scratches (6 and 8 flights), while extra rocket turrets only pushed
 * the gun turrets away: 56/19/7 had scratches in 3 of 8.
 */
const spareRailguns = 1.5;
const spareRailgunsUpToKm = 60_000;
/** For a stop at Aquilo: this many on EACH side (30 minutes with belts, 24 and 40 wide, level 3, 6 stops each without scratches). */
const flank = { flankGuns: 4, flankRockets: 1 } as const;

/** The level at which the table can be used: the weaker of the two gun turret researches. */
const gunLevel = ({ projectileDamage, shootingSpeed }: HeavyResearch) =>
  shootingSpeed >= speedLevels ? projectileDamage : Math.min(projectileDamage, shootingSpeed);

function pick(thresholds: readonly Threshold[], { research, speedKmPerSec }: HeavyVoyage): Threshold {
  const level = gunLevel(research);
  const needed = Math.min(...thresholds.map((entry) => entry.level));
  if (level < needed) throw researchError(needed);
  const known = thresholds.filter((entry) => entry.level <= level
    && (entry.speedKmPerSec <= spareRocketsUpTo || research.rocketDamage >= entry.level));
  const fast = known.filter((entry) => entry.speedKmPerSec >= speedKmPerSec);
  if (!fast.length) {
    const max = Math.max(...known.map((entry) => entry.speedKmPerSec));
    throw new ShipRequestError('SHIP_HEAVY_SPEED', `Big asteroids on this route allow at most ${max} km/s at research level ${level}`, { max, level });
  }
  return fast.reduce((best, entry) => entry.speedKmPerSec < best.speedKmPerSec
    || (entry.speedKmPerSec === best.speedKmPerSec && entry.level > best.level) ? entry : best);
}

/** Levels required for a flight beyond the edge: `shooting` is gun turret shooting speed. */
export interface EdgeResearch { level: number; shooting: number; rocket: number; railgunSpeed: number }

/**
 * Research for a turn-back at `turnBackKm`. Extra railguns instead of lagging rockets and railguns were checked only up
 * to `spareRailgunsUpToKm`: beyond that rockets must hit, and railguns must shoot no worse than in the measured flights.
 */
export function edgeResearch(catalog: IGameDataCatalog, turnBackKm: number): EdgeResearch {
  const level = Math.min(...beyondEdge.find(({ km }) => km >= turnBackKm)!.thresholds.map((entry) => entry.level));
  const shooting = Math.min(level, speedLevels);
  if (turnBackKm <= spareRailgunsUpToKm) return { level, shooting, rocket: rocketDamageNeeded, railgunSpeed: 0 };
  const arms = heavyArms(catalog);
  const hits = (rocketDamage: number) => hitsOn(catalog, arms.rocket, arms.rocket.priority.targets, rocketBonus(catalog, arms, { rocketDamage, shootingSpeed: shooting }).damage);
  let rocket = level;
  while (rocket > rocketDamageNeeded && hits(rocket - 1) <= hits(level)) rocket--;
  return { level, shooting, rocket, railgunSpeed: Math.max(0, level - speedLevels) };
}

const researchError = (level: number) => new ShipRequestError(
  'SHIP_HEAVY_RESEARCH', `This route needs projectile damage and shooting speed research level ${level}`, { level }
);

/** A flight meets asteroids according to the list of the connection itself. */
export const meets = ({ connection }: HeavyLeg, targets: readonly string[]) => connection.spawns.some(({ asteroidId }) => targets.includes(asteroidId));

/** Asteroids that rockets do not cope with. */
export function hugeTargets({ rocket, railgun }: HeavyArms): readonly string[] {
  return railgun.priority.targets.filter((id) => !rocket.priority.targets.includes(id));
}

/**
 * The sum of bonuses for `level` levels of a series. The level is the number in the technology name: rockets get a bonus
 * only from the third. The last technology of an infinite series is researched repeatedly.
 */
function seriesBonus(catalog: IGameDataCatalog, effectType: string, target: string, level: number): number {
  const steps = new Map((catalog.listTechnologies?.() ?? []).flatMap(({ id, effects }) => {
    const step = Number(/-(\d+)$/.exec(id)?.[1] ?? 1);
    const sum = (effects ?? []).reduce((all, { type, target: aim, modifier }) =>
      type === effectType && aim === target && typeof modifier === 'number' ? all + modifier : all, 0);
    return sum > 0 ? [[step, sum] as const] : [];
  }));
  const last = Math.max(0, ...steps.keys());
  let bonus = 0;
  for (let done = 1; done <= level; done++) bonus += steps.get(Math.min(done, last)) ?? 0;
  return bonus;
}

/** Damage multiplier and shots per second of a rocket turret or railgun. */
function heavyBonus(catalog: IGameDataCatalog, { turret }: HeavyGun, damageLevel: number, speedLevel: number): GunBonus {
  const { ammoCategory = '', shotsPerSecond } = turret.turret!;
  return {
    damage: 1 + seriesBonus(catalog, 'ammo-damage', ammoCategory, damageLevel),
    shotsPerSecond: shotsPerSecond * (1 + seriesBonus(catalog, 'gun-speed', ammoCategory, speedLevel))
  };
}
export const rocketBonus = (catalog: IGameDataCatalog, { rocket }: HeavyArms, research: Pick<HeavyResearch, 'rocketDamage' | 'shootingSpeed'>) =>
  heavyBonus(catalog, rocket, research.rocketDamage, research.shootingSpeed);
export const railgunBonus = (catalog: IGameDataCatalog, { railgun }: HeavyArms, research: Pick<HeavyResearch, 'railgunDamage' | 'railgunSpeed'>) =>
  heavyBonus(catalog, railgun, research.railgunDamage, research.railgunSpeed);

/** Hits with ammo of turret `gun` on the weakest asteroid of `targets`. */
export function hitsOn(catalog: IGameDataCatalog, { ammoId }: HeavyGun, targets: readonly string[], damage: number): number {
  const { asteroids } = shipParts(catalog).space;
  return Math.min(...targets.map((id) => hitsToKill(catalog.getAmmo!(ammoId)!, asteroids.find((asteroid) => asteroid.id === id)!, damage)));
}

/**
 * Armament for a route. Between the two hull widths quantities change linearly, rounded up. Rocket research weaker than
 * measured is compensated by proportionally more rocket turrets, and where there are railguns, by extra railguns.
 */
export const weaponsFor: WeaponsFor = (catalog, voyage) => {
  const { hullWidth, hullHeight, research, legs, turnBackKm } = voyage;
  const arms = heavyArms(catalog);
  const wideShare = (hullWidth - heavyHullWidth.min) / (heavyHullWidth.max - heavyHullWidth.min);
  if (wideShare < 0 || wideShare > 1) throw new Error(`Heavy ship: weapons are not measured on a hull ${hullWidth} tiles wide`);
  const huge = hugeTargets(arms);
  const big = arms.rocket.priority.targets;

  const thresholds: Threshold[] = [];
  if (turnBackKm !== undefined) {
    const zone = beyondEdge.find(({ km }) => km >= turnBackKm);
    if (!zone) throw new Error(`Heavy ship: weapons are not measured ${turnBackKm} km past the edge`);
    thresholds.push(pick(zone.thresholds, voyage));
  }
  if (legs.some((leg) => meets(leg, huge))) thresholds.push(pick(hugeAsteroids, voyage));
  else if (legs.some((leg) => meets(leg, big))) {
    thresholds.push(pick(bigAsteroids, voyage));
    if (research.rocketDamage < rocketDamageNeeded) throw new ShipRequestError(
      'SHIP_HEAVY_ROCKET_RESEARCH', `This route needs rocket damage research level ${rocketDamageNeeded}`, { level: rocketDamageNeeded }
    );
  }
  const result = { guns: 0, rockets: 0, railguns: 0, ...flank };
  for (const { level, narrow, wide } of thresholds) {
    const count = (index: number) => Math.ceil(narrow[index]! + (wide[index]! - narrow[index]!) * wideShare - 1e-9);
    const speed = Math.min(level, speedLevels);
    const known = rocketBonus(catalog, arms, { rocketDamage: level, shootingSpeed: speed });
    const own = rocketBonus(catalog, arms, research);
    const weaker = hitsOn(catalog, arms.rocket, big, own.damage) / hitsOn(catalog, arms.rocket, big, known.damage) * known.shotsPerSecond / own.shotsPerSecond;
    const slower = railgunBonus(catalog, arms, { railgunDamage: 0, railgunSpeed: Math.max(0, level - speedLevels) }).shotsPerSecond
      / railgunBonus(catalog, arms, research).shotsPerSecond;
    result.guns = Math.max(result.guns, count(0));
    const railguns = count(2);
    result.rockets = Math.max(result.rockets, railguns ? count(1) : Math.ceil(count(1) * Math.max(1, weaker) - 1e-9));
    result.railguns = Math.max(result.railguns, weaker > 1 || slower > 1 ? Math.ceil(railguns * spareRailguns) : railguns);
  }
  // Flights without big asteroids are computed by the rule for inner ships; the sides fire too.
  for (const { turrets } of calmLegs(catalog, voyage, hullHeight)) result.guns = Math.max(result.guns, turrets - 2 * flank.flankGuns);
  return result;
};

/** Loads of flights where magazines are enough, by the inner ship formulas. */
export function calmLegs(catalog: IGameDataCatalog, { legs, hullWidth, speedKmPerSec, research }: HeavyVoyage, hullHeight: number) {
  const hard = heavyArms(catalog).railgun.priority.targets;
  return legs.filter((leg) => !meets(leg, hard)).map(({ connection }) => legLoads(shipParts(catalog), catalog, {
    route: [connection.from, connection.to], cargoBays: 0, speedKmPerSec,
    projectileDamageLevel: research.projectileDamage, shootingSpeedLevel: research.shootingSpeed
  }, hullWidth, hullHeight, speedKmPerSec)[0]!);
}
