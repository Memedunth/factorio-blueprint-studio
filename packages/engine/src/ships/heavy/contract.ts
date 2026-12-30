import type { EntityPrototype, CardinalDir, IGameDataCatalog, PlacedEntity, SpaceConnection } from '@fbs/ir';
import type { Point, ShipCanvas } from '../shipCanvas.js';
import type { ShipRequest } from '../types.js';

/**
 * Contracts of the heavy ship, shared by weapons, production and assembly.
 *
 * Coordinates. The canvas is as in the inner ship: the hub takes (−4, 0)…(3, 7), the symmetry axis is between columns −1
 * and 0, `ty` grows towards the stern, the bow is north ('N'). Every module computes in its own coordinates: (0, 0) is the
 * top left tile of its rectangle. Modules are not rotated; the mirrored copy is built by the module itself
 * (`ModuleOptions.mirrored`).
 *
 * Power. A platform has one electric network, so there are no poles anywhere.
 *
 * Belts. A module takes `canvas.parts.belt`; assembly always puts there the fastest of `parts.belts`. Lanes 'left' and
 * 'right' are relative to belt movement: going north the left lane is the western one, going south the eastern one. Turns
 * and splitters do not swap lanes. An inserter drops onto the lane far from itself.
 *
 * Inserters do not serve cargo bays, only the hub: everything between modules goes by belts, pipes or hand to hand.
 */

/**
 * The place where a module connects to the rest of the ship.
 *
 * - `belt`: (dx, dy) is a belt tile of the module ITSELF at the edge. The adjacent tile towards `side` lies outside the
 *   module, assembly puts its belt there: for an input it flows to the module (against `side`), for an output away from
 *   it (along `side`). Two items on two lanes correspond to two ports with the same tile and different `lane`.
 * - `fluid`: (dx, dy) is a pipe tile or a module building with a connection; the adjacent tile towards `side` is the
 *   assembly pipe.
 * - `arm`: (dx, dy) is a tile OUTSIDE the module (−1, `width`, −1 or `height`) that a module inserter takes from (input)
 *   or drops onto (output): a belt, hub or machine must be there. `side` is which side of the module the tile is on.
 *   `lane` is not set.
 */
export interface ModulePort {
  kind: 'belt' | 'fluid' | 'arm';
  /** Port item. Without `item` and `fluid`, mixed asteroid chunks. */
  item?: string;
  fluid?: string;
  dx: number;
  dy: number;
  side: CardinalDir;
  /** Only for `belt`; without the field the item may be on both lanes. */
  lane?: 'left' | 'right';
  /** Flow at full module operation: items or fluid units per second. */
  perSecond: number;
}

/**
 * A node ready for layout. All numbers are known before `lay`, `lay` only places entities: within the rectangle, without
 * wires outside and without reference to neighbours. Rectangle tiles the module did not take may be built over by
 * assembly, except `voids`.
 */
export interface ShipModule {
  /** Rectangle of all module entities including the front row of collectors that hangs over the void. */
  readonly width: number;
  readonly height: number;
  /** Consumption at full operation. A reactor does not subtract its own output here. */
  readonly averagePowerKW: number;
  /** Share of `averagePowerKW` that modules in machine slots can reduce or increase: by machine ID. */
  readonly machineKW?: ReadonlyMap<string, number>;
  readonly inlets: readonly ModulePort[];
  readonly outlets: readonly ModulePort[];
  /**
   * Tiles without foundation or buildings: an inserter throws surplus there. Only past the hull edge: the game does not
   * allow closing a hole inside the foundation. Current modules have none: surplus rides a ring, and assembly throws it
   * overboard.
   */
  readonly voids: readonly Point[];
  /** Places the module with its top left tile at (tx, ty) of the canvas. */
  lay(canvas: ShipCanvas, tx: number, ty: number): void;
}

/** Shared settings of production modules. */
export interface ModuleOptions {
  /** Mirror about the vertical axis: east and west swap. Ports of a finished module are already mirrored. */
  mirrored?: boolean;
  /**
   * How much of the module product in the hub is enough: beyond that the output inserter stops, and the module stops by
   * itself (`hubBelow`, without wires). After idling the module must start again. Without the field only a full belt stops
   * it.
   */
  stockLimit?: number;
}

// --- Hull ----------------------------------------------------------------------------------------------------------

/**
 * Canvas columns for a hull of even width 24…40. A side from outside inwards: two turret columns (`hull…` is the
 * outermost), an inserter column, a silent ammo belt, a chunk belt. A side collector takes the same columns as a turret
 * and one more outwards, over the void; a long-handed inserter moves its chunks over the ammo belt.
 */
export interface HeavyColumns {
  width: number;
  hullLeft: number;
  hullRight: number;
  armLeft: number;
  armRight: number;
  ammoLeft: number;
  ammoRight: number;
  chunkLeft: number;
  chunkRight: number;
  /** First and last columns between the chunk belts: the hub, bays and production are here. */
  innerLeft: number;
  innerRight: number;
}

/** Widths at which the weapon count is verified. */
export const heavyHullWidth = { min: 24, max: 40 } as const;

export function heavyColumns(width: number): HeavyColumns {
  if (width % 2 || width < heavyHullWidth.min || width > heavyHullWidth.max) throw new Error(`Heavy ship: no hull ${width} tiles wide`);
  const hullLeft = -width / 2;
  const hullRight = width / 2 - 1;
  return {
    width, hullLeft, hullRight, armLeft: hullLeft + 2, armRight: hullRight - 2, ammoLeft: hullLeft + 3, ammoRight: hullRight - 3,
    chunkLeft: hullLeft + 4, chunkRight: hullRight - 4, innerLeft: hullLeft + 5, innerRight: hullRight - 5
  };
}

// --- Flight --------------------------------------------------------------------------------------------------------

/** Completed research levels numbered as the game does; without a field in the request, 0. */
export interface HeavyResearch {
  projectileDamage: number;
  /** The same technology also speeds up rockets, but only from the third level: rocket level one is level 3. */
  shootingSpeed: number;
  /** "Stronger explosives": applies to rockets from the third level. */
  rocketDamage: number;
  railgunDamage: number;
  railgunSpeed: number;
}

export function heavyResearch(request: ShipRequest): HeavyResearch {
  return {
    projectileDamage: request.projectileDamageLevel, shootingSpeed: request.shootingSpeedLevel, rocketDamage: request.rocketDamageLevel ?? 0,
    railgunDamage: request.railgunDamageLevel ?? 0, railgunSpeed: request.railgunSpeedLevel ?? 0
  };
}

/**
 * A flight leg in order of movement. `start` < `end` are fractions of the connection from `connection.from`, regardless of
 * direction: this is how `legSpawns` takes them. Passing a planet without stopping is two legs; flying past the edge and
 * back is two identical ones.
 */
export interface HeavyLeg {
  connection: SpaceConnection;
  start: number;
  end: number;
}

/** Everything weapons and ammo consumption depend on. */
export interface HeavyVoyage {
  legs: readonly HeavyLeg[];
  hullWidth: number;
  hullHeight: number;
  speedKmPerSec: number;
  research: HeavyResearch;
  /** Turnaround distance past the system edge; without the field the ship does not fly there. */
  turnBackKm?: number;
}

/** Consumption and catch of one leg, without margin: assembly adds the margin. */
export interface HeavyLegUse {
  seconds: number;
  magazines: number;
  rockets: number;
  railRounds: number;
  /** Largest magazine consumption per second: it is compared with the hub inserters. */
  peakMagazines: number;
  /** Expected catch of ordinary chunks by their ID, excluding promethium. */
  chunks: ReadonlyMap<string, number>;
  /** Expected catch of promethium chunks by collectors that catch only them. */
  promethium: number;
}

/** `weapons.ts` → `heavyLoads.ts`: one entry per `voyage.legs` leg. */
export type HeavyLoads = (catalog: IGameDataCatalog, voyage: HeavyVoyage, weapons: WeaponSet, collectors: HeavyCollectors) => HeavyLegUse[];

export interface HeavyCollectors {
  /** Collectors of ordinary chunks and, separately, those that catch only promethium. */
  ordinary: number;
  promethium: number;
}

// --- Weapons -------------------------------------------------------------------------------------------------------

/** Weapon counts. The first three are bow ones, for the whole ship; `flank…` are PER side. */
export interface WeaponSet {
  guns: number;
  rockets: number;
  railguns: number;
  flankGuns: number;
  flankRockets: number;
}

/** A turret, its ammo and the target list the module sets on every such turret. */
export interface HeavyGun {
  turret: EntityPrototype;
  ammoId: string;
  priority: NonNullable<PlacedEntity['turretPriority']>;
}

export interface HeavyArms {
  gun: HeavyGun;
  rocket: HeavyGun;
  railgun: HeavyGun;
}

/** `weapons.ts`: turrets from the catalog by ammo category and asteroid resistance. */
export type FindHeavyArms = (catalog: IGameDataCatalog) => HeavyArms;
/** `weapons.ts`: measured thresholds. Throws `ShipRequestError` `SHIP_HEAVY_RESEARCH`, `SHIP_HEAVY_ROCKET_RESEARCH` or `SHIP_HEAVY_SPEED`. */
export type WeaponsFor = (catalog: IGameDataCatalog, voyage: HeavyVoyage) => WeaponSet;

/** Ammo that fills the module's belts and turrets: a new ship must make it or receive it. */
export interface AmmoFill {
  magazines: number;
  rockets: number;
  railRounds: number;
}

export interface HeavyBowSpec {
  hullWidth: number;
  weapons: WeaponSet;
  /** Bow collectors; 0 is a bow without them, as in ships before Aquilo. Their chunks leave separately from the side ones. */
  collectors: number;
  /** What the bow collectors catch; without the field, everything. */
  collectorFilter?: readonly string[];
  /** Ammo belt; without the field, the same as for the whole ship. */
  belt?: EntityPrototype;
  /** Two railguns in each corner instead of gun turrets: they guard a long ship from asteroids coming from the side. */
  cornerRailguns?: boolean;
}

/**
 * A bow over the full hull width: `width` equals `hullWidth`, assembly puts it with `tx = hullLeft`. Row 0 is the
 * foremost.
 *
 * Inputs are two silent ammo belts from the south (`side: 'S'`, last module row, moving north), columns between
 * `innerLeft` and `innerRight` at the bow's choice:
 * - `A`: left lane magazines, right lane railgun ammo; without railguns magazines on both lanes;
 * - `B`: left lane rockets, right lane magazines.
 *
 * Outputs, all `side: 'S'` in the last row, moving south:
 * - `ammoLeft` and `ammoRight` continue `B` along the sides, same lanes (rockets on the left in movement direction);
 * - `chunkLeft` and `chunkRight` are chunks of bow collectors, if any (one side only is possible).
 *
 * Below the bow assembly leaves free rows for the approach. There are no chunks on ammo belts anywhere.
 */
export interface HeavyBow extends ShipModule {
  readonly fill: AmmoFill;
  readonly weapons: WeaponSet;
  readonly collectors: number;
}

export interface HeavyFlankSpec {
  hullWidth: number;
  side: 'W' | 'E';
  /** Side segment height; the module has exactly it. */
  height: number;
  guns: number;
  rockets: number;
  collectors: number;
  collectorFilter?: readonly string[];
  /** How many side collectors have a filter, evenly over the height; without the field, all. */
  reserved?: number;
  /** `N`: the chunk belt flows towards the bow and its top tile turns into the ship: the sides form a ring. */
  chunkFlow?: 'N' | 'S';
}

/**
 * A side segment: six columns from the front row of collectors to the chunk belt (`HeavyColumns`). Assembly puts the left
 * one with `tx = hullLeft − 1`, the right one with `tx = chunkRight`. The ammo input (`B`: rockets left, magazines right)
 * is at the top, `side: 'N'`; at the bottom the belt is silent. Chunks: input at the top and output at the bottom
 * (`side: 'S'`) on one through belt. If it does not fit, `heavyFlank` throws a plain `Error`; `heavyFlankHeight` gives the
 * minimum height.
 */
export interface HeavyFlank extends ShipModule {
  readonly fill: AmmoFill;
}

/** `heavyBow.ts`. */
export type BuildHeavyBow = (catalog: IGameDataCatalog, spec: HeavyBowSpec) => HeavyBow;
export type BuildHeavyFlank = (catalog: IGameDataCatalog, spec: HeavyFlankSpec) => HeavyFlank;
export type HeavyFlankHeight = (spec: Pick<HeavyFlankSpec, 'guns' | 'rockets' | 'collectors'>) => number;

// --- Production ----------------------------------------------------------------------------------------------------

export interface FoundryChainSpec extends ModuleOptions {
  /** Required output per second, on top of what the module consumes itself. The module gives no less, the exact number is in the ports. */
  magazinesPerSecond: number;
  platesPerSecond: number;
  steelPerSecond: number;
  /**
   * The chunk ring in the west also carries flux, and plates go north under the module: only two plate foundries without
   * steel and without a mirror. The plate output is an underground belt entrance; its exit above the module is placed by
   * assembly.
   */
  onRing?: boolean;
}

/**
 * `foundryChain.ts`: metallic chunks and calcite → iron plates, magazines, steel if needed. Crushers and the magazine
 * assembling machine are part of the module. Inputs: metallic chunks (`arm` or `belt`), calcite. `stockLimit` is for
 * magazines.
 */
export type BuildFoundryChain = (catalog: IGameDataCatalog, spec: FoundryChainSpec) => ShipModule;

export interface RocketCellSpec extends ModuleOptions {
  /** Only explosives at the output, no rockets: the second cell feeds railgun ammo. */
  explosivesOnly?: boolean;
}

/** `rocketCell.ts`: carbonic chunks, iron plates, water → rockets (or explosives). */
export type BuildRocketCell = (catalog: IGameDataCatalog, spec: RocketCellSpec) => ShipModule;

/** `railCell.ts`: steel, copper cable, explosives → railgun ammo. */
export type BuildRailCell = (catalog: IGameDataCatalog, spec: ModuleOptions & { assemblers: number }) => ShipModule;

export interface NuclearStripSpec {
  /** `half`: heat exchangers only on the north side of the reactor. */
  size: 'half' | 'full';
  mirrored?: boolean;
}

/** `nuclearStrip.ts`: inputs are fuel cells and water; an inserter puts spent cells back on the ring. */
export interface NuclearStrip extends ShipModule {
  readonly producedKW: number;
  readonly cellsPerHour: number;
  /**
   * Solar power sufficient for pumps, ice and inserters to work until the reactor warms up. Assembly places panels for it
   * in free spots: the module has none.
   */
  readonly startPowerKW: number;
}
export type BuildNuclearStrip = (catalog: IGameDataCatalog, spec: NuclearStripSpec) => NuclearStrip;
