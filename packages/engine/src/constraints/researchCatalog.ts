import type {
  BeltTier, CatalogDefaults, EntityPrototype, IGameDataCatalog, ItemSpoilage, ModuleEffects, ModulePrototype, QualityPrototype,
  RailwayPrototype, RecipePrototype, ResourcePrototype, RobotPrototype, SurfacePrototype, TechnologyPrototype
} from '@fbs/ir';

/**
 * A catalog with the researched technology levels of the request (`UserConstraints.technologyLevels`). It filters and
 * changes nothing: it only carries the levels to the validation rules, which see the blueprint and catalog but not the
 * request (`spatialMachineEffects` adds recipe productivity from them). The engine creates it only for a request with
 * non-empty `technologyLevels`, so other requests work with the catalog as is.
 */
export class ResearchCatalog implements IGameDataCatalog {
  readonly getFuelValueMJ?: (itemId: string) => number | undefined;
  readonly getFuelCategories?: (itemId: string) => readonly string[] | undefined;
  readonly getSurface?: (id: string) => SurfacePrototype | undefined;
  readonly listSurfaces?: () => readonly SurfacePrototype[];
  readonly getSpoilage?: (itemId: string) => ItemSpoilage | undefined;
  readonly getStackSize?: IGameDataCatalog['getStackSize'];
  readonly getRecyclingRecipe?: IGameDataCatalog['getRecyclingRecipe'];
  readonly listSpoilageSteps?: () => readonly RecipePrototype[];
  readonly getRawInputWeight?: (itemId: string) => number;
  readonly getRailway?: (id: string) => RailwayPrototype | undefined;
  readonly listRailways?: () => readonly RailwayPrototype[];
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
  readonly listModules?: () => readonly ModulePrototype[];
  readonly listEntities?: () => readonly EntityPrototype[];
  readonly getResource?: (id: string) => ResourcePrototype | undefined;
  readonly listResources?: () => readonly ResourcePrototype[];
  readonly listRobots?: () => readonly RobotPrototype[];
  readonly getResearchBonus?: (effectType: string, researched: ReadonlySet<string>) => number;

  constructor(readonly base: IGameDataCatalog, readonly researchLevels: Readonly<Record<string, number>>) {
    if (base.getFuelValueMJ) this.getFuelValueMJ = base.getFuelValueMJ.bind(base);
    if (base.getFuelCategories) this.getFuelCategories = base.getFuelCategories.bind(base);
    if (base.getSurface) this.getSurface = base.getSurface.bind(base);
    if (base.listSurfaces) this.listSurfaces = base.listSurfaces.bind(base);
    if (base.getSpoilage) this.getSpoilage = base.getSpoilage.bind(base);
    if (base.getStackSize) this.getStackSize = base.getStackSize.bind(base);
    if (base.getRecyclingRecipe) this.getRecyclingRecipe = base.getRecyclingRecipe.bind(base);
    if (base.listSpoilageSteps) this.listSpoilageSteps = base.listSpoilageSteps.bind(base);
    if (base.getRawInputWeight) this.getRawInputWeight = base.getRawInputWeight.bind(base);
    if (base.getRailway) this.getRailway = base.getRailway.bind(base);
    if (base.listRailways) this.listRailways = base.listRailways.bind(base);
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
    if (base.getResource) this.getResource = base.getResource.bind(base);
    if (base.listResources) this.listResources = base.listResources.bind(base);
    if (base.listRobots) this.listRobots = base.listRobots.bind(base);
    if (base.getResearchBonus) this.getResearchBonus = base.getResearchBonus.bind(base);
  }

  get version(): string { return this.base.version; }
  get defaults(): CatalogDefaults | undefined { return this.base.defaults; }
  get fluidSegmentLimit(): number | undefined { return this.base.fluidSegmentLimit; }

  getRecipe(id: string): RecipePrototype { return this.base.getRecipe(id); }
  getRecipesProducing(itemId: string): RecipePrototype[] { return this.base.getRecipesProducing(itemId); }
  getMachinesForRecipe(recipe: RecipePrototype): readonly EntityPrototype[] { return this.base.getMachinesForRecipe(recipe); }
  getEntity(id: string): EntityPrototype { return this.base.getEntity(id); }
  getBeltThroughput(tier: BeltTier): number { return this.base.getBeltThroughput(tier); }
  getBeltEntityId(tier: BeltTier): string { return this.base.getBeltEntityId(tier); }
  getUndergroundBeltEntityId(tier: BeltTier): string { return this.base.getUndergroundBeltEntityId(tier); }
  getSplitterEntityId(tier: BeltTier): string { return this.base.getSplitterEntityId(tier); }
}

/** Technology levels carried by the catalog (`ResearchCatalog` over any wrapper with `base`); otherwise `undefined`. */
export function researchLevelsOf(catalog: IGameDataCatalog): Readonly<Record<string, number>> | undefined {
  for (let current: IGameDataCatalog | undefined = catalog; current;) {
    if (current instanceof ResearchCatalog) return current.researchLevels;
    const base: unknown = (current as { base?: unknown }).base;
    current = typeof base === 'object' && base !== null ? base as IGameDataCatalog : undefined;
  }
  return undefined;
}
