import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { createTranslator, loadLocale, saveLocale } from './translate';
import type { Locale, Translator } from './translate';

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

export function I18nProvider({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  const [locale, setLocaleState] = useState<Locale>(() => initialLocale ?? loadLocale(browserStorage(), browserLanguage()));
  const value = useMemo<I18nContextValue>(() => ({
    ...createTranslator(locale),
    setLocale(next) {
      saveLocale(browserStorage(), next);
      setLocaleState(next);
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
