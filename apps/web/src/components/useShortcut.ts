import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

const isApple = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** A shortcut with Ctrl, or Cmd on Apple computers. */
export type ShortcutKey = 'Enter' | 'C';

export const shortcutText = (key: ShortcutKey) => `${isApple() ? '⌘' : 'Ctrl+'}${key}`;
/** For `aria-keyshortcuts`. */
export const shortcutAria = (key: ShortcutKey) => `${isApple() ? 'Meta' : 'Control'}+${key}`;

/** With another alphabet (Ukrainian) the C key types another letter, so there its place on the keyboard counts. */
const isPressed = ({ key, code }: KeyboardEvent, wanted: ShortcutKey) => wanted === 'Enter' ? key === 'Enter'
  : key.toLowerCase() === 'c' || (code === 'KeyC' && !/^[a-z]$/i.test(key));

/** An open item list or dialog has its own keys. */
const isBusyPage = () => document.querySelector('[role="combobox"][aria-expanded="true"], dialog[open]') !== null;

const textField = 'textarea, select, [contenteditable], input:not([type="radio"], [type="checkbox"], [type="range"])';
/** The browser itself has something to copy: selected text, or the player is in a text field. */
const browserCopies = (target: EventTarget | null) => Boolean(window.getSelection()?.toString())
  || (target instanceof Element && target.matches(textField));

const isOff = (button: HTMLButtonElement) => button.disabled || button.getAttribute('aria-disabled') === 'true';

/** Presses the button by a shortcut. A disabled button does not react, and the browser keeps its own action. */
export function useShortcut(key: ShortcutKey): RefObject<HTMLButtonElement> {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.altKey || event.shiftKey || !(isApple() ? event.metaKey : event.ctrlKey)) return;
      if (!isPressed(event, key) || !button.current || isOff(button.current) || isBusyPage()) return;
      if (key === 'C' && browserCopies(event.target)) return;
      // Ctrl+Enter on a link opens it in a new tab.
      if (key === 'Enter' && event.target instanceof Element && event.target.closest('a[href]')) return;
      event.preventDefault();
      button.current.click();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [key]);
  return button;
}
