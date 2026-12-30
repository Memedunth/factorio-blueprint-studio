import { siteModes } from '../form/factoryForm';
import type { SiteMode } from '../form/factoryForm';
import { useI18n } from '../i18n/I18nProvider';

/** Simple or advanced settings mode. The choice is kept in `localStorage`. */
export function ModeSwitch({ mode, onChange }: { mode: SiteMode; onChange: (mode: SiteMode) => void }) {
  const { t } = useI18n();
  return (
    <>
      <div className="mode-switch" role="radiogroup" aria-label={t('mode.label')}>
        {siteModes.map((option) => (
          <label key={option}>
            <input type="radio" name="site-mode" value={option} checked={option === mode} onChange={() => onChange(option)} />
            {t(`mode.${option}`)}
          </label>
        ))}
      </div>
      <p className="small muted">{t(mode === 'simple' ? 'mode.simpleHint' : 'mode.advancedHint')}</p>
    </>
  );
}
