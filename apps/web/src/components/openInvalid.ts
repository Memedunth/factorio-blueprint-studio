import type { FormEvent } from 'react';

/**
 * For `<form onInvalidCapture={openInvalid}>`: expands closed `<details>` around a field with an invalid value.
 * Otherwise the browser would stop generation silently, as it does not show a hint next to a hidden field.
 */
export function openInvalid(event: FormEvent<HTMLFormElement>): void {
  let around = event.target instanceof Element ? event.target.closest('details') : null;
  while (around) {
    around.open = true;
    around = around.parentElement?.closest('details') ?? null;
  }
}
