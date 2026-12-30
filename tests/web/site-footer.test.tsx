// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { noticesFile } from '../../apps/web/build/third-party-notices.mjs';
import { SchematicNote } from '../../apps/web/src/components/SchematicNote';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { SiteRoot } from '../../apps/web/src/SiteRoot';

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

describe('site footer', () => {
  it.each([
    ['en', '/', /belong to Wube Software.*not affiliated with or endorsed by Wube Software/, 'Third-party licences'],
    ['uk', '/', /належать Wube Software.*не пов’язаний із Wube Software і не схвалений/, 'Ліцензії стороннього коду']
  ] as const)('%s, %s: ownership notice and the licence link', (locale, url, notice, link) => {
    window.history.replaceState(null, '', url);
    render(<I18nProvider initialLocale={locale}><SiteRoot app={<p>generator page</p>} /></I18nProvider>);
    const footer = within(screen.getByRole('contentinfo'));
    expect(footer.getByText(notice)).toBeTruthy();
    // The link leads exactly to the file the plugin puts into the build.
    expect(footer.getByRole('link', { name: link }).getAttribute('href')).toBe(`/${noticesFile}`);
  });
});

describe('schematic note', () => {
  const note = (dev: boolean, locale: 'en' | 'uk') => {
    vi.stubEnv('DEV', dev);
    return render(<I18nProvider initialLocale={locale}><SchematicNote /></I18nProvider>).container.textContent;
  };

  it.each(['en', 'uk'] as const)('%s: only development mode mentions the command', (locale) => {
    expect(note(true, locale)).toContain('npm run sprites:gen');
    cleanup();
    const visitor = note(false, locale);
    expect(visitor).toBeTruthy();
    expect(visitor).not.toMatch(/npm|sprites/);
  });
});
