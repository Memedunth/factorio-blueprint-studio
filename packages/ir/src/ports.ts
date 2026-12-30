import type {
  AmmoProfile, BeltTier, CardinalDir, EntityPrototype, ItemSpoilage, ModuleEffects, ModulePrototype, ProductionIntent, QualityPrototype, RailwayPrototype,
  RecipePrototype, ResourcePrototype, RobotPrototype, SpaceProfile, SurfacePrototype, TechnologyPrototype
} from './prototypes.js';
import type {
  BlockSpec,
  ExportArtifact,
  FactoryPlanIR,
  ProductionGraphIR,
  SpatialBlueprintIR,
  ValidationIssue
} from './ir.js';

/** One single-resource conveyor or pipe opening on the inclusive perimeter of a spatial layout. */
export interface BlockPort {
  id: string;
  side: CardinalDir;
  tx: number;
  ty: number;
  direction: 'in' | 'out';
  resourceId: string;
  /** Quality of the item `resourceId`; without the field, normal. */
  quality?: string;
  /** °C of the fluid `resourceId`; without the field, the default. */
  temperature?: number;
  kind: 'item' | 'fluid';
  ratePerSecond: number;
  /** Items or fluid per second. Passive pipes have no independent rate cap. */
  capacity: number;
}

export interface BuildContext {
  intent: ProductionIntent;
  catalog: IGameDataCatalog;
}

/** Default preferences of the data set: what to replace omitted or legacy fields of `ProductionIntent` with. */
export interface CatalogDefaults {
  /** Fuel of burner machines if the intent does not set `fuelItemId`. */
  fuelItemId?: string;
  /** Default fuel by fuel category (`chemical` → `coal`). `fuelItemId` stays as a fallback for existing sets. */
  fuelItemIds?: Readonly<Record<string, string>>;
  /** The amount of fuel an inserter keeps in a burner's fuel slot (a game engine constant: 5). */
  burnerFuelSlotFill?: number;
  /** Mapping of the legacy `furnaceTier` to a machine of the data set. */
  furnaceTiers?: Readonly<Record<string, string>>;
  /** Mapping of the legacy `assemblerTier` to a machine of the data set. */
  assemblerTiers?: Readonly<Record<string, string>>;
}

export interface IGameDataCatalog {
  readonly version: string;
  readonly defaults?: CatalogDefaults;
  getRecipe(id: string): RecipePrototype;
  getRecipesProducing(itemId: string): RecipePrototype[];
  /**
   * Machines that can do at least one category of the recipe, in deterministic order: by ascending crafting speed, then
   * by ID.
   */
  getMachinesForRecipe(recipe: RecipePrototype): readonly EntityPrototype[];
  /** The fuel value of an item in MJ, or undefined if it is not fuel. */
  getFuelValueMJ?(itemId: string): number | undefined;
  /** Fuel categories of an item (`fuel_categories`); undefined means not fuel. A burner building accepts them by `fuelCategories`. */
  getFuelCategories?(itemId: string): readonly string[] | undefined;
  /** A planet or platform by ID; undefined if it is not in the data set. */
  getSurface?(id: string): SurfacePrototype | undefined;
  /** All surfaces of the data set: planets first, then platforms, each in set order. */
  listSurfaces?(): readonly SurfacePrototype[];
  /** Space: platform movement, connections, asteroids. undefined means a data set without Space Age. */
  getSpace?(): SpaceProfile | undefined;
  /** Ammo; undefined means the item is not ammo. */
  getAmmo?(itemId: string): AmmoProfile | undefined;
  /** Ammo IDs in data set order. */
  listAmmo?(): readonly string[];
  /** Spoilage of an item; undefined means the item does not spoil. */
  getSpoilage?(itemId: string): ItemSpoilage | undefined;
  /** Items per inventory slot, when known. */
  getStackSize?(itemId: string): number | undefined;
  /** Physical recycling of one item, including hidden self-recycling recipes excluded from production planning. */
  getRecyclingRecipe?(itemId: string): RecipePrototype | undefined;
  /**
   * Spoilage that the catalog profile treats as a production step (bacteria → ore), as recipes without a machine: one
   * item in, its spoil result out 1:1, time is the spoil time. `getRecipe` knows them, `getRecipesProducing` and
   * `getMachinesForRecipe` do not: only the surface planner takes them. In profile order.
   */
  listSpoilageSteps?(): readonly RecipePrototype[];
  /** Relative cost of importing a raw material for production optimization. Defaults to 1. */
  getRawInputWeight?(itemId: string): number;
  getRailway?(id: string): RailwayPrototype | undefined;
  listRailways?(): readonly RailwayPrototype[];
  getEntity(id: string): EntityPrototype;
  getModuleEffects?(itemId: string): ModuleEffects | undefined;
  /** Module effects at the given quality (`normal` is like `getModuleEffects`). */
  getModuleEffectsOfQuality?(itemId: string, quality: string): ModuleEffects | undefined;
  /** A quality level by ID, or undefined. */
  getQuality?(id: string): QualityPrototype | undefined;
  /** Visible quality levels in data set order. */
  listQualities?(): readonly QualityPrototype[];
  /** A building with quality applied: speed, pole area, wire, beacon transmission and consumption. */
  getEntityOfQuality?(id: string, quality: string): EntityPrototype;
  readonly fluidSegmentLimit?: number;
  getBeltThroughput(tier: BeltTier): number;
  getBeltEntityId(tier: BeltTier): string;
  getUndergroundBeltEntityId(tier: BeltTier): string;
  getSplitterEntityId(tier: BeltTier): string;
  /** A technology by ID, or undefined if it is not in the data set. */
  getTechnology?(id: string): TechnologyPrototype | undefined;
  /** All technologies in data set order. */
  listTechnologies?(): readonly TechnologyPrototype[];
  /** Technologies that unlock a recipe, in data set order. One recipe may be unlocked by several. */
  getTechnologiesUnlockingRecipe?(recipeId: string): readonly TechnologyPrototype[];
  /**
   * All technologies that must be researched before this one (the transitive closure of prerequisites, without itself).
   * Every technology stands after its prerequisites; the order is deterministic.
   */
  getRequiredTechnologies?(id: string): readonly TechnologyPrototype[];
  /** The recipe is available from the start of the game, without research. */
  isRecipeEnabledAtStart?(recipeId: string): boolean;
  /** All modules in data set order. */
  listModules?(): readonly ModulePrototype[];
  /** All entities in data set order: lookup by property (`beaconProfile`, `mining`…) instead of ID. */
  listEntities?(): readonly EntityPrototype[];
  /** A map resource by ID, or undefined if it is not in the data set. */
  getResource?(id: string): ResourcePrototype | undefined;
  /** All map resources in data set order. */
  listResources?(): readonly ResourcePrototype[];
  /** Logistic and construction robots in data set order. */
  listRobots?(): readonly RobotPrototype[];
  /**
   * The sum of numeric modifiers of effect `effectType` over researched technologies (for example,
   * `mining-drill-productivity-bonus`). A technology is counted once. `target` keeps the effects of one target: an ammo
   * category (`ammo-damage`, `gun-speed`) or a turret (`turret-attack`).
   */
  getResearchBonus?(effectType: string, researched: ReadonlySet<string>, target?: string): number;
}

export interface IProductionSolver {
  readonly id: string;
  solve(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<ProductionGraphIR>;
}

export interface ISegmentationPolicy {
  readonly id: string;
  segment(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog): FactoryPlanIR;
}

export interface IStampStrategy {
  readonly id: string;
  score(block: BlockSpec, ctx: BuildContext): number;
  build(block: BlockSpec, ctx: BuildContext): SpatialBlueprintIR;
}

export interface IInterBlockAssembler {
  readonly id: string;
  assemble(
    builtBlocks: Array<{ spec: BlockSpec; spatial: SpatialBlueprintIR }>,
    plan: FactoryPlanIR,
    ctx: BuildContext
  ): ExportArtifact;
}

export interface IValidationRule {
  readonly code: string;
  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[];
}

export interface IBlueprintRenderer {
  mount(container: HTMLElement): void;
  render(bp: SpatialBlueprintIR, issues: ValidationIssue[]): void;
  resetViewport(): void;
  destroy(): void;
}
