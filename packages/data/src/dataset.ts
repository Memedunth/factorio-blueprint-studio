import type { CardinalDir } from '@fbs/ir';

/**
 * Schema of the compact catalog that `tools/catalog-gen` builds from `data-raw-dump.json`
 * (`factorio --dump-data`). Only facts from the dump are here: editorial decisions (layout roles,
 * default recipes, pseudo-recipes) live in `CatalogProfile`.
 */
export interface CatalogDataset {
  /**
   * 2 - added technologies, surfaces, energy sources and emissions.
   * 3 - mining, heat, offshore pump, robots, logistic chests, railway and technology effects.
   *     Fields added later within schema 3 are all optional (item fuel categories, surface conditions of buildings,
   *     planet deposits and fluids, platforms, heating, spoilage, quality, `allowQuality`, `gatheredItems` of planets
   *     and platforms, turrets, thruster, collector, platform cargo, ammo and `space`), so an older schema 3 dataset
   *     still reads as before.
   */
  schema: 3;
  /** Origin of the dump, for example `base-2.1.25`. */
  label: string;
  /** `utility-constants.default_pipeline_extent`: the largest footprint of one pipe segment. */
  fluidSegmentLimit: number;
  /** Fluids that a tile gives under a pump (`tile.fluid`). */
  pumpableFluids: string[];
  /** Recipes in dump order. The order defines the LP columns, so they must not be re-sorted. */
  recipes: DatasetRecipe[];
  entities: DatasetEntity[];
  items: DatasetItem[];
  fluids: DatasetFluid[];
  /** Technologies in dump order. */
  technologies: DatasetTechnology[];
  /** `surface-property.*.default_value`: the value of a surface property when a planet does not set it. */
  surfacePropertyDefaults: Record<string, number>;
  /** Planets with their own `surface_properties`. */
  planets: DatasetPlanet[];
  /**
   * `surface` prototypes: surfaces without a planet map (in 2.1.25 only `space-platform`). Without the field
   * (an older dataset) there are no such surfaces.
   */
  surfaces?: DatasetSurface[];
  /** Quality levels (`quality`) in dump order. Without the field: an older dataset. */
  qualities?: DatasetQuality[];
  /** `resource` prototypes in dump order: ores, stone, coal, uranium, oil. */
  resources: DatasetResource[];
  /** Logistic and construction robots (`logistic-robot`, `construction-robot`). */
  robots: DatasetRobot[];
  /**
   * Railway: rails from `rails` of the visible `rail-planner`, then stops, signals and rolling stock placed by a visible
   * item. Separate from `entities` so the engine's set of buildings stays the same.
   */
  railway: DatasetRailwayEntity[];
  /** Space. Without the field: a dump without space routes. */
  space?: DatasetSpace;
}

/** Turret: `attack_parameters` without research bonuses. */
export interface DatasetTurret {
  range: number;
  minRange?: number;
  /** `cooldown`: ticks between shots. */
  cooldownTicks: number;
  /** `ammo_category` of a turret that takes ammo items (`ammo-turret`). */
  ammoCategory?: string;
}

/** `min_performance` / `max_performance`: tank fill share, consumption of each fluid per tick, effectivity. */
export interface DatasetThrusterPoint {
  fill: number;
  fluidPerTick: number;
  effectivity: number;
}

export interface DatasetThruster {
  fuelFluid: string;
  oxidizerFluid: string;
  min: DatasetThrusterPoint;
  max: DatasetThrusterPoint;
  /** Rows of void under the thruster from `tile_buildability_rules`. */
  exhaustTiles: number;
}

export interface DatasetAsteroidCollector {
  inventorySize: number;
  /** `2 × collection_radius` and `collection_box_offset`. */
  areaSize: number;
  areaOffset: number;
  /** Rows of void from `tile_buildability_rules`, including the front row of the collector itself. */
  frontClearance: number;
  /** `passive_energy_usage` and `arm_energy_usage` (per arm) per tick, `arm_count_base`. */
  passiveKJPerTick: number;
  armKJPerTick: number;
  arms: number;
}

/** Hub (`inventory_size`, `weight`) or cargo bay (`inventory_size_bonus`). */
export interface DatasetPlatformCargo {
  kind: 'hub' | 'bay';
  slots: number;
  weightKg?: number;
}

/** Ammo: `magazine_size` and the damage of one shot. */
export interface DatasetAmmo {
  category: string;
  magazineSize: number;
  damage: Array<{ type: string; amount: number }>;
}

export interface DatasetAsteroid {
  id: string;
  maxHealth: number;
  /** Half the width of the collision box. */
  radius: number;
  resistances: Array<{ type: string; decrease: number; percent: number }>;
  /** What it breaks into (`dying_trigger_effect`): smaller asteroids or chunks (`chunk`). */
  fragments?: Array<{ id: string; count: number; chunk?: true }>;
}

/** Asteroid spawns: probabilities by position along the route 0…1; in orbit, a single point. */
export interface DatasetAsteroidSpawn {
  asteroid: string;
  chunk?: true;
  points: Array<{ position: number; probability: number }>;
}

export interface DatasetSpace {
  /** Platform foundation tile (a `tile` with `weight`). */
  foundation: string;
  foundationWeightKg: number;
  /** Constants of `utility-constants.space_platform_acceleration_expression`. */
  drag: { dampingWeight: number; quadratic: number; areaWeight: number; exponent: number; constant: number };
  asteroids: DatasetAsteroid[];
  connections: Array<{ id: string; from: string; to: string; lengthKm: number; spawns: DatasetAsteroidSpawn[] }>;
  /** Planets and space locations; `solarPower` is `solar_power_in_space` on the scale of the `solar-power` property. */
  locations: Array<{ id: string; solarPower: number; spawns: DatasetAsteroidSpawn[] }>;
}

/** A resource on the map (`resource`). */
export interface DatasetResource {
  id: string;
  /** `category`; without the field the game uses `basic-solid`. A drill mines it if the category is in its `resource_categories`. */
  category: string;
  /** Footprint from the collision box (oil takes 3×3, ore one tile). */
  width: number;
  height: number;
  /** `minable.mining_time`: seconds of one mining operation at drill speed 1. */
  miningTime: number;
  /** `minable.result` (amount `count`, 1 by default) or `minable.results`. */
  results: DatasetProduct[];
  /** `minable.required_fluid`: the fluid without which a drill does not mine (acid for uranium). */
  requiredFluid?: string;
  /**
   * `minable.fluid_amount` as in the dump. The game documentation: "the amount of fluid consumed by mining".
   * How much that is per drill operation is verified in game: uranium takes 1 acid per ore with a value of 10.
   */
  fluidAmount?: number;
  /** Infinite deposit (oil) and its `minimum`, `normal`, `infinite_depletion_amount`. */
  infinite?: true;
  minimum?: number;
  normal?: number;
  infiniteDepletionAmount?: number;
}

/** Robot (`logistic-robot`, `construction-robot`). */
export interface DatasetRobot {
  id: string;
  type: string;
  /** `speed`: tiles per tick without research bonuses. */
  speed: number;
  /** `max_payload_size`: items per trip without capacity bonuses. */
  maxPayload: number;
  maxEnergyMJ: number;
  /** `energy_per_tick`: consumption every tick. */
  energyPerTickKJ: number;
  /** `energy_per_move`: consumption per tile of flight. */
  energyPerMoveKJ: number;
  speedMultiplierWhenOutOfEnergy?: number;
  /** Charge fractions: at which a robot flies off to recharge and up to which it charges. */
  minToCharge?: number;
  maxToCharge?: number;
}

/** Rolling stock: locomotive and wagons. Speeds in tiles per tick. */
export interface DatasetRollingStock {
  weight: number;
  /** `max_speed`: tiles per tick. */
  maxSpeed?: number;
  /** `max_power` of the locomotive. */
  maxPowerKW?: number;
  reversingPowerModifier?: number;
  brakingForce: number;
  frictionForce: number;
  airResistance: number;
  /** `connection_distance` and `joint_distance`: their sum is the wagon pitch in a train. */
  connectionDistance: number;
  jointDistance: number;
  /** `inventory_size` of the cargo wagon. */
  inventorySize?: number;
  /** `capacity` of the fluid wagon. */
  fluidCapacity?: number;
}

export interface DatasetRailwayEntity {
  id: string;
  /** `straight-rail`, `half-diagonal-rail`, `curved-rail-a`, `curved-rail-b`, `train-stop`, `rail-signal`… */
  type: string;
  /**
   * `tile_width`/`tile_height` or the collision box rounded up (as in `DatasetEntity`). Rails have no such field: the game
   * sets their footprint itself, and it cannot be derived from the collision box (curve A is 2×4 with a collision box of
   * 1.5×5.03, curve B is 2×2, see `tests/fixtures/rails.json`).
   */
  width?: number;
  height?: number;
  /** Raw collision box at direction N from the centre. A footprint in tiles does not describe the rail shape, so it is here. */
  collisionBox: [[number, number], [number, number]];
  /** The item that places the entity and how many items it costs (`placeable_by`). */
  placeableBy?: { id: string; count: number };
  energy?: DatasetEnergy;
  rollingStock?: DatasetRollingStock;
  /** `surface_conditions`: Space Age rails and rolling stock require gravity of at least 1. */
  surfaceConditions?: DatasetSurfaceCondition[];
}

/** A technology effect other than `unlock-recipe`: `mining-drill-productivity-bonus`, `laboratory-speed`… */
export interface DatasetTechnologyEffect {
  type: string;
  /**
   * `modifier`: a number (share or amount) or a flag. For `change-recipe-productivity` the game writes the change in the
   * `change` field and the recipe in the `recipe` field; here they are in `modifier` and `target`.
   */
  modifier: number | boolean;
  /** `ammo_category` or `turret_id` of combat effects, `recipe` of a `change-recipe-productivity` effect. */
  target?: string;
}

export interface DatasetPlanet {
  id: string;
  surfaceProperties: Record<string, number>;
  /**
   * Resources of the map deposits: `resource` prototypes among `map_gen_settings.autoplace_settings.entity`,
   * alphabetically. Without the field: an older dataset.
   */
  resources?: string[];
  /**
   * Fluids of the map tiles (`map_gen_settings.autoplace_settings.tile`, the tile's `fluid` field), alphabetically: what an
   * offshore pump gives there. Without the field: an older dataset.
   */
  pumpableFluids?: string[];
  /** `entities_require_heating`: buildings freeze without heating (Aquilo). */
  entitiesRequireHeating?: true;
  /**
   * Items the surface gives without a deposit and without a recipe: agricultural tower harvest, map fish, asteroid
   * collector chunks (the rule is `gatheredItems` in `tools/catalog-gen`), alphabetically. Without the field: nothing.
   */
  gatheredItems?: string[];
  /** `lightning_properties`: lightning (Fulgora). */
  lightning?: DatasetLightning;
}

/** A surface without a planet map (`surface`), for example a space platform. It has no deposits and no offshore pumping. */
export interface DatasetSurface {
  id: string;
  surfaceProperties: Record<string, number>;
  /** Like `DatasetPlanet.gatheredItems`: on a platform, asteroid chunks. */
  gatheredItems?: string[];
}

/** Quality level (`quality`). */
export interface DatasetQuality {
  id: string;
  level: number;
  /** `next`: the next level and the probabilities of moving to it. */
  next?: string;
  nextProbability?: number;
  chainProbability?: number;
  hidden?: true;
  /** Numeric `*_multiplier` fields of the prototype without the suffix, alphabetically: `beacon_power_usage`, `science_pack_drain`… */
  multipliers?: Record<string, number>;
}

export interface DatasetTechnologyUnit {
  /** `unit.count`; levelled technologies have `countFormula` instead. */
  count?: number;
  /** `unit.count_formula`, for example `2^(L-7)*1000`. */
  countFormula?: string;
  /** `unit.time`: seconds per research unit at lab speed 1. */
  time: number;
  ingredients: Array<{ id: string; amount: number }>;
}

export interface DatasetResearchTrigger {
  /** `research_trigger.type`: `craft-item`, `mine-entity`, `build-entity`, `send-item-to-orbit`… */
  type: string;
  /** Item or entities of the trigger (`item`, `entity`, `entities`). */
  ids?: string[];
  count?: number;
}

export interface DatasetTechnology {
  id: string;
  prerequisites: string[];
  /** Recipes from `unlock-recipe` effects in dump order. */
  unlocksRecipes: string[];
  unit?: DatasetTechnologyUnit;
  trigger?: DatasetResearchTrigger;
  /** `max_level`: a number or `infinite`. */
  maxLevel?: number | 'infinite';
  upgrade?: true;
  hidden?: true;
  /** `enabled: false` - the technology is disabled at the start of the game. */
  enabled?: false;
  /** Effects other than recipe unlocks, in dump order. */
  effects?: DatasetTechnologyEffect[];
}

export interface DatasetProduct {
  id: string;
  /** Expected amount per craft, taking probabilities and ranges into account. */
  amount: number;
  fluid?: true;
  ignoredByProductivity?: number;
  temperature?: number;
  minimumTemperature?: number;
  maximumTemperature?: number;
}

export interface DatasetSurfaceCondition {
  property: string;
  min?: number;
  max?: number;
}

export interface DatasetRecipe {
  id: string;
  /** `categories` of the prototype; without the field the game uses `["crafting"]`. */
  categories: string[];
  /** `energy_required`: seconds at crafting speed 1. */
  time: number;
  ingredients: DatasetProduct[];
  results: DatasetProduct[];
  allowProductivity?: true;
  maximumProductivity?: number;
  hidden?: true;
  /** A service parameter recipe of blueprints. */
  parameter?: true;
  subgroup?: string;
  surfaceConditions?: DatasetSurfaceCondition[];
  /** `enabled: false` - a technology unlocks the recipe; without the field it is available from the start. */
  enabled?: false;
  /** `allow_quality: false` - quality modules do not affect the recipe; without the field the game uses true. */
  allowQuality?: false;
}

export interface DatasetFluidConnection {
  /** Offset of the connection tile from the top-left tile of the entity at direction N. */
  dx: number;
  dy: number;
  side: CardinalDir;
  flow: 'input' | 'output' | 'input-output';
  /** `max_underground_distance` of an underground connection. */
  underground?: number;
  /** `connection_category`, only when set: only connections with a shared category connect (plasma). */
  categories?: string[];
}

export interface DatasetFluidBox {
  production: 'input' | 'output' | 'input-output' | 'none';
  volume?: number;
  filter?: string;
  connections: DatasetFluidConnection[];
}

export interface DatasetEnergy {
  type: string;
  usageKW?: number;
  /** Only an explicitly set `drain`. */
  drainKW?: number;
  /** `active_energy_usage` of the rocket silo. */
  activeUsageKW?: number;
  fuelCategories?: string[];
  effectivity?: number;
  /** `emissions_per_minute` at full consumption: `pollution`, in Space Age also `spores`. */
  emissionsPerMinute?: Record<string, number>;
  /** Electric buffer (`buffer_capacity`), MJ. */
  bufferMJ?: number;
  inputFlowLimitKW?: number;
  outputFlowLimitKW?: number;
}

/** Fluid generator (`generator`): steam engine, turbine. */
export interface DatasetGenerator {
  fluidUsagePerTick: number;
  maximumTemperature: number;
  effectivity: number;
  /** `max_power_output`, if set explicitly. */
  maxPowerOutputKW?: number;
  burnsFluid?: true;
  /** `fluid_box.filter`: the fluid the generator consumes. */
  fluid?: string;
}

/** Boiler in `output-to-separate-pipe` mode: boiler, heat exchanger. */
export interface DatasetBoiler {
  consumptionKW: number;
  targetTemperature: number;
  inputFluid?: string;
  outputFluid?: string;
}

export interface DatasetInserter {
  /** Revolutions per tick. */
  rotationSpeed: number;
  /** Tiles per tick. */
  extensionSpeed: number;
  pickup: [number, number];
  insert: [number, number];
  bulk?: true;
  energyPerMovementKJ?: number;
  energyPerRotationKJ?: number;
  /** `max_belt_stack_size`: how many items an inserter puts on a belt as one stack (the stack inserter: 4). */
  maxBeltStackSize?: number;
  /** `grab_less_to_match_belt_stack`. */
  grabLessToMatchBeltStack?: true;
}

export interface DatasetBeacon {
  supplyAreaDistance: number;
  distributionEffectivity: number;
  /** `distribution_effectivity_bonus_per_quality_level` of the beacon (0.2 in Space Age). */
  distributionEffectivityBonusPerQualityLevel?: number;
  /** Transmission multiplier for 1, 2, 3… beacons. The game stores it as a table, not as a formula. */
  profile: number[];
}

export interface DatasetEntity {
  id: string;
  /** Factorio prototype type: `assembling-machine`, `furnace`, `transport-belt`… */
  type: string;
  /** Footprint in tiles: `tile_width`/`tile_height` or the collision box rounded up. */
  width: number;
  height: number;
  notRotatable?: true;
  craftingCategories?: string[];
  craftingSpeed?: number;
  researchingSpeed?: number;
  /** `science_pack_drain_rate_percent` of a lab (50 for `biolab`), only when ≠ 100. */
  sciencePackDrainPercent?: number;
  labInputs?: string[];
  fixedRecipe?: string;
  rocketPartsRequired?: number;
  moduleSlots?: number;
  allowedEffects?: string[];
  /** `effect_receiver.base_effect.productivity`. */
  baseProductivity?: number;
  energy?: DatasetEnergy;
  fluidBoxes?: DatasetFluidBox[];
  fluidBoxesOffWhenNoFluidRecipe?: true;
  /** Belt speed in tiles per tick; items per second = speed × 480. */
  beltSpeed?: number;
  relatedUndergroundBelt?: string;
  relatedTransportBelt?: string;
  /** `max_distance` of an underground belt: the distance between entrance and exit. */
  maxDistance?: number;
  inserter?: DatasetInserter;
  beacon?: DatasetBeacon;
  pole?: { supplyAreaDistance: number; maxWireDistance: number };
  /** `pumping_speed`: fluid units per tick. */
  pumpingSpeed?: number;
  nextUpgrade?: string;
  generator?: DatasetGenerator;
  boiler?: DatasetBoiler;
  /** Solar panel: `production` and the surface property that scales it (`solar_coefficient_property`). */
  solar?: { productionKW: number; property: string };
  /** Reactor: `consumption` (heat) and `neighbour_bonus`. */
  reactor?: { consumptionKW: number; neighbourBonus: number };
  /** Drill (`mining-drill`). */
  mining?: DatasetMining;
  /** Heat part: the `heat_buffer` of a reactor and heat pipe, or an `energy_source` of type `heat`. */
  heat?: DatasetHeat;
  /** Offshore pump (`offshore-pump`); its output is `pumpingSpeed`. */
  offshorePump?: DatasetOffshorePump;
  roboport?: DatasetRoboport;
  /** Chest (`container`, `logistic-container`). */
  container?: DatasetContainer;
  /** `surface_conditions`: on which surfaces the building can be placed. */
  surfaceConditions?: DatasetSurfaceCondition[];
  /** `heating_energy`: heating power on a surface that requires heating (Aquilo). */
  heatingKW?: number;
  fusionReactor?: DatasetFusionReactor;
  fusionGenerator?: DatasetFusionGenerator;
  lightningAttractor?: DatasetLightningAttractor;
  turret?: DatasetTurret;
  thruster?: DatasetThruster;
  asteroidCollector?: DatasetAsteroidCollector;
  platformCargo?: DatasetPlatformCargo;
}

export interface DatasetMining {
  /** `mining_speed`. */
  speed: number;
  /** `resource_categories`. */
  resourceCategories: string[];
  /** `resource_searching_radius` from the centre of the drill. */
  searchRadius: number;
  /** Side of the mining square in tiles: `round(2 × searchRadius)` (5 for the electric drill, 2 for the burner drill). */
  areaSize: number;
  /** `vector_to_place_result` from the centre at direction N. */
  dropVector: [number, number];
  /** Drop tile from the top-left tile of the drill at direction N; none if the vector is `{0,0}` (the drill gives fluid). */
  dropTile?: { dx: number; dy: number };
  /** `resource_drain_rate_percent`, only when ≠ 100: the share of mined resource the deposit loses (50 for the big drill). */
  resourceDrainPercent?: number;
  /** `drops_full_belt_stacks`: the drill puts full stacks on the belt (big mining drill). */
  dropsFullBeltStacks?: true;
}

/** Neighbour connections (`neighbour_connectable.connections`): entity tile at direction N, side and categories. */
export interface DatasetNeighbourConnection {
  dx: number;
  dy: number;
  side: CardinalDir;
  category: string;
  /** `neighbour_category`: categories of a neighbour's connections with which this connection forms a pair. */
  neighbourCategories: string[];
}

/** Fusion reactor (`fusion-reactor`). */
export interface DatasetFusionReactor {
  /** `power_input`: electricity at full operation, kW. */
  powerInputKW: number;
  /** `max_fluid_usage`: the most fluid from input to output per tick. */
  maxFluidPerTick: number;
  /** `neighbour_bonus` (1 by default). */
  neighbourBonus: number;
  /** `input_fluid_box.filter` and `output_fluid_box.filter`. */
  inputFluid: string;
  outputFluid: string;
  /** `target_temperature`; without the field, the default temperature of the output fluid. */
  targetTemperature?: number;
  minimumInputTemperature?: number;
  maximumInputTemperature?: number;
  /** The second energy source (`burner`): fuel. */
  burner: { fuelCategories: string[]; effectivity: number; fuelInventorySize?: number };
  /** `two_direction_only`: directions N and E only. */
  twoDirectionOnly?: true;
  neighbourConnections: DatasetNeighbourConnection[];
}

/** Fusion generator (`fusion-generator`); the maximum power is `energy.outputFlowLimitKW`. */
export interface DatasetFusionGenerator {
  /** `max_fluid_usage`: the most fluid per tick. */
  maxFluidPerTick: number;
  effectivity: number;
  burnsFluid?: true;
  inputFluid: string;
  outputFluid: string;
  minimumInputTemperature?: number;
  maximumInputTemperature?: number;
}

/** Lightning rod or collector (`lightning-attractor`); buffer, drain and output are in `energy`. */
export interface DatasetLightningAttractor {
  /** `efficiency`: the share of strike energy that goes into the buffer. */
  efficiency: number;
  /** `range_elongation`. */
  rangeElongation: number;
  /** `lightning_strike_offset`. */
  strikeOffset?: [number, number];
}

/** Lightning of a planet (`lightning_properties`) with the energy of their prototypes (`lightning`). */
export interface DatasetLightning {
  lightningsPerChunkPerTick: number;
  searchRadius: number;
  /** `lightning_multiplier_at_day` (0 by default) and `lightning_multiplier_at_night` (1 by default). */
  multiplierAtDay: number;
  multiplierAtNight: number;
  multiplierSurfaceProperty?: string;
  types: Array<{ id: string; energyMJ: number; attractedVolumeModifier: number }>;
}

/** Heat connection: entity tile from the top-left corner at direction N and the side it leads to. */
export interface DatasetHeatConnection {
  dx: number;
  dy: number;
  side: CardinalDir;
}

export interface DatasetHeat {
  maxTemperature: number;
  /** `specific_heat`: MJ per 1 °C. */
  specificHeatMJ: number;
  /** `max_transfer`: MW. */
  maxTransferMW: number;
  /** `min_working_temperature` of a heat consumer. */
  minWorkingTemperature?: number;
  connections: DatasetHeatConnection[];
}

export interface DatasetTileRule {
  /** Rectangle from the centre of the entity at direction N. */
  area: [[number, number], [number, number]];
  /** Tile layers that must be under the rectangle (`required_tiles.layers`). */
  requiredTiles: string[];
  /** Tile layers that must not be under the rectangle (`colliding_tiles.layers`). */
  collidingTiles: string[];
  removeOnCollision?: true;
}

export interface DatasetOffshorePump {
  /** `fluid_source_offset` from the centre at direction N: the water tile the fluid is taken from. */
  fluidSourceOffset: [number, number];
  /** `tile_buildability_rules`. */
  placement: DatasetTileRule[];
}

export interface DatasetRoboport {
  logisticsRadius: number;
  constructionRadius: number;
  /** `charging_energy`: power of one charging spot. */
  chargingKW: number;
  /** Number of charging spots (`charging_offsets`). */
  chargingStations: number;
  chargeApproachDistance?: number;
  robotSlots: number;
  materialSlots: number;
  rechargeMinimumMJ?: number;
}

export interface DatasetContainer {
  inventorySize: number;
  /** `logistic_mode`: `passive-provider`, `active-provider`, `storage`, `buffer`, `requester`. */
  logisticMode?: string;
  trashSlots?: number;
  /** `max_logistic_slots`, if set (a storage chest has 1 filter). */
  maxLogisticSlots?: number;
}

export interface DatasetModule {
  category: string;
  tier: number;
  effect: Partial<Record<'speed' | 'productivity' | 'consumption' | 'pollution' | 'quality', number>>;
}

export interface DatasetItem {
  id: string;
  stackSize: number;
  hidden?: true;
  /** The entity the item places. */
  placeResult?: string;
  fuelValueMJ?: number;
  /**
   * @deprecated Scalar `fuel_category` of pre-2.0 dumps. The 2.1.25 generator does not write it: the dump has a list
   * `fuel_categories`, which is in `fuelCategories`.
   */
  fuelCategory?: string;
  /** `fuel_categories`: the item's fuel categories (`chemical`, `nuclear`, `nutrients`, `food`, `fusion`). */
  fuelCategories?: string[];
  module?: DatasetModule;
  /** `spoil_ticks`: after how many ticks the item spoils. */
  spoilTicks?: number;
  /** `spoil_result`: what a spoiled item turns into. */
  spoilResult?: string;
  /** `spoil_to_trigger_result`: spoiling fires a trigger (eggs, spawner) instead of giving an item. */
  spoilTriggers?: true;
  ammo?: DatasetAmmo;
}

export interface DatasetFluid {
  id: string;
  hidden?: true;
  defaultTemperature?: number;
  /** `max_temperature`; without the field it equals `defaultTemperature`. */
  maxTemperature?: number;
  /** `heat_capacity`: kJ per unit of fluid per 1 °C; without the field the game uses 1 kJ. */
  heatCapacityKJ?: number;
}
