import { useCallback } from 'react';
import { useI18n } from './I18nProvider';
import { labelText } from './labelText';

/** What to call a blueprint somebody else may have named. */
export function useLabelText(): (label: string) => string {
  const i18n = useI18n();
  return useCallback((label) => labelText(label, i18n) || i18n.t('map.unnamed'), [i18n]);
}
