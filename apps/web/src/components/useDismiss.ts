import { useEffect } from 'react';
import type { RefObject } from 'react';

/** Closes an open `<details>` with Escape, and with `outside` also by a press outside it. */
export function useDismiss(details: RefObject<HTMLDetailsElement>, outside: boolean): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const element = details.current;
      if (event.key !== 'Escape' || event.defaultPrevented || !element?.open) return;
      const hadFocus = element.contains(document.activeElement);
      element.open = false;
      if (hadFocus) element.querySelector('summary')?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      const element = details.current;
      if (element?.open && event.target instanceof Node && !element.contains(event.target)) element.open = false;
    };
    document.addEventListener('keydown', onKey);
    if (outside) document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [details, outside]);
}
