import type { EntityPrototype, RailwayPrototype, RecipePrototype, SurfaceCondition, SurfacePrototype } from '@fbs/ir';
import type { DatasetCatalog } from './datasetCatalog.js';

/**
 * A condition is met when the value of every surface property lies within its limits. A property that the surface does
 * not know even among the default values does not meet the condition.
 */
export function meetsSurfaceConditions(
  properties: Readonly<Record<string, number>>, conditions: readonly SurfaceCondition[] | undefined
): boolean {
  return (conditions ?? []).every(({ property, min, max }) => {
    const value = properties[property];
    return value !== undefined && (min === undefined || value >= min) && (max === undefined || value <= max);
  });
}

/**
 * The catalog as seen by one surface: what the surface conditions of the dataset allow there. A recipe is allowed if its
 * conditions are met and at least one machine allowed there can do its category; a building, if its conditions are met.
 * Rails, signals, stops and rolling stock go by `RailwayPrototype.surfaceConditions` of the catalog.
 */
export class SurfaceView {
  readonly surface: SurfacePrototype;

  constructor(readonly catalog: DatasetCatalog, surfaceId: string) {
    const surface = catalog.getSurface(surfaceId);
    if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
    this.surface = surface;
  }

  get resourceIds(): readonly string[] { return this.surface.resourceIds; }
  get pumpableFluidIds(): readonly string[] { return this.surface.pumpableFluidIds; }
  get requiresHeating(): boolean { return this.surface.requiresHeating === true; }

  private meets(conditions: readonly SurfaceCondition[] | undefined): boolean {
    return meetsSurfaceConditions(this.surface.properties, conditions);
  }

  /** The building or railway entity can be placed on this surface. An unknown ID is an error, as in `getEntity`. */
  allowsEntity(id: string): boolean {
    const railway = this.catalog.getRailway(id);
    if (railway) return this.meets(railway.surfaceConditions);
    return this.meets(this.catalog.getEntity(id).surfaceConditions);
  }

  /** Machines of the recipe allowed on this surface, in `getMachinesForRecipe` order. */
  machinesFor(recipe: RecipePrototype): readonly EntityPrototype[] {
    return this.catalog.getMachinesForRecipe(recipe).filter(({ surfaceConditions }) => this.meets(surfaceConditions));
  }

  /** The recipe can be crafted here: its conditions are met and there is an allowed machine. */
  allowsRecipe(recipeId: string): boolean {
    const recipe = this.catalog.getRecipe(recipeId);
    return this.meets(recipe.surfaceConditions) && this.machinesFor(recipe).length > 0;
  }

  /** Allowed recipes in `listRecipes` order of the catalog (including those disabled by the profile and hidden ones). */
  listRecipes(): RecipePrototype[] {
    return this.catalog.listRecipes().filter(({ id }) => this.allowsRecipe(id));
  }

  /** Allowed buildings in dataset order. */
  listEntities(): EntityPrototype[] {
    return this.catalog.listEntities().filter(({ surfaceConditions }) => this.meets(surfaceConditions));
  }

  /** Allowed rails, signals, stops and rolling stock in dataset order. */
  listRailways(): RailwayPrototype[] {
    return this.catalog.listRailways().filter(({ surfaceConditions }) => this.meets(surfaceConditions));
  }
}
