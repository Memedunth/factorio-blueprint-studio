import { en } from './en';
import type { MessageKey, Messages } from './en';
import gameNames from './gameNames.json';
import { uk } from './uk';

export const locales = ['en', 'uk'] as const;
export type Locale = typeof locales[number];
export const defaultLocale: Locale = 'en';
/** Language names in their own languages for the switcher. */
export const localeNames: Readonly<Record<Locale, string>> = { en: 'English', uk: 'Українська' };
/** The same for the narrow switcher in the header. */
export const localeShortNames: Readonly<Record<Locale, string>> = { en: 'EN', uk: 'УК' };
export const dictionaries: Readonly<Record<Locale, Messages>> = { en, uk };
/** Short names from the Factorio localisation; `tools/sprite-gen/site-names.ts` writes the file. */
interface GameNames {
  readonly item: Readonly<Record<string, string>>;
  /** Only names that differ from the name of the item with the same ID. */
  readonly recipe: Readonly<Record<string, string>>;
  readonly technology: Readonly<Record<string, string>>;
}
const names: Readonly<Record<Locale, GameNames>> = gameNames;

const intlLocales: Readonly<Record<Locale, string>> = { en: 'en-US', uk: 'uk-UA' };

export type MessageParams = Readonly<Record<string, string | number>>;

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (locales as readonly string[]).includes(value);
}

/** Substitutes `{name}` in the template; an unknown placeholder stays as is so the error is visible. */
export function interpolate(template: string, params: MessageParams = {}): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match);
}

export function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map(([, name]) => name!).sort();
}

/** `iron-gear-wheel` → `Iron gear wheel`. */
export function humanizeId(id: string): string {
  const words = id.split('-').filter(Boolean).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Engine pseudo-recipes: we explain which machine performs them. */
const pseudoRecipes: Readonly<Record<Locale, Readonly<Record<string, string>>>> = {
  en: { research: 'Research (labs)', 'rocket-part': 'Rocket part (rocket silo)' },
  uk: { research: 'Дослідження (лабораторії)', 'rocket-part': 'Елемент ракети (ракетна шахта)' }
};

/** Whether there is an item name with this ID; recipes without a same-named item have only a recipe name. */
export function hasItemName(id: string): boolean {
  return id in pseudoRecipes.en || id in names.en.item;
}

export function itemName(locale: Locale, id: string): string {
  return pseudoRecipes[locale][id] ?? names[locale].item[id] ?? humanizeId(id);
}

export interface Translator {
  readonly locale: Locale;
  t(key: MessageKey, params?: MessageParams): string;
  /** Name of an item, fluid or building, as in the game. */
  item(id: string): string;
  /** Name of a blueprint entity. */
  entity(id: string): string;
  /** Recipe name. */
  recipe(id: string): string;
  /** Technology name, as in the game, with the level number. */
  technology(id: string): string;
  number(value: number): string;
  percent(value: number): string;
  /** A number with exactly `digits` decimals. */
  fixed(value: number, digits: number): string;
}

export function createTranslator(locale: Locale): Translator {
  const messages = dictionaries[locale];
  const { recipe, technology } = names[locale];
  const item = (id: string) => itemName(locale, id);
  const numbers = new Intl.NumberFormat(intlLocales[locale], { maximumSignificantDigits: 6 });
  const percents = new Intl.NumberFormat(intlLocales[locale], { style: 'percent', maximumFractionDigits: 1 });
  return {
    locale,
    t: (key, params) => interpolate(messages[key], params),
    item,
    entity: item,
    recipe: (id) => recipe[id] ?? item(id),
    technology: (id) => technology[id] ?? item(id),
    number: (value) => numbers.format(value),
    percent: (value) => percents.format(value),
    fixed: (value, digits) => new Intl.NumberFormat(intlLocales[locale], {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    }).format(value)
  };
}

const storageKey = 'fbs.locale';

/** First-visit language: Ukrainian if the browser uses it, otherwise English. */
export function firstLocale(browserLanguage: string | undefined): Locale {
  return /^uk(-|$)/i.test(browserLanguage ?? '') ? 'uk' : defaultLocale;
}

/** A saved choice always wins; without it, the browser language (`firstLocale`). */
export function loadLocale(storage: Pick<Storage, 'getItem'> | undefined, browserLanguage?: string): Locale {
  try {
    const stored = storage?.getItem(storageKey);
    return isLocale(stored) ? stored : firstLocale(browserLanguage);
  } catch {
    return firstLocale(browserLanguage);
  }
}

export function saveLocale(storage: Pick<Storage, 'setItem'> | undefined, locale: Locale): void {
  try {
    storage?.setItem(storageKey, locale);
  } catch {
    // Private mode or blocked storage: the choice simply will not survive a reload.
  }
}
