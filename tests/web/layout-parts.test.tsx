// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Menu } from '../../apps/web/src/components/Menu';
import { MoreSettings, SiteModeContext } from '../../apps/web/src/components/MoreSettings';
import { openInvalid } from '../../apps/web/src/components/openInvalid';
import { CopyMain, FlowStrip, LongStringNote, PieceStrip, Sheet, StatusLine } from '../../apps/web/src/components/ResultParts';
import { SiteHeader } from '../../apps/web/src/components/SiteHeader';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider, startLocale } from '../../apps/web/src/i18n/I18nProvider';
import { firstLocale, savedLocale } from '../../apps/web/src/i18n/translate';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

const site = (children: React.ReactNode) => <GameAssetsProvider load={false}><I18nProvider initialLocale="en">{children}</I18nProvider></GameAssetsProvider>;
const clipboard = (writeText: (text: string) => Promise<void>) =>
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

describe('first language', () => {
  it('is Ukrainian for a Ukrainian browser and English for any other', () => {
    for (const tag of ['uk', 'uk-UA', 'UK-ua']) expect(firstLocale(tag)).toBe('uk');
    for (const tag of ['en-US', 'xx', 'ukx', '', undefined]) expect(firstLocale(tag)).toBe('en');
  });

  it('never replaces a saved choice', () => {
    expect(savedLocale({ getItem: () => 'en' }, 'uk-UA')).toBe('en');
    expect(savedLocale({ getItem: () => 'uk' }, 'en-US')).toBe('uk');
    expect(savedLocale({ getItem: () => null }, 'uk-UA')).toBe('uk');
    expect(savedLocale({ getItem: () => { throw new Error('blocked'); } }, 'uk-UA')).toBe('uk');
  });

  it('takes the first language of the browser and keeps the visitor’s own choice', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['uk-UA', 'en-US']);
    const open = () => render(<GameAssetsProvider load={false}><I18nProvider><SiteHeader page="generator" /></I18nProvider></GameAssetsProvider>);
    open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Мова' }), { target: { value: 'en' } });
    cleanup();
    open();
    expect((screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement).value).toBe('en');
  });

  it('is the one of the entry page until the visitor chooses another', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
    const entry = document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'fbs-entry', content: '{"kind":"mining","locale":"uk"}' }));
    try {
      expect(startLocale()).toBe('uk');
      render(<GameAssetsProvider load={false}><I18nProvider><SiteHeader page="generator" /></I18nProvider></GameAssetsProvider>);
      fireEvent.change(screen.getByRole('combobox', { name: 'Мова' }), { target: { value: 'en' } });
      // A reload of the same page.
      expect(startLocale()).toBe('en');
      localStorage.setItem('fbs.locale', 'xx');
      expect(startLocale()).toBe('uk');
    } finally {
      entry.remove();
    }
  });
});

describe('more settings', () => {
  it('shows the mode switch only where the site gives the mode, and opening never changes it', () => {
    const onChange = vi.fn();
    render(site(<MoreSettings value="automatic"><p>field</p></MoreSettings>));
    expect(screen.queryByRole('radiogroup')).toBeNull();
    cleanup();
    render(site(<SiteModeContext.Provider value={{ mode: 'simple', onChange }}><MoreSettings value="automatic"><p>field</p></MoreSettings></SiteModeContext.Provider>));
    fireEvent.click(screen.getByText('More settings'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText('automatic')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Advanced' }));
    expect(onChange).toHaveBeenCalledWith('advanced');
  });

  it('opens every closed row around an invalid field', () => {
    render(site(<form onInvalidCapture={openInvalid}><MoreSettings value=""><details><summary>inner</summary><input aria-label="number" required /></details></MoreSettings></form>));
    const field = screen.getByLabelText('number');
    expect([...document.querySelectorAll('details')].some(({ open }) => open)).toBe(false);
    (field.closest('form') as HTMLFormElement).checkValidity();
    expect([...document.querySelectorAll('details')].every(({ open }) => open)).toBe(true);
  });
});

describe('menu and sheet', () => {
  it('a menu closes on Escape with the focus back on its button, and on a press outside', () => {
    render(site(<><Menu label="View"><button type="button">Item</button></Menu><p>outside</p></>));
    const menu = document.querySelector('details')!;
    menu.open = true;
    screen.getByRole('button', { name: 'Item' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(menu.querySelector('summary'));
    menu.open = true;
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Item' }));
    expect(menu.open).toBe(true);
    fireEvent.pointerDown(screen.getByText('outside'));
    expect(menu.open).toBe(false);
  });

  it('a sheet reports its state and stays open on a press outside', () => {
    const onToggle = vi.fn();
    render(site(<><Sheet label="Details" name="result" onToggle={onToggle}>facts</Sheet><p>outside</p></>));
    const sheet = document.querySelector('details')!;
    expect(sheet.getAttribute('name')).toBe('result');
    sheet.open = true;
    fireEvent(sheet, new Event('toggle'));
    expect(onToggle).toHaveBeenLastCalledWith(true);
    fireEvent.pointerDown(screen.getByText('outside'));
    expect(sheet.open).toBe(true);
  });
});

describe('result parts', () => {
  it('copy shows “Copied” for two seconds and at once forgets it for another blueprint', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    clipboard(async (text) => void written.push(text));
    const page = (text?: string) => site(<CopyMain text={text} label="Copy book" done="copy.bookDone" next />);
    const { rerender } = render(page('0a'));
    const button = screen.getByRole('button', { name: 'Copy book' }) as HTMLButtonElement;
    expect(button.className).toBe('primary is-next');
    await act(async () => { fireEvent.click(button); });
    expect(written).toEqual(['0a']);
    expect(button.textContent).toBe('Copied');
    expect(screen.getByRole('status').textContent).toBe('Book copied');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(button.textContent).toBe('Copy book');
    await act(async () => { fireEvent.click(button); });
    rerender(page('0b'));
    expect(button.textContent).toBe('Copy book');
    rerender(page());
    expect(button.disabled).toBe(true);
  });

  it('copy tells about a failure', async () => {
    clipboard(async () => { throw new Error('denied'); });
    const onFailed = vi.fn();
    render(site(<CopyMain text="0a" label="Copy blueprint" done="copy.drawingDone" onFailed={onFailed} />));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy blueprint' })); });
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toContain('clipboard');
    expect(screen.getByRole('button', { name: 'Copy blueprint' })).toBeTruthy();
  });

  it('saves the same string as a text file', async () => {
    let saved: { name: string; blob: Blob } | undefined;
    let blob: Blob | undefined;
    vi.stubGlobal('URL', { createObjectURL: (made: Blob) => { blob = made; return 'blob:test'; }, revokeObjectURL: () => undefined });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved = { name: this.download, blob: blob! }; });
    const page = (text?: string) => site(<CopyMain text={text} file="city/block" label="Copy book" done="copy.bookDone" />);
    const { rerender } = render(page('0abc'));
    const button = screen.getByRole('button', { name: 'Save the string as a .txt file' }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(saved?.name).toBe('factorio-city-block.txt');
    expect(saved?.blob.size).toBe(4);
    rerender(page());
    expect(button.disabled).toBe(true);
    vi.unstubAllGlobals();
  });

  it('reminds of the file only beside a very long string', () => {
    const { container, rerender } = render(site(<LongStringNote text={'0'.repeat(250_000)} />));
    expect(container.textContent).toBe('');
    rerender(site(<LongStringNote text={'0'.repeat(250_001)} />));
    expect(container.textContent).toContain('.txt');
  });

  it('strips name their lists and the status keeps its role', () => {
    render(site(<>
      <PieceStrip headingId="pieces" heading="Workshops" count={2} action={<button type="button">Assemble</button>}><li>one</li><li>two</li></PieceStrip>
      <FlowStrip bring={[{ itemId: 'iron-ore', rate: '30/s' }]} get={[{ itemId: 'iron-plate', rate: '30/s' }]} />
      <StatusLine tone="ok" title="Ready"><p>hint</p></StatusLine>
    </>));
    expect(screen.getByRole('list', { name: 'Workshops 2' }).children).toHaveLength(2);
    expect(screen.getByText('Iron ore').closest('dt')!.nextElementSibling!.textContent).toBe('30/s');
    expect(screen.getByRole('status').textContent).toBe('Readyhint');
  });
});
