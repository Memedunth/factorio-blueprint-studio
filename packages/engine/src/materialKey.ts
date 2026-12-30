import type { MaterialRef } from '@fbs/ir';

/** Canonical key of a material flow: absent quality and `'normal'` share the same bare `itemId` key. */
export function materialKey(ref: MaterialRef): string {
  const quality = ref.quality && ref.quality !== 'normal' ? `@${ref.quality}` : '';
  const temperature = ref.temperature !== undefined ? `#${ref.temperature}` : '';
  return `${ref.itemId}${quality}${temperature}`;
}
