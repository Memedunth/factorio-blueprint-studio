// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { fileNamePart } from '../../apps/web/src/components/downloadFile';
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

it('reads the icons and colours in a name that a player gave', async () => {
  const nameIn = (locale: string) => renderHook(() => useBlockName(), { wrapper: ({ children }) => <I18nProvider initialLocale={locale}>{children}</I18nProvider> }).result;
  const label = '[color=red]1.[/color] [item=iron-plate,quality=rare][fluid=water] / [technology=automation-2] [space-location=vulcanus] [virtual-signal=signal-A]';
  const name = nameIn('uk');
  // The reader of such names comes with the first of them.
  expect(name.current(label)).toBe(label);
  await waitFor(() => expect(name.current(label)).toBe('1. Залізна пластина (рідкісна), Вода / Автоматизація 2, Вулканус A'));
  expect(nameIn('en').current(label)).toBe('1. Iron plate (rare), Water / Automation 2, Vulcanus A');
  expect(nameIn('en').current('[item=thing-of-a-mod] [virtual-signal=signal-red] [gps=1,2]')).toBe('Thing of a mod, Red [gps=1,2]');
});

it('names a file after a blueprint without signs of a path', () => {
  expect(fileNamePart('iron-ore-mining')).toBe('iron-ore-mining');
  expect(fileNamePart('Залізна пластина (рідкісна) ../піч')).toBe('Залізна-пластина-рідкісна-піч');
  expect(fileNamePart('[<'.repeat(100_000))).toBe('blueprint');
});
