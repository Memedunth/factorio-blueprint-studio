// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

const timeout = 60_000;
const restored = /The changes you had not built yet are back/;
const rate = () => screen.getByRole('spinbutton', { name: 'Rate' }) as HTMLInputElement;
const generateButton = () => screen.getByRole('button', { name: 'Generate' }) as HTMLButtonElement;
const ready = () => screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });

function open(type: 'navigate' | 'reload' | 'back_forward') {
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type } as unknown as PerformanceEntry]);
  return render(<StrictMode><I18nProvider initialLocale="en">
    <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} />
  </I18nProvider></StrictMode>);
}
/** The page goes away as in a reload; the address stays. */
function leave() {
  fireEvent(window, new Event('pagehide'));
  cleanup();
}

describe('a form that was changed but not generated', () => {
  it('comes back after a reload over the blueprint of the address', async () => {
    open('navigate');
    await ready();
    fireEvent.change(rate(), { target: { value: '15' } });
    fireEvent.click(generateButton());
    await waitFor(() => expect(generateButton().getAttribute('aria-disabled')).toBeNull(), { timeout });
    const { hash } = window.location;
    fireEvent.change(rate(), { target: { value: '7' } });
    leave();

    open('reload');
    expect((await screen.findAllByText(restored)).length).toBe(1);
    expect(rate().value).toBe('7');
    expect(window.location.hash).toBe(hash);
    await ready();
    expect(screen.getByText('Settings changed')).toBeTruthy();
    expect(screen.getByText(/Iron plate, 15\/s/)).toBeTruthy();
    leave();
    // The second reload keeps it too, and "Generate" ends the draft.
    open('back_forward');
    await screen.findByText(restored);
    expect(rate().value).toBe('7');
    await ready();
    fireEvent.click(generateButton());
    expect(screen.queryByText(restored)).toBeNull();
    leave();
    expect(sessionStorage.getItem('fbs.draft')).toBeNull();
  }, timeout * 2);

  it('yields to a link: the same address opened on purpose and another address', async () => {
    const draft = async () => {
      open('navigate');
      await ready();
      fireEvent.change(rate(), { target: { value: '7' } });
      leave();
      expect(sessionStorage.getItem('fbs.draft')).not.toBeNull();
    };
    await draft();
    open('navigate');
    await ready();
    expect(rate().value).toBe('30');
    expect(screen.queryByText(restored)).toBeNull();
    leave();
    await draft();
    window.history.replaceState(null, '', '/#f=broken');
    open('reload');
    await ready();
    expect(rate().value).toBe('30');
  }, timeout * 2);

  it('is not kept when nothing changed or the rate is not a number', async () => {
    open('navigate');
    await ready();
    leave();
    expect(sessionStorage.getItem('fbs.draft')).toBeNull();
    open('navigate');
    await ready();
    fireEvent.change(rate(), { target: { value: '' } });
    leave();
    expect(sessionStorage.getItem('fbs.draft')).toBeNull();
  }, timeout);

  it('brings back the form of another factory kind without generating it', async () => {
    open('navigate');
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: 'Power' }));
    await waitFor(() => expect(generateButton()).toBeTruthy());
    const field = screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
    fireEvent.change(field, { target: { value: '123' } });
    leave();
    open('reload');
    await screen.findByText(restored, {}, { timeout });
    expect((screen.getByRole('radio', { name: 'Power' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getAllByRole('spinbutton')[0] as HTMLInputElement).value).toBe('123');
    expect(screen.getByText('No blueprint yet')).toBeTruthy();
  }, timeout);
});
