// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider, useI18n } from '../../apps/web/src/i18n/I18nProvider';

/** Ukrainian arrives when the test says so, as over a slow connection. */
let arrive: () => void = () => undefined;
vi.mock('../../apps/web/src/i18n/locale', async (original) => ({
  ...await original<typeof import('../../apps/web/src/i18n/locale')>(),
  isLocaleLoaded: (locale: string) => locale === 'en',
  loadLocaleTexts: () => new Promise<void>((resolve) => {
    arrive = resolve;
  })
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('a language that loads slowly does not replace the one chosen after it', async () => {
  const Buttons = () => {
    const { locale, setLocale } = useI18n();
    return <><p>{locale}</p><button onClick={() => setLocale('uk')}>uk</button><button onClick={() => setLocale('en')}>en</button></>;
  };
  render(<I18nProvider initialLocale="en"><Buttons /></I18nProvider>);
  screen.getByRole('button', { name: 'uk' }).click();
  screen.getByRole('button', { name: 'en' }).click();
  await act(async () => arrive());
  expect(screen.getByText('en', { selector: 'p' })).toBeTruthy();
  screen.getByRole('button', { name: 'uk' }).click();
  await act(async () => arrive());
  expect(screen.getByText('uk', { selector: 'p' })).toBeTruthy();
});
