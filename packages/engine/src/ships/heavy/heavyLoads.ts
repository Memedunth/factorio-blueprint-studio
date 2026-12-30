import type { IGameDataCatalog } from '@fbs/ir';
import { gunBonus, legSpawns, orbitSpawns, spawnMarginX } from '../shipModel.js';
import type { AsteroidCounts } from '../shipModel.js';
import { shipParts } from '../shipParts.js';
import type { HeavyLoads, HeavyResearch, HeavyVoyage } from './contract.js';
import { heavyArms, hitsToKill, railgunBonus, rocketBonus } from './weapons.js';

/**
 * Ammo consumption and catch of a heavy ship: asteroid spawn × hits × constants. The constants are fitted to flights of
 * a bow fed by belts (test stand 2.1.28: hulls 24 and 40 tiles wide, 80 long, belts full before departure).
 */

/** Asteroids the turrets fire at: the hull band and this many tiles together on both sides. */
const engagedMargin = 30;
/**
 * Magazines per calculated hit. Without big asteroids, as for an inner ship; further on part of the damage is done by
 * heavier turrets, and beyond the edge of the system railguns pierce the swarm right through.
 */
const magazineShare = { alone: 1.15, rockets: 1, railguns: 0.87, beyondEdge: 0.73 } as const;
/** Rockets beyond the calculated hits for each big asteroid: a salvo also flies at an already destroyed one. */
const rocketOverkill = 3.5;
/** Rockets get what the railguns did not manage: this share is divided by their shots per second. */
const rocketsBesideRailguns = 0.62;
/** Shells per big or huge asteroid, and the largest share of time a railgun fires: beyond that it is recharging. */
const railShotsPerTarget = 0.7;
const railDuty = 0.7;
/**
 * Catch of one collector on the side: a share of the chunks around the ship, but no more than `perSecond`. Front
 * collectors take chunks from the rear ones: with `crowding` collectors the catch is half of what single ones would give.
 * Two collectors in the bow catch more than eight on the sides (1064 against 451 in 10 minutes), but here they are
 * counted as side ones.
 */
const catching = { share: 0.071, perSecond: 1.5, crowding: 2.5 } as const;
/** A collector for promethium only: 60 000 km beyond the edge four per side take 6-7 % of what is there. */
const reserved = { share: 0.035, perSecond: 1.5 } as const;
/** Into how many parts to split a segment to find the densest one. */
const peakParts = 5;

interface Tally {
  gunHits: number;
  rocketHits: number;
  big: number;
  huge: number;
  chunks: Map<string, number>;
}

/** Asteroids with all their chunks, broken down by the turrets that destroy them. */
function tally(catalog: IGameDataCatalog, research: HeavyResearch, counts: AsteroidCounts): Tally {
  const { asteroids } = shipParts(catalog).space;
  const { gun, rocket } = heavyArms(catalog);
  const bullets = gunBonus(catalog, gun.turret.id, research.projectileDamage, research.shootingSpeed).damage;
  const blast = rocketBonus(catalog, heavyArms(catalog), research).damage;
  const result: Tally = { gunHits: 0, rocketHits: 0, big: 0, huge: 0, chunks: new Map() };
  const visit = (id: string, count: number) => {
    const asteroid = asteroids.find((candidate) => candidate.id === id);
    if (!asteroid) {
      result.chunks.set(id, (result.chunks.get(id) ?? 0) + count);
      return;
    }
    if (gun.priority.targets.includes(id)) result.gunHits += count * hitsToKill(catalog.getAmmo!(gun.ammoId)!, asteroid, bullets);
    else if (rocket.priority.targets.includes(id)) {
      result.rocketHits += count * hitsToKill(catalog.getAmmo!(rocket.ammoId)!, asteroid, blast);
      result.big += count;
    } else result.huge += count;
    for (const fragment of asteroid.fragments ?? []) visit(fragment.id, count * fragment.count);
  };
  for (const [id, count] of counts) visit(id, count);
  return result;
}

/** Chunks the ship makes something from; the rest is promethium, which is only carried. */
function ordinaryChunks(catalog: IGameDataCatalog): ReadonlySet<string> {
  const { ammo, fuel, oxidizer, melting } = shipParts(catalog);
  return new Set([ammo, fuel, oxidizer, melting].map(({ crushing }) => crushing.chunkId));
}

export const heavyLoads: HeavyLoads = (catalog, { legs, hullWidth, hullHeight, speedKmPerSec, research }, { railguns }, collectors) => {
  const { space } = shipParts(catalog);
  const arms = heavyArms(catalog);
  const engaged = (hullWidth + engagedMargin) / (hullWidth + spawnMarginX);
  const ordinary = ordinaryChunks(catalog);
  const magazineShots = catalog.getAmmo!(arms.gun.ammoId)!.shotsPerItem;
  const railShotsPerSecond = railguns * railgunBonus(catalog, arms, research).shotsPerSecond;
  /** Catch of `count` collectors over `seconds` out of `spawned` chunks that they take. */
  const caught = (count: number, { share, perSecond }: { share: number; perSecond: number }, spawned: number, seconds: number) =>
    count / (1 + count / catching.crowding) * Math.min(share * spawned, perSecond * seconds);

  return legs.map(({ connection, start, end }) => {
    const seconds = connection.lengthKm * (end - start) / speedKmPerSec;
    const over = (from: number, to: number) => tally(catalog, research, legSpawns(space, connection, hullWidth, hullHeight, speedKmPerSec, from, to));
    const { gunHits, rocketHits, big, huge, chunks } = over(start, end);
    const sum = (wanted: boolean) => [...chunks].reduce((all, [id, count]) => ordinary.has(id) === wanted ? all + count : all, 0);
    const [plain, promethium] = [sum(true), sum(false)];
    const armed = railguns > 0 && huge > 0;
    const share = !armed ? (big > 0 ? magazineShare.rockets : magazineShare.alone) : promethium > 0 ? magazineShare.beyondEdge : magazineShare.railguns;
    const magazinesFor = (hits: number) => hits * engaged * share / magazineShots;
    const part = (end - start) / peakParts;
    const catchShare = plain > 0 ? caught(collectors.ordinary, catching, plain, seconds) / plain : 0;
    return {
      seconds,
      magazines: magazinesFor(gunHits),
      rockets: armed
        ? engaged * rocketHits * Math.min(1, rocketsBesideRailguns / railShotsPerSecond)
        : engaged * (rocketHits + rocketOverkill * big),
      railRounds: armed ? Math.min(engaged * railShotsPerTarget * (huge + big), railDuty * railShotsPerSecond * seconds) : 0,
      peakMagazines: Math.max(...Array.from({ length: peakParts }, (_, i) =>
        magazinesFor(over(start + part * i, start + part * (i + 1)).gunHits) / (seconds / peakParts))),
      chunks: new Map([...chunks].filter(([id]) => ordinary.has(id)).map(([id, count]) => [id, count * catchShare])),
      promethium: caught(collectors.promethium, reserved, promethium, seconds)
    };
  });
};

/**
 * In orbit asteroids fly from all sides, so the turrets reach almost all of them, and the collectors catch a share of
 * the spawned chunks and of those left from destroyed asteroids. Test stand, full ships, pure chunks per minute:
 * Nauvis 16, Gleba 16, Fulgora 21, Aquilo 20; more than a dozen side collectors catch no more.
 */
const inOrbit = { engaged: 0.8, chunks: 0.55, debris: 0.44, mostPerSecond: 0.34 } as const;

/** A stop: ammo consumption and catch of ordinary chunks per second. */
export interface HeavyOrbit {
  magazines: number;
  rockets: number;
  chunks: ReadonlyMap<string, number>;
}

/** Flows in orbit of a planet. */
export function heavyOrbit(catalog: IGameDataCatalog, { hullWidth, hullHeight, research }: Omit<HeavyVoyage, 'legs' | 'speedKmPerSec'>, locationId: string): HeavyOrbit {
  const { space } = shipParts(catalog);
  const spawns = orbitSpawns(space, locationId, hullWidth, hullHeight);
  const { gunHits, rocketHits, big, chunks } = tally(catalog, research, spawns);
  const ordinary = ordinaryChunks(catalog);
  const { gun } = heavyArms(catalog);
  const caught = [...chunks].filter(([id]) => ordinary.has(id)).map(([id, count]): [string, number] => {
    const whole = spawns.get(id) ?? 0;
    return [id, whole * inOrbit.chunks + (count - whole) * inOrbit.debris];
  });
  const crowded = Math.min(1, inOrbit.mostPerSecond / caught.reduce((sum, [, perSecond]) => sum + perSecond, 0));
  return {
    magazines: gunHits * inOrbit.engaged * magazineShare.alone / catalog.getAmmo!(gun.ammoId)!.shotsPerItem,
    rockets: inOrbit.engaged * (rocketHits + rocketOverkill * big),
    chunks: new Map(caught.map(([id, perSecond]) => [id, perSecond * crowded]))
  };
}
