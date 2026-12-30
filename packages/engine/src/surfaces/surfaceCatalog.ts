import type {
  BeltTier, CatalogDefaults, EntityPrototype, IGameDataCatalog, ItemSpoilage, ModuleEffects, ModulePrototype, ProductionIntent,
  QualityPrototype, RailwayPrototype, RecipePrototype, ResourcePrototype, RobotPrototype, SurfacePrototype, TechnologyPrototype
} from '@fbs/ir';
import { ConstrainedCatalog } from '../constraints/constrainedCatalog.js';
import { ResearchCatalog } from '../constraints/researchCatalog.js';
import { SurfaceScope } from './surfaceScope.js';
import type { SurfaceShortfall } from './surfaceScope.js';

/**
 * The catalog as seen from one surface, for solvers and the engine: `getRecipesProducing` gives only recipes usable here
 * (`SurfaceScope.usableProducers`, including spoilage steps), `getMachinesForRecipe` only allowed machines (a spoilage
 * step has none), `listEntities` the buildings whose surface conditions are met here, `listResources` the surface's
 * deposits, `getRawInputWeight` zero only for its pump fluids. The rest is delegated unchanged: lookup by ID
 * (`getRecipe`, `getEntity`) is not filtered. The engine creates it only for a request with `options.surfaceId`, so a
 * request without a surface works with the catalog as is. Rails, signals and rolling stock are passed through unchanged,
 * together with their surface conditions: they are checked by the rule `SURFACE_CONDITION`, not by the catalog.
 */
export class SurfaceCatalog implements IGameDataCatalog {
  readonly getFuelValueMJ?: (itemId: string) => number | undefined;
  readonly getFuelCategories?: (itemId: string) => readonly string[] | undefined;
  readonly getSurface?: (id: string) => SurfacePrototype | undefined;
  readonly listSurfaces?: () => readonly SurfacePrototype[];
  readonly getSpoilage?: (itemId: string) => ItemSpoilage | undefined;
  readonly getStackSize?: IGameDataCatalog['getStackSize'];
  readonly getRecyclingRecipe?: IGameDataCatalog['getRecyclingRecipe'];
  readonly listSpoilageSteps?: () => readonly RecipePrototype[];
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
  private readonly pumpable: ReadonlySet<string>;

  constructor(readonly base: IGameDataCatalog, readonly scope: SurfaceScope) {
    const surface = scope.surface;
    this.pumpable = new Set(surface.pumpableFluidIds);
    if (base.getFuelValueMJ) this.getFuelValueMJ = base.getFuelValueMJ.bind(base);
    if (base.getFuelCategories) this.getFuelCategories = base.getFuelCategories.bind(base);
    if (base.getSurface) this.getSurface = base.getSurface.bind(base);
    if (base.listSurfaces) this.listSurfaces = base.listSurfaces.bind(base);
    if (base.getSpoilage) this.getSpoilage = base.getSpoilage.bind(base);
    if (base.getStackSize) this.getStackSize = base.getStackSize.bind(base);
    if (base.getRecyclingRecipe) this.getRecyclingRecipe = base.getRecyclingRecipe.bind(base);
    if (base.listSpoilageSteps) this.listSpoilageSteps = base.listSpoilageSteps.bind(base);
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
    if (base.getResource) this.getResource = base.getResource.bind(base);
    if (base.listRobots) this.listRobots = base.listRobots.bind(base);
    if (base.getResearchBonus) this.getResearchBonus = base.getResearchBonus.bind(base);
    const listEntities = base.listEntities;
    if (listEntities) {
      this.listEntities = () => listEntities.call(base).filter(({ surfaceConditions }) => scope.meets(surfaceConditions));
    }
    const listResources = base.listResources;
    if (listResources) {
      const deposits = new Set(surface.resourceIds);
      this.listResources = () => listResources.call(base).filter(({ id }) => deposits.has(id));
    }
  }

  get version(): string { return this.base.version; }
  get defaults(): CatalogDefaults | undefined { return this.base.defaults; }
  get fluidSegmentLimit(): number | undefined { return this.base.fluidSegmentLimit; }
  get surface(): SurfacePrototype { return this.scope.surface; }

  getRecipe(id: string): RecipePrototype { return this.base.getRecipe(id); }
  getRecipesProducing(itemId: string): RecipePrototype[] { return this.scope.usableProducers(itemId); }
  getMachinesForRecipe(recipe: RecipePrototype): readonly EntityPrototype[] { return this.scope.allowedMachines(recipe); }
  getEntity(id: string): EntityPrototype { return this.base.getEntity(id); }
  getBeltThroughput(tier: BeltTier): number { return this.base.getBeltThroughput(tier); }
  getBeltEntityId(tier: BeltTier): string { return this.base.getBeltEntityId(tier); }
  getUndergroundBeltEntityId(tier: BeltTier): string { return this.base.getUndergroundBeltEntityId(tier); }
  getSplitterEntityId(tier: BeltTier): string { return this.base.getSplitterEntityId(tier); }

  /** This surface's pump fluid is free; a fluid free on another surface is ordinary raw material with weight 1 here. */
  getRawInputWeight(itemId: string): number {
    if (this.pumpable.has(itemId)) return 0;
    const weight = this.base.getRawInputWeight?.(itemId) ?? 1;
    return weight === 0 ? 1 : weight;
  }
}

/** The catalog as seen from a surface without a request: for factory kinds not built from a `ProductionIntent`. */
export function catalogOnSurface(catalog: IGameDataCatalog, surface: SurfacePrototype): IGameDataCatalog {
  return surfaceScopeOf(catalog)?.surface.id === surface.id ? catalog : new SurfaceCatalog(catalog, new SurfaceScope(catalog, surface));
}

/**
 * The same for fields where everything missing is delivered by trains (city blocks): recipes, machines and deposits of
 * this surface only, but an item without a recipe is ordinary raw material, not a request error. What a surface deposit
 * gives is also only raw material: otherwise coal on Nauvis would be planned as synthesis. Such a catalog carries no
 * surface (`surfaceScopeOf` is `undefined`).
 * `supplied` is what is delivered ready-made from other planets.
 */
export function catalogWithImports(catalog: IGameDataCatalog, surface: SurfacePrototype, supplied: readonly string[] = []): IGameDataCatalog {
  const own = supplied.length ? new SurfaceCatalog(catalog, new SurfaceScope(catalog, surface, { supplied: new Set(supplied) })) : catalogOnSurface(catalog, surface);
  const mined = new Set((own.listResources?.() ?? []).flatMap(({ results }) => results.map(({ itemId }) => itemId)));
  const view: Partial<IGameDataCatalog> = {
    getRecipesProducing: (itemId) => (mined.has(itemId) ? [] : own.getRecipesProducing(itemId)),
    getMachinesForRecipe: (recipe) => own.getMachinesForRecipe(recipe),
    getRawInputWeight: (itemId) => own.getRawInputWeight?.(itemId) ?? 1,
    ...(own.listEntities && { listEntities: () => own.listEntities!() }),
    ...(own.listResources && { listResources: () => own.listResources!() })
  };
  return Object.create(catalog, Object.getOwnPropertyDescriptors(view)) as IGameDataCatalog;
}

/** The same catalog in which these items are not made but delivered ready: for a field the whole chain does not fit into. */
export function catalogWithReady(catalog: IGameDataCatalog, ready: ReadonlySet<string>): IGameDataCatalog {
  const view: Partial<IGameDataCatalog> = { getRecipesProducing: (itemId) => (ready.has(itemId) ? [] : catalog.getRecipesProducing(itemId)) };
  return Object.create(catalog, Object.getOwnPropertyDescriptors(view)) as IGameDataCatalog;
}

/** The request surface, if the catalog carries it: `SurfaceCatalog` itself, or `ConstrainedCatalog` or `ResearchCatalog` over it. */
export function surfaceScopeOf(catalog: IGameDataCatalog): SurfaceScope | undefined {
  for (let current: IGameDataCatalog | undefined = catalog; current;) {
    if (current instanceof SurfaceCatalog) return current.scope;
    current = current instanceof ConstrainedCatalog || current instanceof ResearchCatalog ? current.base : undefined;
  }
  return undefined;
}

/** The text explaining what an item lacks on a surface (in English, with IDs; the UI builds its own from the fields). */
export function surfaceShortfallMessage(itemId: string, surfaceId: string, shortfall: SurfaceShortfall): string {
  if (shortfall.noRoute) return `${itemId} cannot be produced: no recipe has a machine in the catalog`;
  const list = (ids: readonly string[]) => ids.join(', ');
  const parts = [
    shortfall.rawMaterials.length ? `raw materials not on this surface: ${list(shortfall.rawMaterials)}` : '',
    shortfall.forbiddenRecipes.length ? `recipes forbidden here: ${list(shortfall.forbiddenRecipes)}` : '',
    shortfall.forbiddenMachines.length ? `machines forbidden here: ${list(shortfall.forbiddenMachines)}` : ''
  ].filter(Boolean);
  return `${itemId} cannot be produced on ${surfaceId}: ${parts.join('; ')}`;
}

/**
 * The catalog for a request with `options.surfaceId`: the same catalog if there is no surface or the catalog already
 * carries this surface, otherwise a `SurfaceCatalog` over it. A common rule of all LP solvers: a direct solver call with
 * a surface sees only what is allowed on it. An unknown surface and a catalog of another surface are an exception (the
 * engine gives a typed diagnostic before the calculation, `analyzeSurface`).
 */
export function surfaceCatalogFor(intent: ProductionIntent, catalog: IGameDataCatalog): IGameDataCatalog {
  const surfaceId = intent.options.surfaceId;
  if (surfaceId === undefined) return catalog;
  const existing = surfaceScopeOf(catalog);
  if (existing) {
    if (existing.surface.id !== surfaceId) {
      throw new Error(`The catalog is scoped to surface ${existing.surface.id}, the request asks for ${surfaceId}`);
    }
    return catalog;
  }
  const surface = catalog.getSurface?.(surfaceId);
  if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
  return new SurfaceCatalog(catalog, new SurfaceScope(catalog, surface, {
    supplied: new Set(intent.options.suppliedItems?.map(({ itemId }) => itemId)),
    ...(intent.options.fuelItemId !== undefined && { fuelItemId: intent.options.fuelItemId })
  }));
}
