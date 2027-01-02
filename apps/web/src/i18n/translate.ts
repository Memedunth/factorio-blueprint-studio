import { defaultLocale, isLocale, languages, localeTexts } from './locale';
import type { Locale } from './locale';
import type { MessageKey } from './messages';

export type { Locale };

export type MessageParams = Readonly<Record<string, string | number>>;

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
const pseudoRecipes: Readonly<Record<string, MessageKey>> = { research: 'recipe.research', 'rocket-part': 'recipe.rocketPart' };

/** An entity of a pasted blueprint may be called "constructor", which every object has. */
const own = <T>(texts: Readonly<Record<string, T>>, id: string): T | undefined => (Object.hasOwn(texts, id) ? texts[id] : undefined);

/** Whether there is an item name with this ID; recipes without a same-named item have only a recipe name. */
export function hasItemName(id: string): boolean {
  return Object.hasOwn(pseudoRecipes, id) || Object.hasOwn(localeTexts(defaultLocale).names.item, id);
}

export function itemName(locale: Locale, id: string): string {
  const { site, names } = localeTexts(locale);
  const pseudo = own(pseudoRecipes, id);
  return (pseudo && site[pseudo]) ?? own(names.item, id) ?? humanizeId(id);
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
  const { site, names: { recipe, technology } } = localeTexts(locale);
  const item = (id: string) => itemName(locale, id);
  const numbers = new Intl.NumberFormat(locale, { maximumSignificantDigits: 6 });
  const percents = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  return {
    locale,
    t: (key, params) => interpolate(site[key]!, params),
    item,
    entity: item,
    recipe: (id) => own(recipe, id) ?? item(id),
    technology: (id) => own(technology, id) ?? item(id),
    number: (value) => numbers.format(value),
    percent: (value) => percents.format(value),
    fixed: (value, digits) => new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    }).format(value)
  };
}

export const localeStorageKey = 'fbs.locale';

/** First-visit language: the browser's own if the site has it (`de-AT` finds `de`, `zh` finds `zh-CN`), otherwise English. */
export function firstLocale(browserLanguage: string | undefined): Locale {
  const wanted = (browserLanguage ?? '').toLowerCase();
  const base = (tag: string) => tag.toLowerCase().split('-')[0];
  const codes = Object.keys(languages);
  return codes.find((code) => code.toLowerCase() === wanted) ?? codes.find((code) => base(code) === base(wanted)) ?? defaultLocale;
}

/** A saved choice always wins; without it, the language of the entry page, and then of the browser (`firstLocale`). */
export function savedLocale(storage: Pick<Storage, 'getItem'> | undefined, browserLanguage?: string, pageLocale?: Locale): Locale {
  const unchosen = pageLocale ?? firstLocale(browserLanguage);
  try {
    const stored = storage?.getItem(localeStorageKey);
    return isLocale(stored) ? stored : unchosen;
  } catch {
    return unchosen;
  }
}

export function saveLocale(storage: Pick<Storage, 'setItem'> | undefined, locale: Locale): void {
  try {
    storage?.setItem(localeStorageKey, locale);
  } catch {
    // Private mode or blocked storage: the choice simply will not survive a reload.
  }
}
