import { recipeProductivityEffect } from '@fbs/engine';
import type { GameData } from './gameData';

/**
 * Advanced mode options that make sense only where the catalog has them: belt stack height and recipe productivity
 * technology levels. The vanilla set has neither, so the base game does not show or pass them.
 */

export type BeltStackSize = 1 | 2 | 3 | 4;

/** A technology with the `change-recipe-productivity` effect: the recipes it speeds up and the highest level. */
export interface ProductivityTechnology {
  id: string;
  /** The highest level; `undefined` means an infinite technology. */
  maxLevel?: number;
  recipes: readonly string[];
}

const stackCache = new WeakMap<GameData, number>();
const technologyCache = new WeakMap<GameData, readonly ProductivityTechnology[]>();

/** The largest belt stack height that any inserter of the set gives; 1 means the set has no stacks. */
export function maxBeltStackSizeOf(game: GameData): number {
  let max = stackCache.get(game);
  if (max === undefined) {
    max = 1;
    for (const { id } of game.catalog.dataset.entities) max = Math.max(max, game.catalog.getEntity(id).maxBeltStackSize ?? 1);
    stackCache.set(game, max);
  }
  return max;
}

/** Selectable stack heights: from 1 to the set's largest; empty if there are no stacks. */
export function beltStackChoices(game: GameData): BeltStackSize[] {
  const max = Math.min(4, maxBeltStackSizeOf(game));
  return max > 1 ? ([1, 2, 3, 4] as const).filter((size) => size <= max) : [];
}

/** Recipe productivity technologies of the set in data set order. */
export function productivityTechnologies(game: GameData): readonly ProductivityTechnology[] {
  let list = technologyCache.get(game);
  if (!list) {
    list = (game.catalog.listTechnologies?.() ?? []).flatMap(({ id, maxLevel, hidden, effects }) => {
      const recipes = (effects ?? []).filter(({ type, target }) => type === recipeProductivityEffect && target !== undefined)
        .map(({ target }) => target!);
      if (hidden || !recipes.length) return [];
      return [{ id, ...(maxLevel !== 'infinite' && { maxLevel: maxLevel ?? 1 }), recipes: [...new Set(recipes)] }];
    });
    technologyCache.set(game, list);
  }
  return list;
}

/** Levels without zero ones and without technologies the set does not know as productivity technologies. */
export function cleanTechnologyLevels(
  game: GameData, levels: Readonly<Record<string, number>> | undefined
): Record<string, number> | undefined {
  if (!levels) return undefined;
  const known = new Set(productivityTechnologies(game).map(({ id }) => id));
  const entries = Object.entries(levels).filter(([id, level]) => known.has(id) && level !== 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length ? Object.fromEntries(entries) : undefined;
}
