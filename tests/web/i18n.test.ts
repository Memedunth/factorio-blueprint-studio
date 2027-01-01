import { VanillaCatalog } from '@fbs/data';
import type { BeltTier } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { availableBeltTiers, catalogItems } from '../../apps/web/src/catalog/gameCatalog';
import vanilla from '../../packages/data/src/generated/vanilla-base.json';
import spaceAge from '../../packages/data/src/generated/space-age.json';
import { searchItems } from '../../apps/web/src/catalog/itemSearch';
import { languages, loadLocaleTexts, locales, localeTexts, sections } from '../../apps/web/src/i18n/locale';
import type { Dictionary } from '../../apps/web/src/i18n/locale';
import { createTranslator, firstLocale, humanizeId, interpolate, itemName, placeholders, savedLocale } from '../../apps/web/src/i18n/translate';

/** The files of a language as they are, without the English texts the site puts in the gaps. */
const ownTexts = import.meta.glob<Dictionary>('../../apps/web/src/i18n/locales/*/*.ts', { eager: true, import: 'default' });
/** The test run loads its texts itself, see `useTestRunText`. */
const files = [...sections, 'testRun'];
const own = (locale: string, section: string) => ownTexts[`../../apps/web/src/i18n/locales/${locale}/${section}.ts`] ?? {};

describe('languages of the site', () => {
  it('are the folders of locales, English first', () => {
    expect(locales[0]).toBe('en');
    expect(locales).toContain('uk');
    for (const [code, { name, short }] of Object.entries(languages)) {
      expect(Intl.getCanonicalLocales(code), code).toEqual([code]);
      expect(name.trim() && short.trim(), code).toBeTruthy();
    }
  });

  it.each(locales)('%s has no unknown keys, no empty texts and the placeholders of the English ones', (locale) => {
    for (const section of files) {
      const english = own('en', section);
      for (const [key, text] of Object.entries(own(locale, section))) {
        expect(english[key], `${section}: unknown key ${key}`).toBeDefined();
        expect(text.trim(), `${section}: ${key} is empty`).not.toBe('');
        expect(placeholders(text), `${section}: ${key}`).toEqual(placeholders(english[key]!));
      }
    }
  });

  it.each(locales.filter((locale) => languages[locale]!.complete))('%s is marked complete and has every text', (locale) => {
    for (const section of files) {
      expect(Object.keys(own('en', section)).filter((key) => !(key in own(locale, section))), section).toEqual([]);
    }
  });

  it('shows English where a language has no text', async () => {
    await loadLocaleTexts('no-such-language');
    expect(createTranslator('no-such-language').t('targets.remove', { item: 'X' })).toBe('Remove X');
  });

  it('finds the language of the browser by its full code or by the language alone', () => {
    expect(firstLocale('uk-UA')).toBe('uk');
    expect(firstLocale('en-GB')).toBe('en');
    expect(firstLocale('xx')).toBe('en');
    expect(firstLocale(undefined)).toBe('en');
  });

  it('interpolates parameters and leaves unknown placeholders visible', () => {
    expect(interpolate('{a} of {b}', { a: 1, b: 'two' })).toBe('1 of two');
    expect(interpolate('{missing}', {})).toBe('{missing}');
    expect(createTranslator('uk').t('targets.remove', { item: 'X' })).toBe('Прибрати X');
  });

  it('falls back to English for an unknown or unavailable stored locale', () => {
    expect(savedLocale({ getItem: () => 'uk' })).toBe('uk');
    expect(savedLocale({ getItem: () => 'xx' })).toBe('en');
    expect(savedLocale({ getItem: () => { throw new Error('blocked'); } })).toBe('en');
    expect(savedLocale(undefined)).toBe('en');
  });
});

describe('words of the Ukrainian texts', () => {
  /** One thing has one name; on the right is the word to use. Item names of the game (`names.json`) are not ours. */
  const rejected: ReadonlyArray<readonly [RegExp, string]> = [
    [/бойлер/i, 'котел'], [/(?<![а-яіїєґ])вишк|верстат\S*-качалк/i, 'качалка'], [/(?<![а-яіїєґ])мап(?![ео])/i, 'карта'], [/(?<![а-яіїєґ])поїзд/i, 'потяг'],
    [/мейн.?бас/i, 'головна шина'], [/сіті.?блок/i, 'квартали']
  ];

  it.each(files)('%s.ts has no second word for the same thing', async (file) => {
    const { default: texts } = await import(`../../apps/web/src/i18n/locales/uk/${file}.ts`) as { default: Record<string, string> };
    expect(Object.entries(texts).flatMap(([key, text]) => rejected.filter(([word]) => word.test(text)).map(([, use]) => `${key}: ${use}`))).toEqual([]);
  });
});

describe('item names', () => {
  it('builds a name from the ID when the game has none', () => {
    expect(humanizeId('iron-gear-wheel')).toBe('Iron gear wheel');
    expect(itemName('uk', 'no-such-item')).toBe('No such item');
    expect(itemName('en', 'research')).toBe('Research (labs)');
    expect(itemName('en', 'constructor')).toBe('Constructor');
    expect(createTranslator('uk').recipe('__proto__')).toBe('__proto__');
  });

  const datasets = [vanilla, spaceAge];
  const idsOf = (lists: ReadonlyArray<ReadonlyArray<{ id: string }>>) => new Set(lists.flatMap((list) => list.map(({ id }) => id)));

  it.each(locales.filter((locale) => languages[locale]!.complete))('has a game name for every item, fluid, building and technology of the datasets (%s)', (locale) => {
    const { item, recipe, technology } = localeTexts(locale).names;
    const known = idsOf(datasets.flatMap((data) => [data.items, data.fluids, data.entities, data.railway]));
    const technologies = idsOf(datasets.map((data) => data.technologies));
    expect([...known].filter((id) => !(id in item))).toEqual([]);
    expect([...technologies].filter((id) => !(id in technology))).toEqual([]);
    expect(Object.keys(item).filter((id) => !known.has(id))).toEqual([]);
    // Only short names: no descriptions and no unresolved localisation references.
    for (const name of [item, recipe, technology].flatMap((list) => Object.values(list))) {
      expect(name).toMatch(/^[^_[\]\\]{1,70}$/);
    }
  });

  it('lists the full producible catalog, not only translated items', () => {
    const ids = new Set(catalogItems.map(({ id }) => id));
    expect(catalogItems.length).toBeGreaterThan(150);
    for (const id of ['iron-gear-wheel', 'processing-unit', 'speed-module-3', 'research', 'rocket-part', 'petroleum-gas']) {
      expect(ids.has(id), id).toBe(true);
    }
    expect(catalogItems.find(({ id }) => id === 'petroleum-gas')?.isFluid).toBe(true);
    expect(ids.has('iron-ore')).toBe(false);
  });

  it('finds items by either language or by ID', () => {
    const find = (query: string, locale: 'en' | 'uk') => searchItems(catalogItems, query, (id) => itemName(locale, id), (id) => itemName('en', id))[0]?.id;
    expect(find('gear', 'uk')).toBe('iron-gear-wheel');
    expect(find('шестер', 'uk')).toBe('iron-gear-wheel');
    expect(find('processing-unit', 'en')).toBe('processing-unit');
  });
});

describe('belt tiers', () => {
  it('come from the catalog: vanilla 2.0 has no turbo belt', () => {
    expect(availableBeltTiers(new VanillaCatalog())).toEqual(['yellow', 'red', 'blue']);
  });

  it('include turbo belts when the catalog has them', () => {
    const throughput: Partial<Record<BeltTier, number>> = { yellow: 15, red: 30, blue: 45, turbo: 60 };
    const withTurbo = {
      getBeltThroughput(tier: BeltTier) {
        const value = throughput[tier];
        if (value === undefined) throw new Error(tier);
        return value;
      }
    };
    expect(availableBeltTiers(withTurbo)).toEqual(['yellow', 'red', 'blue', 'turbo']);
  });
});

describe('technology names', () => {
  it('come from the game and keep the level number', () => {
    expect(createTranslator('en').technology('automation-2')).toBe('Automation 2');
    expect(createTranslator('uk').technology('automation-2')).toBe('Автоматизація 2');
    expect(createTranslator('uk').technology('electric-energy-accumulators')).toBe('Акумулятори електроенергії');
  });
});
