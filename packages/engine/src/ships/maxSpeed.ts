import type { IGameDataCatalog } from '@fbs/ir';
import { attemptShip, buildShip } from './shipBuilder.js';
import { shipLimits, ShipRequestError } from './types.js';
import type { ShipBuild, ShipRequest } from './types.js';

export interface MaxShipSpeed {
  /** The highest integer speed at which the ship assembles, km/s. */
  speedKmPerSec: number;
  build: ShipBuild;
  /** Why a ship 1 km/s faster does not assemble; `SHIP_INVALID_FIELD` means the field limit was reached. */
  limiter: ShipRequestError;
}

type AnySpeed = Omit<ShipRequest, 'speedKmPerSec'>;

const coarseStep = 5;
/** Beyond the first success of the coarse step there are isolated successes between refusals: on three dozen checked requests, no more than this many km/s away. */
const scattered = 20;

/**
 * The fastest ship for a request; its own speed does not matter. Success is not monotonic in speed, so the search goes
 * from the top in steps to the first success instead of bisecting, and then checks every speed slightly above. If there is
 * none, the ship does not assemble at any speed. `max` limits the search from above. `onProgress` is the checked share,
 * from 0 to 1: the search takes seconds.
 */
export function fastestShip(request: AnySpeed, catalog: IGameDataCatalog, onProgress?: (fraction: number) => void, max: number = shipLimits.speedKmPerSec.max): MaxShipSpeed | undefined {
  const { min } = shipLimits.speedKmPerSec;
  const tried = new Map<number, ShipBuild | ShipRequestError>();
  const at = (speedKmPerSec: number) => {
    const known = tried.get(speedKmPerSec);
    if (known) return known;
    const result = attemptShip({ ...request, speedKmPerSec }, catalog);
    tried.set(speedKmPerSec, result);
    return result;
  };
  for (let coarse: number = max; coarse >= min; coarse -= coarseStep) {
    const searched = (max - coarse) / (max - min);
    onProgress?.(searched);
    const first = at(coarse);
    if (first instanceof ShipRequestError) continue;
    let [speedKmPerSec, build]: [number, ShipBuild] = [coarse, first];
    for (let finer = Math.min(max, coarse + scattered); finer > coarse; finer--) {
      if ((finer - coarse) % coarseStep === 0) continue;
      onProgress?.(searched + (1 - searched) * (1 - (finer - coarse) / scattered));
      const faster = at(finer);
      if (faster instanceof ShipRequestError) continue;
      [speedKmPerSec, build] = [finer, faster];
      break;
    }
    return { speedKmPerSec, build, limiter: at(speedKmPerSec + 1) as ShipRequestError };
  }
  return undefined;
}

/** The same, but when the ship does not assemble even at the lowest speed, throws the same refusal as `buildShip`. */
export function maxShipSpeed(request: AnySpeed, catalog: IGameDataCatalog, onProgress?: (fraction: number) => void): MaxShipSpeed {
  const found = fastestShip(request, catalog, onProgress);
  if (found) return found;
  const { min } = shipLimits.speedKmPerSec;
  return { speedKmPerSec: min, build: buildShip({ ...request, speedKmPerSec: min }, catalog), limiter: attemptShip({ ...request, speedKmPerSec: min + 1 }, catalog) as ShipRequestError };
}
