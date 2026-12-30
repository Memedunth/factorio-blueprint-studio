import { useI18n } from '../i18n/I18nProvider';
import { isLocale, localeNames, localeShortNames, locales } from '../i18n/translate';

export function LanguageSwitch() {
  const { t, locale, setLocale } = useI18n();
  return (
    <label className="language-switch"><span className="visually-hidden">{t('language.label')}</span>
      <select value={locale} onChange={(event) => isLocale(event.currentTarget.value) && setLocale(event.currentTarget.value)}>
        {locales.map((id) => <option value={id} key={id} lang={id} title={localeNames[id]}>{localeShortNames[id]}</option>)}
      </select>
    </label>
  );
}
