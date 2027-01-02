import type { EntityPrototype, IGameDataCatalog, RecipePrototype, UserConstraints } from '@fbs/ir';
import { burnerFuelItemId } from '../solvers/machineSelection.js';
import { ResearchState } from './researchState.js';
import { isSpoilageStep } from '../surfaces/spoilage.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { externalIngredients, netResults } from '../surfaces/surfaceScope.js';
import type { SurfaceScope } from '../surfaces/surfaceScope.js';

/** What is missing to make an item: technologies, recipes and machines that have to be unlocked or allowed. */
export interface ProductionShortfall {
  /** Unresearched technologies in research order. */
  technologies: string[];
  /** Recipes not yet unlocked by research. */
  lockedRecipes: string[];
  /** Recipes forbidden by the player. */
  disabledRecipes: string[];
  /** Machines not yet unlocked by research (no machine is available for the recipe). */
  lockedMachines: string[];
  /** No recipe has a machine in the catalog: constraints are not the cause here. */
  noRoute: boolean;
}

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Recipes and machines available to the player. A recipe is usable if it is allowed (the catalog profile or the player's
 * choice, minus the ban), unlocked by research, has an available machine and each of its ingredients is produced by
 * usable recipes or is raw. Raw is an item that no recipe of the catalog or of the player's choice produces, or an item
 * brought in ready-made (`supplied`). On a Space Age surface raw is only what the surface gives itself
 * (`SurfaceScope.isRaw`): Nauvis coal has a synthesis recipe but is mined, and Vulcanus oil has no recipe but is not
 * there; and a catalyst that a recipe returns no less of than it takes does not close the recipe, as in `SurfaceScope`.
 * There a burner machine also needs its fuel to be produced: a biochamber is of no use before nutrients are researched.
 * The set of produced items is the least fixed point, so it does not depend on traversal order; new items are examined
 * on demand.
 */
export class ConstraintScope {
  readonly research: ResearchState;
  /** IDs from `recipes.enabled` and `recipes.disabled` that the catalog does not know. */
  readonly unknownRecipes: readonly string[];
  private readonly disabled: ReadonlySet<string>;
  /** The surface of the request; without it (vanilla) the rules for raws and catalysts have no surface restrictions. */
  private readonly surface: SurfaceScope | undefined;
  private readonly extra: readonly RecipePrototype[];
  private readonly candidateCache = new Map<string, readonly RecipePrototype[]>();
  private readonly items = new Set<string>();
  private readonly recipes = new Map<string, RecipePrototype>();
  private producible = new Set<string>();
  private readonly researchedCache = new Map<string, readonly EntityPrototype[]>();
  private readonly machineCache = new Map<string, readonly EntityPrototype[]>();

  constructor(readonly base: IGameDataCatalog, readonly constraints: UserConstraints,
    private readonly supplied: ReadonlySet<string> = new Set(), private readonly fuelItemId?: string) {
    this.surface = surfaceScopeOf(base);
    // Research is judged by the recipes of the whole game: a surface hides those it cannot run, and an item without recipes
    // counts as available, which would give Nauvis an electromagnetic plant before anybody has been to Fulgora.
    this.research = new ResearchState(this.surface?.base ?? base, constraints.sciencePacks);
    this.disabled = new Set(constraints.recipes?.disabled ?? []);
    const unknown: string[] = [];
    const known = (id: string): RecipePrototype | undefined => {
      try {
        return base.getRecipe(id);
      } catch {
        if (!unknown.includes(id)) unknown.push(id);
        return undefined;
      }
    };
    const extra: RecipePrototype[] = [];
    for (const id of new Set(constraints.recipes?.enabled ?? [])) {
      const recipe = known(id);
      if (recipe) extra.push(recipe);
    }
    for (const id of this.disabled) known(id);
    this.extra = extra;
    this.unknownRecipes = unknown;
  }

  /**
   * All recipes that can produce the item, regardless of research and bans: recipes of the catalog profile in its order,
   * then those the player enabled, in list order.
   */
  candidates(itemId: string): readonly RecipePrototype[] {
    let list = this.candidateCache.get(itemId);
    if (!list) {
      const base = this.base.getRecipesProducing(itemId);
      const ids = new Set(base.map(({ id }) => id));
      list = [...base, ...this.extra.filter(({ id, results }) => !ids.has(id) && results.some((result) => result.itemId === itemId))];
      this.candidateCache.set(itemId, list);
    }
    return list;
  }

  isRaw(itemId: string): boolean {
    return this.supplied.has(itemId) || (this.surface ? this.surface.isRaw(itemId) : this.candidates(itemId).length === 0);
  }

  /** Ingredients a recipe must get from outside: on a surface, without catalysts it returns no less of. */
  private needs(recipe: RecipePrototype): RecipePrototype['ingredients'] {
    return this.surface ? externalIngredients(recipe) : recipe.ingredients;
  }

  /** Items the recipe produces: on a surface, only those it gives more of than it takes. */
  private makes(recipe: RecipePrototype): readonly string[] {
    return this.surface ? netResults(recipe) : recipe.results.map(({ itemId }) => itemId);
  }

  isDisabled(recipeId: string): boolean {
    return this.disabled.has(recipeId);
  }

  /** Researched machines of the recipe, whether or not there is fuel for them. */
  private researchedMachines(recipe: RecipePrototype): readonly EntityPrototype[] {
    let machines = this.researchedCache.get(recipe.id);
    if (!machines) {
      machines = this.base.getMachinesForRecipe(recipe).filter(({ id }) => this.research.entityGap(id) === undefined);
      this.researchedCache.set(recipe.id, machines);
    }
    return machines;
  }

  /** Fuel the machine has to get; without a surface (vanilla) fuel restricts nothing. */
  private fuel(machine: EntityPrototype): string | undefined {
    return this.surface && burnerFuelItemId(machine, this.base, this.fuelItemId);
  }

  /** Available machines of the recipe in catalog order (by ascending speed). */
  availableMachines(recipe: RecipePrototype): readonly EntityPrototype[] {
    let machines = this.machineCache.get(recipe.id);
    if (!machines) {
      machines = this.researchedMachines(recipe).filter((machine) => {
        const fuel = this.fuel(machine);
        return fuel === undefined || this.isProducible(fuel);
      });
      this.machineCache.set(recipe.id, machines);
    }
    return machines;
  }

  /**
   * The recipe itself is usable: allowed, researched and has one of `machines`. A spoilage step of a surface has neither a
   * machine nor a technology: it is usable if not forbidden.
   */
  private ownUsable(recipe: RecipePrototype, machines: (recipe: RecipePrototype) => readonly EntityPrototype[]): boolean {
    if (isSpoilageStep(recipe, this.base)) return !this.disabled.has(recipe.id);
    return !this.disabled.has(recipe.id) && this.research.isRecipeResearched(recipe.id) && machines(recipe).length > 0;
  }

  private explore(itemId: string): void {
    if (this.items.has(itemId)) return;
    const queue = [itemId];
    this.items.add(itemId);
    while (queue.length) {
      const next = queue.shift()!;
      for (const recipe of this.candidates(next)) {
        if (this.recipes.has(recipe.id)) continue;
        this.recipes.set(recipe.id, recipe);
        const fuels = this.researchedMachines(recipe).flatMap((machine) => this.fuel(machine) ?? []);
        for (const id of [...recipe.ingredients, ...recipe.results].map(({ itemId }) => itemId).concat(fuels)) {
          if (this.items.has(id)) continue;
          this.items.add(id);
          queue.push(id);
        }
      }
    }
    // Least fixed point over all known recipes: the result does not depend on the order of queries.
    const producible = new Set([...this.items].filter((id) => this.isRaw(id)));
    const fuelled = (recipe: RecipePrototype) => this.researchedMachines(recipe).filter((machine) => {
      const fuel = this.fuel(machine);
      return fuel === undefined || producible.has(fuel);
    });
    for (let changed = true; changed;) {
      changed = false;
      for (const recipe of this.recipes.values()) {
        const made = this.makes(recipe);
        if (made.every((id) => producible.has(id))) continue;
        if (!this.ownUsable(recipe, fuelled) || !this.needs(recipe).every(({ itemId: id }) => producible.has(id))) continue;
        for (const id of made) {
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

  /** Usable recipes of the item in `candidates` order. */
  usableProducers(itemId: string): RecipePrototype[] {
    return this.candidates(itemId).filter((recipe) => this.ownUsable(recipe, (own) => this.availableMachines(own))
      && this.needs(recipe).every(({ itemId: id }) => this.isProducible(id)));
  }

  /**
   * Why an item is not produced: among the item's recipes the one missing the least is taken (technologies and forbidden
   * recipes together), ties broken by `candidates` order. Ingredients are explained the same way, recursively.
   */
  shortfall(itemId: string): ProductionShortfall {
    const found = this.explain(itemId, new Set());
    const technologies = this.research.mergeTechnologies([...found?.technologies ?? []]);
    return {
      technologies,
      lockedRecipes: [...found?.lockedRecipes ?? []],
      disabledRecipes: [...found?.disabledRecipes ?? []].sort(compareIds),
      lockedMachines: [...found?.lockedMachines ?? []],
      noRoute: !found
    };
  }

  private explain(itemId: string, visiting: ReadonlySet<string>): Explanation | undefined {
    if (this.isProducible(itemId)) return emptyExplanation();
    if (visiting.has(itemId)) return undefined;
    const path = new Set(visiting).add(itemId);
    let best: Explanation | undefined;
    for (const recipe of this.candidates(itemId)) {
      const spoilage = isSpoilageStep(recipe, this.base);
      const machines = this.base.getMachinesForRecipe(recipe);
      if (machines.length === 0 && !spoilage) continue;
      const own = emptyExplanation();
      if (this.disabled.has(recipe.id)) own.disabledRecipes.add(recipe.id);
      if (spoilage) {
        // Spoilage step: only what its item is missing is missing (plus permission, if the player forbade it).
        const nested = this.explain(recipe.ingredients[0]!.itemId, path);
        if (!nested) continue;
        merge(own, nested);
        if (!best || cost(own) < cost(best)) best = own;
        continue;
      }
      const gap = this.research.recipeGap(recipe.id);
      if (gap) {
        own.lockedRecipes.add(recipe.id);
        for (const id of gap) own.technologies.add(id);
      }
      const [researched] = this.researchedMachines(recipe);
      if (!researched) {
        const choice = machines.map((machine) => ({ machine, gap: this.research.entityGap(machine.id) ?? [] }))
          .reduce((a, b) => (b.gap.length < a.gap.length ? b : a));
        own.lockedMachines.add(choice.machine.id);
        for (const id of choice.gap) own.technologies.add(id);
      }
      let complete = true;
      const fuel = researched && this.availableMachines(recipe).length === 0 ? this.fuel(researched) : undefined;
      for (const ingredient of [...this.needs(recipe).map(({ itemId: id }) => id), ...(fuel === undefined ? [] : [fuel])]) {
        const nested = this.explain(ingredient, path);
        if (!nested) {
          complete = false;
          break;
        }
        merge(own, nested);
      }
      if (!complete) continue;
      if (!best || cost(own) < cost(best)) best = own;
    }
    return best;
  }
}

interface Explanation {
  technologies: Set<string>;
  lockedRecipes: Set<string>;
  disabledRecipes: Set<string>;
  lockedMachines: Set<string>;
}

function emptyExplanation(): Explanation {
  return { technologies: new Set(), lockedRecipes: new Set(), disabledRecipes: new Set(), lockedMachines: new Set() };
}

function merge(into: Explanation, from: Explanation): void {
  for (const key of ['technologies', 'lockedRecipes', 'disabledRecipes', 'lockedMachines'] as const) {
    for (const id of from[key]) into[key].add(id);
  }
}

function cost({ technologies, disabledRecipes }: Explanation): number {
  return technologies.size + disabledRecipes.size;
}
