export type BeltTier = 'yellow' | 'red' | 'blue' | 'turbo';
export type CardinalDir = 'N' | 'E' | 'S' | 'W';
/** @deprecated Vanilla furnace tier. New data sets set machines through `preferredMachines`. */
export type FurnaceTier = 'stone' | 'steel' | 'electric';
/** @deprecated Vanilla assembler tier. New data sets set machines through `preferredMachines`. */
export type AssemblerTier = 1 | 2 | 3;
export type OptimizationProfile = 'compact' | 'cheap' | 'ups';
export type ModulePreset = 'none' | 'prod-only' | 'beaconed-t3';
export type LayoutMode = 'modular' | 'compact-factory' | 'main-bus';
/** Beacons around each beaconed machine. `auto` picks the densest layout that fits the belts and arms. */
export type BeaconDensity = 'auto' | 1 | 4 | 8;

/** Rail direction in the 16 divisions of Factorio 2.x; rails have only even ones. */
export type RailDirection = 0 | 2 | 4 | 6 | 8 | 10 | 12 | 14;
/** Both signal types use all 16 directions in copies-signals. */
export type SignalDirection = RailDirection | 1 | 3 | 5 | 7 | 9 | 11 | 13 | 15;

export interface RailwayPrototype {
  id: string;
  kind: 'rail' | 'signal' | 'stop' | 'rolling-stock';
  /** The game prototype type: `straight-rail`, `curved-rail-a`, `locomotive`… */
  type: string;
  /** Footprint in tiles by direction. The game sets it, it is not derived from the collision box. */
  footprints?: Readonly<Partial<Record<SignalDirection, { width: number; height: number }>>>;
  rollingStock?: {
    /** The wagon spacing in a train. */
    lengthTiles: number;
    weight: number;
    maxSpeedTilesPerSecond?: number;
    maxPowerKW?: number;
    inventorySize?: number;
    fluidCapacity?: number;
  };
  /** Surface conditions under which the entity can be placed (Space Age rails: gravity from 1). Without the field, any. */
  surfaceConditions?: readonly SurfaceCondition[];
}

export interface SnapToGridConfig {
  width: number;
  height: number;
  absolute?: boolean;
  positionRelativeToGrid?: { tx: number; ty: number };
}

export interface BeaconProfile {
  supplyRadius: number;
  distributionEffectivity: number;
  diminishingExponent: number;
  /**
   * The data set table: the transmission multiplier for `n` beacons per machine is in `profile[n - 1]`. The game rounds
   * it to 4 digits; without the field the multiplier is computed from `diminishingExponent`.
   */
  profile?: readonly number[];
  /** Bonus to `distributionEffectivity` per beacon quality level (0.2 in Space Age). */
  distributionEffectivityBonusPerQualityLevel?: number;
}

export interface ModuleEffects {
  speed: number;
  productivity: number;
  consumption: number;
  /** The share of quality change (positive for quality modules, negative for speed modules). Without the field, 0. */
  quality?: number;
}

/** A quality level (`quality`) in Space Age 2.1.25. */
export interface QualityPrototype {
  id: string;
  level: number;
  nextId?: string;
  nextProbability?: number;
  chainProbability?: number;
  /** Numeric `*_multiplier` multipliers of the prototype (`beacon_power_usage`, `science_pack_drain`…). */
  multipliers?: Readonly<Record<string, number>>;
}

/** A module as an item: category (`speed`, `productivity`…), tier and effects. Modules are identified only by item ID. */
export interface ModulePrototype {
  itemId: string;
  category: string;
  tier: number;
  effects: ModuleEffects;
}

/** What exactly flows: an item of a certain quality or a fluid of a certain temperature. */
export interface MaterialRef {
  itemId: string;
  /** Quality ID. Items only; without the field, normal quality. */
  quality?: string;
  /** °C. Fluids only; without the field, the fluid's default temperature from the catalog. */
  temperature?: number;
}

/**
 * Player constraints: what is already researched and which recipes are allowed. The engine builds a factory only from
 * what is available, or returns a diagnostic naming what is missing.
 */
export interface UserConstraints {
  /**
   * Science packs the player already produces: the research level. Available are technologies all of whose packs are in
   * the set and whose prerequisites are available. Without the field everything is researched.
   */
  sciencePacks?: readonly string[];
  /**
   * Recipe choice on top of the catalog's editorial profile: `enabled` turns on recipes the profile does not consider
   * (basic oil processing), `disabled` forbids recipes. Forbidding takes precedence.
   */
  recipes?: { enabled?: readonly string[]; disabled?: readonly string[] };
  /**
   * Researched technology levels: how many levels of each technology the player has completed
   * (`steel-plate-productivity: 3`). The engine reads only the `change-recipe-productivity` effects from them; recipe
   * availability is set by `sciencePacks`. Without the field, levels are 0, no bonus.
   */
  technologyLevels?: Readonly<Record<string, number>>;
}

type ProductionTarget = { itemId: string } & (
  | { ratePerSecond: number; ratePerSec?: never }
  | { ratePerSec: number; ratePerSecond?: never }
);

type ProductionTargets =
  | {
    targets: ProductionTarget[];
    targetItem?: never;
    targetRate?: never;
  }
  | { targets?: never; targetItem: string; targetRate: number };

export type ProductionIntent = ProductionTargets & {
  /** Defaults to modular for existing intents. */
  layoutMode?: LayoutMode;
  options: {
    gameVersion: 'vanilla-2.0' | 'space-age';
    beltTier: BeltTier;
    /** @deprecated The catalog expands a tier into a machine through `defaults.furnaceTiers`. */
    furnaceTier?: FurnaceTier;
    /** @deprecated The catalog expands a tier into a machine through `defaults.assemblerTiers`. */
    assemblerTier?: AssemblerTier;
    /**
     * Preferred machines in priority order. For every recipe the solver takes the first of the list that can do its
     * category. Takes precedence over the legacy tiers.
     */
    preferredMachines?: readonly string[];
    outputMode: 'blueprint-book';
    fuelItemId?: string;
    optimizationProfile?: OptimizationProfile;
    modulePreset?: ModulePreset;
    /** Applies to `beaconed-t3` only. Defaults to 1 beacon per machine. */
    beaconDensity?: BeaconDensity;
    snapToGrid?: boolean | {
      width?: number;
      height?: number;
      absolute?: boolean;
      positionRelativeToGrid?: { tx: number; ty: number };
    };
    /** The player's research level and recipe choice. Without the field everything is researched, recipes by the catalog profile. */
    constraints?: UserConstraints;
    /** Materials that arrive ready (a train, a neighboring module's belt): the solver does not produce them. */
    suppliedItems?: readonly MaterialRef[];
    /**
     * Planet or platform ID (`SurfacePrototype.id`). The request, graph and blueprint belong to one surface: an
     * interplanetary chain is several requests. Without the field, the catalog's default surface.
     */
    surfaceId?: string;
    /** Item stack height on belts (1-4). Without the field, 1 (in Space Age stacking is raised only when needed). */
    beltStackSize?: 1 | 2 | 3 | 4;
  };
};

/**
 * A surface condition (`surface_conditions`): a recipe or building is available only if the value of the surface
 * property `property` lies within `[min, max]`. Without a bound there is no limit on that side.
 */
export interface SurfaceCondition {
  /** Surface property ID: `pressure`, `gravity`, `magnetic-field`… */
  property: string;
  min?: number;
  max?: number;
}

/** The surface a factory stands on: a planet or a space platform. Surfaces are identified only by ID. */
export interface SurfacePrototype {
  id: string;
  kind: 'planet' | 'platform';
  /** Full values of the surface properties, including defaults for properties the surface does not set. */
  properties: Readonly<Record<string, number>>;
  /** Resources of the deposits the surface map generates (`ResourcePrototype.id`). */
  resourceIds: readonly string[];
  /** Fluids given by an offshore pump on this surface's tiles. */
  pumpableFluidIds: readonly string[];
  /** Buildings on the surface freeze without heating (`entities_require_heating`). */
  requiresHeating?: boolean;
  /**
   * Items the surface gives without a deposit or recipe: agricultural tower harvest, fish, asteroid chunks of a
   * collector. For the surface planner this is its raw material, like deposit results. Without the field, nothing.
   */
  gatheredItemIds?: readonly string[];
}

/** Spoilage of an item (`spoil_ticks`, `spoil_result`, `spoil_to_trigger_result`). */
export interface ItemSpoilage {
  /** Seconds from the item's appearance to spoilage: `spoil_ticks / 60`. */
  spoilTimeSec: number;
  /** The item it spoils into (`spoil_result`); without the field, spoilage gives an event or nothing. */
  resultItemId?: string;
  /** Spoilage triggers an event (`spoil_to_trigger_result`): hatching, spawning. */
  triggersEvent?: boolean;
}

export interface FluidBoxOffset {
  /** Relative offset from the top left tile at base direction 'N' */
  dx: number;
  dy: number;
  side: CardinalDir;
  role: 'input' | 'output' | 'input-output';
  /** The fluid of a platform thruster port: fuel and oxidizer have separate pass-through tanks. */
  fluidId?: string;
}

/** A tile from the entity's top left tile at direction 'N' and the side the connection leads to (heat). */
export interface ConnectionOffset {
  dx: number;
  dy: number;
  side: CardinalDir;
}

/** Drill mining. Resource mining rate = `miningSpeed / ResourcePrototype.miningTimeSec`. */
export interface MiningProfile {
  miningSpeed: number;
  /** Resource categories the drill mines (`resource_categories`). */
  resourceCategories: readonly string[];
  /** The side of the mining square in tiles (5 for the electric mining drill). */
  areaSize: number;
  /** The drop tile from the top left tile at direction 'N'; absent if the drill outputs fluid. */
  dropTile?: { dx: number; dy: number };
}

/** The heat part of an entity: reactor, heat pipe, heat exchanger. */
export interface HeatProfile {
  maxTemperature: number;
  /** MJ per 1 °C. */
  specificHeatMJ: number;
  maxTransferMW: number;
  /** The temperature from which a heat consumer works. */
  minWorkingTemperature?: number;
  connections: readonly ConnectionOffset[];
}

/** An offshore pump: the water tile it takes fluid from. Output is in the entity's `fluidCapacity`. */
export interface OffshorePumpProfile {
  /** The water tile relative to the top left tile at direction 'N'. */
  waterTile: { dx: number; dy: number };
}

export interface RoboportProfile {
  logisticsRadius: number;
  constructionRadius: number;
  /** The power of one charging spot. */
  chargingKW: number;
  chargingStations: number;
}

export interface ContainerProfile {
  inventorySize: number;
  /** `passive-provider`, `active-provider`, `storage`, `buffer`, `requester`; an ordinary chest has no field. */
  logisticMode?: string;
}

/** A turret. The speed is without research bonuses. */
export interface TurretProfile {
  range: number;
  minRange?: number;
  shotsPerSecond: number;
  /** Ammo category (`bullet`, `rocket`…); a laser turret has none. */
  ammoCategory?: string;
}

/** Ammo: damage of one shot without bonuses and the number of shots per item. */
export interface AmmoProfile {
  category: string;
  shotsPerItem: number;
  damage: ReadonlyArray<{ type: string; amount: number }>;
}

/** A thruster operating point: tank fill share, consumption of each fluid per second, efficiency. */
export interface ThrusterPoint {
  fill: number;
  fluidPerSecond: number;
  effectivity: number;
}

/** A platform thruster: between `min` and `max` consumption and efficiency change linearly. */
export interface ThrusterProfile {
  fuelFluidId: string;
  oxidizerFluidId: string;
  tankVolume: number;
  min: ThrusterPoint;
  max: ThrusterPoint;
  /** Void tiles under a thruster needed for the exhaust. */
  exhaustTiles: number;
}

export interface AsteroidCollectorProfile {
  inventorySize: number;
  /** The side of the collection square and the offset of its center forward from the collector's center, tiles. */
  areaSize: number;
  areaOffset: number;
  /** Rows of void in front of the collector, including its own front row. */
  frontClearance: number;
}

/** A platform hub (`slots` are its own) or a cargo bay (`slots` is the bonus to the hub). */
export interface PlatformCargoProfile {
  kind: 'hub' | 'bay';
  slots: number;
  weightKg?: number;
}

export interface AsteroidPrototype {
  id: string;
  maxHealth: number;
  radius: number;
  resistances: ReadonlyArray<{ type: string; decrease: number; percent: number }>;
  /** What a destroyed asteroid breaks into: smaller asteroids or chunks. */
  fragments?: ReadonlyArray<{ id: string; count: number; isChunk: boolean }>;
}

/** Asteroid spawn: probability (before multiplying by platform size and speed) by position on the route 0…1. */
export interface AsteroidSpawn {
  asteroidId: string;
  isChunk: boolean;
  points: ReadonlyArray<{ position: number; probability: number }>;
}

export interface SpaceConnection {
  id: string;
  from: string;
  to: string;
  lengthKm: number;
  spawns: readonly AsteroidSpawn[];
}

export interface SpaceLocation {
  id: string;
  /** Solar power in orbit, a fraction of the panel's rating (3 above Nauvis). */
  solarMultiplier: number;
  spawns: readonly AsteroidSpawn[];
}

/**
 * Space Age space: what a platform is floored with, how it flies and what happens on the way. The `drag` constants are
 * from `space_platform_acceleration_expression` of the game's utility constants; `W` in kg, `v` in km per tick:
 * `(thrust / (1 + W / dampingWeight) − (quadratic · v² · (W / areaWeight)^exponent + constant) · sign(v)) / W / 60`.
 */
export interface SpaceProfile {
  foundationId: string;
  foundationWeightKg: number;
  drag: { dampingWeight: number; quadratic: number; areaWeight: number; exponent: number; constant: number };
  asteroids: readonly AsteroidPrototype[];
  connections: readonly SpaceConnection[];
  locations: readonly SpaceLocation[];
}

/** Layout roles known to the stamps, validators and renderer of this repository. */
export type KnownEntityCategory =
  | 'furnace'
  | 'assembler'
  | 'chemical-plant'
  | 'oil-refinery'
  | 'storage-tank'
  | 'pump'
  | 'belt'
  | 'underground-belt'
  | 'splitter'
  | 'inserter'
  | 'power-pole'
  | 'pipe'
  | 'underground-pipe'
  | 'beacon'
  | 'lab'
  | 'rocket-silo';

/**
 * The role of an entity in the layout. The set is open: the catalog of a full data set or mod may return a role the
 * engine does not know yet (for example, the Factorio prototype type `mining-drill`).
 */
export type EntityCategory = KnownEntityCategory | (string & {});

export interface EntityPrototype {
  id: string;
  category: EntityCategory;
  baseWidth: number;
  baseHeight: number;
  rotatable: boolean;
  craftingSpeed?: number;
  /** Crafting categories the machine can do (the prototype's `crafting_categories`). */
  craftingCategories?: readonly string[];
  /** Burner machine power in kW. Fuel consumption = power / fuel value. */
  burnerPowerKW?: number;
  /** Products stay inside the machine (lab, rocket silo): the block has no physical outputs. */
  retainsProducts?: boolean;
  /** @deprecated Consumption of the data set's default fuel. Replaced by `burnerPowerKW` + `getFuelValueMJ`. */
  coalPerSecond?: number;
  moduleSlots?: number;
  moduleInventory?: number;
  beaconProfile?: BeaconProfile;
  electricPowerKW?: number;
  electricDrainKW?: number;
  beltCapacity?: number;
  beltItemsPerSecond?: number;
  directItemsPerSecond?: number;
  fluidCapacity?: number;
  powerSupplyRadius?: number;
  wireReach?: number;
  maxUndergroundDistance?: number;
  fluidBoxes?: FluidBoxOffset[];
  /**
   * The type of the prototype's energy source (`energy_source.type`): `electric`, `burner`, `heat`, `fluid`, `void`…
   * The set is open.
   */
  energySourceType?: string;
  /**
   * Emissions per minute at full energy consumption, as in the game tooltip: `{ pollution: 4 }`.
   * The key is the pollutant ID (`pollution`, in Space Age also `spores`). Module effects are not included.
   */
  emissionsPerMinute?: Readonly<Record<string, number>>;
  /**
   * What the entity gives the power system. An entity with a source that this type does not describe yet (for example,
   * the Space Age fusion generator) has no field.
   */
  powerSource?: PowerSourceProfile;
  /** Drill: speed, resource categories, mining area and drop tile. */
  mining?: MiningProfile;
  /** Heat capacity, transfer and heat connections. */
  heat?: HeatProfile;
  /** Power to prevent freezing on a surface with requiresHeating, kW. */
  heatingEnergyKW?: number;
  /** Margin from every face of the occupied tiles, including corners (Aquilo fixture). */
  heatingRadius?: number;
  offshorePump?: OffshorePumpProfile;
  roboport?: RoboportProfile;
  turret?: TurretProfile;
  thruster?: ThrusterProfile;
  asteroidCollector?: AsteroidCollectorProfile;
  platformCargo?: PlatformCargoProfile;
  /** Chest capacity and logistic mode. */
  container?: ContainerProfile;
  /** Fuel categories a burner building accepts (`energy_source.fuel_categories`): `chemical`, `nuclear`, `nutrients`… */
  fuelCategories?: readonly string[];
  /** Surface conditions under which the building can be placed. Without the field, any surface. */
  surfaceConditions?: readonly SurfaceCondition[];
  /** The machine's built-in productivity bonus (`effect_receiver.base_effect.productivity`): 0.5 for the foundry. */
  baseProductivity?: number;
  /** The share of science packs the lab consumes (`science_pack_drain_rate_percent / 100`): 0.5 for `biolab`. Without the field, 1. */
  sciencePackDrainRate?: number;
  /** The largest stack height an inserter puts on a belt (`max_belt_stack_size`): 4 for `stack-inserter`. Without the field, 1. */
  maxBeltStackSize?: number;
}

/** A resource on the map (ore, oil). Resources are identified only by ID. */
export interface ResourcePrototype {
  id: string;
  /** A drill mines the resource if the category is in its `MiningProfile.resourceCategories`. */
  category: string;
  width: number;
  height: number;
  /** Seconds of one mining operation at drill speed 1. */
  miningTimeSec: number;
  results: readonly RecipeIngredient[];
  /** The fluid without which a drill does not mine (acid for uranium); `amount` as in the data set. */
  requiredFluid?: { fluidId: string; amount: number };
  /** An infinite resource (oil): output falls from `normal` to `minimum`. */
  infinite?: { minimum: number; normal: number; depletionAmount: number };
}

export interface RobotPrototype {
  id: string;
  kind: 'logistic' | 'construction';
  /** Without research bonuses. */
  tilesPerSecond: number;
  /** Items per trip without capacity bonuses. */
  payload: number;
  maxEnergyMJ: number;
  energyPerTileKJ: number;
  energyPerSecondKW: number;
}

/**
 * An energy source reduced to the numbers from which the report computes power without knowing IDs.
 * Power is in kW, energy in MJ, fluid in units per second.
 */
export type PowerSourceProfile =
  /** A generator running on fluid heat (steam engine, turbine): electricity from hot fluid. */
  | {
    kind: 'fluid-generator';
    fluidId?: string;
    /** The largest fluid consumption: `fluid_usage_per_tick × 60`. */
    fluidPerSecond: number;
    /** The temperature at which the generator gives full power. */
    maximumTemperature: number;
    effectivity: number;
    /** The largest electric power (`max_power_output` or the game formula from the fluid's heat capacity). */
    maxOutputKW: number;
  }
  /** A fluid heater (boiler, heat exchanger): consumes fuel or heat, gives hot fluid. */
  | {
    kind: 'fluid-heater';
    /** The largest energy consumption from the source (`energy_consumption`). */
    consumptionKW: number;
    inputFluidId?: string;
    outputFluidId?: string;
    targetTemperature: number;
    /** Hot fluid output at full consumption; 0 if the fluid's heat capacity is unknown. */
    outputFluidPerSecond: number;
  }
  /** A solar panel. */
  | {
    kind: 'solar';
    /** `production` on a surface with a coefficient of 100 %. */
    peakKW: number;
    /** The catalog surface multiplier (`solar-power` / 100). */
    surfaceMultiplier: number;
    /** The average share of peak over a day. */
    dayNightAverage: number;
    /** Average power: `peakKW × surfaceMultiplier × dayNightAverage`. */
    averageKW: number;
  }
  /** An accumulator. */
  | { kind: 'accumulator'; bufferMJ: number; inputFlowKW: number; outputFlowKW: number }
  /** A reactor: heat = `heatOutputKW × (1 + neighbourBonus × number of working neighbors)`. */
  | { kind: 'reactor'; heatOutputKW: number; neighbourBonus: number };

/** A technology effect other than unlocking a recipe: `mining-drill-productivity-bonus`, `laboratory-speed`… */
export interface TechnologyEffect {
  type: string;
  /** A share, an amount or a flag, as in the data set. */
  modifier: number | boolean;
  target?: string;
}

/** A technology of the research tree. Technologies and recipes are identified only by ID. */
export interface TechnologyPrototype {
  id: string;
  /** Direct prerequisites in data set order. */
  prerequisites: readonly string[];
  /** Recipes the technology unlocks (`unlock-recipe`). */
  unlocksRecipes: readonly string[];
  /** Research cost. Absent in technologies unlocked by a `researchTrigger` condition. */
  unit?: {
    /** The number of units; a leveled technology sets `countFormula` instead. */
    count?: number;
    countFormula?: string;
    /** Seconds per unit at lab speed 1. */
    timeSec: number;
    /** Science packs per unit. */
    ingredients: readonly RecipeIngredient[];
  };
  /** A condition that unlocks a technology without labs: `craft-item`, `mine-entity`… */
  researchTrigger?: { type: string; ids?: readonly string[]; count?: number };
  maxLevel?: number | 'infinite';
  hidden?: boolean;
  /** Effects of one technology level, except `unlock-recipe` (those are in `unlocksRecipes`). */
  effects?: readonly TechnologyEffect[];
}

export interface RecipeIngredient {
  itemId: string;
  amount: number;
  isFluid: boolean;
}

export interface RecipeResult extends RecipeIngredient {
  /** Amount of the result excluded from the productivity bonus per craft. */
  ignoredByProductivity?: number;
}

export interface RecipePrototype {
  id: string;
  /** The main crafting category from the data set. The set is open (`advanced-crafting`, `centrifuging`, mod categories). */
  category: string;
  /** The other categories of the recipe. In Factorio 2.1 a recipe may belong to several categories. */
  additionalCategories?: readonly string[];
  craftTimeSec: number;
  ingredients: RecipeIngredient[];
  results: RecipeResult[];
  allowProductivity?: boolean;
  /** `false` means quality modules do not apply to the recipe. Without the field, `true`. */
  allowQuality?: boolean;
  /** Surface conditions under which the recipe can be crafted. Without the field, any surface. */
  surfaceConditions?: readonly SurfaceCondition[];
}
