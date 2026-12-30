import type { DatasetCatalog } from '@fbs/data';
import { ResearchState, SurfaceScope } from '@fbs/engine';
import type { BeltTier } from '@fbs/ir';
import {
  catalogForbiddableRecipes, catalogMachineGroups, catalogRecipeChoices, catalogSciencePacks, forbiddableRecipes,
  isProfileAllowedRecipe, machineGroups, recipeChoices, sciencePackItems
} from './constraintChoices';
import type { MachineGroup, RecipeChoice } from './constraintChoices';
import { availableBeltTiers, catalog, catalogItems, isFluidItem, isKnownId, isScienceItem, producibleItems } from './gameCatalog';
import type { CatalogItem } from './gameCatalog';
import { loadGameCatalog } from './gameDataId';
import type { GameDataId } from './gameDataId';

export {
  catalogVersionOf, defaultSurfaceId, gameDataIdOf, gameDataIds, gameDataOfIntent, gameVersionOf, isSurfaceId, loadGameCatalog,
  surfaceIds
} from './gameDataId';
export type { GameDataId, GameVersion } from './gameDataId';

/**
 * The catalog and everything the interface derives from it: items, machine groups, science packs, selectable recipes,
 * research level. One object per data set, so components take it from the context (`useGameData`), not from a module.
 */
export interface GameData {
  readonly id: GameDataId;
  readonly catalog: DatasetCatalog;
  readonly items: readonly CatalogItem[];
  readonly beltTiers: readonly BeltTier[];
  readonly machineGroups: readonly MachineGroup[];
  readonly sciencePacks: readonly string[];
  readonly recipeChoices: readonly RecipeChoice[];
  readonly forbiddableRecipes: readonly string[];
  isFluidItem(id: string): boolean;
  isKnownId(id: string): boolean;
  isScienceItem(id: string): boolean;
  isProfileAllowedRecipe(id: string): boolean;
}

/** Vanilla: the same values as the module constants of `gameCatalog.ts` and `constraintChoices.ts`, without recomputing. */
export const baseGameData: GameData = {
  id: 'base', catalog, items: catalogItems, beltTiers: availableBeltTiers(catalog),
  machineGroups: catalogMachineGroups, sciencePacks: catalogSciencePacks, recipeChoices: catalogRecipeChoices,
  forbiddableRecipes: catalogForbiddableRecipes, isFluidItem, isKnownId, isScienceItem, isProfileAllowedRecipe
};

/** The same for any catalog (Space Age). Default machines are the catalog's legacy tiers, as in vanilla. */
export function createGameData(id: GameDataId, source: DatasetCatalog): GameData {
  const items = producibleItems(source);
  const fluids = new Set(items.filter(({ isFluid }) => isFluid).map(({ id: itemId }) => itemId));
  const known = new Set<string>([
    ...items.map(({ id: itemId }) => itemId),
    ...source.dataset.items.map(({ id: itemId }) => itemId),
    ...source.dataset.fluids.map(({ id: itemId }) => itemId),
    ...source.dataset.recipes.map(({ id: recipeId }) => recipeId),
    ...source.profile.extraRecipes.map(({ id: recipeId }) => recipeId)
  ]);
  const sciencePacks = sciencePackItems(source);
  const science = new Set([...sciencePacks, 'research']);
  const legacy = [source.defaults?.furnaceTiers?.steel, source.defaults?.assemblerTiers?.['2']]
    .filter((machine): machine is string => machine !== undefined);
  const forbiddable = forbiddableRecipes(source);
  const allowed = new Set(forbiddable);
  return {
    id, catalog: source, items, beltTiers: availableBeltTiers(source),
    machineGroups: machineGroups(source, legacy), sciencePacks, recipeChoices: recipeChoices(source),
    forbiddableRecipes: forbiddable,
    isFluidItem: (itemId) => fluids.has(itemId),
    isKnownId: (itemId) => known.has(itemId),
    isScienceItem: (itemId) => science.has(itemId),
    isProfileAllowedRecipe: (recipeId) => allowed.has(recipeId)
  };
}

const loaded = new Map<GameDataId, Promise<GameData>>([['base', Promise.resolve(baseGameData)]]);

/** Data set for the interface; vanilla loads nothing. */
export function loadGameData(id: GameDataId): Promise<GameData> {
  const existing = loaded.get(id);
  if (existing) return existing;
  const created = loadGameCatalog(id).then((source) => createGameData(id, source));
  created.catch(() => {
    if (loaded.get(id) === created) loaded.delete(id);
  });
  loaded.set(id, created);
  return created;
}

/** Research state of the player's level in the data set's catalog; `undefined` means everything is researched. */
export function researchStateOf(game: GameData, sciencePacks: readonly string[] | undefined): ResearchState {
  return new ResearchState(game.catalog, sciencePacks);
}

/** Belt tiers researched at the player's level, in order of speed. */
export function researchedBeltTiersOf(game: GameData, sciencePacks: readonly string[] | undefined): BeltTier[] {
  const state = researchStateOf(game, sciencePacks);
  return game.beltTiers.filter((tier) => state.entityGap(game.catalog.getBeltEntityId(tier)) === undefined);
}

/**
 * Simple mode machines: in each group the default one if researched, otherwise the fastest researched, and if none is
 * researched, the default one, and the engine will say what is missing. The same rule as `automaticMachines` for vanilla.
 */
export function automaticMachinesOf(game: GameData, sciencePacks: readonly string[] | undefined): Record<string, string> {
  const state = researchStateOf(game, sciencePacks);
  return Object.fromEntries(game.machineGroups.map(({ role, machines, defaultId }) => {
    if (state.entityGap(defaultId) === undefined) return [role, defaultId];
    const open = machines.filter((id) => state.entityGap(id) === undefined)
      .sort((a, b) => (game.catalog.getEntity(a).craftingSpeed ?? 0) - (game.catalog.getEntity(b).craftingSpeed ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
    return [role, open[open.length - 1] ?? defaultId];
  }));
}

/**
 * Items the surface produces from what is on it and from imports (the engine's `SurfaceScope`). `undefined` means the
 * data set knows no surface.
 */
export function surfaceProducible(game: GameData, surfaceId: string, supplied: readonly string[] = []): ReadonlySet<string> | undefined {
  const surface = game.catalog.getSurface(surfaceId);
  if (!surface) return undefined;
  const scope = new SurfaceScope(game.catalog, surface, { supplied: new Set(supplied) });
  return new Set(game.items.filter(({ id }) => scope.isRaw(id) || scope.isProducible(id)).map(({ id }) => id));
}
