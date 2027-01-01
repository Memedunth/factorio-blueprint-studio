import { useCallback, useState } from 'react';
import { useI18n } from './I18nProvider';
import type { labelText } from './labelText';

let loaded: typeof labelText | undefined;

/** `useLabelText` for the names the generator gives: few of them have rich text, so its reader is loaded with the first that has. */
export function useOwnLabelText(): (label: string) => string {
  const i18n = useI18n();
  const [read, setRead] = useState(() => loaded);
  return useCallback((label) => {
    if (!label.includes('[')) return label;
    if (read) return read(label, i18n);
    void import('./labelText').then((module) => setRead(() => loaded = module.labelText), () => undefined);
    return label;
  }, [i18n, read]);
}
