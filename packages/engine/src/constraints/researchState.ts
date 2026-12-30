import type { IGameDataCatalog, TechnologyPrototype } from '@fbs/ir';

type TechnologyCatalog = Required<Pick<IGameDataCatalog,
  'getTechnology' | 'listTechnologies' | 'getTechnologiesUnlockingRecipe' | 'isRecipeEnabledAtStart'>>;

function technologyCatalog(catalog: IGameDataCatalog): TechnologyCatalog | undefined {
  const { getTechnology, listTechnologies, getTechnologiesUnlockingRecipe, isRecipeEnabledAtStart } = catalog;
  if (!getTechnology || !listTechnologies || !getTechnologiesUnlockingRecipe || !isRecipeEnabledAtStart) return undefined;
  return {
    getTechnology: getTechnology.bind(catalog),
    listTechnologies: listTechnologies.bind(catalog),
    getTechnologiesUnlockingRecipe: getTechnologiesUnlockingRecipe.bind(catalog),
    isRecipeEnabledAtStart: isRecipeEnabledAtStart.bind(catalog)
  };
}

/**
 * What is unlocked at the player's research level. A pure model over `IGameDataCatalog`, without prototype IDs:
 *
 * - a technology is available if all its prerequisites are and every pack of its `unit.ingredients` is in the player's
 *   set; a technology with a `researchTrigger` (no `unit`), if its prerequisites are;
 * - a recipe is available if it is enabled from the start or an available technology unlocks it. A recipe that no
 *   technology unlocks and that is not given from the start (a profile pseudo-recipe) cannot be judged: it is available;
 * - an item (building, module) is available if at least one recipe that produces it is; an item without recipes is
 *   available. An entity is placed by the item with the same ID (the "Research" report counts the same way).
 *
 * The "gap" (`gap`) is the unavailable technologies that have to be researched, in research order: each after its
 * prerequisites. Among several paths the one with the fewest unavailable technologies is taken, ties broken by dataset
 * order. `undefined` means there is no gap.
 */
export class ResearchState {
  /** Without a set of packs or without technologies in the catalog there are no restrictions. */
  readonly restricted: boolean;
  /** A set of packs is given but the catalog knows no technologies: the research level is not applied. */
  readonly missingTechnologyData: boolean;
  private readonly packs: ReadonlySet<string>;
  private readonly technologies: TechnologyCatalog | undefined;
  private readonly order = new Map<string, number>();
  private readonly available = new Map<string, boolean>();
  private readonly required = new Map<string, readonly TechnologyPrototype[]>();
  private readonly recipeGaps = new Map<string, readonly string[] | undefined>();
  private readonly itemGaps = new Map<string, readonly string[] | undefined>();

  constructor(private readonly catalog: IGameDataCatalog, sciencePacks: readonly string[] | undefined) {
    this.packs = new Set(sciencePacks ?? []);
    this.technologies = sciencePacks === undefined ? undefined : technologyCatalog(catalog);
    this.restricted = this.technologies !== undefined;
    this.missingTechnologyData = sciencePacks !== undefined && !this.technologies;
    this.technologies?.listTechnologies().forEach(({ id }, index) => this.order.set(id, index));
  }

  /** Index of the technology in the dataset: for a stable order of lists. */
  technologyOrder(id: string): number {
    return this.order.get(id) ?? this.order.size;
  }

  isTechnologyAvailable(id: string): boolean {
    if (!this.technologies) return true;
    const known = this.available.get(id);
    if (known !== undefined) return known;
    // Mark before recursing: a cycle of prerequisites (valid data has none) does not make a technology available.
    this.available.set(id, false);
    const technology = this.technologies.getTechnology(id);
    const result = technology !== undefined
      && technology.prerequisites.every((prerequisite) => this.isTechnologyAvailable(prerequisite))
      && (technology.unit?.ingredients ?? []).every(({ itemId }) => this.packs.has(itemId));
    this.available.set(id, result);
    return result;
  }

  /** Transitive prerequisites of a technology, each after its own, in `prerequisites` order. */
  private requiredTechnologies(technology: TechnologyPrototype): readonly TechnologyPrototype[] {
    const cached = this.required.get(technology.id);
    if (cached) return cached;
    const order: TechnologyPrototype[] = [];
    const seen = new Set<string>([technology.id]);
    const visit = (current: TechnologyPrototype) => {
      for (const id of current.prerequisites) {
        if (seen.has(id)) continue;
        seen.add(id);
        const prerequisite = this.technologies!.getTechnology(id);
        if (!prerequisite) continue;
        visit(prerequisite);
        order.push(prerequisite);
      }
    };
    visit(technology);
    this.required.set(technology.id, order);
    return order;
  }

  /** Unavailable technologies to research up to and including this one, in research order. */
  technologyGap(technology: TechnologyPrototype): readonly string[] {
    if (this.isTechnologyAvailable(technology.id)) return [];
    return [...this.requiredTechnologies(technology), technology]
      .filter(({ id }) => !this.isTechnologyAvailable(id)).map(({ id }) => id);
  }

  /** What is missing to unlock a recipe; `undefined` - the recipe is available. */
  recipeGap(recipeId: string): readonly string[] | undefined {
    if (!this.technologies) return undefined;
    if (this.recipeGaps.has(recipeId)) return this.recipeGaps.get(recipeId);
    let gap: readonly string[] | undefined;
    if (!this.technologies.isRecipeEnabledAtStart(recipeId)) {
      const unlockers = this.technologies.getTechnologiesUnlockingRecipe(recipeId);
      if (unlockers.length > 0 && !unlockers.some(({ id }) => this.isTechnologyAvailable(id))) {
        gap = shortest(unlockers.map((technology) => this.technologyGap(technology)));
      }
    }
    this.recipeGaps.set(recipeId, gap);
    return gap;
  }

  isRecipeResearched(recipeId: string): boolean {
    return this.recipeGap(recipeId) === undefined;
  }

  /** What is missing to make an item (building, module) with any recipe of the catalog; `undefined` - available. */
  itemGap(itemId: string): readonly string[] | undefined {
    if (!this.technologies) return undefined;
    if (this.itemGaps.has(itemId)) return this.itemGaps.get(itemId);
    const gaps = this.catalog.getRecipesProducing(itemId).map(({ id }) => this.recipeGap(id));
    const gap = gaps.length === 0 || gaps.some((entry) => entry === undefined)
      ? undefined
      : shortest(gaps as readonly (readonly string[])[]);
    this.itemGaps.set(itemId, gap);
    return gap;
  }

  /** An entity is placed by the item with the same ID. */
  entityGap(entityId: string): readonly string[] | undefined {
    return this.itemGap(entityId);
  }

  /** Science packs of unavailable technologies that the player does not produce yet, in order of first appearance. */
  missingPacks(technologyIds: readonly string[]): string[] {
    const packs: string[] = [];
    for (const id of technologyIds) {
      for (const { itemId } of this.technologies?.getTechnology(id)?.unit?.ingredients ?? []) {
        if (!this.packs.has(itemId) && !packs.includes(itemId)) packs.push(itemId);
      }
    }
    return packs;
  }

  /**
   * Union of technology lists in research order: technologies follow dataset order, but each after its prerequisites
   * from the same list.
   */
  mergeTechnologies(...lists: ReadonlyArray<readonly string[]>): string[] {
    const wanted = new Set(lists.flat());
    const result: string[] = [];
    const emitted = new Set<string>();
    const emit = (id: string) => {
      if (emitted.has(id)) return;
      emitted.add(id);
      result.push(id);
    };
    const sorted = [...wanted].sort((a, b) => this.technologyOrder(a) - this.technologyOrder(b) || (a < b ? -1 : a > b ? 1 : 0));
    for (const id of sorted) {
      const technology = this.technologies?.getTechnology(id);
      if (technology) for (const { id: prerequisite } of this.requiredTechnologies(technology)) if (wanted.has(prerequisite)) emit(prerequisite);
      emit(id);
    }
    return result;
  }
}

/** The shortest list; ties go to the first one given. */
function shortest(lists: ReadonlyArray<readonly string[]>): readonly string[] {
  return lists.reduce((best, next) => (next.length < best.length ? next : best));
}
