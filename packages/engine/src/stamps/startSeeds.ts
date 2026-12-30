import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';

export interface SeedItem {
  itemId: string;
  /** How much to put into one machine. */
  count: number;
  /** Into the fuel slot, not with the ingredients. */
  fuel: boolean;
  /** May be left out: the input will deliver the item. */
  optional: boolean;
}

/** A seed line of the description: `Seed per <machine> [of <recipe>] before start (<n> machines): <n> <item>[ in the fuel slot], ….` */
export interface SeedLine {
  machineId: string;
  /** The recipe, if the line names it. */
  recipeId: string | undefined;
  machines: number;
  /** To be put in not before the start but when the machine has the other ingredients for two cycles. */
  late: boolean;
  items: SeedItem[];
}

export const isSeedLine = (line: string): boolean => line.startsWith('Seed per ');

/** `undefined` means this is not a seed line or it cannot be read. */
export function parseSeedLine(line: string): SeedLine | undefined {
  const match = /^Seed per (\S+)(?: of (\S+))? (before start|once it holds its other ingredients for two crafts) \((\d+) machines?\): (.*)\.$/.exec(line);
  if (!match) return undefined;
  const items = match[5]!.split(', ').map((entry): SeedItem | undefined => {
    const seed = /^(\d+) (\S+)( in the fuel slot)?( \(optional: [^)]*\))?$/.exec(entry);
    return seed ? { itemId: seed[2]!, count: Number(seed[1]), fuel: !!seed[3], optional: !!seed[4] } : undefined;
  });
  if (!items.every((item) => item !== undefined)) return undefined;
  return { machineId: match[1]!, recipeId: match[2], machines: Number(match[4]), late: match[3] !== 'before start', items };
}

export const seedLines = (description: string | undefined): SeedLine[] =>
  (description?.split('\n') ?? []).flatMap((line) => parseSeedLine(line) ?? []);

/** The loop recipe the line does not name: the only one on these machines that makes the item and takes it back (as ingredient or fuel). */
export function seedRecipe({ entities }: Pick<SpatialBlueprintIR, 'entities'>, machineId: string, itemId: string, catalog: IGameDataCatalog): string | undefined {
  const fuel = catalog.getEntity(machineId).burnerPowerKW !== undefined && !!catalog.getFuelValueMJ?.(itemId);
  const own = [...new Set(entities.flatMap(({ prototypeId, recipeId }) => prototypeId === machineId && recipeId ? [recipeId] : []))].filter((id) => {
    const { ingredients, results } = catalog.getRecipe(id);
    return results.some((flow) => flow.itemId === itemId) && (fuel || ingredients.some((flow) => flow.itemId === itemId));
  });
  return own.length === 1 ? own[0] : undefined;
}
