// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GenerateButton } from '../../apps/web/src/components/GenerateButton';
import { ItemPicker } from '../../apps/web/src/components/ItemPicker';
import { CopyMain } from '../../apps/web/src/components/ResultParts';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';

const submit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
const pick = vi.fn();
const writeText = vi.fn(async () => undefined);

function Page({ disabled = false }: { disabled?: boolean }) {
  return (
    <>
      <form onSubmit={submit}>
        <ItemPicker id="item" value="iron-plate" onChange={pick} label="Item" />
        <label>Rate<input type="number" /></label>
        <label><input type="radio" name="belt" />Yellow</label>
        <GenerateButton next disabled={disabled} />
      </form>
      <p id="text">Some text</p>
      <a href="#x">A link</a>
      <CopyMain text={disabled ? undefined : 'blueprint'} label="Copy blueprint" done="copy.drawingDone" />
    </>
  );
}
const show = (props = {}, locale = 'en') => render(<I18nProvider initialLocale={locale}><Page {...props} /></I18nProvider>);
/** `false` — the page handled the key and the browser does nothing of its own. */
const press = (target: Element, init: KeyboardEventInit) => {
  let untouched = true;
  act(() => {
    untouched = fireEvent.keyDown(target, init);
  });
  return untouched;
};
const generate = { key: 'Enter', ctrlKey: true };
const copy = { key: 'c', code: 'KeyC', ctrlKey: true };

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

describe('keyboard shortcuts', () => {
  it('Ctrl+Enter generates from anywhere, once per press', () => {
    show();
    expect(press(screen.getByRole('spinbutton'), generate)).toBe(false);
    press(document.body, generate);
    expect(submit).toHaveBeenCalledTimes(2);
    press(document.body, { ...generate, repeat: true });
    press(document.body, { key: 'Enter' });
    press(document.body, { ...generate, shiftKey: true });
    // There the browser opens the link in a new tab.
    expect(press(screen.getByRole('link'), generate)).toBe(true);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('nothing happens while the item list is open or the button is disabled', () => {
    show();
    const picker = screen.getByRole('combobox', { name: 'Item' });
    act(() => picker.focus());
    expect(picker.getAttribute('aria-expanded')).toBe('true');
    press(document.body, generate);
    press(document.body, copy);
    // In the list itself Enter chooses the item, with Ctrl as well.
    press(picker, generate);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    cleanup();
    show({ disabled: true });
    expect(press(document.body, generate)).toBe(true);
    expect(press(document.body, copy)).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });

  it('Ctrl+C copies the blueprint, also with a Ukrainian keyboard layout', async () => {
    show();
    expect(press(document.body, copy)).toBe(false);
    await screen.findByRole('button', { name: 'Copied' });
    press(screen.getByRole('radio'), { ...copy, key: 'с' });
    expect(writeText.mock.calls).toEqual([['blueprint'], ['blueprint']]);
    // Dvorak: the place of C holds another Latin letter.
    press(document.body, { ...copy, key: 'j' });
    press(document.body, { ...copy, shiftKey: true });
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it('Ctrl+C stays with the browser for selected text and in a text field', () => {
    show();
    expect(press(screen.getByRole('spinbutton'), copy)).toBe(true);
    window.getSelection()!.selectAllChildren(document.getElementById('text')!);
    expect(press(document.body, copy)).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('are named in the tooltips in both languages, with Cmd on a Mac', () => {
    const titles = () => screen.getAllByRole('button').filter((button) => button.hasAttribute('aria-keyshortcuts')).map(({ title }) => title);
    show();
    expect(titles()).toEqual(['Shortcut: Ctrl+Enter', 'Shortcut: Ctrl+C, when no text is selected']);
    cleanup();
    show({}, 'uk');
    expect(titles()).toEqual(['Сполучення клавіш: Ctrl+Enter', 'Сполучення клавіш: Ctrl+C, коли текст не виділено']);
    cleanup();
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    show();
    expect(titles()[0]).toBe('Shortcut: ⌘Enter');
    press(document.body, generate);
    expect(submit).not.toHaveBeenCalled();
    press(document.body, { key: 'Enter', metaKey: true });
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
