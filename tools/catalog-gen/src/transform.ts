import type {
  CatalogDataset, DatasetAmmo, DatasetAsteroid, DatasetAsteroidCollector, DatasetAsteroidSpawn, DatasetBoiler, DatasetContainer, DatasetEnergy, DatasetEntity, DatasetFluid, DatasetFluidBox,
  DatasetFluidConnection, DatasetFusionGenerator, DatasetFusionReactor, DatasetGenerator, DatasetHeat,
  DatasetHeatConnection, DatasetItem, DatasetLightning, DatasetLightningAttractor, DatasetMining, DatasetNeighbourConnection,
  DatasetOffshorePump, DatasetPlanet, DatasetPlatformCargo, DatasetProduct, DatasetQuality, DatasetRailwayEntity, DatasetRecipe,
  DatasetResearchTrigger, DatasetResource, DatasetRobot, DatasetRoboport, DatasetRollingStock, DatasetSpace, DatasetSurface,
  DatasetSurfaceCondition, DatasetTechnology, DatasetTechnologyEffect, DatasetThruster, DatasetThrusterPoint,
  DatasetTileRule, DatasetTurret
} from '../../../packages/data/src/dataset.js';

/**
 * Pure transformation of `data-raw-dump.json` (`factorio --dump-data`) into `CatalogDataset`.
 * The format is checked against the Factorio 2.1.25 dump (base and Space Age) and `doc-html/prototype-api.json`:
 * - an empty Lua table is serialised as `{}`, not `[]`;
 * - a recipe has a `categories` array, without it the game assumes `["crafting"]`;
 * - `energy_required` defaults to 0.5, `allow_productivity` to false;
 * - directions of fluid connections: 0 = N, 4 = E, 8 = S, 12 = W;
 * - energy is written as strings like `"90kW"`, `"5kJ"`, `"1.21GJ"`;
 * - `enabled` of a recipe and a technology defaults to true, `heat_capacity` of a fluid to `"1kJ"`;
 * - technology ingredients are pairs `["id", amount]`;
 * - a fluid connection is given by `position` or `positions` (one for each of the 4 directions, as in the offshore pump);
 * - `resource.category` defaults to `basic-solid`, `minable.count` to 1;
 * - heat connections (`heat_buffer.connections`, `energy_source.connections`) have the same shape as fluid ones;
 * - fuel categories of an item are the `fuel_categories` list (the scalar `fuel_category` is left over from old dumps);
 * - both recipes and buildings have `surface_conditions`; the `change-recipe-productivity` effect sets `recipe` and
 *   `change` instead of `modifier`; `allow_quality` of a recipe defaults to true.
 * New lists that the generator builds from dump entries (planet resources and fluids, quality multipliers) are sorted
 * so that the output does not depend on the key order of the dump.
 * The module reads no files and does not depend on Node, so `tsc` and Vitest check it.
 */

type Raw = Record<string, unknown>;

/** Railway prototype types (schema 3): rails are taken from `rails` of visible `rail-planner`, the rest by `place_result`. */
export const railwayTypes: readonly string[] = [
  'straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b', 'train-stop', 'rail-signal', 'rail-chain-signal',
  'locomotive', 'cargo-wagon', 'fluid-wagon', 'artillery-wagon',
  // Space Age: elevated rail and ramp. The base dump has only their `dummy-*`, which no item places.
  'elevated-straight-rail', 'elevated-half-diagonal-rail', 'elevated-curved-rail-a', 'elevated-curved-rail-b', 'rail-ramp'
];

/** Rails whose size in tiles the game defines itself. */
const railPieceTypes = new Set([
  'straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b',
  'elevated-straight-rail', 'elevated-half-diagonal-rail', 'elevated-curved-rail-a', 'elevated-curved-rail-b', 'rail-ramp'
]);

/** Robot types (schema 3). */
export const robotTypes: readonly string[] = ['logistic-robot', 'construction-robot'];

/** Prototype types that can stand in a production blueprint. */
export const buildingTypes: readonly string[] = [
  'assembling-machine', 'furnace', 'rocket-silo', 'lab', 'beacon', 'mining-drill', 'offshore-pump',
  'transport-belt', 'underground-belt', 'splitter', 'lane-splitter', 'loader', 'loader-1x1', 'inserter',
  'electric-pole', 'pipe', 'pipe-to-ground', 'storage-tank', 'pump',
  'boiler', 'generator', 'reactor', 'heat-pipe', 'solar-panel', 'accumulator',
  'container', 'logistic-container', 'roboport', 'lamp',
  'constant-combinator', 'arithmetic-combinator', 'decider-combinator', 'selector-combinator',
  'agricultural-tower', 'asteroid-collector', 'thruster', 'fusion-reactor', 'fusion-generator',
  'lightning-attractor', 'cargo-landing-pad',
  // Space Age: rail support, platform hub and cargo bay.
  'rail-support', 'space-platform-hub', 'cargo-bay'
];

/**
 * Combat buildings of ships. Added after the rest and only to a dump with space routes: the vanilla set has no turrets,
 * because none of its blocks places them.
 */
export const shipBuildingTypes: readonly string[] = ['ammo-turret', 'electric-turret', 'fluid-turret', 'wall'];

/** Types placed only by a hidden item: the platform hub comes from its launch kit. */
const hiddenPlacedTypes = new Set(['space-platform-hub']);

const sides = new Map([[0, 'N'], [4, 'E'], [8, 'S'], [12, 'W']] as const);
const prefixes: Record<string, number> = { '': 0, k: 3, K: 3, M: 6, G: 9, T: 12, P: 15, E: 18, Z: 21, Y: 24 };

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Raw {
  return isRecord(value) ? value : {};
}

/** An empty Lua table arrives as `{}`. */
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function strings(value: unknown): string[] {
  return list(value).filter((entry): entry is string => typeof entry === 'string');
}

/** Removes the double precision noise of the dump: `0.014000000000000002` -> `0.014`. */
export function clean(value: number): number {
  return Number(value.toPrecision(12));
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? clean(value) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** `"90kW"` with exponent 3 -> 90; `"1.21GJ"` with exponent 6 -> 1210. */
export function parseEnergy(value: unknown, targetExponent: number): number | undefined {
  const match = typeof value === 'string' ? /^\s*(-?\d+(?:\.\d+)?)\s*([kKMGTPEZY]?)[JW]\s*$/.exec(value) : null;
  if (!match) return;
  const exponent = prefixes[match[2]!]! - targetExponent;
  const amount = Number(match[1]);
  return clean(exponent >= 0 ? amount * 10 ** exponent : amount / 10 ** -exponent);
}

function pair(value: unknown): [number, number] | undefined {
  const [x, y] = list(value);
  // Positions also come in the `{x, y}` form.
  const point = isRecord(value) ? [value.x, value.y] : [x, y];
  const [px, py] = [num(point[0]), num(point[1])];
  return px === undefined || py === undefined ? undefined : [px, py];
}

function tileSize(prototype: Raw): { width: number; height: number } {
  const [from, to] = list(prototype.collision_box).map(pair);
  const extent = (a: number | undefined, b: number | undefined) =>
    a === undefined || b === undefined ? 1 : Math.max(1, Math.ceil(Number((b - a).toFixed(6))));
  return {
    width: num(prototype.tile_width) ?? extent(from?.[0], to?.[0]),
    height: num(prototype.tile_height) ?? extent(from?.[1], to?.[1])
  };
}

function expectedAmount(product: Raw): number {
  const base = num(product.amount) ?? ((num(product.amount_min) ?? 0) + (num(product.amount_max) ?? 0)) / 2;
  const shared = record(product.shared_probability);
  const probability = isRecord(product.shared_probability)
    ? (num(shared.max) ?? 1) - (num(shared.min) ?? 0)
    : num(product.independent_probability) ?? num(product.probability) ?? 1;
  return clean(base * probability + (num(product.extra_count_fraction) ?? 0));
}

function product(value: unknown): DatasetProduct | undefined {
  const raw = record(value);
  const id = str(raw.name);
  if (!id) return;
  const ignored = num(raw.ignored_by_productivity);
  const temperature = num(raw.temperature);
  const minimum = num(raw.minimum_temperature);
  const maximum = num(raw.maximum_temperature);
  return {
    id, amount: expectedAmount(raw),
    ...(raw.type === 'fluid' && { fluid: true as const }),
    ...(ignored !== undefined && { ignoredByProductivity: ignored }),
    ...(temperature !== undefined && { temperature }),
    ...(minimum !== undefined && { minimumTemperature: minimum }),
    ...(maximum !== undefined && { maximumTemperature: maximum })
  };
}

/** `surface_conditions` of a recipe or building in dump order. */
function surfaceConditions(value: unknown): DatasetSurfaceCondition[] {
  return list(value).flatMap((entry): DatasetSurfaceCondition[] => {
    const { property, min, max } = record(entry);
    const [low, high] = [num(min), num(max)];
    return typeof property === 'string'
      ? [{ property, ...(low !== undefined && { min: low }), ...(high !== undefined && { max: high }) }] : [];
  });
}

/** Unique strings by UTF-16 code units: the order does not depend on the key order of the dump. */
function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

function recipe(raw: Raw): DatasetRecipe | undefined {
  const id = str(raw.name);
  if (!id) return;
  const categories = strings(raw.categories);
  const conditions = surfaceConditions(raw.surface_conditions);
  const maximumProductivity = num(raw.maximum_productivity);
  const subgroup = str(raw.subgroup);
  return {
    id,
    categories: categories.length ? categories : ['crafting'],
    time: num(raw.energy_required) ?? 0.5,
    ingredients: list(raw.ingredients).flatMap((entry) => product(entry) ?? []),
    results: list(raw.results).flatMap((entry) => product(entry) ?? []),
    ...(raw.allow_productivity === true && { allowProductivity: true as const }),
    ...(maximumProductivity !== undefined && { maximumProductivity }),
    ...(raw.hidden === true && { hidden: true as const }),
    ...(raw.parameter === true && { parameter: true as const }),
    ...(subgroup && { subgroup }),
    ...(conditions.length > 0 && { surfaceConditions: conditions }),
    ...(raw.enabled === false && { enabled: false as const }),
    ...(raw.allow_quality === false && { allowQuality: false as const })
  };
}

function fluidBox(value: unknown, size: { width: number; height: number }): DatasetFluidBox | undefined {
  if (!isRecord(value)) return;
  const connections = list(value.pipe_connections).flatMap((entry): DatasetFluidConnection[] => {
    const raw = record(entry);
    const side = sides.get(raw.direction as 0);
    // `positions` gives a point for each of the 4 directions; at direction N the first one applies.
    const position = pair(raw.position) ?? pair(list(raw.positions)[0]);
    if (!side || !position) return [];
    const flow = raw.flow_direction === 'input' || raw.flow_direction === 'output' ? raw.flow_direction : 'input-output';
    const underground = raw.connection_type === 'underground' ? num(raw.max_underground_distance) : undefined;
    const categories = typeof raw.connection_category === 'string' ? [raw.connection_category] : strings(raw.connection_category);
    return [{
      // The dump position is measured from the entity center.
      dx: clean(position[0] + (size.width - 1) / 2), dy: clean(position[1] + (size.height - 1) / 2), side, flow,
      ...(underground !== undefined && { underground }),
      ...(categories.length > 0 && { categories })
    }];
  });
  const production = value.production_type;
  const volume = num(value.volume);
  const filter = str(value.filter);
  return {
    production: production === 'input' || production === 'output' || production === 'input-output' ? production : 'none',
    ...(volume !== undefined && { volume }),
    ...(filter && { filter }),
    connections
  };
}

function energy(prototype: Raw): DatasetEnergy | undefined {
  const source = record(prototype.energy_source);
  const type = str(source.type);
  if (!type) return;
  // Lamps name their use for a tick, though with the same unit.
  const usageKW = parseEnergy(prototype.energy_usage ?? prototype.energy_usage_per_tick, 3);
  const drainKW = parseEnergy(source.drain, 3);
  const activeUsageKW = parseEnergy(prototype.active_energy_usage, 3);
  const fuelCategories = strings(source.fuel_categories);
  const effectivity = num(source.effectivity);
  const emissions = Object.entries(record(source.emissions_per_minute))
    .flatMap(([key, value]) => num(value) === undefined ? [] : [[key, num(value)!] as const]);
  const bufferMJ = parseEnergy(source.buffer_capacity, 6);
  const inputFlowLimitKW = parseEnergy(source.input_flow_limit, 3);
  const outputFlowLimitKW = parseEnergy(source.output_flow_limit, 3);
  return {
    type,
    ...(usageKW !== undefined && { usageKW }),
    ...(drainKW !== undefined && { drainKW }),
    ...(activeUsageKW !== undefined && { activeUsageKW }),
    ...(fuelCategories.length > 0 && { fuelCategories }),
    ...(effectivity !== undefined && { effectivity }),
    ...(emissions.length > 0 && { emissionsPerMinute: Object.fromEntries(emissions) }),
    ...(bufferMJ !== undefined && { bufferMJ }),
    ...(inputFlowLimitKW !== undefined && { inputFlowLimitKW }),
    ...(outputFlowLimitKW !== undefined && { outputFlowLimitKW })
  };
}

/** `generator`: a generator running on fluid heat or on its fuel. */
function generator(raw: Raw): DatasetGenerator | undefined {
  const fluidUsagePerTick = num(raw.fluid_usage_per_tick);
  const maximumTemperature = num(raw.maximum_temperature);
  if (raw.type !== 'generator' || fluidUsagePerTick === undefined || maximumTemperature === undefined) return;
  const maxPowerOutputKW = parseEnergy(raw.max_power_output, 3);
  const fluid = str(record(raw.fluid_box).filter);
  return {
    fluidUsagePerTick, maximumTemperature, effectivity: num(raw.effectivity) ?? 1,
    ...(maxPowerOutputKW !== undefined && { maxPowerOutputKW }),
    ...(raw.burns_fluid === true && { burnsFluid: true as const }),
    ...(fluid && { fluid })
  };
}

/** `boiler` in `output-to-separate-pipe` mode: heats the input fluid to `target_temperature`. */
function boiler(raw: Raw): DatasetBoiler | undefined {
  const consumptionKW = parseEnergy(raw.energy_consumption, 3);
  const targetTemperature = num(raw.target_temperature);
  if (raw.type !== 'boiler' || consumptionKW === undefined || targetTemperature === undefined) return;
  const inputFluid = str(record(raw.fluid_box).filter);
  const outputFluid = str(record(raw.output_fluid_box).filter);
  return {
    consumptionKW, targetTemperature,
    ...(inputFluid && { inputFluid }),
    ...(outputFluid && { outputFluid })
  };
}

/** A connection position in the dump is measured from the entity center; here from the top-left tile. */
function tileOffset(position: [number, number], size: { width: number; height: number }): { dx: number; dy: number } {
  return { dx: clean(position[0] + (size.width - 1) / 2), dy: clean(position[1] + (size.height - 1) / 2) };
}

function heatConnections(value: unknown, size: { width: number; height: number }): DatasetHeatConnection[] {
  return list(value).flatMap((entry): DatasetHeatConnection[] => {
    const raw = record(entry);
    const side = sides.get(raw.direction as 0);
    const position = pair(raw.position);
    return side && position ? [{ ...tileOffset(position, size), side }] : [];
  });
}

/** `heat_buffer` (reactor, heat pipe) or `energy_source` of type `heat` (heat exchanger). */
function heat(raw: Raw, size: { width: number; height: number }): DatasetHeat | undefined {
  const source = record(raw.energy_source);
  const buffer = isRecord(raw.heat_buffer) ? raw.heat_buffer : source.type === 'heat' ? source : undefined;
  if (!buffer) return;
  const maxTemperature = num(buffer.max_temperature);
  const specificHeatMJ = parseEnergy(buffer.specific_heat, 6);
  const maxTransferMW = parseEnergy(buffer.max_transfer, 6);
  if (maxTemperature === undefined || specificHeatMJ === undefined || maxTransferMW === undefined) return;
  const minWorkingTemperature = num(buffer.min_working_temperature);
  return {
    maxTemperature, specificHeatMJ, maxTransferMW,
    ...(minWorkingTemperature !== undefined && { minWorkingTemperature }),
    connections: heatConnections(buffer.connections, size)
  };
}

function mining(raw: Raw, size: { width: number; height: number }): DatasetMining | undefined {
  const speed = num(raw.mining_speed);
  const searchRadius = num(raw.resource_searching_radius);
  const dropVector = pair(raw.vector_to_place_result);
  if (raw.type !== 'mining-drill' || speed === undefined || searchRadius === undefined || !dropVector) return;
  const drops = dropVector[0] !== 0 || dropVector[1] !== 0;
  const drain = num(raw.resource_drain_rate_percent);
  return {
    speed, resourceCategories: strings(raw.resource_categories), searchRadius,
    areaSize: Math.round(2 * searchRadius), dropVector,
    ...(drops && {
      dropTile: { dx: Math.floor(size.width / 2 + dropVector[0]), dy: Math.floor(size.height / 2 + dropVector[1]) }
    }),
    ...(drain !== undefined && drain !== 100 && { resourceDrainPercent: drain }),
    ...(raw.drops_full_belt_stacks === true && { dropsFullBeltStacks: true as const })
  };
}

/** `neighbour_connectable.connections`: a point on the entity edge -> the tile inside next to that edge. */
function neighbourConnections(value: unknown, size: { width: number; height: number }): DatasetNeighbourConnection[] {
  return list(record(value).connections).flatMap((entry): DatasetNeighbourConnection[] => {
    const raw = record(entry);
    const location = record(raw.location);
    const side = sides.get(location.direction as 0);
    const position = pair(location.position);
    const category = str(raw.category);
    if (!side || !position || !category) return [];
    const along = (offset: number, extent: number) => Math.floor(offset + extent / 2);
    const tile = side === 'N' ? { dx: along(position[0], size.width), dy: 0 }
      : side === 'S' ? { dx: along(position[0], size.width), dy: size.height - 1 }
      : side === 'E' ? { dx: size.width - 1, dy: along(position[1], size.height) }
      : { dx: 0, dy: along(position[1], size.height) };
    return [{ ...tile, side, category, neighbourCategories: strings(raw.neighbour_category) }];
  });
}

/** `fusion-reactor`: electricity, fuel and fluid input -> output. */
function fusionReactor(raw: Raw, size: { width: number; height: number }): DatasetFusionReactor | undefined {
  const powerInputKW = parseEnergy(raw.power_input, 3);
  const maxFluidPerTick = num(raw.max_fluid_usage);
  const [inputFluid, outputFluid] = [str(record(raw.input_fluid_box).filter), str(record(raw.output_fluid_box).filter)];
  if (raw.type !== 'fusion-reactor' || powerInputKW === undefined || maxFluidPerTick === undefined || !inputFluid || !outputFluid) return;
  const burner = record(raw.burner);
  const [target, minimum, maximum] = [num(raw.target_temperature), num(raw.minimum_input_temperature), num(raw.maximum_input_temperature)];
  const fuelInventorySize = num(burner.fuel_inventory_size);
  return {
    powerInputKW, maxFluidPerTick, neighbourBonus: num(raw.neighbour_bonus) ?? 1, inputFluid, outputFluid,
    ...(target !== undefined && { targetTemperature: target }),
    ...(minimum !== undefined && { minimumInputTemperature: minimum }),
    ...(maximum !== undefined && { maximumInputTemperature: maximum }),
    burner: {
      fuelCategories: strings(burner.fuel_categories), effectivity: num(burner.effectivity) ?? 1,
      ...(fuelInventorySize !== undefined && { fuelInventorySize })
    },
    ...(raw.two_direction_only === true && { twoDirectionOnly: true as const }),
    neighbourConnections: neighbourConnections(raw.neighbour_connectable, size)
  };
}

/** `fusion-generator`: fluid input -> electricity and fluid output. */
function fusionGenerator(raw: Raw): DatasetFusionGenerator | undefined {
  const maxFluidPerTick = num(raw.max_fluid_usage);
  const [inputFluid, outputFluid] = [str(record(raw.input_fluid_box).filter), str(record(raw.output_fluid_box).filter)];
  if (raw.type !== 'fusion-generator' || maxFluidPerTick === undefined || !inputFluid || !outputFluid) return;
  const [minimum, maximum] = [num(raw.minimum_input_temperature), num(raw.maximum_input_temperature)];
  return {
    maxFluidPerTick, effectivity: num(raw.effectivity) ?? 1,
    ...(raw.burns_fluid === true && { burnsFluid: true as const }),
    inputFluid, outputFluid,
    ...(minimum !== undefined && { minimumInputTemperature: minimum }),
    ...(maximum !== undefined && { maximumInputTemperature: maximum })
  };
}

function lightningAttractor(raw: Raw): DatasetLightningAttractor | undefined {
  if (raw.type !== 'lightning-attractor') return;
  const strikeOffset = pair(raw.lightning_strike_offset);
  return {
    efficiency: num(raw.efficiency) ?? 0, rangeElongation: num(raw.range_elongation) ?? 0,
    ...(strikeOffset && { strikeOffset })
  };
}

/** `lightning_properties` of a planet with the energy of the `lightning` prototypes it names. */
function lightning(value: unknown, prototypes: (type: string) => Raw[]): DatasetLightning | undefined {
  if (!isRecord(value)) return;
  const perTick = num(value.lightnings_per_chunk_per_tick);
  const searchRadius = num(value.search_radius);
  if (perTick === undefined || searchRadius === undefined) return;
  const byId = new Map(prototypes('lightning').flatMap((raw) => typeof raw.name === 'string' ? [[raw.name, raw] as const] : []));
  const property = str(value.multiplier_surface_property);
  return {
    lightningsPerChunkPerTick: perTick, searchRadius,
    // Default values are from `prototype-api` 2.1.25 (`LightningProperties`).
    multiplierAtDay: num(value.lightning_multiplier_at_day) ?? 0, multiplierAtNight: num(value.lightning_multiplier_at_night) ?? 1,
    ...(property && { multiplierSurfaceProperty: property }),
    types: strings(value.lightning_types).flatMap((id) => {
      const raw = byId.get(id);
      const energyMJ = raw && parseEnergy(raw.energy, 6);
      return raw && energyMJ !== undefined ? [{ id, energyMJ, attractedVolumeModifier: num(raw.attracted_volume_modifier) ?? 1 }] : [];
    })
  };
}

function box(value: unknown): [[number, number], [number, number]] | undefined {
  const [from, to] = list(value).map(pair);
  return from && to ? [from, to] : undefined;
}

/** Tile collision layers: `{layers: {water_tile: true}}` -> `['water_tile']`. */
function layers(value: unknown): string[] {
  return Object.entries(record(record(value).layers)).flatMap(([key, on]) => on === true ? [key] : []);
}

function offshorePump(raw: Raw): DatasetOffshorePump | undefined {
  const fluidSourceOffset = pair(raw.fluid_source_offset);
  if (raw.type !== 'offshore-pump' || !fluidSourceOffset) return;
  return {
    fluidSourceOffset,
    placement: list(raw.tile_buildability_rules).flatMap((entry): DatasetTileRule[] => {
      const rule = record(entry);
      const area = box(rule.area);
      return area ? [{
        area, requiredTiles: layers(rule.required_tiles), collidingTiles: layers(rule.colliding_tiles),
        ...(rule.remove_on_collision === true && { removeOnCollision: true as const })
      }] : [];
    })
  };
}

function roboport(raw: Raw): DatasetRoboport | undefined {
  const logisticsRadius = num(raw.logistics_radius);
  const constructionRadius = num(raw.construction_radius);
  const chargingKW = parseEnergy(raw.charging_energy, 3);
  if (raw.type !== 'roboport' || logisticsRadius === undefined || constructionRadius === undefined || chargingKW === undefined) return;
  const chargeApproachDistance = num(raw.charge_approach_distance);
  const rechargeMinimumMJ = parseEnergy(raw.recharge_minimum, 6);
  return {
    logisticsRadius, constructionRadius, chargingKW, chargingStations: list(raw.charging_offsets).length,
    ...(chargeApproachDistance !== undefined && { chargeApproachDistance }),
    robotSlots: num(raw.robot_slots_count) ?? 0, materialSlots: num(raw.material_slots_count) ?? 0,
    ...(rechargeMinimumMJ !== undefined && { rechargeMinimumMJ })
  };
}

function container(raw: Raw): DatasetContainer | undefined {
  const inventorySize = num(raw.inventory_size);
  if ((raw.type !== 'container' && raw.type !== 'logistic-container') || inventorySize === undefined) return;
  const logisticMode = str(raw.logistic_mode);
  const trashSlots = num(raw.trash_inventory_size);
  const maxLogisticSlots = num(raw.max_logistic_slots);
  return {
    inventorySize,
    ...(logisticMode && { logisticMode }),
    ...(trashSlots !== undefined && { trashSlots }),
    ...(maxLogisticSlots !== undefined && { maxLogisticSlots })
  };
}

/** Turret: `cooldown` is the ticks between shots. Laser and flamethrower turrets take no item ammo. */
function turret(raw: Raw): DatasetTurret | undefined {
  const attack = record(raw.attack_parameters);
  const [range, cooldownTicks, minRange] = [num(attack.range), num(attack.cooldown), num(attack.min_range)];
  if (!shipBuildingTypes.includes(String(raw.type)) || range === undefined || !cooldownTicks) return;
  const ammoCategory = raw.type === 'ammo-turret' ? str(attack.ammo_category) : undefined;
  return { range, ...(minRange && { minRange }), cooldownTicks, ...(ammoCategory && { ammoCategory }) };
}

/** Placement rule of a thruster and a collector that requires empty space. */
function voidArea(raw: Raw): [[number, number], [number, number]] | undefined {
  const rule = list(raw.tile_buildability_rules).map(record).find(({ required_tiles: tiles }) => layers(tiles).includes('empty_space'));
  return rule && box(rule.area);
}

function thruster(raw: Raw, size: { width: number; height: number }): DatasetThruster | undefined {
  if (raw.type !== 'thruster') return;
  const point = (value: unknown): DatasetThrusterPoint | undefined => {
    const { fluid_volume, fluid_usage, effectivity } = record(value);
    const [fill, fluidPerTick, effect] = [num(fluid_volume), num(fluid_usage), num(effectivity)];
    return fill === undefined || fluidPerTick === undefined || effect === undefined ? undefined : { fill, fluidPerTick, effectivity: effect };
  };
  const [min, max, exhaust] = [point(raw.min_performance), point(raw.max_performance), voidArea(raw)];
  const [fuelFluid, oxidizerFluid] = [str(record(raw.fuel_fluid_box).filter), str(record(raw.oxidizer_fluid_box).filter)];
  if (!min || !max || !exhaust || !fuelFluid || !oxidizerFluid) throw new Error(`Thruster ${String(raw.name)} has an unknown shape`);
  return { fuelFluid, oxidizerFluid, min, max, exhaustTiles: Math.ceil(exhaust[1][1] - size.height / 2) };
}

function asteroidCollector(raw: Raw, size: { width: number; height: number }): DatasetAsteroidCollector | undefined {
  if (raw.type !== 'asteroid-collector') return;
  const [inventorySize, radius, front] = [num(raw.inventory_size), num(raw.collection_radius), voidArea(raw)];
  const [passiveKJ, armKJ] = [parseEnergy(raw.passive_energy_usage, 3), parseEnergy(raw.arm_energy_usage, 3)];
  if (inventorySize === undefined || radius === undefined || !front || passiveKJ === undefined || armKJ === undefined) {
    throw new Error(`Asteroid collector ${String(raw.name)} has an unknown shape`);
  }
  const row = (y: number) => Math.floor(y + size.height / 2);
  return {
    inventorySize, areaSize: clean(2 * radius), areaOffset: num(raw.collection_box_offset) ?? 0,
    frontClearance: row(front[1][1]) - row(front[0][1]) + 1,
    passiveKJPerTick: passiveKJ, armKJPerTick: armKJ, arms: num(raw.arm_count_base) ?? 3
  };
}

function platformCargo(raw: Raw): DatasetPlatformCargo | undefined {
  const [slots, weightKg] = [num(raw.type === 'space-platform-hub' ? raw.inventory_size : raw.inventory_size_bonus), num(raw.weight)];
  if ((raw.type !== 'space-platform-hub' && raw.type !== 'cargo-bay') || slots === undefined) return;
  return { kind: raw.type === 'cargo-bay' ? 'bay' : 'hub', slots, ...(weightKg !== undefined && { weightKg }) };
}

function entity(raw: Raw): DatasetEntity | undefined {
  const id = str(raw.name);
  const type = str(raw.type);
  if (!id || !type) return;
  const size = tileSize(raw);
  const boxes = [
    ...list(raw.fluid_boxes), raw.fluid_box, raw.input_fluid_box, raw.output_fluid_box, raw.fuel_fluid_box, raw.oxidizer_fluid_box
  ]
    .flatMap((value) => fluidBox(value, size) ?? []);
  const craftingCategories = strings(raw.crafting_categories);
  const allowedEffects = strings(raw.allowed_effects);
  const labInputs = strings(raw.inputs);
  const source = energy(raw);
  const baseProductivity = num(record(record(raw.effect_receiver).base_effect).productivity);
  const rotationSpeed = num(raw.rotation_speed);
  const extensionSpeed = num(raw.extension_speed);
  const [pickup, insert] = [pair(raw.pickup_position), pair(raw.insert_position)];
  const [movement, rotation] = [parseEnergy(raw.energy_per_movement, 3), parseEnergy(raw.energy_per_rotation, 3)];
  const supply = num(raw.supply_area_distance);
  const effectivity = num(raw.distribution_effectivity);
  const effectivityQualityBonus = num(raw.distribution_effectivity_bonus_per_quality_level);
  const wire = num(raw.maximum_wire_distance);
  const solarKW = type === 'solar-panel' ? parseEnergy(raw.production, 3) : undefined;
  const reactorKW = type === 'reactor' ? parseEnergy(raw.consumption, 3) : undefined;
  const conditions = surfaceConditions(raw.surface_conditions);
  const beltStack = num(raw.max_belt_stack_size);
  const sciencePackDrainPercent = type === 'lab' ? num(raw.science_pack_drain_rate_percent) : undefined;
  const optional = <K extends keyof DatasetEntity>(key: K, value: DatasetEntity[K] | undefined) =>
    value === undefined ? {} : { [key]: value } as Pick<DatasetEntity, K>;
  return {
    id, type, ...size,
    ...(strings(raw.flags).includes('not-rotatable') && { notRotatable: true as const }),
    ...(craftingCategories.length > 0 && { craftingCategories }),
    ...optional('craftingSpeed', num(raw.crafting_speed)),
    ...optional('researchingSpeed', num(raw.researching_speed)),
    ...(sciencePackDrainPercent !== undefined && sciencePackDrainPercent !== 100 && { sciencePackDrainPercent }),
    ...(type === 'lab' && labInputs.length > 0 && { labInputs }),
    ...optional('fixedRecipe', str(raw.fixed_recipe)),
    ...optional('rocketPartsRequired', num(raw.rocket_parts_required)),
    ...optional('moduleSlots', num(raw.module_slots)),
    ...(allowedEffects.length > 0 && { allowedEffects }),
    ...optional('baseProductivity', baseProductivity),
    ...optional('energy', source),
    ...(boxes.length > 0 && { fluidBoxes: boxes }),
    ...(raw.fluid_boxes_off_when_no_fluid_recipe === true && { fluidBoxesOffWhenNoFluidRecipe: true as const }),
    ...(type !== 'inserter' ? optional('beltSpeed', num(raw.speed)) : {}),
    ...optional('relatedUndergroundBelt', str(raw.related_underground_belt)),
    ...optional('relatedTransportBelt', str(raw.related_transport_belt)),
    ...optional('maxDistance', num(raw.max_distance)),
    ...(type === 'inserter' && rotationSpeed !== undefined && extensionSpeed !== undefined && pickup && insert && {
      inserter: {
        rotationSpeed, extensionSpeed, pickup, insert,
        ...(raw.bulk === true && { bulk: true as const }),
        ...(movement !== undefined && { energyPerMovementKJ: movement }),
        ...(rotation !== undefined && { energyPerRotationKJ: rotation }),
        ...(beltStack !== undefined && { maxBeltStackSize: beltStack }),
        ...(raw.grab_less_to_match_belt_stack === true && { grabLessToMatchBeltStack: true as const })
      }
    }),
    ...(type === 'beacon' && supply !== undefined && effectivity !== undefined && {
      beacon: {
        supplyAreaDistance: supply, distributionEffectivity: effectivity,
        ...(effectivityQualityBonus !== undefined && effectivityQualityBonus > 0 && {
          distributionEffectivityBonusPerQualityLevel: effectivityQualityBonus
        }),
        profile: list(raw.profile).flatMap((value) => num(value) ?? [])
      }
    }),
    ...(type === 'electric-pole' && supply !== undefined && wire !== undefined && {
      pole: { supplyAreaDistance: supply, maxWireDistance: wire }
    }),
    ...optional('pumpingSpeed', num(raw.pumping_speed)),
    ...optional('nextUpgrade', str(raw.next_upgrade)),
    ...optional('generator', generator(raw)),
    ...optional('boiler', boiler(raw)),
    ...(solarKW !== undefined && {
      solar: { productionKW: solarKW, property: str(raw.solar_coefficient_property) ?? 'solar-power' }
    }),
    ...(reactorKW !== undefined && { reactor: { consumptionKW: reactorKW, neighbourBonus: num(raw.neighbour_bonus) ?? 1 } }),
    ...optional('mining', mining(raw, size)),
    ...optional('heat', heat(raw, size)),
    ...optional('offshorePump', offshorePump(raw)),
    ...optional('roboport', roboport(raw)),
    ...optional('container', container(raw)),
    ...(conditions.length > 0 && { surfaceConditions: conditions }),
    ...optional('heatingKW', parseEnergy(raw.heating_energy, 3)),
    ...optional('fusionReactor', fusionReactor(raw, size)),
    ...optional('fusionGenerator', fusionGenerator(raw)),
    ...optional('lightningAttractor', lightningAttractor(raw)),
    ...optional('turret', turret(raw)),
    ...optional('thruster', thruster(raw, size)),
    ...optional('asteroidCollector', asteroidCollector(raw, size)),
    ...optional('platformCargo', platformCargo(raw))
  };
}

function resource(raw: Raw): DatasetResource | undefined {
  const id = str(raw.name);
  const minable = record(raw.minable);
  const miningTime = num(minable.mining_time);
  if (!id || miningTime === undefined) return;
  const single = str(minable.result);
  const results = single ? [{ id: single, amount: num(minable.count) ?? 1 }] : list(minable.results).flatMap((entry) => product(entry) ?? []);
  const requiredFluid = str(minable.required_fluid);
  const fluidAmount = num(minable.fluid_amount);
  const minimum = num(raw.minimum);
  const normal = num(raw.normal);
  const depletion = num(raw.infinite_depletion_amount);
  const infinite = raw.infinite === true;
  return {
    id, category: str(raw.category) ?? 'basic-solid', ...tileSize(raw), miningTime, results,
    ...(requiredFluid && { requiredFluid }),
    ...(fluidAmount !== undefined && { fluidAmount }),
    ...(infinite && { infinite: true as const }),
    ...(infinite && minimum !== undefined && { minimum }),
    ...(infinite && normal !== undefined && { normal }),
    ...(infinite && depletion !== undefined && { infiniteDepletionAmount: depletion })
  };
}

function robot(raw: Raw): DatasetRobot | undefined {
  const id = str(raw.name);
  const type = str(raw.type);
  const speed = num(raw.speed);
  const maxPayload = num(raw.max_payload_size);
  const maxEnergyMJ = parseEnergy(raw.max_energy, 6);
  const energyPerTickKJ = parseEnergy(raw.energy_per_tick, 3);
  const energyPerMoveKJ = parseEnergy(raw.energy_per_move, 3);
  if (!id || !type || speed === undefined || maxPayload === undefined || maxEnergyMJ === undefined
    || energyPerTickKJ === undefined || energyPerMoveKJ === undefined) return;
  const outOfEnergy = num(raw.speed_multiplier_when_out_of_energy);
  const [minToCharge, maxToCharge] = [num(raw.min_to_charge), num(raw.max_to_charge)];
  return {
    id, type, speed, maxPayload, maxEnergyMJ, energyPerTickKJ, energyPerMoveKJ,
    ...(outOfEnergy !== undefined && { speedMultiplierWhenOutOfEnergy: outOfEnergy }),
    ...(minToCharge !== undefined && { minToCharge }),
    ...(maxToCharge !== undefined && { maxToCharge })
  };
}

function rollingStock(raw: Raw): DatasetRollingStock | undefined {
  const weight = num(raw.weight);
  const connectionDistance = num(raw.connection_distance);
  const jointDistance = num(raw.joint_distance);
  if (weight === undefined || connectionDistance === undefined || jointDistance === undefined) return;
  const maxSpeed = num(raw.max_speed);
  const maxPowerKW = parseEnergy(raw.max_power, 3);
  const reversing = num(raw.reversing_power_modifier);
  const inventorySize = raw.type === 'cargo-wagon' ? num(raw.inventory_size) : undefined;
  const fluidCapacity = raw.type === 'fluid-wagon' ? num(raw.capacity) : undefined;
  return {
    weight,
    ...(maxSpeed !== undefined && { maxSpeed }),
    ...(maxPowerKW !== undefined && { maxPowerKW }),
    ...(reversing !== undefined && { reversingPowerModifier: reversing }),
    brakingForce: num(raw.braking_force) ?? 0, frictionForce: num(raw.friction_force) ?? 0,
    airResistance: num(raw.air_resistance) ?? 0, connectionDistance, jointDistance,
    ...(inventorySize !== undefined && { inventorySize }),
    ...(fluidCapacity !== undefined && { fluidCapacity })
  };
}

function railwayEntity(raw: Raw, placeableBy: { id: string; count: number } | undefined): DatasetRailwayEntity | undefined {
  const id = str(raw.name);
  const type = str(raw.type);
  const collisionBox = box(raw.collision_box);
  if (!id || !type || !collisionBox) return;
  const source = energy(raw);
  const stock = rollingStock(raw);
  // The game defines the rail size itself: it cannot be derived from the collision box (`tests/fixtures/rails.json`).
  const isRail = railPieceTypes.has(type);
  const conditions = surfaceConditions(raw.surface_conditions);
  return {
    id, type, ...(!isRail && tileSize(raw)), collisionBox,
    ...(placeableBy && { placeableBy }),
    ...(source && { energy: source }),
    ...(stock && { rollingStock: stock }),
    ...(conditions.length > 0 && { surfaceConditions: conditions })
  };
}

/**
 * Damage of one shot by type: `damage` effects of the instant action and of the projectile (`projectile`), of pellets
 * together with `repeat_count`. Area damage is counted as if everything hit the target. Streams, chains and beams are
 * not read: such ammo does not get into the set.
 */
function ammo(raw: Raw, prototypes: (type: string) => Raw[]): DatasetAmmo | undefined {
  const category = str(raw.ammo_category);
  if (raw.type !== 'ammo' || !category) return;
  const damage = new Map<string, number>();
  const each = (value: unknown, visit: (entry: Raw) => void) => (Array.isArray(value) ? value : [value]).filter(isRecord).forEach(visit);
  const act = (value: unknown, times: number): void => each(value, (action) => {
    const count = times * (num(action.repeat_count) ?? 1);
    each(action.action_delivery, (delivery) => {
      if (delivery.type === 'instant') {
        each(delivery.target_effects, (effect) => {
          const { type, amount } = record(effect.damage);
          if (effect.type === 'damage' && typeof type === 'string') damage.set(type, clean((damage.get(type) ?? 0) + count * (num(amount) ?? 0)));
          if (effect.type === 'nested-result') act(effect.action, count);
        });
      }
      if (delivery.type === 'projectile') {
        const shot = prototypes('projectile').find(({ name }) => name === delivery.projectile);
        act(shot?.action, count);
        act(shot?.final_action, count);
      }
    });
  });
  each(raw.ammo_type, (type) => act(type.action, 1));
  if (damage.size === 0) return;
  return { category, magazineSize: num(raw.magazine_size) ?? 1, damage: [...damage].map(([type, amount]) => ({ type, amount })) };
}

function item(raw: Raw): DatasetItem | undefined {
  const id = str(raw.name);
  const stackSize = num(raw.stack_size);
  if (!id || stackSize === undefined || raw.parameter === true) return;
  const fuelValueMJ = parseEnergy(raw.fuel_value, 6);
  // 2.1.25 writes a `fuel_categories` list; the scalar `fuel_category` of old dumps becomes a list of one category.
  const fuelCategories = raw.fuel_categories === undefined ? strings([raw.fuel_category]) : strings(raw.fuel_categories);
  const spoilTicks = num(raw.spoil_ticks);
  const spoilResult = str(raw.spoil_result);
  const placeResult = str(raw.place_result);
  const effect = record(raw.effect);
  const category = str(raw.category);
  const effects = Object.fromEntries((['speed', 'productivity', 'consumption', 'pollution', 'quality'] as const)
    .flatMap((key) => num(effect[key]) === undefined ? [] : [[key, num(effect[key])!]]));
  return {
    id, stackSize,
    ...(raw.hidden === true && { hidden: true as const }),
    ...(placeResult && { placeResult }),
    ...(fuelValueMJ !== undefined && { fuelValueMJ }),
    ...(fuelCategories.length > 0 && { fuelCategories }),
    ...(raw.type === 'module' && category && { module: { category, tier: num(raw.tier) ?? 0, effect: effects } }),
    ...(spoilTicks !== undefined && { spoilTicks }),
    ...(spoilResult && { spoilResult }),
    ...(isRecord(raw.spoil_to_trigger_result) && { spoilTriggers: true as const })
  };
}

function researchTrigger(value: unknown): DatasetResearchTrigger | undefined {
  const raw = record(value);
  const type = str(raw.type);
  if (!type) return;
  const ids = [...[raw.item, raw.entity].flatMap((id) => str(id) ?? []), ...strings(raw.entities)];
  const count = num(raw.count);
  return { type, ...(ids.length > 0 && { ids }), ...(count !== undefined && { count }) };
}

function technology(raw: Raw): DatasetTechnology | undefined {
  const id = str(raw.name);
  if (!id) return;
  const unit = record(raw.unit);
  const time = num(unit.time);
  const count = num(unit.count);
  const countFormula = str(unit.count_formula);
  // An ingredient is either a pair `["id", n]` or a record `{name, amount}`.
  const ingredients = list(unit.ingredients).flatMap((entry) => {
    const [name, amount] = isRecord(entry) ? [entry.name, entry.amount] : list(entry);
    const [itemId, n] = [str(name), num(amount)];
    return itemId && n !== undefined ? [{ id: itemId, amount: n }] : [];
  });
  const trigger = researchTrigger(raw.research_trigger);
  const maxLevel = raw.max_level === 'infinite' ? 'infinite' as const : num(raw.max_level);
  const effects = list(raw.effects).flatMap((entry): DatasetTechnologyEffect[] => {
    const effect = record(entry);
    const type = str(effect.type);
    // `change-recipe-productivity` gives the change in the `change` field and the recipe in the `recipe` field.
    const modifier = typeof effect.modifier === 'boolean' ? effect.modifier : num(effect.modifier) ?? num(effect.change);
    const target = str(effect.ammo_category) ?? str(effect.turret_id) ?? str(effect.recipe);
    return type && type !== 'unlock-recipe' && modifier !== undefined ? [{ type, modifier, ...(target && { target }) }] : [];
  });
  return {
    id,
    prerequisites: strings(raw.prerequisites),
    unlocksRecipes: list(raw.effects).flatMap((effect) => {
      const { type, recipe: unlocked } = record(effect);
      return type === 'unlock-recipe' && typeof unlocked === 'string' ? [unlocked] : [];
    }),
    ...(time !== undefined && {
      unit: {
        ...(count !== undefined && { count }), ...(countFormula && { countFormula }), time, ingredients
      }
    }),
    ...(trigger && { trigger }),
    ...(maxLevel !== undefined && { maxLevel }),
    ...(raw.upgrade === true && { upgrade: true as const }),
    ...(raw.hidden === true && { hidden: true as const }),
    ...(raw.enabled === false && { enabled: false as const }),
    ...(effects.length > 0 && { effects })
  };
}

/** Items that mining the entity gives (`minable.results`, or `minable.result` with `count`), without fluids. */
function minedItems(raw: Raw): string[] {
  const minable = record(raw.minable);
  const results = list(minable.results).flatMap((entry) => {
    const result = record(entry);
    return result.type === 'fluid' ? [] : str(result.name) ?? [];
  });
  return results.length > 0 ? results : str(minable.result) ? [str(minable.result)!] : [];
}

/**
 * Items a surface gives without a resource patch and without a recipe (`DatasetPlanet.gatheredItems`), from three
 * sources in the dump:
 * - agricultural tower harvest: a plant (`plant`) that a visible item plants (`plant_result`), when both the
 *   agricultural tower and the plant can be placed on the surface (`surface_conditions` with default properties) and
 *   the map generates at least one tile of its `autoplace.tile_restriction` (on Nauvis `tree-plant` -> `wood`, on Gleba
 *   `yumako-tree` and `jellystem`);
 * - fish: an entity of type `fish` among the surface's map entities (`raw-fish` on Nauvis);
 * - asteroid collector, if it can be placed: all visible chunks (`asteroid-chunk` with `minable`). Which of them arrive
 *   depends on the platform route (`space-connection`), not on the surface: the dump does not tie this.
 * Wild trees and rocks (hand mining) are not included here. Sorted, without duplicates.
 */
function gatheredItems(
  data: Raw, prototypes: (type: string) => Raw[], placeable: ReadonlySet<string>, defaults: Readonly<Record<string, number>>
): (properties: Readonly<Record<string, number>>, mapEntities: readonly string[], mapTiles: readonly string[]) => string[] {
  const placed = (type: string) => prototypes(type).filter((raw) => typeof raw.name === 'string' && placeable.has(raw.name));
  const towers = placed('agricultural-tower');
  const collectors = placed('asteroid-collector');
  const seeded = new Set(Object.keys(data).flatMap((type) => type === 'recipe' ? [] : prototypes(type))
    .flatMap((raw) => raw.hidden !== true && typeof raw.stack_size === 'number' ? str(raw.plant_result) ?? [] : []));
  const plants = prototypes('plant').filter((raw) => typeof raw.name === 'string' && seeded.has(raw.name));
  const fish = record(data.fish);
  const chunks = prototypes('asteroid-chunk').filter((raw) => raw.hidden !== true && raw.parameter !== true)
    .flatMap(minedItems);
  return (properties, mapEntities, mapTiles) => {
    const values = { ...defaults, ...properties };
    const meets = (raw: Raw) => surfaceConditions(raw.surface_conditions).every(({ property, min, max }) => {
      const value = values[property];
      return value !== undefined && (min === undefined || value >= min) && (max === undefined || value <= max);
    });
    const tiles = new Set(mapTiles);
    const items: string[] = [];
    if (towers.some(meets)) {
      for (const plant of plants) {
        if (meets(plant) && strings(record(plant.autoplace).tile_restriction).some((tile) => tiles.has(tile))) {
          items.push(...minedItems(plant));
        }
      }
    }
    for (const name of mapEntities) if (isRecord(fish[name])) items.push(...minedItems(fish[name]));
    if (collectors.some(meets)) items.push(...chunks);
    return sorted(items);
  };
}

const accelerationShape =
  /^\(thrust\/\(1\+weight\/(\d+(?:\.\d+)?)\)-\(\((\d+(?:\.\d+)?)\*speed\*speed\)\*\(\(weight\/(\d+(?:\.\d+)?)\)\^(\d+(?:\.\d+)?)\)\+(\d+(?:\.\d+)?)\)\*sign\(speed\)\)\/weight\/60$/;

/** Drag constants from `space_platform_acceleration_expression`; another expression form is an error, because the speed equation would then be wrong. */
export function parseAcceleration(expression: unknown): DatasetSpace['drag'] {
  const match = typeof expression === 'string' ? accelerationShape.exec(expression.replace(/\s+/g, '')) : null;
  if (!match) throw new Error(`Unknown space_platform_acceleration_expression: ${String(expression)}`);
  const [dampingWeight, quadratic, areaWeight, exponent, constant] = match.slice(1).map(Number);
  return { dampingWeight: dampingWeight!, quadratic: quadratic!, areaWeight: areaWeight!, exponent: exponent!, constant: constant! };
}

/** Space Age space: platform foundation, motion, asteroids, routes and orbits. Without `space-connection` in the dump it is undefined. */
function space(prototypes: (type: string) => Raw[], constants: Raw): DatasetSpace | undefined {
  const routes = prototypes('space-connection');
  if (routes.length === 0) return;
  const foundations = prototypes('tile').filter((raw) => raw.is_foundation === true && num(raw.weight) !== undefined);
  if (foundations.length !== 1) throw new Error(`Expected one platform foundation tile, found ${foundations.length}`);
  const spawns = (value: unknown): DatasetAsteroidSpawn[] => list(value).flatMap((entry) => {
    const raw = record(entry);
    const asteroid = str(raw.asteroid);
    // A route has `spawn_points`, an orbit has a single probability.
    const points = (raw.spawn_points === undefined ? [raw] : list(raw.spawn_points).map(record)).flatMap(({ distance, probability }) => {
      const chance = num(probability);
      return chance === undefined ? [] : [{ position: num(distance) ?? 0, probability: chance }];
    });
    return asteroid && points.length > 0 ? [{ asteroid, ...(raw.type === 'asteroid-chunk' && { chunk: true as const }), points }] : [];
  });
  return {
    foundation: String(foundations[0]!.name), foundationWeightKg: num(foundations[0]!.weight)!,
    drag: parseAcceleration(constants.space_platform_acceleration_expression),
    asteroids: prototypes('asteroid').flatMap((raw): DatasetAsteroid[] => {
      const [id, maxHealth, size] = [str(raw.name), num(raw.max_health), box(raw.collision_box)];
      if (!id || maxHealth === undefined || !size || raw.hidden === true) return [];
      const fragments = list(raw.dying_trigger_effect).map(record).flatMap(({ type, asteroid_name, entity_name, offsets }) => {
        const chunk = type === 'create-asteroid-chunk';
        const name = chunk ? str(asteroid_name) : type === 'create-entity' ? str(entity_name) : undefined;
        return name ? [{ id: name, count: list(offsets).length || 1, ...(chunk && { chunk: true as const }) }] : [];
      });
      return [{
        id, maxHealth, radius: clean((size[1][0] - size[0][0]) / 2),
        resistances: list(raw.resistances).map(record).flatMap(({ type, decrease, percent }) =>
          typeof type === 'string' ? [{ type, decrease: num(decrease) ?? 0, percent: num(percent) ?? 0 }] : []),
        ...(fragments.length > 0 && { fragments })
      }];
    }),
    connections: routes.flatMap((raw) => {
      const [id, from, to] = [str(raw.name), str(raw.from), str(raw.to)];
      return id && from && to ? [{ id, from, to, lengthKm: num(raw.length) ?? 600, spawns: spawns(raw.asteroid_spawn_definitions) }] : [];
    }),
    locations: [...prototypes('planet'), ...prototypes('space-location')].flatMap((raw) => {
      const id = str(raw.name);
      if (!id || raw.hidden === true) return [];
      const found = spawns(raw.asteroid_spawn_definitions);
      // The asteroid flow model fades to the end of the route: it knows no other influence of the orbit.
      if (found.length > 0 && num(raw.asteroid_spawn_influence) !== 1) throw new Error(`Unexpected asteroid_spawn_influence of ${id}`);
      return [{ id, solarPower: num(raw.solar_power_in_space) ?? 1, spawns: found }];
    })
  };
}

/** Turns a parsed `data-raw-dump.json` into a catalog. The order of prototypes in the dump is kept. */
export function buildDataset(dump: unknown, label: string): CatalogDataset {
  const data = record(dump);
  const prototypes = (type: string) => Object.values(record(data[type])).filter(isRecord);

  const inSpace = prototypes('space-connection').length > 0;

  // Item prototypes are spread over types (`item`, `tool`, `module`, `ammo`…): the sign is `stack_size`.
  const items = Object.keys(data).flatMap((type) => type === 'recipe' ? [] : prototypes(type))
    .filter((raw) => typeof raw.stack_size === 'number').flatMap((raw) => {
      const result = item(raw);
      const shot = result && inSpace ? ammo(raw, prototypes) : undefined;
      return result ? [{ ...result, ...(shot && { ammo: shot }) }] : [];
    });
  const placeable = new Set(items.flatMap(({ placeResult, hidden }) => placeResult && !hidden ? [placeResult] : []));
  const placedByHidden = new Set(items.flatMap(({ placeResult, hidden }) => placeResult && hidden ? [placeResult] : []));
  const entities = [...buildingTypes, ...inSpace ? shipBuildingTypes : []].flatMap((type) => prototypes(type))
    .filter((raw) => typeof raw.name === 'string'
      && (placeable.has(raw.name) || (hiddenPlacedTypes.has(String(raw.type)) && placedByHidden.has(raw.name))))
    .flatMap((raw) => entity(raw) ?? []);
  const fluids = prototypes('fluid').flatMap((raw): DatasetFluid[] => {
    const id = str(raw.name);
    const temperature = num(raw.default_temperature);
    const maxTemperature = num(raw.max_temperature);
    const heatCapacityKJ = parseEnergy(raw.heat_capacity, 3);
    return id && raw.parameter !== true ? [{
      id, ...(raw.hidden === true && { hidden: true as const }),
      ...(temperature !== undefined && { defaultTemperature: temperature }),
      ...(maxTemperature !== undefined && { maxTemperature }),
      ...(heatCapacityKJ !== undefined && { heatCapacityKJ })
    }] : [];
  });
  const pumpable = new Set(prototypes('tile').flatMap((raw) => str(raw.fluid) ?? []));
  const tileFluids = new Map(prototypes('tile').flatMap((raw) => {
    const [name, fluid] = [str(raw.name), str(raw.fluid)];
    return name && fluid ? [[name, fluid] as const] : [];
  }));
  const resources = prototypes('resource').flatMap((raw) => resource(raw) ?? []);
  const resourceIds = new Set(resources.map(({ id }) => id));
  const constants = record(record(data['utility-constants']).default);
  const fluidSegmentLimit = num(constants.default_pipeline_extent);
  if (fluidSegmentLimit === undefined) throw new Error('Dump has no utility-constants.default.default_pipeline_extent');
  const surfacePropertyDefaults = Object.fromEntries(prototypes('surface-property')
    .flatMap((raw) => typeof raw.name === 'string' && num(raw.default_value) !== undefined ? [[raw.name, num(raw.default_value)!]] : []));
  const surfaceProperties = (raw: Raw) => Object.fromEntries(Object.entries(record(raw.surface_properties))
    .flatMap(([key, value]) => num(value) === undefined ? [] : [[key, num(value)!] as const]));
  const gathered = gatheredItems(data, prototypes, placeable, surfacePropertyDefaults);
  const planets = prototypes('planet').flatMap((raw): DatasetPlanet[] => {
    const id = str(raw.name);
    if (!id) return [];
    // What the map generates: entities and tiles from `autoplace_settings` (the keys are prototype IDs).
    const autoplace = record(record(raw.map_gen_settings).autoplace_settings);
    const placed = (kind: string) => Object.keys(record(record(autoplace[kind]).settings));
    const items = gathered(surfaceProperties(raw), placed('entity'), placed('tile'));
    const strikes = lightning(raw.lightning_properties, prototypes);
    return [{
      id, surfaceProperties: surfaceProperties(raw),
      resources: sorted(placed('entity').filter((name) => resourceIds.has(name))),
      pumpableFluids: sorted(placed('tile').flatMap((name) => tileFluids.get(name) ?? [])),
      ...(raw.entities_require_heating === true && { entitiesRequireHeating: true as const }),
      ...(items.length > 0 && { gatheredItems: items }),
      ...(strikes && { lightning: strikes })
    }];
  });
  const surfaces = prototypes('surface').flatMap((raw): DatasetSurface[] => {
    const id = str(raw.name);
    if (!id) return [];
    // A surface without a map has neither tiles nor map entities: only collectors remain.
    const items = gathered(surfaceProperties(raw), [], []);
    return [{ id, surfaceProperties: surfaceProperties(raw), ...(items.length > 0 && { gatheredItems: items }) }];
  });
  const qualities = prototypes('quality').flatMap((raw): DatasetQuality[] => {
    const id = str(raw.name);
    const level = num(raw.level);
    if (!id || level === undefined) return [];
    const [next, nextProbability, chainProbability] = [str(raw.next), num(raw.next_probability), num(raw.chain_probability)];
    const suffix = '_multiplier';
    const multipliers = sorted(Object.keys(raw).filter((key) => key.endsWith(suffix) && num(raw[key]) !== undefined))
      .map((key) => [key.slice(0, -suffix.length), num(raw[key])!] as const);
    return [{
      id, level,
      ...(next && { next }),
      ...(nextProbability !== undefined && { nextProbability }),
      ...(chainProbability !== undefined && { chainProbability }),
      ...(raw.hidden === true && { hidden: true as const }),
      ...(multipliers.length > 0 && { multipliers: Object.fromEntries(multipliers) })
    }];
  });
  // Rails are placed by `rail-planner` (`rails`), the rest of the railway by an item with `place_result`. Several planners
  // (Space Age: `rail` and `rail-ramp`) list the same rails; a rail belongs to the first one, unless another one places
  // exactly it.
  const railCost = new Map<string, { id: string; count: number }>();
  for (const planner of prototypes('rail-planner')) {
    if (planner.hidden === true || typeof planner.name !== 'string') continue;
    for (const rail of strings(planner.rails)) {
      if (!railCost.has(rail) || planner.place_result === rail) railCost.set(rail, { id: planner.name, count: 1 });
    }
  }
  const railway = railwayTypes.flatMap((type) => prototypes(type)).flatMap((raw) => {
    const name = str(raw.name);
    if (!name || !(railCost.has(name) || placeable.has(name))) return [];
    const by = record(raw.placeable_by);
    const cost = railCost.has(name) && str(by.item) ? { id: str(by.item)!, count: num(by.count) ?? 1 } : railCost.get(name);
    return railwayEntity(raw, cost) ?? [];
  });
  const ships = space(prototypes, constants);
  return {
    schema: 3, label, fluidSegmentLimit,
    pumpableFluids: fluids.map(({ id }) => id).filter((id) => pumpable.has(id)),
    recipes: prototypes('recipe').flatMap((raw) => recipe(raw) ?? []),
    entities, items, fluids,
    technologies: prototypes('technology').flatMap((raw) => technology(raw) ?? []),
    surfacePropertyDefaults, planets, surfaces, qualities,
    resources,
    robots: robotTypes.flatMap((type) => prototypes(type))
      .filter((raw) => typeof raw.name === 'string' && placeable.has(raw.name)).flatMap((raw) => robot(raw) ?? []),
    railway,
    ...(ships && { space: ships })
  };
}

/** Stable record: one prototype per line, so that the catalog diff is readable. */
export function formatDataset(dataset: CatalogDataset): string {
  const lines = Object.entries(dataset).map(([key, value]) => Array.isArray(value) && value.some(isRecord)
    ? `${JSON.stringify(key)}: [\n${value.map((entry) => JSON.stringify(entry)).join(',\n')}\n]`
    : `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{\n${lines.join(',\n')}\n}\n`;
}

const assetKey = /picture|graphics|sprite|sound|animation|icon|visualisation|working_visualisations|circuit_connector|pipe_covers|layers|shadow|light|smoke|water_reflection|tint|factoriopedia|localised/;

/** Cuts the named prototypes out of the dump without graphics and sound, for a small fixture in the repository. */
export function excerptDump(dump: unknown, picks: Readonly<Record<string, readonly string[] | 'all'>>): Raw {
  const data = record(dump);
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (!isRecord(value)) return value;
    // `layers` of graphics is an array of sprites, while `layers` of collision layers (`{water_tile: true}`) is a record,
// which we keep.
    const isCollisionLayers = (key: string, entry: unknown) => key === 'layers' && isRecord(entry);
    return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) =>
      assetKey.test(key) && typeof entry === 'object' && !isCollisionLayers(key, entry) ? [] : [[key, strip(entry)]]));
  };
  return Object.fromEntries(Object.entries(picks).map(([type, names]) => {
    const group = record(data[type]);
    return [type, Object.fromEntries((names === 'all' ? Object.keys(group) : names).map((name) => {
      if (!(name in group)) throw new Error(`Dump has no ${type}/${name}`);
      return [name, strip(group[name])];
    }))];
  }));
}
