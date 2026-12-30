import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { SiteMode } from '../form/factoryForm';
import { useI18n } from '../i18n/I18nProvider';
import { Fold } from './Fold';
import { ModeSwitch } from './ModeSwitch';

/** Site mode for the forms of all kinds. Without it (a kind's form on its own, as in tests) there is no mode switch. */
export const SiteModeContext = createContext<{ mode: SiteMode; onChange: (mode: SiteMode) => void } | undefined>(undefined);

/**
 * "More settings": everything a blueprint can be obtained without. "Simple / Advanced" on top, then the form fields.
 * Opening and closing does not change the mode, and `value` shows in the closed row what is in effect.
 */
export function MoreSettings({ value, children }: { value: ReactNode; children?: ReactNode }) {
  const { t } = useI18n();
  const site = useContext(SiteModeContext);
  return (
    <Fold className="more" strong name={t('more.summary')}
      value={typeof value === 'string' ? <span title={value}>{value}</span> : value}>
      {site && <ModeSwitch {...site} />}
      {children}
    </Fold>
  );
}
