import type { KeyboardEvent } from 'react';

/** Arrows, Home and End in a tab row: selects the adjacent tab and moves focus to it. */
export function tabKeys<Id>(ids: readonly Id[], current: Id, select: (id: Id) => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    const index = ids.indexOf(current);
    const steps: Readonly<Record<string, number>> = {
      ArrowLeft: (index + ids.length - 1) % ids.length, ArrowRight: (index + 1) % ids.length, Home: 0, End: ids.length - 1
    };
    const next = steps[event.key];
    if (next === undefined || !ids.length) return;
    event.preventDefault();
    select(ids[next]!);
    event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };
}
