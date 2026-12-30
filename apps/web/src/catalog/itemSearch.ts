import type { CatalogItem } from './gameCatalog';

export interface ItemMatch extends CatalogItem {
  name: string;
}

function normalize(text: string): string {
  return text.toLocaleLowerCase().replace(/[-_’']/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Item search by the name in the current language, the English name and the ID. First matches at the start of the
 * name, then at the start of a word, then anywhere; within a group, by name.
 */
export function searchItems(
  items: readonly CatalogItem[], query: string, name: (id: string) => string, englishName: (id: string) => string
): ItemMatch[] {
  const needle = normalize(query);
  const ranked: Array<{ match: ItemMatch; rank: number }> = [];
  for (const item of items) {
    const label = name(item.id);
    const haystacks = [label, englishName(item.id), item.id].map(normalize);
    let rank = needle ? Infinity : 0;
    for (const text of haystacks) {
      if (!needle) break;
      if (text.startsWith(needle)) rank = Math.min(rank, 0);
      else if (text.includes(` ${needle}`)) rank = Math.min(rank, 1);
      else if (text.includes(needle)) rank = Math.min(rank, 2);
    }
    if (rank !== Infinity) ranked.push({ match: { ...item, name: label }, rank });
  }
  return ranked
    .sort((a, b) => a.rank - b.rank || a.match.name.localeCompare(b.match.name) || (a.match.id < b.match.id ? -1 : 1))
    .map(({ match }) => match);
}
