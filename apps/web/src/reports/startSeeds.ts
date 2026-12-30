import { seedLines, seedRecipe } from '@fbs/engine';
import type { SeedItem, SeedLine } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import type { Translator } from '../i18n/translate';

/** Seeds of the blueprints, taken from the lines of their descriptions: equal requests of different blocks are merged. */
export function startSeeds(layouts: readonly SpatialBlueprintIR[], catalog: IGameDataCatalog): SeedLine[] {
  const merged = new Map<string, SeedLine>();
  for (const layout of layouts) {
    for (const line of seedLines(layout.description)) {
      const main = line.items.find(({ optional }) => !optional) ?? line.items[0]!;
      const recipeId = line.recipeId ?? seedRecipe(layout, line.machineId, main.itemId, catalog);
      const key = JSON.stringify([line.machineId, recipeId, line.late, line.items]);
      merged.set(key, { ...line, recipeId, machines: line.machines + (merged.get(key)?.machines ?? 0) });
    }
  }
  return [...merged.values()];
}

/** What to put where and how much is on the first line; details follow. */
export function startSeedText({ machineId, recipeId, machines, late, items }: SeedLine, { t, item, entity, recipe, number }: Translator): string[] {
  const list = (chosen: readonly SeedItem[], times: number) => chosen
    .map(({ itemId, count, fuel }) => t(fuel && times === 1 ? 'startSeeds.fuel' : 'startSeeds.item', { count: number(count * times), item: item(itemId) })).join(', ');
  const needed = items.filter(({ optional }) => !optional);
  const spare = items.filter(({ optional }) => optional);
  const machine = entity(machineId);
  return [
    ...needed.length ? [t('startSeeds.line', {
      where: recipeId ? t('startSeeds.machineOf', { machine, recipe: recipe(recipeId) }) : machine,
      items: list(needed, 1), machines: number(machines), total: list(needed, machines)
    })] : [],
    ...late ? [t('startSeeds.late')] : [],
    ...spare.length ? [t('startSeeds.optional', { items: list(spare, 1), total: list(spare, machines) })] : []
  ];
}
