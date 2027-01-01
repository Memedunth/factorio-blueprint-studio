import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { defaultLocale } from '../i18n/locale';
import type { Locale } from '../i18n/locale';
import english from '../i18n/locales/en/testRun';
import { interpolate } from '../i18n/translate';
import type { MessageParams } from '../i18n/translate';

export type TestRunKey = keyof typeof english;
export type TestRunText = (key: TestRunKey, params?: MessageParams) => string;
type Texts = Readonly<Partial<Record<TestRunKey, string>>>;

const files = import.meta.glob<Texts>(['../i18n/locales/*/testRun.ts', '!../i18n/locales/en/*'], { import: 'default' });
const loaded = new Map<Locale, Texts>([[defaultLocale, english]]);

/**
 * The texts of the test run are not a section of `locale.ts`: English sections are in the start bundle, and these come with the
 * panel. `undefined` until the texts of the language are here; a text that is missing is shown in English.
 */
export function useTestRunText(): TestRunText | undefined {
  const { locale } = useI18n();
  const [, setReady] = useState<Locale>();
  useEffect(() => {
    if (loaded.has(locale)) return;
    let live = true;
    const load = files[`../i18n/locales/${locale}/testRun.ts`];
    void (load ? load() : Promise.resolve({})).catch(() => ({})).then((texts) => {
      loaded.set(locale, texts);
      if (live) setReady(locale);
    });
    return () => {
      live = false;
    };
  }, [locale]);
  const texts = loaded.get(locale);
  return texts && ((key, params) => interpolate(texts[key] ?? english[key], params));
}
