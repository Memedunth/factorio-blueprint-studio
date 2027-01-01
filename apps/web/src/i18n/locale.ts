import english from './locales/en/site';
import type englishBalancer from './locales/en/balancer';
import type englishMall from './locales/en/mall';
import type englishMining from './locales/en/mining';
import type englishPower from './locales/en/power';
import type englishRail from './locales/en/rail';
import type englishRobots from './locales/en/robots';
import type englishShip from './locales/en/ship';
import englishNames from './locales/en/names.json';

/**
 * Languages of the site. Each is a folder of `locales`, and nothing else has to know about it: `language.json` puts it in the
 * switcher, the other files hold texts. English is in the start bundle, except for the kinds; another language is loaded when
 * it is chosen, and any text or file it lacks is shown in English.
 */
export type Locale = string;
export const defaultLocale: Locale = 'en';

export type Dictionary = Readonly<Record<string, string>>;

/** Short names from the Factorio localisation; `npm run names:gen` writes `names.json` of every language. */
export interface GameNames {
  readonly item: Dictionary;
  /** Only names that differ from the name of the item with the same ID. */
  readonly recipe: Dictionary;
  readonly technology: Dictionary;
}

const englishTexts = { site: english };
/** English texts that come with the form of their kind (`english` of `kindMessages`), so the start bundle does not carry them. */
interface FormTexts {
  readonly mall: typeof englishMall;
  readonly balancer: typeof englishBalancer;
  readonly mining: typeof englishMining;
  readonly power: typeof englishPower;
  readonly rail: typeof englishRail;
  readonly robots: typeof englishRobots;
  readonly ship: typeof englishShip;
}
type EnglishTexts = typeof englishTexts & FormTexts;
export type Section = keyof EnglishTexts;
export const sections: readonly Section[] = ['site', 'mall', 'balancer', 'mining', 'power', 'rail', 'robots', 'ship'];
/** Texts of one file of another language: known keys only, some may be missing. */
export type LocaleSection<S extends Section> = Readonly<Partial<Record<keyof EnglishTexts[S], string>>>;

type LocaleTexts = Readonly<Record<keyof typeof englishTexts, Dictionary>> & Readonly<Partial<Record<keyof FormTexts, Dictionary>>> & { readonly names: GameNames };

/** `language.json`: the name in the language itself, a short one for the header, and whether every text is translated. */
export interface LanguageInfo {
  readonly name: string;
  readonly short: string;
  readonly complete: boolean;
}

const folderOf = (path: string) => path.split('/').at(-2)!;

export const languages: Readonly<Record<Locale, LanguageInfo>> = Object.fromEntries(Object.entries(
  import.meta.glob<LanguageInfo>('./locales/*/language.json', { eager: true, import: 'default' })
).map(([path, info]) => [folderOf(path), info]));

/** English first, the others by code. */
export const locales: readonly Locale[] = [defaultLocale, ...Object.keys(languages).filter((code) => code !== defaultLocale).sort()];

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(languages, value);
}

const files = import.meta.glob<Dictionary | GameNames>(
  ['./locales/*/{site,balancer,mall,mining,power,rail,robots,ship}.ts', './locales/*/names.json', '!./locales/en/*'], { import: 'default' }
);

const englishLocale: LocaleTexts = { ...englishTexts, names: englishNames };
const loaded = new Map<Locale, LocaleTexts>([[defaultLocale, englishLocale]]);

export const isLocaleLoaded = (locale: Locale) => loaded.has(locale);

/** Loads the texts of a language; afterwards `localeTexts` has them. Texts it lacks are filled from English. */
export async function loadLocaleTexts(locale: Locale): Promise<void> {
  if (loaded.has(locale) || !isLocale(locale)) return;
  const own = Object.fromEntries(await Promise.all(Object.entries(files).filter(([path]) => folderOf(path) === locale)
    .map(async ([path, load]) => [path.split('/').at(-1)!.replace(/\.\w+$/, ''), await load()] as const)));
  const names = own.names as GameNames | undefined;
  loaded.set(locale, {
    ...Object.fromEntries(sections.map((section) => [section, { ...(englishTexts as Partial<Record<Section, Dictionary>>)[section], ...own[section] }])) as unknown as Record<Section, Dictionary>,
    names: {
      item: { ...englishNames.item, ...names?.item },
      // An English recipe name must not hide the translated name of its item.
      recipe: names ? names.recipe : englishNames.recipe,
      technology: { ...englishNames.technology, ...names?.technology }
    }
  });
}

/** Texts of a loaded language; before it is loaded, the English ones. */
export const localeTexts = (locale: Locale): LocaleTexts => loaded.get(locale) ?? englishLocale;

export type KindMessages = Readonly<Record<Locale, Dictionary>>;

/** Dictionaries of a factory kind by language. `wrap` may add behaviour to a dictionary, see `kinds/rail/messages.ts`. */
export function kindMessages<S extends Exclude<Section, 'site'>>(
  section: S, english: EnglishTexts[S], wrap: (texts: Dictionary, locale: Locale) => Dictionary = (texts) => texts
): KindMessages {
  const wrapped = new Map<Dictionary | undefined, Dictionary>();
  const messages: Record<Locale, Dictionary> = {};
  for (const locale of locales) {
    Object.defineProperty(messages, locale, {
      enumerable: true,
      get() {
        const texts = localeTexts(locale)[section];
        if (!wrapped.has(texts)) wrapped.set(texts, wrap({ ...english, ...texts }, locale));
        return wrapped.get(texts);
      }
    });
  }
  return messages;
}
