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
  // Parts of a compact factory have names of the engine.
  expect(name('g1-whole#0')).toBe('Копія 2');
  expect(name('g0-copper-cable#1')).toBe('Мідний дріт · Копія 2');
});
