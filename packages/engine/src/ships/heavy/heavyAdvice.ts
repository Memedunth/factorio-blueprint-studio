import type { IGameDataCatalog } from '@fbs/ir';
import { fastestShip } from '../maxSpeed.js';
import { attemptShip } from '../shipBuilder.js';
import { shipLimits, ShipRequestError } from '../types.js';
import type { ShipRequest } from '../types.js';

/**
 * Advice for refusals of ships to Aquilo. A refusal counts the need only for what stopped the ship first, and more
 * cargo bays also mean a longer ship, heavier and hungrier. So every named number is checked: a request with everything
 * named changed and nothing else assembles. When no such request is found, the refusal names no numbers.
 */

interface Change { level?: number; rocket?: number; bays?: number; max?: number }

/** Do not advise higher research: by level ten rockets already need the smallest number of hits. */
const mostAdvisedLevel = 10;
/** A refusal does not wait for more trial ships: the site computes it while the player is watching. */
const mostAttempts = 40;
const fewBays = 6;
const gunSpeeds = shipLimits.shootingSpeedLevel.max;

/** The request with everything named changed. */
function changed(request: ShipRequest, { level = 0, rocket, bays, max }: Change): ShipRequest {
  return {
    ...request, projectileDamageLevel: Math.max(request.projectileDamageLevel, level), shootingSpeedLevel: Math.max(request.shootingSpeedLevel, Math.min(level, gunSpeeds)),
    rocketDamageLevel: rocket ?? request.rocketDamageLevel, cargoBays: bays ?? request.cargoBays, speedKmPerSec: max ?? request.speedKmPerSec
  };
}

export function provenHeavyAdvice(refused: ShipRequestError, asked: ShipRequest, catalog: IGameDataCatalog): ShipRequestError {
  const advised = ['SHIP_HEAVY_RESEARCH', 'SHIP_HEAVY_ROCKET_RESEARCH', 'SHIP_HEAVY_SPEED', 'SHIP_TOO_FAST', 'SHIP_NEEDS_BAYS', 'SHIP_STOPS_TOO_LONG'];
  if (!advised.includes(refused.code)) return refused;
  const tried = new Map<string, ShipRequestError | undefined>();
  let attempts = 0;
  const refusal = (change: Change): ShipRequestError | undefined => {
    const key = [change.level, change.rocket, change.bays, change.max].join();
    if (!tried.has(key)) {
      const result = attemptShip(changed(asked, change), catalog);
      const error = result instanceof ShipRequestError ? result : undefined;
      // Missing research is visible from the tables, without building a ship: such attempts cost nothing.
      if (!error?.code.startsWith('SHIP_HEAVY_')) attempts++;
      tried.set(key, error);
    }
    return tried.get(key);
  };
  const tired = () => attempts >= mostAttempts;
  const rocketNow = asked.rocketDamageLevel ?? 0;

  const moreBays = (change: Change): Change | undefined => {
    for (let bays = (change.bays ?? asked.cargoBays) + 1; bays <= shipLimits.cargoBays.max && !tired(); bays++) {
      const error = refusal({ ...change, bays });
      if (!error) return { ...change, bays };
      if (error.code !== 'SHIP_NEEDS_BAYS') return mended({ ...change, bays }, error);
    }
    return undefined;
  };
  const strongerRockets = (change: Change): Change | undefined => {
    for (let rocket = (change.rocket ?? rocketNow) + 1; rocket <= mostAdvisedLevel && !tired(); rocket++) {
      const error = refusal({ ...change, rocket });
      if (!error) return { ...change, rocket };
      if (error.code !== 'SHIP_STOPS_TOO_LONG') return mended({ ...change, rocket }, error);
    }
    return undefined;
  };
  const slower = (change: Change): Change | undefined => {
    const below = Math.max(shipLimits.speedKmPerSec.min, Math.ceil((change.max ?? asked.speedKmPerSec) - 1));
    // Usually the usual speed assembles, and then the limit is worth searching for. If not, the ship also lacks bays or rockets.
    const usual = usualSpeeds.filter((speed) => speed <= below);
    const works = usual.find((max) => !refusal({ ...change, max }));
    if (works !== undefined) {
      // A search step may skip over a narrow band of speeds at which the ship assembles.
      const fastest = fastestShip(changed(asked, change), catalog, undefined, below)?.speedKmPerSec ?? works;
      return { ...change, max: Math.max(works, fastest) };
    }
    for (const max of usual) {
      const error = refusal({ ...change, max });
      const next = error?.code === 'SHIP_NEEDS_BAYS' ? moreBays({ ...change, max }) : error?.code === 'SHIP_STOPS_TOO_LONG' ? strongerRockets({ ...change, max }) : undefined;
      if (next) return next;
    }
    return undefined;
  };
  /** The smallest changes with which the ship assembles, starting from what the refusal itself points at. */
  function mended(change: Change, error: ShipRequestError | undefined): Change | undefined {
    if (!error) return change;
    switch (error.code) {
      case 'SHIP_NEEDS_BAYS': return moreBays(change);
      case 'SHIP_STOPS_TOO_LONG': return strongerRockets(change);
      case 'SHIP_TOO_FAST': case 'SHIP_HEAVY_SPEED': return slower(change);
      default: return undefined;
    }
  }
  const raised = (level: number): Change => ({ level, ...(rocketNow < level && { rocket: level }) });
  /** Rockets sometimes need a lower level than gun turrets do. */
  const cheapest = (change: Change): Change => {
    const { rocket: most = 0, ...rest } = change;
    for (let rocket = Math.max(rocketNow, 1); rocket < most; rocket++) {
      const less = rocket === rocketNow ? rest : { ...rest, rocket };
      if (!refusal(less)) return less;
    }
    return change;
  };
  /** The lowest level from `least` at which the ship assembles without other changes; if none, the lowest at which something else still helps. */
  const onLevel = (least: number): Change | undefined => {
    for (let level = least; level <= mostAdvisedLevel; level++) if (!refusal(raised(level))) return cheapest(raised(level));
    // Research and a lower speed are almost always enough, and checking that is cheap.
    for (let level = least; level <= mostAdvisedLevel; level++) {
      if (usualSpeeds.some((max) => max < asked.speedKmPerSec && !refusal({ ...raised(level), max }))) return slower(raised(level));
    }
    for (let level = least; level <= mostAdvisedLevel && !tired(); level++) {
      const change = mended(raised(level), refusal(raised(level)));
      if (change) return change;
    }
    return undefined;
  };
  const { code } = refused;
  if (code === 'SHIP_HEAVY_RESEARCH' || code === 'SHIP_HEAVY_ROCKET_RESEARCH') {
    const least = Number(refused.params.level);
    return withAdvice('SHIP_HEAVY_RESEARCH', refused, onLevel(least));
  }
  const change = mended({}, refused);
  if (change) return withAdvice(code, refused, change);
  // A few bays are cheaper than research, even when the refusal does not point at them.
  for (let bays = asked.cargoBays + 1; bays <= Math.min(asked.cargoBays + fewBays, shipLimits.cargoBays.max); bays++) {
    if (!refusal({ bays })) return withAdvice(code === 'SHIP_STOPS_TOO_LONG' ? code : 'SHIP_NEEDS_BAYS', refused, { bays });
  }
  // Without better research such a ship does not assemble at any speed.
  const better = onLevel(Math.min(asked.projectileDamageLevel, rocketNow) + 1);
  if (code === 'SHIP_STOPS_TOO_LONG') return withAdvice(code, refused, better);
  return better ? withAdvice('SHIP_HEAVY_RESEARCH', refused, better) : withAdvice(code, refused, undefined);
}
/** From the fastest speed that the lowest research level allows. */
const usualSpeeds = [100, 70, 40];

function withAdvice(code: string, { message, params }: ShipRequestError, change: Change | undefined): ShipRequestError {
  const { bays: _bays, max: _max, level: _level, ...known } = params;
  const listed = Object.entries(change ?? {}).map(([name, value]) => `${name} ${value}`).join(', ');
  return new ShipRequestError(code, listed ? `${message}; this request builds with ${listed}` : message, { ...known, ...change });
}
