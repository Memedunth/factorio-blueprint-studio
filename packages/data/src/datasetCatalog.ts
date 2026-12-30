import type {
  AmmoProfile, AsteroidSpawn, BeltTier, CatalogDefaults, EntityCategory, EntityPrototype, FluidBoxOffset, IGameDataCatalog, ItemSpoilage, KnownEntityCategory,
  ModuleEffects, ModulePrototype, PowerSourceProfile, QualityPrototype, RailwayPrototype, RecipePrototype, ResourcePrototype, RobotPrototype,
  SpaceProfile, SurfaceCondition, SurfacePrototype, TechnologyPrototype
} from '@fbs/ir';
import type {
  CatalogDataset, DatasetAsteroidSpawn, DatasetEntity, DatasetFluid, DatasetRecipe, DatasetResource, DatasetRobot, DatasetSpace, DatasetSurfaceCondition,
  DatasetTechnology
} from './dataset.js';
import { toRailway } from './railway.js';

/**
 * Editorial decisions on top of the facts from the dump. Everything that is not in `data-raw-dump.json`
 * or that is a choice of the project lives here, not in the engine.
 */
export interface CatalogProfile {
  /** The value of `IGameDataCatalog.version`. */
  version: string;
  defaults: CatalogDefaults;
  /**
   * Layout roles for machines of type `assembling-machine`. The game does not distinguish an assembler, a chemical plant
   * and a refinery by prototype type, while stamps currently choose by role. A machine without an entry gets the
   * `crafting-machine` role, which has no stamps, so the engine honestly reports an unsupported block.
   */
  machineRoles: Readonly<Record<string, EntityCategory>>;
  /** Recipes the solver does not consider: alternatives that would change the default plan. */
  disabledRecipes: readonly string[];
  /** Recipe subgroups disabled entirely (barrels). */
  disabledSubgroups: readonly string[];
  /**
   * Hidden recipes of the dataset that the solver does consider, and only on surface `surface` (Space Age: recycling scrap
   * products on Fulgora). The catalog pins them to that surface with conditions: every property the planet sets equals
   * its value. Elsewhere such a recipe would only destroy the item (recycling returns a quarter), and a plan without
   * surplus would take it instead of an honest by-product.
   */
  enabledHiddenRecipes?: { readonly surface: string; readonly recipes: readonly string[] };
  /** Pseudo-recipes that are not in the dump (research in a lab). */
  extraRecipes: readonly RecipePrototype[];
  /** Crafting categories for entity types that are not crafting machines in the game. */
  extraCraftingCategories: Readonly<Record<string, readonly string[]>>;
  /**
   * Inserter throughput in items per second. The dump gives only rotation and extension speeds; a model that computes the
   * flow from them is not implemented yet.
   */
  inserterThroughput: Readonly<Record<string, { belt: number; direct: number }>>;
  /** Fields in which the current blueprints deliberately differ from the dump. Each entry is debt to be paid off. */
  legacyOverrides: Readonly<Record<string, Partial<EntityPrototype>>>;
  /**
   * The order of recipe ingredients, when it must differ from the dump. The order defines the order of the block's input
   * ports, so changing it changes the blueprint.
   */
  legacyIngredientOrder: Readonly<Record<string, readonly string[]>>;
  /** The surface for which the catalog computes solar power (a `planet` of the dataset). Without the field: default properties. */
  surface?: string;
  /**
   * Daily average share of the peak power of a solar panel. The shape of the day (dusk, evening, morning, dawn) is state
   * of the surface during the game and is not in the prototype dump. Without the field: 1.
   */
  solarDayAverage?: number;
  /**
   * Items whose spoiling is a production step: Gleba bacteria spoil into ore. The catalog makes a machine-less recipe of
   * each (`listSpoilageSteps`): item → its `spoilResult` 1:1 over the spoil time. Other spoiling (nutrients, harvest →
   * `spoilage`) is a loss, not a product. Without the field: none.
   */
  spoilageSteps?: readonly string[];
}

/** Category of spoilage recipes: no machine of the dataset can do it. */
export const spoilageCategory = 'spoiling';

const typeRoles: Readonly<Record<string, KnownEntityCategory>> = {
  furnace: 'furnace', 'rocket-silo': 'rocket-silo', lab: 'lab', beacon: 'beacon',
  'transport-belt': 'belt', 'underground-belt': 'underground-belt', splitter: 'splitter', inserter: 'inserter',
  'electric-pole': 'power-pole', pipe: 'pipe', 'pipe-to-ground': 'underground-pipe',
  'storage-tank': 'storage-tank', pump: 'pump'
};
/** Types whose direction always matters, even for a square footprint without fluid ports. */
const directionalTypes = new Set([
  'transport-belt', 'underground-belt', 'splitter', 'lane-splitter', 'loader', 'loader-1x1', 'inserter', 'pump',
  'pipe-to-ground', 'offshore-pump', 'mining-drill', 'boiler', 'generator',
  'constant-combinator', 'arithmetic-combinator', 'decider-combinator', 'selector-combinator',
  'asteroid-collector', 'ammo-turret', 'electric-turret', 'fluid-turret'
]);
/** The engine derives pipe connections from the role, not from `fluidBoxes`. */
const passivePipeTypes = new Set(['pipe', 'pipe-to-ground', 'infinity-pipe', 'heat-pipe']);
const craftingTypes = new Set(['assembling-machine', 'furnace', 'rocket-silo']);
/** `defines.inventory` of modules by prototype type; checked against `tests/fixtures/`. */
const moduleInventories: Readonly<Record<string, number>> = {
  'assembling-machine': 4, furnace: 4, 'rocket-silo': 4, beacon: 1, lab: 3, 'mining-drill': 2
};
/** Entities of these types do not give their product outward. */
const retainingTypes = new Set(['lab', 'rocket-silo']);
const beltTypes = new Set(['transport-belt', 'underground-belt', 'splitter', 'lane-splitter', 'loader', 'loader-1x1']);
const beltTiers: readonly BeltTier[] = ['yellow', 'red', 'blue', 'turbo'];
const ticksPerSecond = 60;
/** A belt carries 8 items per tile: 0.03125 tiles/tick × 60 × 8 = 15 items/s. */
const beltItemsPerTile = 8;

function clean(value: number): number {
  return Number(value.toPrecision(12));
}

/** The game stores the beacon profile as a table; the engine currently computes it with the power formula `n^-e`. */
function diminishingExponent(profile: readonly number[]): number {
  let weighted = 0;
  let total = 0;
  for (let index = 1; index < profile.length; index++) {
    const value = profile[index]!;
    if (value <= 0) continue;
    const logCount = Math.log(index + 1);
    weighted += -Math.log(value) * logCount;
    total += logCount * logCount;
  }
  return total ? Number((weighted / total).toFixed(3)) : 0;
}

function toConditions(conditions: readonly DatasetSurfaceCondition[]): SurfaceCondition[] {
  return conditions.map((condition) => ({ ...condition }));
}

/** Keys by UTF-16 code units: the order of surface properties does not depend on dataset order. */
function sortedRecord(values: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(Object.entries(values).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function toRecipe(
  { id, categories, time, ingredients, results, allowProductivity, allowQuality, surfaceConditions }: DatasetRecipe,
  order: readonly string[] = []
): RecipePrototype {
  const [category = 'crafting', ...additional] = categories;
  const rank = (itemId: string) => (order.indexOf(itemId) + 1) || order.length + 1;
  return {
    id, category, ...(additional.length > 0 && { additionalCategories: additional }),
    craftTimeSec: time, allowProductivity: allowProductivity === true,
    ...(allowQuality === false && { allowQuality: false }),
    // Stable sort: items outside the list keep the dump order.
    ingredients: ingredients.map(({ id: itemId, amount, fluid }) => ({ itemId, amount, isFluid: fluid === true }))
      .sort((a, b) => rank(a.itemId) - rank(b.itemId)),
    results: results.map(({ id: itemId, amount, fluid, ignoredByProductivity }) => ({
      itemId, amount, isFluid: fluid === true,
      ...(ignoredByProductivity !== undefined && { ignoredByProductivity })
    })),
    ...(surfaceConditions?.length && { surfaceConditions: toConditions(surfaceConditions) })
  };
}

function toResource({ id, category, width, height, miningTime, results, requiredFluid, fluidAmount, infinite, minimum, normal, infiniteDepletionAmount }: DatasetResource): ResourcePrototype {
  return {
    id, category, width, height, miningTimeSec: miningTime,
    results: results.map(({ id: itemId, amount, fluid }) => ({ itemId, amount, isFluid: fluid === true })),
    ...(requiredFluid && { requiredFluid: { fluidId: requiredFluid, amount: fluidAmount ?? 0 } }),
    ...(infinite && {
      infinite: { minimum: minimum ?? 0, normal: normal ?? 1, depletionAmount: infiniteDepletionAmount ?? 1 }
    })
  };
}

/** Flow values of the dump (tiles and kJ per tick) are converted to seconds: × 60. */
function toRobot({ id, type, speed, maxPayload, maxEnergyMJ, energyPerTickKJ, energyPerMoveKJ }: DatasetRobot): RobotPrototype {
  return {
    id, kind: type === 'construction-robot' ? 'construction' : 'logistic',
    tilesPerSecond: clean(speed * ticksPerSecond), payload: maxPayload, maxEnergyMJ,
    energyPerTileKJ: energyPerMoveKJ, energyPerSecondKW: clean(energyPerTickKJ * ticksPerSecond)
  };
}

function toTechnology({ id, prerequisites, unlocksRecipes, unit, trigger, maxLevel, hidden, effects }: DatasetTechnology): TechnologyPrototype {
  return {
    id, prerequisites, unlocksRecipes,
    ...(unit && {
      unit: {
        ...(unit.count !== undefined && { count: unit.count }),
        ...(unit.countFormula !== undefined && { countFormula: unit.countFormula }),
        timeSec: unit.time,
        ingredients: unit.ingredients.map(({ id: itemId, amount }) => ({ itemId, amount, isFluid: false }))
      }
    }),
    ...(trigger && { researchTrigger: trigger }),
    ...(maxLevel !== undefined && { maxLevel }),
    ...(hidden && { hidden: true }),
    ...(effects?.length && { effects: effects.map((effect) => ({ ...effect })) })
  };
}

function toSpawns(spawns: readonly DatasetAsteroidSpawn[]): AsteroidSpawn[] {
  return spawns.map(({ asteroid, chunk, points }) => ({
    asteroidId: asteroid, isChunk: chunk === true, points: points.map((point) => ({ ...point }))
  }));
}

/** `solarNominal` is the default value of the `solar-power` property: with it a panel gives its nominal power. */
function toSpace(space: DatasetSpace, solarNominal: number): SpaceProfile {
  return {
    foundationId: space.foundation, foundationWeightKg: space.foundationWeightKg, drag: { ...space.drag },
    asteroids: space.asteroids.map(({ fragments, ...asteroid }) => ({
      ...asteroid,
      ...(fragments && { fragments: fragments.map(({ id, count, chunk }) => ({ id, count, isChunk: chunk === true })) })
    })),
    connections: space.connections.map((connection) => ({ ...connection, spawns: toSpawns(connection.spawns) })),
    locations: space.locations.map(({ id, solarPower, spawns }) => ({
      id, solarMultiplier: clean(solarPower / solarNominal), spawns: toSpawns(spawns)
    }))
  };
}

/** `IGameDataCatalog` over the generated dataset and the editorial profile. */
export class DatasetCatalog implements IGameDataCatalog {
  readonly version: string;
  readonly defaults: CatalogDefaults;
  readonly fluidSegmentLimit: number;
  private readonly entities = new Map<string, EntityPrototype>();
  private readonly railways = new Map<string, RailwayPrototype>();
  private readonly stops = new Map<string, EntityPrototype>();
  private readonly recipes = new Map<string, RecipePrototype>();
  private readonly producers = new Map<string, RecipePrototype[]>();
  private readonly machines: EntityPrototype[] = [];
  private readonly machinesByCategories = new Map<string, readonly EntityPrototype[]>();
  private readonly fuelValues = new Map<string, number>();
  private readonly fuelCategories = new Map<string, readonly string[]>();
  private readonly surfaces = new Map<string, SurfacePrototype>();
  private readonly qualities = new Map<string, QualityPrototype>();
  private readonly visibleQualities: QualityPrototype[] = [];
  private readonly entitiesByQuality = new Map<string, EntityPrototype>();
  private readonly modulesByQuality = new Map<string, ModuleEffects>();
  private readonly spoilage = new Map<string, ItemSpoilage>();
  private readonly stackSizes = new Map<string, number>();
  private readonly recyclingByInput = new Map<string, RecipePrototype>();
  /** Spoilage recipes in profile order: outside `listRecipes` and item producers. */
  private readonly spoilageRecipes = new Map<string, RecipePrototype>();
  private readonly modules = new Map<string, ModuleEffects>();
  private readonly pumpable: ReadonlySet<string>;
  private readonly belts: Array<{ belt: string; underground?: string; splitter?: string; throughput: number }>;
  private readonly fluids = new Map<string, DatasetFluid>();
  private readonly technologies = new Map<string, TechnologyPrototype>();
  private readonly unlockers = new Map<string, TechnologyPrototype[]>();
  private readonly requiredTechnologies = new Map<string, readonly TechnologyPrototype[]>();
  private readonly startRecipes = new Set<string>();
  private readonly moduleList: ModulePrototype[] = [];
  private readonly resources = new Map<string, ResourcePrototype>();
  private readonly robots: RobotPrototype[];
  private readonly ammo = new Map<string, AmmoProfile>();
  private readonly space: SpaceProfile | undefined;

  constructor(readonly dataset: CatalogDataset, readonly profile: CatalogProfile) {
    this.version = profile.version;
    this.defaults = profile.defaults;
    this.fluidSegmentLimit = dataset.fluidSegmentLimit;
    this.pumpable = new Set(dataset.pumpableFluids);
    for (const fluid of dataset.fluids) this.fluids.set(fluid.id, fluid);
    for (const { id, stackSize, fuelValueMJ, fuelCategory, fuelCategories, module, spoilTicks, spoilResult, spoilTriggers, ammo } of dataset.items) {
      if (ammo) this.ammo.set(id, { category: ammo.category, shotsPerItem: ammo.magazineSize, damage: ammo.damage });
      this.stackSizes.set(id, stackSize);
      if (fuelValueMJ !== undefined) this.fuelValues.set(id, fuelValueMJ);
      if (spoilTicks !== undefined) {
        this.spoilage.set(id, {
          spoilTimeSec: clean(spoilTicks / ticksPerSecond),
          ...(spoilResult !== undefined && { resultItemId: spoilResult }),
          ...(spoilTriggers && { triggersEvent: true })
        });
      }
      // An older dataset could have a scalar `fuelCategory`.
      const categories = fuelCategories ?? (fuelCategory === undefined ? undefined : [fuelCategory]);
      if (categories?.length) this.fuelCategories.set(id, [...categories]);
      if (module) {
        const { speed = 0, productivity = 0, consumption = 0, quality } = module.effect;
        const effects: ModuleEffects = { speed, productivity, consumption, ...(quality !== undefined && { quality }) };
        this.modules.set(id, effects);
        this.moduleList.push({ itemId: id, category: module.category, tier: module.tier, effects });
      }
    }
    for (const q of dataset.qualities ?? []) {
      const prototype: QualityPrototype = {
        id: q.id, level: q.level,
        ...(q.next !== undefined && { nextId: q.next }),
        ...(q.nextProbability !== undefined && { nextProbability: q.nextProbability }),
        ...(q.chainProbability !== undefined && { chainProbability: q.chainProbability }),
        ...(q.multipliers && { multipliers: { ...q.multipliers } })
      };
      this.qualities.set(q.id, prototype);
      if (!q.hidden) this.visibleQualities.push(prototype);
    }
    const defaults = dataset.surfacePropertyDefaults ?? {};
    for (const planet of dataset.planets ?? []) {
      this.surfaces.set(planet.id, {
        id: planet.id, kind: 'planet', properties: sortedRecord({ ...defaults, ...planet.surfaceProperties }),
        resourceIds: [...planet.resources ?? []], pumpableFluidIds: [...planet.pumpableFluids ?? []],
        ...(planet.entitiesRequireHeating && { requiresHeating: true }),
        ...(planet.gatheredItems?.length && { gatheredItemIds: [...planet.gatheredItems] })
      });
    }
    // `surface` prototypes have no map: no deposits and no tiles under pumps.
    for (const surface of dataset.surfaces ?? []) {
      if (this.surfaces.has(surface.id)) continue;
      this.surfaces.set(surface.id, {
        id: surface.id, kind: 'platform', properties: sortedRecord({ ...defaults, ...surface.surfaceProperties }),
        resourceIds: [], pumpableFluidIds: [],
        ...(surface.gatheredItems?.length && { gatheredItemIds: [...surface.gatheredItems] })
      });
    }
    for (const entity of dataset.entities) {
      const prototype = this.toEntity(entity);
      this.entities.set(entity.id, prototype);
      if (prototype.craftingCategories?.length) this.machines.push(prototype);
    }
    this.machines.sort((a, b) => (a.craftingSpeed ?? 0) - (b.craftingSpeed ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const disabled = new Set(profile.disabledRecipes);
    const disabledSubgroups = new Set(profile.disabledSubgroups);
    const unhidden = new Set(profile.enabledHiddenRecipes?.recipes);
    const pinned = profile.enabledHiddenRecipes && this.surfaceIdentity(profile.enabledHiddenRecipes.surface);
    const enabled: RecipePrototype[] = [];
    for (const recipe of dataset.recipes) {
      if (recipe.enabled !== false) this.startRecipes.add(recipe.id);
      let prototype = toRecipe(recipe, profile.legacyIngredientOrder[recipe.id]);
      if (recipe.hidden && unhidden.has(recipe.id)) {
        prototype = { ...prototype, surfaceConditions: [...prototype.surfaceConditions ?? [], ...pinned!] };
      }
      this.recipes.set(recipe.id, prototype);
      const [input] = prototype.ingredients;
      if (recipe.categories.includes('recycling') && prototype.ingredients.length === 1 && input && !input.isFluid) {
        this.recyclingByInput.set(input.itemId, prototype);
      }
      if ((!recipe.hidden || unhidden.has(recipe.id)) && !recipe.parameter && !disabled.has(recipe.id)
        && !(recipe.subgroup && disabledSubgroups.has(recipe.subgroup))) enabled.push(prototype);
    }
    for (const recipe of profile.extraRecipes) {
      this.recipes.set(recipe.id, recipe);
      enabled.push(recipe);
    }
    // Spoilage recipes are reachable only via `getRecipe` and `listSpoilageSteps`: they do not change item producers.
    for (const itemId of profile.spoilageSteps ?? []) {
      const spoilage = this.spoilage.get(itemId);
      if (!spoilage?.resultItemId) throw new Error(`Spoilage step ${itemId} does not spoil into an item`);
      const id = `${itemId}-${spoilageCategory}`;
      if (this.recipes.has(id) || this.spoilageRecipes.has(id)) throw new Error(`Spoilage step ${id} collides with a recipe`);
      const isFluid = false;
      const recipe: RecipePrototype = {
        id, category: spoilageCategory, craftTimeSec: spoilage.spoilTimeSec, allowProductivity: false,
        ingredients: [{ itemId, amount: 1, isFluid }], results: [{ itemId: spoilage.resultItemId, amount: 1, isFluid }]
      };
      this.spoilageRecipes.set(id, recipe);
    }
    // The order of producers of one item follows the dump order: the LP columns depend on it.
    for (const recipe of enabled) {
      for (const itemId of new Set(recipe.results.map((result) => result.itemId))) {
        const list = this.producers.get(itemId) ?? [];
        list.push(recipe);
        this.producers.set(itemId, list);
      }
    }

    for (const resource of dataset.resources ?? []) this.resources.set(resource.id, toResource(resource));
    this.robots = (dataset.robots ?? []).map(toRobot);
    this.space = dataset.space && toSpace(dataset.space, defaults['solar-power'] ?? 100);
    for (const raw of dataset.railway ?? []) {
      const prototype = toRailway(raw, ticksPerSecond);
      this.railways.set(raw.id, prototype);
      // Stops occupy ordinary building tiles, but belong to listRailways, outside the production palette.
      if (prototype.kind === 'stop') {
        const { width, height } = prototype.footprints![0]!;
        this.stops.set(raw.id, {
          id: raw.id, category: raw.type, baseWidth: width, baseHeight: height, rotatable: true
        });
      }
    }

    for (const technology of dataset.technologies ?? []) {
      const prototype = toTechnology(technology);
      this.technologies.set(prototype.id, prototype);
      for (const recipeId of new Set(prototype.unlocksRecipes)) {
        const list = this.unlockers.get(recipeId) ?? [];
        list.push(prototype);
        this.unlockers.set(recipeId, list);
      }
    }

    const splitters = new Map(dataset.entities.flatMap(({ id, type, relatedTransportBelt }) =>
      type === 'splitter' && relatedTransportBelt ? [[relatedTransportBelt, id] as const] : []));
    this.belts = dataset.entities.filter(({ type, beltSpeed }) => type === 'transport-belt' && beltSpeed !== undefined)
      .sort((a, b) => a.beltSpeed! - b.beltSpeed! || (a.id < b.id ? -1 : 1))
      .map(({ id, beltSpeed, relatedUndergroundBelt }) => ({
        belt: id, throughput: clean(beltSpeed! * ticksPerSecond * beltItemsPerTile),
        ...(relatedUndergroundBelt && { underground: relatedUndergroundBelt }),
        ...(splitters.has(id) && { splitter: splitters.get(id)! })
      }));
  }

  private toEntity(entity: DatasetEntity): EntityPrototype {
    const { id, type, width, height, energy, inserter, beacon, pole } = entity;
    // A crafting machine's two-way connection (Space Age: the electromagnetic plant) takes the role of its box's
    // `production_type`; no vanilla crafting machine has one. Boilers and generators keep their pass-through flow.
    const fluidBoxes: FluidBoxOffset[] = passivePipeTypes.has(type) ? [] : (entity.fluidBoxes ?? [])
      .flatMap(({ production, filter, connections }) => connections.map(({ dx, dy, side, flow }) => ({
        dx, dy, side,
        role: flow === 'input-output' && craftingTypes.has(type) && (production === 'input' || production === 'output') ? production : flow,
        ...(entity.thruster && filter && { fluidId: filter })
      })));
    const craftingSpeed = entity.craftingSpeed ?? entity.researchingSpeed;
    const craftingCategories = entity.craftingCategories ?? this.profile.extraCraftingCategories[type];
    const prototype: EntityPrototype = {
      id,
      category: this.profile.machineRoles[id] ?? typeRoles[type] ?? (type === 'assembling-machine' ? 'crafting-machine' : type),
      baseWidth: width, baseHeight: height,
      rotatable: !entity.notRotatable && (directionalTypes.has(type) || fluidBoxes.length > 0 || width !== height)
    };
    if (craftingSpeed !== undefined) prototype.craftingSpeed = craftingSpeed;
    if (entity.sciencePackDrainPercent !== undefined) prototype.sciencePackDrainRate = clean(entity.sciencePackDrainPercent / 100);
    if (craftingCategories?.length) prototype.craftingCategories = craftingCategories;
    if (retainingTypes.has(type)) prototype.retainsProducts = true;
    if (entity.moduleSlots) {
      prototype.moduleSlots = entity.moduleSlots;
      const inventory = moduleInventories[type];
      if (inventory !== undefined) prototype.moduleInventory = inventory;
    }
    if (beacon) {
      prototype.beaconProfile = {
        supplyRadius: beacon.supplyAreaDistance, distributionEffectivity: beacon.distributionEffectivity,
        diminishingExponent: diminishingExponent(beacon.profile),
        // The game's table; the engine currently computes the multiplier from `diminishingExponent`.
        ...(beacon.profile.length > 0 && { profile: [...beacon.profile] }),
        ...(beacon.distributionEffectivityBonusPerQualityLevel !== undefined && {
          distributionEffectivityBonusPerQualityLevel: beacon.distributionEffectivityBonusPerQualityLevel
        })
      };
    }
    if (energy?.type === 'electric') {
      if (inserter) {
        // Peak consumption from the game tooltip: rotation and extension work per second plus drain.
        prototype.electricPowerKW = clean(((inserter.energyPerRotationKJ ?? 0) * inserter.rotationSpeed
          + (inserter.energyPerMovementKJ ?? 0) * inserter.extensionSpeed) * ticksPerSecond + (energy.drainKW ?? 0));
      } else if (energy.usageKW !== undefined && craftingTypes.has(type)) {
        prototype.electricPowerKW = energy.usageKW;
        // A crafting machine without an explicit drain consumes 1/30 of its working power when idle.
        prototype.electricDrainKW = energy.drainKW ?? clean(energy.usageKW / 30);
      } else if (energy.usageKW !== undefined) {
        prototype.electricPowerKW = clean(energy.usageKW + (energy.drainKW ?? 0));
      }
    }
    if (energy?.type === 'burner') {
      const burnerKW = energy.usageKW ?? (entity.reactor && energy.effectivity ? clean(entity.reactor.consumptionKW / energy.effectivity) : undefined);
      if (burnerKW !== undefined) {
        prototype.burnerPowerKW = burnerKW;
        const fuel = this.defaultFuel(energy.fuelCategories);
        const fuelValueMJ = fuel === undefined ? undefined : this.fuelValues.get(fuel);
        if (fuelValueMJ) prototype.coalPerSecond = burnerKW / (fuelValueMJ * 1000);
      }
    }
    if (entity.heatingKW !== undefined) prototype.heatingEnergyKW = entity.heatingKW;
    if (energy?.fuelCategories?.length) prototype.fuelCategories = [...energy.fuelCategories];
    if (entity.surfaceConditions?.length) prototype.surfaceConditions = toConditions(entity.surfaceConditions);
    if (entity.baseProductivity !== undefined) prototype.baseProductivity = entity.baseProductivity;
    if (entity.beltSpeed !== undefined && beltTypes.has(type)) {
      prototype.beltCapacity = clean(entity.beltSpeed * ticksPerSecond * beltItemsPerTile);
    }
    // The engine measures an underground belt by the tiles between its ends, and an underground pipe by the prototype distance.
    if (entity.maxDistance !== undefined) prototype.maxUndergroundDistance = entity.maxDistance - 1;
    const tunnel = type === 'pipe-to-ground'
      ? entity.fluidBoxes?.flatMap(({ connections }) => connections).find(({ underground }) => underground !== undefined)
      : undefined;
    if (tunnel?.underground !== undefined) prototype.maxUndergroundDistance = tunnel.underground;
    const throughput = this.profile.inserterThroughput[id];
    if (throughput) {
      prototype.beltItemsPerSecond = throughput.belt;
      prototype.directItemsPerSecond = throughput.direct;
    }
    if (inserter?.maxBeltStackSize !== undefined) prototype.maxBeltStackSize = inserter.maxBeltStackSize;
    if (entity.pumpingSpeed !== undefined) prototype.fluidCapacity = clean(entity.pumpingSpeed * ticksPerSecond);
    if (pole) {
      prototype.powerSupplyRadius = pole.supplyAreaDistance;
      prototype.wireReach = pole.maxWireDistance;
    }
    if (fluidBoxes.length > 0) prototype.fluidBoxes = fluidBoxes;
    if (energy) prototype.energySourceType = energy.type;
    if (energy?.emissionsPerMinute) prototype.emissionsPerMinute = energy.emissionsPerMinute;
    const powerSource = this.powerSource(entity);
    if (powerSource) prototype.powerSource = powerSource;
    const { mining, heat, offshorePump, roboport, container } = entity;
    if (mining) {
      prototype.mining = {
        miningSpeed: mining.speed, resourceCategories: mining.resourceCategories, areaSize: mining.areaSize,
        ...(mining.dropTile && { dropTile: { ...mining.dropTile } })
      };
    }
    if (heat) {
      prototype.heat = {
        maxTemperature: heat.maxTemperature, specificHeatMJ: heat.specificHeatMJ, maxTransferMW: heat.maxTransferMW,
        ...(heat.minWorkingTemperature !== undefined && { minWorkingTemperature: heat.minWorkingTemperature }),
        connections: heat.connections.map((connection) => ({ ...connection }))
      };
      prototype.heatingRadius = 1;
    }
    if (offshorePump) {
      // `fluid_source_offset` is counted from the centre; the water tile is from the top-left tile at direction N.
      const [x, y] = offshorePump.fluidSourceOffset;
      prototype.offshorePump = { waterTile: { dx: Math.floor(width / 2 + x), dy: Math.floor(height / 2 + y) } };
    }
    if (roboport) {
      prototype.roboport = {
        logisticsRadius: roboport.logisticsRadius, constructionRadius: roboport.constructionRadius,
        chargingKW: roboport.chargingKW, chargingStations: roboport.chargingStations
      };
    }
    if (container) {
      prototype.container = { inventorySize: container.inventorySize, ...(container.logisticMode && { logisticMode: container.logisticMode }) };
    }
    const { turret, thruster, asteroidCollector, platformCargo } = entity;
    if (turret) {
      prototype.turret = {
        range: turret.range, ...(turret.minRange !== undefined && { minRange: turret.minRange }),
        shotsPerSecond: clean(ticksPerSecond / turret.cooldownTicks), ...(turret.ammoCategory && { ammoCategory: turret.ammoCategory })
      };
    }
    if (thruster) {
      const point = ({ fill, fluidPerTick, effectivity }: typeof thruster.min) =>
        ({ fill, fluidPerSecond: clean(fluidPerTick * ticksPerSecond), effectivity });
      prototype.thruster = {
        fuelFluidId: thruster.fuelFluid, oxidizerFluidId: thruster.oxidizerFluid,
        tankVolume: entity.fluidBoxes?.find(({ filter }) => filter === thruster.fuelFluid)?.volume ?? 0,
        min: point(thruster.min), max: point(thruster.max), exhaustTiles: thruster.exhaustTiles
      };
    }
    if (asteroidCollector) {
      const { inventorySize, areaSize, areaOffset, frontClearance, passiveKJPerTick, armKJPerTick, arms } = asteroidCollector;
      prototype.asteroidCollector = { inventorySize, areaSize, areaOffset, frontClearance };
      // Maximum consumption: all arms are moving.
      prototype.electricPowerKW = clean((passiveKJPerTick + armKJPerTick * arms) * ticksPerSecond);
    }
    if (platformCargo) prototype.platformCargo = { ...platformCargo };
    return { ...prototype, ...this.profile.legacyOverrides[id] };
  }

  /** Conditions that only planet `surfaceId` meets: every property it sets equals its value. */
  private surfaceIdentity(surfaceId: string): SurfaceCondition[] {
    const planet = this.dataset.planets?.find(({ id }) => id === surfaceId);
    if (!planet) throw new Error(`Profile ${this.profile.version} pins recipes to unknown planet ${surfaceId}`);
    return Object.entries(sortedRecord(planet.surfaceProperties)).map(([property, value]) => ({ property, min: value, max: value }));
  }

  /**
   * Default fuel of a burner building. A profile with `fuelItemIds` takes the fuel of the first category the building
   * accepts; without such fuel, `fuelItemId` if its category fits. A profile without `fuelItemIds` (vanilla) takes
   * `fuelItemId`.
   */
  private defaultFuel(categories: readonly string[] | undefined): string | undefined {
    const { fuelItemId, fuelItemIds } = this.profile.defaults;
    if (!fuelItemIds) return fuelItemId;
    for (const category of categories ?? []) {
      const fuel = fuelItemIds[category];
      if (fuel !== undefined) return fuel;
    }
    const known = fuelItemId === undefined ? undefined : this.fuelCategories.get(fuelItemId);
    return known === undefined || !categories || known.some((category) => categories.includes(category)) ? fuelItemId : undefined;
  }

  /** An energy source reduced to powers. A shape that `PowerSourceProfile` does not describe gives undefined. */
  private powerSource({ type, energy, generator, boiler, solar, reactor }: DatasetEntity): PowerSourceProfile | undefined {
    if (generator) {
      const fluid = generator.fluid === undefined ? undefined : this.fluids.get(generator.fluid);
      const fluidPerSecond = clean(generator.fluidUsagePerTick * ticksPerSecond);
      let maxOutputKW = generator.maxPowerOutputKW;
      // The `GeneratorPrototype::maximum_temperature` formula from the game's prototype-api.
      if (maxOutputKW === undefined && !generator.burnsFluid && fluid?.defaultTemperature !== undefined) {
        const top = Math.min(fluid.maxTemperature ?? fluid.defaultTemperature, generator.maximumTemperature);
        maxOutputKW = clean((top - fluid.defaultTemperature) * fluidPerSecond * (fluid.heatCapacityKJ ?? 1) * generator.effectivity);
      }
      if (maxOutputKW === undefined) return;
      return {
        kind: 'fluid-generator', ...(generator.fluid && { fluidId: generator.fluid }), fluidPerSecond,
        maximumTemperature: generator.maximumTemperature, effectivity: generator.effectivity, maxOutputKW
      };
    }
    if (boiler) {
      // A boiler with an output filter turns the input fluid into the output one and heats it from the default temperature.
      const heated = this.fluids.get(boiler.outputFluid ?? boiler.inputFluid ?? '');
      const perUnitKJ = heated?.defaultTemperature === undefined ? 0
        : (boiler.targetTemperature - heated.defaultTemperature) * (heated.heatCapacityKJ ?? 1);
      return {
        kind: 'fluid-heater', consumptionKW: boiler.consumptionKW,
        ...(boiler.inputFluid && { inputFluidId: boiler.inputFluid }),
        ...(boiler.outputFluid && { outputFluidId: boiler.outputFluid }),
        targetTemperature: boiler.targetTemperature,
        outputFluidPerSecond: perUnitKJ > 0 ? clean(boiler.consumptionKW / perUnitKJ) : 0
      };
    }
    if (solar) {
      const defaults = this.dataset.surfacePropertyDefaults ?? {};
      const planet = this.dataset.planets?.find(({ id }) => id === this.profile.surface);
      const base = defaults[solar.property];
      const value = planet?.surfaceProperties[solar.property] ?? base;
      const surfaceMultiplier = base && value !== undefined ? clean(value / base) : 1;
      const dayNightAverage = this.profile.solarDayAverage ?? 1;
      return {
        kind: 'solar', peakKW: solar.productionKW, surfaceMultiplier, dayNightAverage,
        averageKW: clean(solar.productionKW * surfaceMultiplier * dayNightAverage)
      };
    }
    if (reactor) return { kind: 'reactor', heatOutputKW: reactor.consumptionKW, neighbourBonus: reactor.neighbourBonus };
    if (type === 'accumulator' && energy?.bufferMJ !== undefined) {
      return {
        kind: 'accumulator', bufferMJ: energy.bufferMJ,
        inputFlowKW: energy.inputFlowLimitKW ?? 0, outputFlowKW: energy.outputFlowLimitKW ?? 0
      };
    }
    return undefined;
  }

  getRecipe(id: string): RecipePrototype {
    const recipe = this.recipes.get(id) ?? this.spoilageRecipes.get(id);
    if (!recipe) throw new Error(`Unknown recipe: ${id}`);
    return recipe;
  }

  getRecipesProducing(itemId: string): RecipePrototype[] {
    return [...this.producers.get(itemId) ?? []];
  }

  getMachinesForRecipe(recipe: RecipePrototype): readonly EntityPrototype[] {
    const categories = [recipe.category, ...recipe.additionalCategories ?? []];
    const key = categories.join('\n');
    let machines = this.machinesByCategories.get(key);
    if (!machines) {
      machines = this.machines.filter(({ craftingCategories }) => craftingCategories!.some((category) => categories.includes(category)));
      this.machinesByCategories.set(key, machines);
    }
    return machines;
  }

  getRawInputWeight(itemId: string): number {
    return this.pumpable.has(itemId) ? 0 : 1;
  }

  getEntity(id: string): EntityPrototype {
    const entity = this.entities.get(id) ?? this.stops.get(id);
    if (!entity) throw new Error(`Unknown entity prototype: ${id}`);
    return entity;
  }

  getModuleEffects(itemId: string): ModuleEffects | undefined {
    return this.modules.get(itemId);
  }

  getModuleEffectsOfQuality(itemId: string, quality: string): ModuleEffects | undefined {
    const base = this.modules.get(itemId);
    if (!base || !quality || quality === 'normal') return base;
    const key = `${itemId}|${quality}`;
    const cached = this.modulesByQuality.get(key);
    if (cached) return cached;
    const q = this.qualities.get(quality);
    if (!q) throw new Error(`Unknown quality: ${quality}`);
    if (q.level === 0) return base;
    const mult = 1 + 0.3 * q.level;
    // Matches live Factorio 2.1.25 probe (`tests/fixtures/quality.json`): only beneficial effects scale.
    const scaled: ModuleEffects = {
      speed: base.speed > 0 ? clean(base.speed * mult) : base.speed,
      productivity: base.productivity > 0 ? clean(base.productivity * mult) : base.productivity,
      consumption: base.consumption < 0 ? Math.max(-0.8, clean(base.consumption * mult)) : base.consumption,
      ...(base.quality !== undefined && { quality: base.quality > 0 ? clean(base.quality * mult) : base.quality })
    };
    this.modulesByQuality.set(key, scaled);
    return scaled;
  }

  getQuality(id: string): QualityPrototype | undefined { return this.qualities.get(id); }

  listQualities(): readonly QualityPrototype[] { return [...this.visibleQualities]; }

  getEntityOfQuality(id: string, quality: string): EntityPrototype {
    const base = this.getEntity(id);
    if (!quality || quality === 'normal') return base;
    const key = `${id}|${quality}`;
    const cached = this.entitiesByQuality.get(key);
    if (cached) return cached;
    const q = this.qualities.get(quality);
    if (!q) throw new Error(`Unknown quality: ${quality}`);
    if (q.level === 0) return base;
    const mult = 1 + 0.3 * q.level;
    const next: EntityPrototype = { ...base };
    if (base.craftingSpeed !== undefined) next.craftingSpeed = clean(base.craftingSpeed * mult);
    if (base.powerSupplyRadius !== undefined) next.powerSupplyRadius = Math.min(64, clean(base.powerSupplyRadius + q.level));
    if (base.wireReach !== undefined) next.wireReach = Math.min(64, clean(base.wireReach + 2 * q.level));
    if (base.beaconProfile) {
      const bonus = base.beaconProfile.distributionEffectivityBonusPerQualityLevel ?? 0;
      next.beaconProfile = {
        ...base.beaconProfile,
        distributionEffectivity: clean(base.beaconProfile.distributionEffectivity + q.level * bonus)
      };
      const powerMult = q.multipliers?.beacon_power_usage;
      if (base.electricPowerKW !== undefined && powerMult !== undefined) {
        next.electricPowerKW = clean(base.electricPowerKW * powerMult);
      }
    }
    if (base.category === 'inserter') {
      if (base.beltItemsPerSecond !== undefined) next.beltItemsPerSecond = clean(base.beltItemsPerSecond * mult);
      if (base.directItemsPerSecond !== undefined) next.directItemsPerSecond = clean(base.directItemsPerSecond * mult);
    }
    this.entitiesByQuality.set(key, next);
    return next;
  }

  getFuelValueMJ(itemId: string): number | undefined {
    return this.fuelValues.get(itemId);
  }

  getFuelCategories(itemId: string): readonly string[] | undefined {
    return this.fuelCategories.get(itemId);
  }

  getSpace(): SpaceProfile | undefined { return this.space; }

  getAmmo(itemId: string): AmmoProfile | undefined { return this.ammo.get(itemId); }

  listAmmo(): readonly string[] { return [...this.ammo.keys()]; }

  getSurface(id: string): SurfacePrototype | undefined { return this.surfaces.get(id); }

  listSurfaces(): readonly SurfacePrototype[] { return [...this.surfaces.values()]; }

  getSpoilage(itemId: string): ItemSpoilage | undefined { return this.spoilage.get(itemId); }
  getStackSize(itemId: string): number | undefined { return this.stackSizes.get(itemId); }
  getRecyclingRecipe(itemId: string): RecipePrototype | undefined { return this.recyclingByInput.get(itemId); }

  listSpoilageSteps(): readonly RecipePrototype[] { return [...this.spoilageRecipes.values()]; }

  private belt(tier: BeltTier) {
    const belt = this.belts[beltTiers.indexOf(tier)];
    if (!belt) throw new Error(`Belt tier ${tier} is not available in ${this.version}`);
    return belt;
  }

  getBeltThroughput(tier: BeltTier): number { return this.belt(tier).throughput; }
  getBeltEntityId(tier: BeltTier): string { return this.belt(tier).belt; }

  getUndergroundBeltEntityId(tier: BeltTier): string {
    const { underground } = this.belt(tier);
    if (!underground) throw new Error(`Belt tier ${tier} has no underground belt in ${this.version}`);
    return underground;
  }

  getSplitterEntityId(tier: BeltTier): string {
    const { splitter } = this.belt(tier);
    if (!splitter) throw new Error(`Belt tier ${tier} has no splitter in ${this.version}`);
    return splitter;
  }

  getTechnology(id: string): TechnologyPrototype | undefined {
    return this.technologies.get(id);
  }

  listTechnologies(): readonly TechnologyPrototype[] { return [...this.technologies.values()]; }

  getTechnologiesUnlockingRecipe(recipeId: string): readonly TechnologyPrototype[] {
    return [...this.unlockers.get(recipeId) ?? []];
  }

  getRequiredTechnologies(id: string): readonly TechnologyPrototype[] {
    const cached = this.requiredTechnologies.get(id);
    if (cached) return cached;
    // Depth-first traversal in `prerequisites` order: a technology enters the list after all of its prerequisites.
    const order: TechnologyPrototype[] = [];
    const seen = new Set<string>([id]);
    const visit = (technologyId: string) => {
      for (const prerequisite of this.technologies.get(technologyId)?.prerequisites ?? []) {
        if (seen.has(prerequisite)) continue;
        seen.add(prerequisite);
        visit(prerequisite);
        const technology = this.technologies.get(prerequisite);
        if (technology) order.push(technology);
      }
    };
    visit(id);
    this.requiredTechnologies.set(id, order);
    return order;
  }

  isRecipeEnabledAtStart(recipeId: string): boolean {
    return this.startRecipes.has(recipeId);
  }

  /** All recipes of the dataset, including disabled ones and pseudo-recipes. */
  listRecipes(): RecipePrototype[] { return [...this.recipes.values()]; }
  listEntities(): EntityPrototype[] { return [...this.entities.values()]; }

  getRailway(id: string): RailwayPrototype | undefined { return this.railways.get(id); }

  listRailways(): readonly RailwayPrototype[] { return [...this.railways.values()]; }

  listModules(): readonly ModulePrototype[] { return [...this.moduleList]; }

  getResource(id: string): ResourcePrototype | undefined { return this.resources.get(id); }

  listResources(): readonly ResourcePrototype[] { return [...this.resources.values()]; }

  listRobots(): readonly RobotPrototype[] { return [...this.robots]; }

  /**
   * Sum of numeric modifiers `effectType` over the researched technologies. A level in the dataset is a separate
   * technology (`mining-productivity-1`…`-3`), so each named technology gives one level. An infinite technology
   * (`maxLevel: 'infinite'`, e.g. `mining-productivity-4`) is a single entry with the effect of one level: a set of IDs
   * does not say how many of its levels are researched, so it counts as one. Flags (`modifier: true`) are not summed.
   */
  getResearchBonus(effectType: string, researched: ReadonlySet<string>, target?: string): number {
    let total = 0;
    // Traversal in dataset order, not set order: the sum does not depend on the order IDs were added.
    for (const technology of this.technologies.values()) {
      if (!researched.has(technology.id)) continue;
      for (const effect of technology.effects ?? []) {
        if (effect.type === effectType && (target === undefined || effect.target === target) && typeof effect.modifier === 'number') {
          total += effect.modifier;
        }
      }
    }
    return clean(total);
  }
}
