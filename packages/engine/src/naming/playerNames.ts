import type { IGameDataCatalog } from '@fbs/ir';

/**
 * Words for what a player finds in the blueprint library of the game: plain English made of IDs alone. So the same request
 * has the same bytes on the site, in the command line and for an AI assistant, in every language.
 */

/** An item or fluid that enters or leaves a blueprint. */
export interface NamedFlow {
  readonly itemId: string;
  readonly ratePerSec: number;
}

/** "electronic-circuit" is "electronic circuit", "speed-module-3" is "speed module 3"; "uranium-235" keeps its hyphen, as in the game. */
export const idWords = (id: string): string => id.replace(/-(?!\d{2})/g, ' ');
const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);
/** The same as the beginning of a name: "Electronic circuit". */
export const nameOfId = (id: string): string => capital(idWords(id));

/** Three digits are enough to choose belts by; a big number keeps its whole part. */
export const shortNumber = (value: number): string => String(value < 100 ? Number(value.toPrecision(3)) : Math.round(value));

/** The same rate in a unit that leaves something before the decimal point. */
const units = [['/s', 1], ['/min', 60], ['/h', 3600]] as const;
/** "5/s"; a slow one is "2/min", not "0.0333/s". */
export function rateWords(ratePerSec: number): string {
  // As rounded: 0.0999999 is "0.1/s" too.
  const [unit, factor] = units.find(([, seconds]) => Number(shortNumber(ratePerSec * seconds)) >= 0.1) ?? units[units.length - 1]!;
  return `${shortNumber(ratePerSec * factor)}${unit}`;
}

/** One entry per item, in the order of the list. */
export function sumFlows(flows: readonly NamedFlow[]): NamedFlow[] {
  const sums = new Map<string, number>();
  for (const { itemId, ratePerSec } of flows) sums.set(itemId, (sums.get(itemId) ?? 0) + ratePerSec);
  return [...sums].map(([itemId, ratePerSec]) => ({ itemId, ratePerSec })).filter(({ ratePerSec }) => ratePerSec > 1e-9);
}
/** The same, the fastest first: the order of ports says nothing to a player. */
export const fastestFirst = (flows: readonly NamedFlow[]): NamedFlow[] =>
  sumFlows(flows).sort((a, b) => b.ratePerSec - a.ratePerSec || (a.itemId < b.itemId ? -1 : 1));

/** "electronic circuit 5/s"; a number at the end of the name does not run into the rate: "speed module 3 at 2/s". */
const oneFlow = ({ itemId, ratePerSec }: NamedFlow): string => `${idWords(itemId)}${/\d$/.test(itemId) ? ' at' : ''} ${rateWords(ratePerSec)}`;

/** Two products with long names would not fit into a slot of the library. */
const longestPair = 60;
/** "Electronic circuit 5/s", "Plastic bar 2/s and sulfur 1/s", "Automation science pack 1/s and 2 more". */
export function productWords(products: readonly NamedFlow[]): string {
  const [first, ...others] = products.map(oneFlow);
  if (first === undefined) return '';
  const pair = `${first} and ${others[0]}`;
  return capital(!others.length ? first : others.length === 1 && pair.length <= longestPair ? pair : `${first} and ${others.length} more`);
}

/** "iron plate 5/s, coal 1.2/s". */
export const flowWords = (flows: readonly NamedFlow[]): string => fastestFirst(flows).map(oneFlow).join(', ');

/** Flows, or the words for what is not one: "20 MW". */
type Flows = readonly NamedFlow[] | string;
/** The first lines of a description: what to bring, what comes out, and what has to be taken away besides. */
export function flowLines({ bring = '', get = '', surplus = '' }: { bring?: Flows; get?: Flows; surplus?: Flows }): string[] {
  const [inputs, products, rest] = [bring, get, surplus].map((flows) => (typeof flows === 'string' ? flows : flowWords(flows))) as [string, string, string];
  return [
    ...(inputs ? [`Bring: ${inputs}`] : []),
    ...(products ? [`Get: ${products}${rest && `; also take away: ${rest}`}`] : rest ? [`Take away: ${rest}`] : [])
  ];
}

/** `description` with the lines in front of it; `undefined` when there is nothing to say. */
export const withFlowLines = (lines: readonly string[], description: string | undefined): string | undefined =>
  [...lines, ...(description ? [description] : [])].join('\n') || undefined;

/**
 * A text with the IDs of the catalog as words: "30 × electric-mining-drill" is "30 × electric mining drill". Other words with a
 * hyphen ("day-night") stay.
 */
export function plainWords(text: string, catalog: IGameDataCatalog): string {
  const finds = (lookUp: () => unknown) => {
    try {
      return Boolean(lookUp());
    } catch {
      return false;
    }
  };
  return text.replace(/[a-z]+(?:-[a-z0-9]+)+/g, (word) =>
    (finds(() => catalog.getEntity(word)) || finds(() => catalog.getRecipe(word)) || catalog.getRecipesProducing(word).length
      || catalog.getResource?.(word) || catalog.getTechnology?.(word)) ? idWords(word) : word);
}
