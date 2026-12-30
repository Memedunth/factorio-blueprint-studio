import type { EntityPrototype } from '@fbs/ir';

/**
 * The common grid of the ship. The hub occupies (−4, 0)…(3, 7); the axis of symmetry is between columns −1 and 0. Two
 * rivers flow from the bow down along the sides: the outer lane carries magazines, the inner one asteroid chunks.
 */
export const frame = {
  hubLeft: -4, hubRight: 3, hubBottom: 7,
  /** Columns of the rivers and of the inserter rows outside them. */
  riverLeft: -9, riverRight: 8,
  outerArmLeft: -10, outerArmRight: 9,
  /** Outermost foundation columns on the sides. */
  hullLeft: -12, hullRight: 11,
  /** The first chemistry row under the hub. */
  chemistryTop: 12,
  /** Rows from the bow river to the foundation edge: an inserter row and a turret. */
  bowDepth: 3,
  /** Rows at the end of each river where excess chunks go overboard: a splitter, a dead-end magazine branch, two inserters. */
  dumpRows: 4,
  /** Columns of the inserters that take magazines from the hub for the turrets. */
  feedArms: [0, 2, 3],
  /** The largest distance between adjacent side turrets: in orbit asteroids also come from the side. */
  flankGap: 20
} as const;

/** With this many thrusters the pipes above them would pass right under the storage tank opening. */
const crowdedRails = new Set([1, 2, 6]);

/** This many thrusters fit under the normal hull; a ship for which they are not enough takes a wider row. */
export const narrowThrusters = 7;
export const maxThrusters = 10;
/** A thruster takes four columns, the pipes on both sides of the row three more. */
export const thrusterRowWidth = (thrusters: number) => 4 * thrusters + 3;
export const maxPropellantPlants = 4;
export const maxFurnaces = 8;
const bowTurrets = 6;
/** An armed bow: eleven turrets from side to side and seven more in a second row behind the river. */
const armedBowTurrets = 11 + 7;
/** Side turrets farther from the bow do not reach forward. */
const maxFlankTurrets = 10;
const flankBeforeArmedBow = 5;
export const maxTurrets = armedBowTurrets + 2 * maxFlankTurrets;

/** Where `turrets` turrets stand: if few, six on the bow and the rest equally on the sides; if many, mostly on the bow. */
export function turretPlaces(turrets: number): Pick<ShipSize, 'armedBow' | 'flankTurrets' | 'flankCollectors'> {
  const flank = (count: number) => Math.max(2, Math.ceil(count / 2));
  const plain = flank(turrets - bowTurrets);
  return plain <= flankBeforeArmedBow ? { armedBow: false, flankTurrets: plain, flankCollectors: 3 }
    : { armedBow: true, flankTurrets: flank(turrets - armedBowTurrets), flankCollectors: 4 };
}

/** Storage tanks per fluid: one, two side by side or four in two rows. */
export type PropellantStores = 1 | 2 | 4;

/** Pumps per fluid: the second stands next to the second storage row. */
export const pumpsFor = (stores: PropellantStores) => stores > 2 ? 2 : 1;

/** The ship size: everything that changes the layout. */
export interface ShipSize {
  cargoBays: number;
  thrusters: number;
  thrusterQualityId?: string;
  /** The fill share at which the pumps keep the thruster tanks. */
  thrusterFill: number;
  /** Fuel chemical plants; as many for the oxidizer. */
  propellantPlants: number;
  furnaces: number;
  assembler: EntityPrototype;
  /** A bow without collectors, with two turret rows. */
  armedBow: boolean;
  /** Turrets in the front part of each side, beyond the bow ones; one more stands near the stern. */
  flankTurrets: number;
  flankCollectors: number;
  panels: number;
  /** How much of each item the hub keeps in stock. */
  stock: ReadonlyMap<string, number>;
  /** How much of each fluid to keep in the storage tanks in total and how many of them per fluid. */
  propellantStock: number;
  propellantStores: PropellantStores;
}

/** Frame rows that depend on the size. */
export interface ShipRows {
  /** The row of the bow river. */
  bow: number;
  /** The top row of the foundry belts. */
  foundryTop: number;
  /** The last chemistry row: the rivers end here. */
  chemistryBottom: number;
  /** The pipe row above the thrusters. */
  thrusterRail: number;
}

/** What in the size the rows depend on. */
export type RowSize = Pick<ShipSize, 'cargoBays' | 'thrusters' | 'propellantPlants' | 'propellantStores' | 'furnaces' | 'armedBow'>;

const innerRows = 3;
const bayHeight = 4;
const baysPerRow = 2;

/** `spare` are extra rows above the hub for solar panels. */
export function shipRows(size: RowSize, spare: number): ShipRows {
  const foundryTop = -5 - 3 * size.furnaces;
  const chemistryBottom = frame.chemistryTop - 1 + 3 * size.propellantPlants;
  const bays = Math.ceil(size.cargoBays / baysPerRow) * bayHeight;
  // The second storage row opens downwards in different columns than the first, so between it and the pipes of a narrow ship there is one more row.
  const wide = size.thrusters > narrowThrusters;
  const secondRow = size.propellantStores < 4 ? 0 : wide ? 3 : 4;
  return {
    bow: Math.min(foundryTop - 3, -bays - 3) - (size.armedBow ? innerRows : 0) - spare,
    foundryTop,
    chemistryBottom,
    thrusterRail: chemistryBottom + (wide ? 6 : crowdedRails.has(size.thrusters) ? 5 : 4) + secondRow
  };
}
