import type { IGameDataCatalog, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';

/** A ship request: route, cargo, speed and the player's research. */
export interface ShipRequest {
  /** Planet IDs in visiting order, at least two distinct; after the last one the ship returns to the first. */
  route: readonly string[];
  /** Cargo bays beyond the hub itself. */
  cargoBays: number;
  /** The wanted cruising speed, km/s. The ship must fly no slower. */
  speedKmPerSec: number;
  /** Completed research levels of bullet damage and shooting speed (0 means no research). */
  projectileDamageLevel: number;
  shootingSpeedLevel: number;
  /** Quality ID of the thrusters; without the field, normal. Other buildings have no quality. */
  thrusterQualityId?: string;
  /** Research levels of rockets and railguns in the game's numbering, 0 without the field. Needed only by heavy ships. */
  rocketDamageLevel?: number;
  railgunDamageLevel?: number;
  railgunSpeedLevel?: number;
  /**
   * A promethium flight: at what distance beyond the edge of the system to turn back, km. The route then ends at Aquilo,
   * and the edge is not listed in it: the ship does not stop there.
   */
  turnBackKm?: number;
}

/** Request field limits: the only place the form and the check take them from. Whether the ship itself is possible is told by `buildShip`. */
export const shipLimits = {
  cargoBays: { min: 0, max: 40 },
  /** Beyond the edge of the system the ship carries more ammo: forty bays are not enough for long flights. */
  edgeCargoBays: { min: 0, max: 60 },
  speedKmPerSec: { min: 40, max: 450 },
  projectileDamageLevel: { min: 0, max: 30 },
  shootingSpeedLevel: { min: 0, max: 6 },
  rocketDamageLevel: { min: 0, max: 30 },
  railgunDamageLevel: { min: 0, max: 30 },
  railgunSpeedLevel: { min: 0, max: 30 },
  turnBackKm: { min: 20_000, max: 100_000 }
} as const;

/** Calculated numbers of the built ship: the site shows them, the test stand checks them against the game. */
export interface ShipPlan {
  weightKg: number;
  foundationTiles: number;
  width: number;
  height: number;
  thrusters: number;
  /** Speed at the working fill of the thruster tanks, without the ±10 km/s correction. */
  cruiseKmPerSec: number;
  /** The longest flight of the route at cruising speed. */
  longestLegSec: number;
  turrets: number;
  collectors: number;
  cargoSlots: number;
  /** Hub slots the ship leaves for the player's cargo. */
  freeCargoSlots: number;
  /** Magazines in the hub at which the ship departs. */
  departureMagazines: number;
  /** The calculated stop at each station of the route in the steady cycle, s. The first filling of the storage takes longer. */
  stopsSec?: readonly number[];
  /**
   * Magazines that must be delivered to a new ship. Zero when the route has an orbit without asteroids: there the ship
   * stocks up on its own; elsewhere the turrets use as much as it makes.
   */
  startMagazines?: number;
  averagePowerKW: number;
  solarPowerKW: number;
  /** Below, heavy ships only. Rocket turrets and railguns; `turrets` counts all turrets together. */
  rocketTurrets?: number;
  railguns?: number;
  /** Expected promethium chunks per lap. */
  promethiumPerTrip?: number;
  /** How many chunks the underground belts in front of the hub hold; without the field the hub carries all of them. */
  promethiumStore?: number;
  /** Duration of a steady lap including stops, s. */
  cycleSec?: number;
  /** The first stop with an empty hub, s. */
  firstStopSec?: number;
  /**
   * The longest calculated stop after the first one, including the rest of the first lap, s. Test stand 2.1.28, 60 flights
   * to Aquilo: the real longest one averages 0.95 of this; in the first lap a single one may be one and a half times
   * longer.
   */
  longestStopSec?: number;
  /** What the hub requests from planets: items per lap by their ID. */
  imports?: ReadonlyMap<string, number>;
  /** Repair stock that the hub also requests, but without which the ship still departs. */
  spares?: ReadonlyMap<string, number>;
  /**
   * Fuel cell consumption per hour averaged over a steady lap. A heavy ship to Aquilo: in 24 test stand flights 2.1.28 it
   * was 2.2-3.5, as much as here or up to 40 % less.
   */
  reactorCellsPerHour?: number;
}

export interface ShipBuild {
  plan: ShipPlan;
  spatial: WiredBlueprint;
  /** Warnings only: check errors are thrown by the composer as `ShipRequestError`. */
  issues: readonly ValidationIssue[];
}

/** A kind of ships with its own composer. `buildShip` picks it: the first whose `serves` agreed. */
export interface ShipFamily {
  id: string;
  /** Does not throw: a bad request is left to the last kind, which says what is wrong. */
  serves(request: ShipRequest, catalog: IGameDataCatalog): boolean;
  /** Throws `ShipRequestError` with checked advice; this may take seconds. */
  build(request: ShipRequest, catalog: IGameDataCatalog): ShipBuild;
  /** The same blueprint, but the refusal is the first one found, without searching for advice: for enumeration. */
  attempt(request: ShipRequest, catalog: IGameDataCatalog): ShipBuild;
}

/** A request that cannot be fulfilled. `code` is the text key for the site (`SHIP_…`), `params` are substitutions. */
export class ShipRequestError extends Error {
  constructor(readonly code: string, message: string, readonly params: Readonly<Record<string, string | number>> = {}) {
    super(message);
    this.name = 'ShipRequestError';
  }
}

const neededNumbers = ['cargoBays', 'speedKmPerSec', 'projectileDamageLevel', 'shootingSpeedLevel'] as const;
const otherNumbers = ['rocketDamageLevel', 'railgunDamageLevel', 'railgunSpeedLevel'] as const;

/** Throws `SHIP_INVALID_FIELD` for a number out of limits, not an integer where an integer is needed, or not a number at all. */
export function checkShipNumbers(request: ShipRequest): void {
  for (const field of [...neededNumbers, ...otherNumbers.filter((name) => request[name] !== undefined)]) {
    const { min, max } = shipLimits[field === 'cargoBays' && request.turnBackKm !== undefined ? 'edgeCargoBays' : field];
    // A request also comes from a link or JSON, where anything may stand in place of a number.
    const value: unknown = request[field];
    if (typeof value === 'number' && value >= min && value <= max && (field === 'speedKmPerSec' || Number.isInteger(value))) continue;
    throw new ShipRequestError('SHIP_INVALID_FIELD', `${field} must be between ${min} and ${max}, got ${value}`, { field, min, max, value: Number.isFinite(value) ? value as number : String(value) });
  }
}
