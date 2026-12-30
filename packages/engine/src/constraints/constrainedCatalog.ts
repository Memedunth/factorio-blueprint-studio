import type {
  BeltTier, CatalogDefaults, EntityPrototype, IGameDataCatalog, ItemSpoilage, ModuleEffects, ModulePrototype, QualityPrototype,
  RecipePrototype, SurfacePrototype, TechnologyPrototype
} from '@fbs/ir';
import type { ConstraintScope } from './constraintScope.js';
import { ResearchCatalog } from './researchCatalog.js';

/**
 * The catalog with the player's constraints for solvers: `getRecipesProducing` returns only usable recipes
 * (`ConstraintScope.usableProducers`), `getMachinesForRecipe` only researched machines. Everything else is delegated
 * unchanged. The engine creates it only for a request with `options.constraints`, so default blueprints do not change.
 */
export class ConstrainedCatalog implements IGameDataCatalog {
  readonly getFuelValueMJ?: (itemId: string) => number | undefined;
  /** Fuel categories and surfaces unchanged: research does not close them. */
  readonly getFuelCategories?: (itemId: string) => readonly string[] | undefined;
  readonly getSurface?: (id: string) => SurfacePrototype | undefined;
  readonly listSurfaces?: () => readonly SurfacePrototype[];
  /** Spoilage unchanged: a spoilage step needs neither research nor a machine. */
  readonly getSpoilage?: (itemId: string) => ItemSpoilage | undefined;
  readonly getStackSize?: IGameDataCatalog['getStackSize'];
  readonly getRecyclingRecipe?: IGameDataCatalog['getRecyclingRecipe'];
  readonly listSpoilageSteps?: () => readonly RecipePrototype[];
  readonly getRawInputWeight?: (itemId: string) => number;
  readonly getModuleEffects?: (itemId: string) => ModuleEffects | undefined;
  readonly getModuleEffectsOfQuality?: (itemId: string, quality: string) => ModuleEffects | undefined;
  readonly getQuality?: (id: string) => QualityPrototype | undefined;
  readonly listQualities?: () => readonly QualityPrototype[];
  readonly getEntityOfQuality?: (id: string, quality: string) => EntityPrototype;
  readonly getTechnology?: (id: string) => TechnologyPrototype | undefined;
  readonly listTechnologies?: () => readonly TechnologyPrototype[];
  readonly getTechnologiesUnlockingRecipe?: (recipeId: string) => readonly TechnologyPrototype[];
  readonly getRequiredTechnologies?: (id: string) => readonly TechnologyPrototype[];
  readonly isRecipeEnabledAtStart?: (recipeId: string) => boolean;
  /** Modules and entities unchanged: from them the engine chooses the preset modules and beacon (`presetModules`). */
  readonly listModules?: () => readonly ModulePrototype[];
  readonly listEntities?: () => readonly EntityPrototype[];
  /** Map resources unchanged: research does not close them, and the solver and the supplied item check take raws from them. */
  readonly listResources?: NonNullable<IGameDataCatalog['listResources']>;

  constructor(readonly base: IGameDataCatalog, readonly scope: ConstraintScope) {
    if (base.getFuelValueMJ) this.getFuelValueMJ = base.getFuelValueMJ.bind(base);
    if (base.getFuelCategories) this.getFuelCategories = base.getFuelCategories.bind(base);
    if (base.getSurface) this.getSurface = base.getSurface.bind(base);
    if (base.listSurfaces) this.listSurfaces = base.listSurfaces.bind(base);
    if (base.getSpoilage) this.getSpoilage = base.getSpoilage.bind(base);
    if (base.getStackSize) this.getStackSize = base.getStackSize.bind(base);
    if (base.getRecyclingRecipe) this.getRecyclingRecipe = base.getRecyclingRecipe.bind(base);
    if (base.listSpoilageSteps) this.listSpoilageSteps = base.listSpoilageSteps.bind(base);
    if (base.getRawInputWeight) this.getRawInputWeight = base.getRawInputWeight.bind(base);
    if (base.getModuleEffects) this.getModuleEffects = base.getModuleEffects.bind(base);
    if (base.getModuleEffectsOfQuality) this.getModuleEffectsOfQuality = base.getModuleEffectsOfQuality.bind(base);
    if (base.getQuality) this.getQuality = base.getQuality.bind(base);
    if (base.listQualities) this.listQualities = base.listQualities.bind(base);
    if (base.getEntityOfQuality) this.getEntityOfQuality = base.getEntityOfQuality.bind(base);
    if (base.getTechnology) this.getTechnology = base.getTechnology.bind(base);
    if (base.listTechnologies) this.listTechnologies = base.listTechnologies.bind(base);
    if (base.getTechnologiesUnlockingRecipe) this.getTechnologiesUnlockingRecipe = base.getTechnologiesUnlockingRecipe.bind(base);
    if (base.getRequiredTechnologies) this.getRequiredTechnologies = base.getRequiredTechnologies.bind(base);
    if (base.isRecipeEnabledAtStart) this.isRecipeEnabledAtStart = base.isRecipeEnabledAtStart.bind(base);
    if (base.listModules) this.listModules = base.listModules.bind(base);
    if (base.listEntities) this.listEntities = base.listEntities.bind(base);
    if (base.listResources) this.listResources = base.listResources.bind(base);
  }

  get version(): string { return this.base.version; }
  get defaults(): CatalogDefaults | undefined { return this.base.defaults; }
  get fluidSegmentLimit(): number | undefined { return this.base.fluidSegmentLimit; }

  getRecipe(id: string): RecipePrototype { return this.base.getRecipe(id); }
  getRecipesProducing(itemId: string): RecipePrototype[] { return this.scope.usableProducers(itemId); }
  getMachinesForRecipe(recipe: RecipePrototype): readonly EntityPrototype[] { return this.scope.availableMachines(recipe); }
  getEntity(id: string): EntityPrototype { return this.base.getEntity(id); }
  getBeltThroughput(tier: BeltTier): number { return this.base.getBeltThroughput(tier); }
  getBeltEntityId(tier: BeltTier): string { return this.base.getBeltEntityId(tier); }
  getUndergroundBeltEntityId(tier: BeltTier): string { return this.base.getUndergroundBeltEntityId(tier); }
  getSplitterEntityId(tier: BeltTier): string { return this.base.getSplitterEntityId(tier); }
}

/**
 * The catalog under the request wrappers (`ResearchCatalog`, `ConstrainedCatalog`): from it the engine builds the wrappers
 * anew when it gets the catalog of another run (replication modules).
 */
export function withoutRequestWrappers(catalog: IGameDataCatalog): IGameDataCatalog {
  let current = catalog;
  while (current instanceof ResearchCatalog || current instanceof ConstrainedCatalog) current = current.base;
  return current;
}

/**
 * The player's constraints, if the catalog carries them (a request with `options.constraints`): `ConstrainedCatalog` itself
 * or a catalog over it that has `base` and does not change recipes (`ResearchCatalog`).
 */
export function constraintScopeOf(catalog: IGameDataCatalog): ConstraintScope | undefined {
  for (let current: IGameDataCatalog | undefined = catalog; current;) {
    if (current instanceof ConstrainedCatalog) return current.scope;
    current = current instanceof ResearchCatalog ? current.base : undefined;
  }
  return undefined;
}
