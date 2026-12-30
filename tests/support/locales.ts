import { expect } from 'vitest';

/** The site loads a language when it is chosen. Tests of the site get all of them beforehand and switch at once. */
if (/[\\/]tests[\\/]web[\\/]/.test(expect.getState().testPath ?? '')) {
  const { loadLocaleTexts, locales } = await import('../../apps/web/src/i18n/locale');
  await Promise.all(locales.map(loadLocaleTexts));
}
