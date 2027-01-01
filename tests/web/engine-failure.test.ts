import { describe, expect, it } from 'vitest';
import { engineFailureText } from '../../apps/web/src/i18n/engineFailure';
import { createTranslator } from '../../apps/web/src/i18n/translate';

describe('a failure of the engine without a diagnostic', () => {
  const { t } = createTranslator('en');

  it('says that a request is too large, not what the browser says about its lists', () => {
    // Circuits at a billion a second ended with the first of these.
    for (const message of ['Cannot build iron-plate: smelter: Map maximum size exceeded', 'Set maximum size exceeded', 'Invalid array length', 'Invalid string length', 'Array buffer allocation failed']) {
      expect(engineFailureText(t, message), message).toBe(t('error.tooLarge'));
    }
  });

  it('shows any other reason as it is', () => {
    expect(engineFailureText(t, 'No recipe for kelp')).toBe(t('error.engine', { message: 'No recipe for kelp' }));
  });
});
