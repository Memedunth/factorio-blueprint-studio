import { localeStorageKey } from '../i18n/translate';
import { forgetDraft } from './formDraft';

/** Drops the form draft and the site options of this browser. The language, maps and saved blueprints stay. */
export function forgetSettings(): void {
  forgetDraft();
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('fbs.') && key !== localeStorageKey) localStorage.removeItem(key);
    }
  } catch {
    // Blocked storage holds no options.
  }
}
