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
  expect(name('g1-whole#0')).toBe('Частина 2');
  expect(name('g0-factory#0')).toBe('Частина 1');
  expect([name('g0-copper-cable#0'), name('g0-copper-cable#1'), name('g1-copper-cable#0')]).toEqual(['Мідний дріт · Частина 1', 'Мідний дріт · Частина 1.2', 'Мідний дріт · Частина 2']);
  // A whole factory, and the equal ones of a large request.
  expect([name('Single factory'), name('Main bus'), name('Main bus 2/4')]).toEqual(['Креслення заводу', 'Креслення заводу', 'Завод 2 з 4']);
  expect(name('My Main bus 2/4')).toBe('My Main bus 2/4');
});
