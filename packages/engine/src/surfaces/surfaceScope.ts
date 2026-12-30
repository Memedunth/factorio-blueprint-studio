import type { EntityPrototype, IGameDataCatalog, RecipePrototype, SurfaceCondition, SurfacePrototype } from '@fbs/ir';
import { burnerFuelItemId } from '../solvers/machineSelection.js';
import { isSpoilageStep, spoilageStepsProducing } from './spoilage.js';

/**
 * The conditions are met if the value of every surface property lies within the condition's bounds. A property that the
 * surface does not know even among the default values does not meet the condition. This is the engine's own
 * implementation (`packages/engine` does not import `packages/data`); the rule is the same as in
 * `meetsSurfaceConditions` of `packages/data`.
 */
export function meetsSurfaceConditions(
  properties: Readonly<Record<string, number>>, conditions: readonly SurfaceCondition[] | undefined
): boolean {
  return (conditions ?? []).every(({ property, min, max }) => {
    const value = properties[property];
    return value !== undefined && (min === undefined || value >= min) && (max === undefined || value <= max);
  });
}

/** What is missing to produce an item on a surface: the shortest list among the data set's routes. */
export interface SurfaceShortfall {
  /** Raw materials the surface does not give (deposits, pump, gathered) and the request does not supply (`suppliedItems`). */
  rawMaterials: string[];
  /** Recipes whose surface conditions are not met here. */
  forbiddenRecipes: string[];
  /** Machines that cannot be placed here (no machine of the recipe is allowed). */
  forbiddenMachines: string[];
  /** No recipe of the item has a machine in the catalog: the surface is not the reason here. */
  noRoute: boolean;
}

export interface SurfaceScopeOptions {
  /** Items the request delivers ready-made (`options.suppliedItems`): they are raw material on this surface too. */
  supplied?: ReadonlySet<string>;
  /** The request fuel (`options.fuelItemId`): a burner machine that accepts it burns it. */
  fuelItemId?: string;
}

interface Explanation {
  rawMaterials: Set<string>;
  forbiddenRecipes: Set<string>;
  forbiddenMachines: Set<string>;
}

const amountOf = (entries: readonly { itemId: string; amount: number }[], itemId: string) =>
  entries.reduce((sum, entry) => sum + (entry.itemId === itemId ? entry.amount : 0), 0);

/**
 * Ingredients a recipe must get from outside: all except catalysts of which the recipe returns no less than it takes
 * (`pentapod-egg`, `iron-bacteria-cultivation`, `kovarex-enrichment-process` for `uranium-235`). The LP keeps such a
 * cycle by itself, without import; in the game the seed comes from the map or another recipe.
 */
export function externalIngredients(recipe: RecipePrototype): RecipePrototype['ingredients'] {
  return recipe.ingredients.filter(({ itemId, amount }) => amountOf(recipe.results, itemId) < amount);
}

/** Results of which a recipe gives more than it takes: only these it really produces. */
export function netResults(recipe: RecipePrototype): string[] {
  return [...new Set(recipe.results.map(({ itemId }) => itemId))]
    .filter((itemId) => amountOf(recipe.results, itemId) > amountOf(recipe.ingredients, itemId));
}

const emptyExplanation = (): Explanation => ({ rawMaterials: new Set(), forbiddenRecipes: new Set(), forbiddenMachines: new Set() });
const cost = ({ rawMaterials, forbiddenRecipes, forbiddenMachines }: Explanation) =>
  rawMaterials.size + forbiddenRecipes.size + forbiddenMachines.size;

/**
 * What one surface allows. Raw materials are the results of the surface's deposits (`SurfacePrototype.resourceIds`), its
 * pump fluids (`pumpableFluidIds`), what is gathered on it (`gatheredItemIds`) and supplied items. Producers of an item
 * are the catalog recipes and after them the spoilage steps (`listSpoilageSteps`): such a step has no machine or
 * conditions and is usable as soon as its item is produced. A machine is allowed if its surface conditions are met and,
 * for a burner machine, its fuel is produced here. A recipe is usable if its conditions are met, there is an allowed
 * machine and every ingredient, except a catalyst of which the recipe returns no less (`externalIngredients`), is
 * produced. A recipe produces only those results of which it gives more than it takes. The set of producible items is
 * the least fixed point over the item's closure in the data set's recipes (together with machine fuel), so it does not
 * depend on the order of requests.
 */
export class SurfaceScope {
  /** Items the surface gives without a recipe: results of its deposits, pump fluids and gathered items. */
  readonly sources: ReadonlySet<string>;
  readonly supplied: ReadonlySet<string>;
  private readonly fuelItemId: string | undefined;
  private readonly items = new Set<string>();
  private readonly recipes = new Map<string, RecipePrototype>();
  private producible = new Set<string>();
  private readonly machineCache = new Map<string, readonly EntityPrototype[]>();
  private readonly producerCache = new Map<string, RecipePrototype[]>();
  private readonly fuelCache = new Map<string, string | undefined>();
  private foreignSources: ReadonlySet<string> | undefined;

  constructor(readonly base: IGameDataCatalog, readonly surface: SurfacePrototype, options: SurfaceScopeOptions = {}) {
    const deposits = new Set(surface.resourceIds);
    const sources = new Set<string>();
    for (const resource of base.listResources?.() ?? []) {
      if (deposits.has(resource.id)) for (const { itemId } of resource.results) sources.add(itemId);
    }
    for (const id of surface.pumpableFluidIds) sources.add(id);
    for (const id of surface.gatheredItemIds ?? []) sources.add(id);
    this.sources = sources;
    this.supplied = options.supplied ?? new Set();
    this.fuelItemId = options.fuelItemId;
  }

  meets(conditions: readonly SurfaceCondition[] | undefined): boolean {
    return meetsSurfaceConditions(this.surface.properties, conditions);
  }

  /** Raw material of this surface or a supplied item. */
  isRaw(itemId: string): boolean {
    return this.sources.has(itemId) || this.supplied.has(itemId);
  }

  /** The fuel of a burner machine (`burnerFuelItemId`); `undefined` means the machine is not a burner. */
  private fuel(machine: EntityPrototype): string | undefined {
    if (!this.fuelCache.has(machine.id)) {
      this.fuelCache.set(machine.id, burnerFuelItemId(machine, this.base, this.fuelItemId));
    }
    return this.fuelCache.get(machine.id);
  }

  /** Catalog recipes that give the item, followed by spoilage steps (catalog and profile order). */
  private producers(itemId: string): readonly RecipePrototype[] {
    const steps = spoilageStepsProducing(itemId, this.base);
    const recipes = this.base.getRecipesProducing(itemId);
    return steps.length ? [...recipes, ...steps] : recipes;
  }

  private needsFuel(machine: EntityPrototype): boolean {
    return machine.burnerPowerKW !== undefined;
  }

  /** Machines of the recipe that can be placed here (regardless of fuel), in catalog order. */
  placeableMachines(recipe: RecipePrototype): readonly EntityPrototype[] {
    return this.base.getMachinesForRecipe(recipe).filter(({ surfaceConditions }) => this.meets(surfaceConditions));
  }

  private machineUsable(machine: EntityPrototype, producible: ReadonlySet<string>): boolean {
    if (!this.needsFuel(machine)) return true;
    const fuel = this.fuel(machine);
    return fuel !== undefined && producible.has(fuel);
  }

  private explore(itemId: string): void {
    if (this.items.has(itemId)) return;
    const queue = [itemId];
    this.items.add(itemId);
    const push = (id: string) => {
      if (this.items.has(id)) return;
      this.items.add(id);
      queue.push(id);
    };
    while (queue.length) {
      const next = queue.shift()!;
      if (this.supplied.has(next)) continue;
      for (const recipe of this.producers(next)) {
        if (this.recipes.has(recipe.id)) continue;
        this.recipes.set(recipe.id, recipe);
        for (const { itemId: id } of [...recipe.ingredients, ...recipe.results]) push(id);
        for (const machine of this.placeableMachines(recipe)) {
          const fuel = this.needsFuel(machine) ? this.fuel(machine) : undefined;
          if (fuel !== undefined) push(fuel);
        }
      }
    }
    // The least fixed point over all known recipes: the result does not depend on the order of requests.
    const producible = new Set([...this.items].filter((id) => this.isRaw(id)));
    for (let changed = true; changed;) {
      changed = false;
      for (const recipe of this.recipes.values()) {
        const results = netResults(recipe);
        if (results.every((id) => producible.has(id))) continue;
        if (!this.meets(recipe.surfaceConditions)) continue;
        if (!externalIngredients(recipe).every(({ itemId: id }) => producible.has(id))) continue;
        if (!isSpoilageStep(recipe, this.base)
          && !this.placeableMachines(recipe).some((machine) => this.machineUsable(machine, producible))) continue;
        for (const id of results) {
          if (producible.has(id)) continue;
          producible.add(id);
          changed = true;
        }
      }
    }
    this.producible = producible;
  }

  isProducible(itemId: string): boolean {
    this.explore(itemId);
    return this.producible.has(itemId);
  }

  /** Machines of the recipe allowed here: surface conditions are met, the burner machine's fuel is produced. Catalog order. */
  allowedMachines(recipe: RecipePrototype): readonly EntityPrototype[] {
    let machines = this.machineCache.get(recipe.id);
    if (!machines) {
      machines = this.meets(recipe.surfaceConditions)
        ? this.placeableMachines(recipe).filter((machine) => {
          if (!this.needsFuel(machine)) return true;
          const fuel = this.fuel(machine);
          return fuel !== undefined && this.isProducible(fuel);
        })
        : [];
      this.machineCache.set(recipe.id, machines);
    }
    return machines;
  }

  /** Recipes of the item usable here, in catalog order. A supplied item has no recipes. */
  usableProducers(itemId: string): RecipePrototype[] {
    let list = this.producerCache.get(itemId);
    if (!list) {
      list = this.supplied.has(itemId) ? [] : this.producers(itemId).filter((recipe) =>
        (isSpoilageStep(recipe, this.base) || this.allowedMachines(recipe).length > 0)
        && externalIngredients(recipe).every(({ itemId: id }) => this.isProducible(id)));
      this.producerCache.set(itemId, list);
    }
    return [...list];
  }

  /** Items the catalog gives without a recipe on some surface: results of all deposits and free fluids. */
  private isForeignSource(itemId: string): boolean {
    if (!this.foreignSources) {
      const all = new Set<string>();
      for (const { results } of this.base.listResources?.() ?? []) for (const { itemId: id } of results) all.add(id);
      for (const surface of this.base.listSurfaces?.() ?? []) {
        for (const id of [...surface.pumpableFluidIds, ...surface.gatheredItemIds ?? []]) all.add(id);
      }
      this.foreignSources = all;
    }
    return this.foreignSources.has(itemId) || this.base.getRawInputWeight?.(itemId) === 0;
  }

  /**
   * Why an item cannot be produced here: among the data set's routes the one missing the least is taken (raw materials,
   * forbidden recipes and machines together), ties are broken by order (raw material first, then catalog recipes).
   * Ingredients and fuel are explained the same way, recursively; the explanation is cached within one call.
   */
  shortfall(itemId: string): SurfaceShortfall {
    const found = this.explain(itemId, new Set(), new Map());
    return {
      rawMaterials: [...found?.rawMaterials ?? []],
      forbiddenRecipes: [...found?.forbiddenRecipes ?? []],
      forbiddenMachines: [...found?.forbiddenMachines ?? []],
      noRoute: !found
    };
  }

  private explain(itemId: string, visiting: ReadonlySet<string>, memo: Map<string, Explanation | undefined>): Explanation | undefined {
    if (this.isProducible(itemId)) return emptyExplanation();
    if (memo.has(itemId)) return memo.get(itemId);
    if (visiting.has(itemId)) return undefined;
    const path = new Set(visiting).add(itemId);
    const recipes = this.supplied.has(itemId) ? [] : this.producers(itemId);
    let best: Explanation | undefined;
    if (this.isForeignSource(itemId) || recipes.length === 0) {
      best = emptyExplanation();
      best.rawMaterials.add(itemId);
    }
    for (const recipe of recipes) {
      if (isSpoilageStep(recipe, this.base)) {
        // A spoilage step has no machine or conditions: only what its item lacks is missing.
        const nested = this.explain(recipe.ingredients[0]!.itemId, path, memo);
        if (nested && (!best || cost(nested) < cost(best))) best = copy(nested);
        continue;
      }
      const machines = this.base.getMachinesForRecipe(recipe);
      if (machines.length === 0) continue;
      const own = emptyExplanation();
      if (!this.meets(recipe.surfaceConditions)) own.forbiddenRecipes.add(recipe.id);
      const placeable = this.placeableMachines(recipe);
      let complete = true;
      if (placeable.length === 0) {
        own.forbiddenMachines.add(machines[0]!.id);
      } else if (!placeable.some((machine) => this.machineUsable(machine, this.producible))) {
        // All allowed machines burn fuel that is not here: the fuel of the first of them is explained.
        const fuel = placeable.map((machine) => this.fuel(machine)).find((id) => id !== undefined);
        const nested = fuel === undefined ? undefined : this.explain(fuel, path, memo);
        if (nested) merge(own, nested);
        else complete = false;
      }
      for (const { itemId: ingredient } of externalIngredients(recipe)) {
        if (!complete) break;
        const nested = this.explain(ingredient, path, memo);
        if (nested) merge(own, nested);
        else complete = false;
      }
      if (!complete) continue;
      if (!best || cost(own) < cost(best)) best = own;
    }
    // The cache lives for one `shortfall` call, and the traversal in it has a fixed order, so the result is deterministic.
    // A branch cut off by a cycle may make an explanation longer than the shortest; an empty one is cached only at the top.
    if (best || visiting.size === 0) memo.set(itemId, best);
    return best;
  }
}

function copy(from: Explanation): Explanation {
  return { rawMaterials: new Set(from.rawMaterials), forbiddenRecipes: new Set(from.forbiddenRecipes), forbiddenMachines: new Set(from.forbiddenMachines) };
}

function merge(into: Explanation, from: Explanation): void {
  for (const key of ['rawMaterials', 'forbiddenRecipes', 'forbiddenMachines'] as const) {
    for (const id of from[key]) into[key].add(id);
  }
}
