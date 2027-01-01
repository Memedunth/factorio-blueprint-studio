import type { BaseInput, BaseReading, FactoryReport, SiteBlueprintDTO } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import type { GameDataId } from '../catalog/gameDataId';

export type TestSupply = 'planned' | 'unlimited';

/** What only a pasted blueprint needs: it has no ports of its own, so they are worked out from its reading. */
export interface PastedSubject {
  readonly source: SiteBlueprintDTO;
  readonly reading: BaseReading;
  /** Whose limits the inputs of the reading have: `named` by the player, or what the belts brought `before` an upgrade. Without it they are full. */
  readonly rates?: 'named' | 'before';
  /** The site guessed what some inputs carry. */
  readonly isGuessed?: boolean;
  /** Why the run cannot follow this blueprint, as its reading found. */
  readonly unfit?: 'robots' | 'platform' | 'mall';
}

export interface TestRunTask {
  readonly blueprint: SpatialBlueprintIR;
  readonly gameData: GameDataId;
  readonly supply: TestSupply;
  readonly pasted?: PastedSubject;
}

/** An input that stayed empty in the run. */
export type UnfedInput = Pick<BaseInput, 'kind' | 'tx' | 'ty'>;

/** The report of the engine without the flow of every belt tile, which the page does not show. */
export interface TestRunResult {
  readonly report: Omit<FactoryReport, 'belts'>;
  readonly supply: TestSupply;
  readonly isPasted: boolean;
  readonly unfed: readonly UnfedInput[];
}

export type TestRunMessage = { readonly seconds: number } | { readonly result: TestRunResult } | { readonly message: string };

/** The longest run in game time. Belts of a large factory fill for hours, and some of them fail only in the fourth. */
export const longestRunSeconds = 6 * 3_600;

/**
 * Measured in Node on one core of a busy machine: 2,000 entities, six hours, 100 million events, 36 s; 21,500 entities, six
 * hours, 300 million events, 170 s. A run stops at this many events, so the same blueprint always stops at the same place.
 */
const fewestEvents = 120_000_000;
const mostEvents = 300_000_000;
const eventsPerEntity = 20_000;
export const maxEventsFor = (entities: number): number => Math.min(mostEvents, Math.max(fewestEvents, entities * eventsPerEntity));

/** From here on a run takes minutes. */
export const slowFrom = 6_000;
/** Above this the events would not last for the belts to fill, and a phone would run out of memory. */
export const largestFactory = 25_000;

/** Why a blueprint gets no button: nothing in it makes anything, its items spoil, it has recyclers, or it is too large. */
export type TestRunRefusal = 'empty' | 'spoils' | 'recycles' | 'large' | NonNullable<PastedSubject['unfit']>;

/** `undefined` for a name of a mod: a pasted blueprint may hold anything, and the run leaves such things out. */
function known<T>(get: (id: string) => T, id: string): T | undefined {
  try {
    return get(id);
  } catch {
    return undefined;
  }
}

export function testRunRefusal({ entities }: SpatialBlueprintIR, catalog: IGameDataCatalog, recipeIds?: Iterable<string>): TestRunRefusal | undefined {
  const entityOf = (id: string) => known((one) => catalog.getEntity(one), id);
  const recipes = [...new Set(recipeIds ?? entities.flatMap(({ recipeId }) => recipeId ?? []))].flatMap((id) => known((one) => catalog.getRecipe(one), id) ?? []);
  // Furnaces of a generated blueprint may take their recipe from what they are fed; then the machine itself is enough.
  if (!recipes.length && (recipeIds || !entities.some(({ prototypeId }) => entityOf(prototypeId)?.craftingSpeed))) return 'empty';
  const spoils = (itemId: string) => catalog.getSpoilage?.(itemId) !== undefined;
  if (recipes.some(({ ingredients, results }) => [...ingredients, ...results].some(({ itemId }) => spoils(itemId)))) return 'spoils';
  // The model knows no machine that puts its products down without an arm: a factory on scrap would stand still from the start.
  // A machine that can recycle itself is a recycler.
  const recycles = (prototypeId: string) => entityOf(prototypeId)?.craftingCategories?.includes(catalog.getRecyclingRecipe?.(prototypeId)?.category ?? '');
  if (entities.some(({ prototypeId }) => recycles(prototypeId))) return 'recycles';
  return entities.length > largestFactory ? 'large' : undefined;
}
