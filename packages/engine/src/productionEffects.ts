import type {
  BeaconProfile, BlueprintInsertPlan, EntityPrototype, IGameDataCatalog, ModuleEffects, ModulePreset, ModulePrototype,
  PlacedEntity, RecipePrototype, RecipeResult, SpatialBlueprintIR
} from '@fbs/ir';
import { getEntityFootprint } from './grid/tileGrid.js';
import { entityPrototype } from './entityQuality.js';
import { researchLevelsOf } from './constraints/researchCatalog.js';
import { researchProductivity } from './constraints/technologyLevels.js';

function modulePlan(prototype: EntityPrototype, itemId: string): BlueprintInsertPlan[] | undefined {
  if (!prototype.moduleSlots || prototype.moduleInventory === undefined) return;
  const inventory = prototype.moduleInventory;
  return [{ id: { name: itemId }, items: {
    in_inventory: Array.from({ length: prototype.moduleSlots }, (_, stack) => ({ inventory, stack }))
  } }];
}

/** Preset modules and beacon chosen from the catalog (`presetModules`). */
export interface PresetModules {
  /** The module in machine slots for each preset with modules; `undefined` - the catalog has none such. */
  readonly machineModules: Readonly<Record<Exclude<ModulePreset, 'none'>, string | undefined>>;
  /** ID of the beacon entity for `beaconed-t3`. */
  readonly beaconEntityId?: string;
  /** The module in beacon slots. */
  readonly beaconModule?: string;
}

const presetModuleCache = new WeakMap<IGameDataCatalog, PresetModules>();

/** The module of the lowest or highest tier; a tie by tier goes to the first in catalog order. */
function byTier(modules: readonly ModulePrototype[], highest: boolean): string | undefined {
  let best: ModulePrototype | undefined;
  for (const module of modules) {
    if (!best || (highest ? module.tier > best.tier : module.tier < best.tier)) best = module;
  }
  return best?.itemId;
}

/**
 * Preset modules and beacon from the catalog, without prototype IDs. The selection rule:
 * - machine module: a `listModules()` module with a positive productivity effect: `prod-only` takes the lowest tier,
 *   `beaconed-t3` the highest (1 and 3 in vanilla);
 * - beacon: the first entity in `listEntities()` order with a `beaconProfile` and module slots;
 * - beacon module: a module with a positive speed effect and no productivity (a beacon does not transmit it), highest tier.
 * A tie by tier goes to the first in catalog order, so the choice is deterministic. A catalog without `listModules` or
 * `listEntities` gives no modules or beacon: preset machines stand without them. The hand-written catalogs of
 * `packages/data` have both methods.
 * The choice is cached per catalog instance: the entity list is copied on every call.
 */
export function presetModules(catalog: IGameDataCatalog): PresetModules {
  const cached = presetModuleCache.get(catalog);
  if (cached) return cached;
  const modules = catalog.listModules?.() ?? [];
  const productivity = modules.filter(({ effects }) => effects.productivity > 0);
  const speed = modules.filter(({ effects }) => effects.speed > 0 && effects.productivity <= 0);
  const beacon = catalog.listEntities?.().find(({ beaconProfile, moduleSlots }) => beaconProfile && moduleSlots);
  const beaconModule = beacon ? byTier(speed, true) : undefined;
  const chosen: PresetModules = {
    machineModules: { 'prod-only': byTier(productivity, false), 'beaconed-t3': byTier(productivity, true) },
    ...(beacon && { beaconEntityId: beacon.id }),
    ...(beaconModule !== undefined && { beaconModule })
  };
  presetModuleCache.set(catalog, chosen);
  return chosen;
}

/** The same prototype for planning, stamp eligibility and placement. */
export function presetBeacon(catalog: IGameDataCatalog): EntityPrototype | undefined {
  const { beaconEntityId } = presetModules(catalog);
  return beaconEntityId === undefined ? undefined : catalog.getEntity(beaconEntityId);
}

/** Building a plan with positive coverage must never silently omit the planned beacon. */
export function requirePresetBeacon(catalog: IGameDataCatalog): EntityPrototype {
  const beacon = presetBeacon(catalog);
  if (!beacon?.beaconProfile) throw new Error('Missing beacon transmission profile');
  return beacon;
}

export function productionLoadout(
  catalog: IGameDataCatalog, machine: EntityPrototype, recipe: RecipePrototype, preset: ModulePreset = 'none'
) {
  const { machineModules, beaconEntityId } = presetModules(catalog);
  const beaconCount = preset === 'beaconed-t3' && !!machine.moduleSlots && beaconEntityId !== undefined ? 1 : 0;
  const module = preset === 'none' ? undefined : machineModules[preset];
  const items = module !== undefined && recipe.allowProductivity ? modulePlan(machine, module) : undefined;
  return { items, beaconCount };
}

/** The best speed module in all machine slots: for recipes closed to productivity, in rows with beacons. */
export function speedItems(catalog: IGameDataCatalog, machine: EntityPrototype) {
  const { beaconModule } = presetModules(catalog);
  return beaconModule === undefined ? undefined : modulePlan(machine, beaconModule);
}

/** Modules in the slots of beacon `prototype` (the same module as in `plannedMachineEffects`). */
export function beaconItems(catalog: IGameDataCatalog, prototype: EntityPrototype) {
  const { beaconModule } = presetModules(catalog);
  return beaconModule === undefined ? undefined : modulePlan(prototype, beaconModule);
}

/**
 * What the player needs for a module preset: module items (in machines and beacons) and the beacon entity.
 * The list mirrors `productionLoadout` and `plannedMachineEffects`, so research constraints check exactly what the engine
 * will place.
 */
export function modulePresetRequirements(
  catalog: IGameDataCatalog, preset: ModulePreset = 'none'
): { moduleItems: string[]; beaconEntityId?: string } {
  if (preset === 'none') return { moduleItems: [] };
  const { machineModules, beaconEntityId, beaconModule } = presetModules(catalog);
  const machineModule = machineModules[preset];
  const moduleItems = machineModule === undefined ? [] : [machineModule];
  if (preset === 'prod-only') return { moduleItems };
  if (beaconModule !== undefined) moduleItems.push(beaconModule);
  return { moduleItems, ...(beaconEntityId !== undefined && { beaconEntityId }) };
}

/** Effects of the modules in an entity's slots: each slot counts once, a foreign inventory does not. */
export function sumModules(catalog: IGameDataCatalog, prototype: EntityPrototype, plans?: readonly BlueprintInsertPlan[]): ModuleEffects {
  const total = { speed: 0, productivity: 0, consumption: 0 };
  const occupied = new Set<number>();
  for (const plan of plans ?? []) {
    const quality = plan.id.quality;
    const effect = quality && quality !== 'normal' && catalog.getModuleEffectsOfQuality
      ? catalog.getModuleEffectsOfQuality(plan.id.name, quality)
      : catalog.getModuleEffects?.(plan.id.name);
    if (!effect) continue;
    for (const { inventory, stack } of plan.items.in_inventory ?? []) {
      if (inventory !== prototype.moduleInventory || !Number.isInteger(stack)
        || stack < 0 || stack >= (prototype.moduleSlots ?? 0) || occupied.has(stack)) continue;
      occupied.add(stack);
      total.speed += effect.speed;
      total.productivity += effect.productivity;
      total.consumption += effect.consumption;
    }
  }
  return total;
}

/** Error of the game's table: it truncates the multiplier to 4 digits (`0.3535` for 8 beacons against the exact `0.35355`). */
const profileTableRounding = 1e-4;
const profileShapes = new WeakMap<BeaconProfile, readonly number[] | null>();

/**
 * The profile table, if it does not match the formula `n^-diminishingExponent`. A table that is only a rounding of the
 * formula (vanilla: `1/√n` to 4 digits) gives `undefined`: the engine computes the exact formula and blueprint bytes are
 * the same. The table is used only as the source of the profile shape of a dataset where the formula differs.
 */
function profileShape(profile: BeaconProfile): readonly number[] | undefined {
  const table = profile.profile;
  if (!table?.length) return undefined;
  let shape = profileShapes.get(profile);
  if (shape === undefined) {
    const rounded = table.every((value, index) =>
      Math.abs(value - (index + 1) ** -profile.diminishingExponent) < profileTableRounding);
    shape = rounded ? null : table;
    profileShapes.set(profile, shape);
  }
  return shape ?? undefined;
}

/**
 * Share of one beacon's module effect when `count` beacons cover a machine. Beyond the profile table the game takes its
 * last element.
 */
export function beaconTransmission(profile: BeaconProfile, count: number): number {
  if (count <= 0) return 0;
  const shape = profileShape(profile);
  if (!shape) return profile.distributionEffectivity / count ** profile.diminishingExponent;
  return profile.distributionEffectivity * shape[Math.min(count, shape.length) - 1]!;
}

interface BeaconEffects {
  profile: BeaconProfile;
  effects: ModuleEffects;
}

/** Default `RecipePrototype::maximum_productivity`: no Space Age 2.1.25 recipe changes it. */
export const maximumProductivity = 3;

/** Lower bound of `EffectReceiver::productivity_limits` of a crafting machine. */
export const productivityLowLimit = -0.8;

/**
 * Total machine productivity per `prototype-api` 2.1.25 (`EffectReceiver::productivity_limits`): the built-in bonus of
 * the machine (`EffectReceiver::base_effect`, `EntityPrototype.baseProductivity`) plus modules and beacons, limited from
 * below by `productivity_limits.low = -0.8`; then the research bonus of the recipe is added (`research`,
 * `change-recipe-productivity` × level), and the sum is clamped to zero from below and to
 * `RecipePrototype::maximum_productivity` (3 by default) from above. A recipe closed to productivity takes the same
 * without modules and beacons (`moduleProductivity = 0`), see `recipeProductivity`.
 */
export function totalProductivity(machine: EntityPrototype, moduleProductivity: number, research = 0): number {
  const limited = Math.max(productivityLowLimit, (machine.baseProductivity ?? 0) + moduleProductivity);
  return Math.min(maximumProductivity, Math.max(0, limited + research));
}

/** `research` is the recipe's productivity from research (`researchProductivity`); 0 by default. */
export function machineEffects(
  catalog: IGameDataCatalog, machine: EntityPrototype, items?: readonly BlueprintInsertPlan[],
  beacons: readonly BeaconEffects[] = [], research = 0
) {
  const effects = sumModules(catalog, machine, items);
  for (const { profile, effects: transmitted } of beacons) {
    const transmission = beaconTransmission(profile, beacons.length);
    effects.speed += transmitted.speed * transmission;
    effects.consumption += transmitted.consumption * transmission;
  }
  const closedRecipe = totalProductivity(machine, 0, research);
  return {
    craftingSpeed: (machine.craftingSpeed ?? 1) * Math.max(0.2, 1 + effects.speed),
    productivity: totalProductivity(machine, effects.productivity, research),
    consumption: Math.max(0.2, 1 + effects.consumption),
    /**
     * Productivity of a recipe closed to it (no `allowProductivity`): the machine's built-in bonus and research, without
     * modules and beacons, with the same limits (`recipeProductivity`). The field exists only with a positive value: vanilla
     * has no machine bonus, and no research without `constraints.technologyLevels`, so there the effects object lacks it.
     */
    ...(closedRecipe > 0 && { closedRecipeProductivity: closedRecipe })
  };
}

/**
 * The productivity a recipe gets in a machine: all of it (`productivity`) if the recipe accepts it; otherwise the
 * machine's built-in bonus and research (`closedRecipeProductivity`). Per `prototype-api` 2.1.25 `allow_productivity` is
 * one of the recipe's module effect restrictions (`allow_speed`, `allow_consumption`…, message
 * `item-limitation.productivity-effect`, `LuaRecipePrototype::allowed_effects` - "allowed module effects"), and
 * `EffectTypeLimitation` restricts module and beacon effects. `EffectReceiver::base_effect` and
 * `change-recipe-productivity` are not modules: the game gives +50 % on the `electromagnetic-plant` recipe in an
 * electromagnetic plant (stand `fulgora-em-1.01-stacked`, 1.500/s against 1.010/s) and research on `scrap-recycling`.
 * Without a machine bonus and research it is `allowProductivity ? productivity : 0`.
 */
export function recipeProductivity(
  recipe: Pick<RecipePrototype, 'allowProductivity'>, effects: { productivity: number; closedRecipeProductivity?: number }
): number {
  return recipe.allowProductivity ? effects.productivity : effects.closedRecipeProductivity ?? 0;
}

export function plannedMachineEffects(
  catalog: IGameDataCatalog, machine: EntityPrototype, items: BlueprintInsertPlan[] | undefined, beaconCount: number, research = 0
) {
  const beacons: BeaconEffects[] = [];
  if (beaconCount > 0) {
    const prototype = requirePresetBeacon(catalog);
    const profile = prototype.beaconProfile!;
    const effects = sumModules(catalog, prototype, beaconItems(catalog, prototype));
    for (let i = 0; i < beaconCount; i++) beacons.push({ profile, effects });
  }
  return machineEffects(catalog, machine, items, beacons, research);
}

export function productiveAmount(result: RecipeResult, productivity: number): number {
  return result.amount + Math.max(0, result.amount - (result.ignoredByProductivity ?? 0)) * Math.min(3, productivity);
}

/**
 * Recalculate module transmission from occupied tiles, including edge machines. The productivity of the recipe from
 * research comes from the technology levels the catalog carries (`ResearchCatalog`); without them it is 0.
 * The recipe is the entity's own unless the caller resolves another (a furnace or a lab takes the recipe of its plan).
 */
export function spatialMachineEffects(bp: SpatialBlueprintIR, catalog: IGameDataCatalog) {
  const levels = researchLevelsOf(catalog);
  const beacons = bp.entities.flatMap((entity) => {
    const prototype = entityPrototype(catalog, entity);
    if (!prototype.beaconProfile) return [];
    const profile = prototype.beaconProfile;
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const radius = profile.supplyRadius;
    return [{
      profile, effects: sumModules(catalog, prototype, entity.items),
      left: entity.tx - radius, right: entity.tx + width + radius,
      top: entity.ty - radius, bottom: entity.ty + height + radius
    }];
  });
  return (entity: PlacedEntity, recipeId: string | undefined = entity.recipeId) => {
    const prototype = entityPrototype(catalog, entity);
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const covering = prototype.moduleSlots ? beacons.filter(({ left, right, top, bottom }) =>
      entity.tx < right && entity.tx + width > left && entity.ty < bottom && entity.ty + height > top
    ) : [];
    const research = researchProductivity(levels, catalog, recipeId);
    return { ...machineEffects(catalog, prototype, entity.items, covering, research), beaconCount: covering.length };
  };
}
