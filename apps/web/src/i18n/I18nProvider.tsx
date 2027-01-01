import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isLocaleLoaded, loadLocaleTexts } from './locale';
import type { Locale } from './locale';
import { createTranslator, saveLocale, savedLocale } from './translate';
import type { Translator } from './translate';
import { readPageEntry } from '../seo/pageEntry';

interface I18nContextValue extends Translator {
  setLocale(locale: Locale): void;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** The first language of the browser list: it is the one the person made primary. */
function browserLanguage(): string | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.languages?.[0] ?? navigator.language;
}

/** The language of this visitor: explicit entry page language, saved choice, or the browser's. */
export const startLocale = () => readPageEntry().locale ?? savedLocale(browserStorage(), browserLanguage());

export function I18nProvider({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  const [locale, setLocaleState] = useState<Locale>(() => initialLocale ?? startLocale());
  /** The language chosen last: the texts of another one may still be on their way. */
  const wanted = useRef(locale);
  const value = useMemo<I18nContextValue>(() => ({
    ...createTranslator(locale),
    setLocale(next) {
      saveLocale(browserStorage(), next);
      wanted.current = next;
      if (isLocaleLoaded(next)) setLocaleState(next);
      // Without a connection the page stays in its language; the choice is saved for the next visit.
      else loadLocaleTexts(next).then(() => wanted.current === next && setLocaleState(next), () => undefined);
    }
  }), [locale]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error('useI18n must be used inside I18nProvider');
  return value;
}
