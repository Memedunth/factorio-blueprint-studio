import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gameNames, mergeCatalogIds } from './src/build.js';
import type { CatalogIds } from './src/build.js';
import { localized, parseLocale } from './src/locale.js';
import type { LocaleSections } from './src/locale.js';

/**
 * Writes the site's default names (`names.json` of every folder in `apps/web/src/i18n/locales`) from the localization of the installed Factorio:
 * only short names of the items, fluids, buildings, recipes and technologies that are in the data sets. No descriptions
 * and no localization files themselves are included.
 *
 *   npm run names:gen -- --game "C:/…/Factorio"
 */
const flag = process.argv.indexOf('--game');
const game = (flag > 0 ? process.argv[flag + 1] : undefined) ?? process.env.FACTORIO_PATH ?? 'C:/Games/Steam/steamapps/common/Factorio';
const localesDir = 'apps/web/src/i18n/locales';
/** The game's folder of a language: `de` is `de`, `es` is `es-ES`. */
function gameLanguage(code: string): string {
  const folders = readdirSync(path.join(game, 'data/core/locale'));
  const found = folders.find((name) => name === code) ?? folders.find((name) => name.startsWith(`${code}-`));
  if (!found) throw new Error(`Factorio has no language ${code}; it has ${folders.join(', ')}`);
  return found;
}
if (!existsSync(path.join(game, 'data/base'))) throw new Error(`Factorio not found at ${game}; pass --game <install dir> or set FACTORIO_PATH`);

type Dataset = CatalogIds & { readonly railway: ReadonlyArray<{ id: string }>; readonly technologies: ReadonlyArray<{ id: string }> };
const datasets = ['vanilla-base', 'space-age'].map((name) =>
  JSON.parse(readFileSync(`packages/data/src/generated/${name}.json`, 'utf8')) as Dataset);
const catalog = mergeCatalogIds(datasets);
const railway = new Set(datasets.flatMap((data) => data.railway.map(({ id }) => id)));
const technologies = new Set(datasets.flatMap((data) => data.technologies.map(({ id }) => id)));

/** Levels of one technology share a name: `automation-2` → "Automation 2"; the first level only ever has a number. */
function technologyLevel(sections: LocaleSections, id: string): string | undefined {
  const level = /^(.+)-(\d+)$/.exec(id);
  const base = level && localized(sections, 'technology-name', level[1]!);
  return base ? `${base} ${level[2]}` : localized(sections, 'technology-name', `${id}-1`);
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const sorted = (names: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(names).sort(([a], [b]) => a < b ? -1 : 1));

const result = Object.fromEntries(readdirSync(localesDir).map((code) => {
  const language = gameLanguage(code);
  const sections: LocaleSections = new Map();
  for (const mod of ['core', 'base', 'elevated-rails', 'quality', 'recycler', 'space-age']) {
    const folder = path.join(game, 'data', mod, 'locale', language);
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((name) => name.endsWith('.cfg')).sort()) {
      parseLocale(readFileSync(path.join(folder, file), 'utf8'), sections);
    }
  }
  const names = gameNames(sections, catalog);
  const find = (id: string, ...kinds: readonly string[]) => {
    for (const kind of kinds) {
      const name = localized(sections, `${kind}-name`, id);
      if (name) return name;
    }
    return undefined;
  };
  const fill = (kind: string, key: string, value: string | undefined) => {
    const template = localized(sections, `${kind}-name`, key);
    return template && value ? capitalized(template.replace('__1__', value)) : undefined;
  };
  const item: Record<string, string> = {};
  const itemIds = new Set([...catalog.items, ...catalog.fluids, ...catalog.entities].map(({ id }) => id).concat([...railway]));
  for (const id of itemIds) {
    const name = find(id, 'item', 'fluid', 'entity', 'equipment')
      ?? fill('item', 'filled-barrel', names.fluid[id.replace(/-barrel$/, '')])
      ?? fill('item', 'parameter-x', /^parameter-(\d+)$/.exec(id)?.[1])
      ?? find(id.replace(/-\d+$/, ''), 'item');
    if (name) item[id] = name;
  }
  const recipe: Record<string, string> = {};
  for (const { id } of catalog.recipes) {
    const fluid = /^(empty-)?(.+)-barrel$/.exec(id);
    const name = find(id, 'recipe')
      ?? (id.endsWith('-recycling') ? fill('recipe', 'recycling', item[id.slice(0, -'-recycling'.length)]) : undefined)
      ?? (fluid ? fill('recipe', fluid[1] ? 'empty-filled-barrel' : 'fill-barrel', names.fluid[fluid[2]!]) : undefined)
      ?? names.recipe[id];
    // Names equal to the item's are not repeated: the translator itself goes from the recipe to the item.
    if (name && name !== item[id]) recipe[id] = name;
  }
  const technology: Record<string, string> = {};
  for (const id of technologies) {
    const name = find(id, 'technology') ?? technologyLevel(sections, id);
    if (name) technology[id] = name;
  }
  return [code, { item: sorted(item), recipe: sorted(recipe), technology: sorted(technology) }];
}));
for (const [language, names] of Object.entries(result)) {
  writeFileSync(path.join(localesDir, language, 'names.json'), `${JSON.stringify(names, null, 1)}\n`);
  console.log(language, Object.entries(names).map(([kind, list]) => `${kind} ${Object.keys(list).length}`).join(', '));
}
console.log(`Wrote names.json in ${localesDir}/*`);
