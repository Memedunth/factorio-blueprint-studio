// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useBlockName } from '../../apps/web/src/components/useBlockName';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';

it('names a workshop by its recipe when no item has that name', () => {
  const { result: { current: name } } = renderHook(() => useBlockName(), {
    wrapper: ({ children }) => <I18nProvider initialLocale="uk">{children}</I18nProvider>
  });
  expect(name('heavy-oil-cracking')).toBe('Розщеплення мазуту в дизельне паливо');
  expect(name('iron-plate')).toBe('Залізна пластина');
});
