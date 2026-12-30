import { useI18n } from '../i18n/I18nProvider';
import { isLocale, languages, locales } from '../i18n/locale';

export function LanguageSwitch() {
  const { t, locale, setLocale } = useI18n();
  return (
    <label className="language-switch"><span className="visually-hidden">{t('language.label')}</span>
      <select value={locale} onChange={(event) => isLocale(event.currentTarget.value) && setLocale(event.currentTarget.value)}>
        {locales.map((id) => <option value={id} key={id} lang={id} title={languages[id]!.name}>{languages[id]!.short}</option>)}
      </select>
    </label>
  );
}
