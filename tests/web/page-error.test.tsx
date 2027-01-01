// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageErrorBoundary } from '../../apps/web/src/components/PageErrorBoundary';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { SiteRoot } from '../../apps/web/src/SiteRoot';

function Broken(): never {
  throw new Error('drawing failed');
}

beforeEach(() => {
  // React and jsdom report the error of the test on purpose.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

describe('a page that crashes', () => {
  it.each([
    ['en', 'The page has stopped working', 'Reload', 'Reload with default settings', 'Report it on GitHub'],
    ['uk', 'Сторінка перестала працювати', 'Перезавантажити', 'Перезавантажити зі стандартними параметрами', 'Повідомити на GitHub']
  ])('%s: says what happened and offers the ways out', (locale, heading, reload, defaults, report) => {
    window.history.replaceState(null, '', '/?r=abc#f=request');
    render(<I18nProvider initialLocale={locale}><SiteRoot app={<Broken />} /></I18nProvider>);
    expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
    expect(screen.getByText('Error: drawing failed')).toBeTruthy();
    expect(screen.getByRole('button', { name: reload })).toBeTruthy();
    expect(screen.getByRole('button', { name: defaults })).toBeTruthy();
    const url = new URL((screen.getByRole('link', { name: report }) as HTMLAnchorElement).href);
    expect(url.searchParams.get('template')).toBe('site-bug.yml');
    expect(url.searchParams.get('link')).toBe(window.location.href);
    expect(url.searchParams.get('happened')).toContain('drawing failed');
    expect(screen.getByRole('contentinfo')).toBeTruthy();
  });

  it('keeps the request on a plain reload and drops it with the options for the default settings', () => {
    const open = () => {
      window.history.replaceState(null, '', '/site/map/?map=5#f=request');
      localStorage.setItem('fbs.mode', 'advanced');
      localStorage.setItem('fbs.locale', 'uk');
      sessionStorage.setItem('fbs.draft', '{}');
      const reload = vi.fn();
      render(<I18nProvider initialLocale="en"><PageErrorBoundary reload={reload}><Broken /></PageErrorBoundary></I18nProvider>);
      return reload;
    };
    const plain = open();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(plain).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('#f=request');
    expect(localStorage.getItem('fbs.mode')).toBe('advanced');
    cleanup();

    const defaults = open();
    fireEvent.click(screen.getByRole('button', { name: 'Reload with default settings' }));
    expect(defaults).toHaveBeenCalledTimes(1);
    expect(window.location.href).toBe(`${window.location.origin}/site/`);
    expect(localStorage.getItem('fbs.mode')).toBeNull();
    expect(localStorage.getItem('fbs.locale')).toBe('uk');
    expect(sessionStorage.getItem('fbs.draft')).toBeNull();
  });
});
