import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * Two buttons that take each other's place, perhaps after a wait ("Assemble" and "Separate workshops"): the one that appears
 * gets the focus of the one that has gone, or the keyboard would be back at the top of the page. `leave` is called by a press.
 */
export function useSwapFocus(): { button: RefObject<HTMLButtonElement>; leave: () => void } {
  const button = useRef<HTMLButtonElement>(null);
  const isLeft = useRef(false);
  useEffect(() => {
    if (!isLeft.current || !button.current) return;
    isLeft.current = false;
    if (!document.activeElement || document.activeElement === document.body) button.current.focus();
  });
  return { button, leave: () => { isLeft.current = true; } };
}
