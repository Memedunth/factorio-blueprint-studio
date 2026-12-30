/** Parsing of the game localization files (`locale/<language>/*.cfg`): sections `[entity-name]`, `[item-name]` and so on. */

export type LocaleSections = Map<string, Map<string, string>>;

export function parseLocale(text: string, into: LocaleSections = new Map()): LocaleSections {
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1]!;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const values = into.get(section) ?? new Map<string, string>();
    values.set(key, line.slice(eq + 1));
    into.set(section, values);
  }
  return into;
}

const referenceSections: Readonly<Record<string, string>> = {
  ENTITY: 'entity-name', ITEM: 'item-name', FLUID: 'fluid-name', RECIPE: 'recipe-name', TILE: 'tile-name'
};

/**
 * A name with `__ITEM__iron-plate__`, `__ENTITY__…__` references substituted.
 * The game fills parameter placeholders (`__1__`) and `[…]` markup itself; names have none.
 */
export function localized(sections: LocaleSections, section: string, key: string, depth = 0): string | undefined {
  const value = sections.get(section)?.get(key);
  if (value === undefined || depth > 4) return value;
  return value.replace(/__([A-Z]+)__([a-z0-9-]+)__/g, (match, kind: string, id: string) => {
    const target = referenceSections[kind];
    return target ? localized(sections, target, id, depth + 1) ?? match : match;
  });
}
