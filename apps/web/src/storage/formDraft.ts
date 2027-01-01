/**
 * Draft of a form that was changed but not generated. The address holds the last generated request, so without the draft
 * an accidental reload loses the changes. The draft lives in tab storage and belongs to one address: a link opened on
 * purpose, the same one included, always wins over it.
 */
interface FormDraft {
  address: string;
  /** The form as the hash of a link (`factoryLink.ts`): it is checked like any link when it is read. */
  hash: string;
}

const draftKey = 'fbs.draft';

const pageAddress = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

/** The page came back by a reload or by "Back" and "Forward", not by a link. */
function isRevisit(): boolean {
  const entry = globalThis.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  return entry?.type === 'reload' || entry?.type === 'back_forward';
}

export function saveDraft(hash: string): void {
  try {
    sessionStorage.setItem(draftKey, JSON.stringify({ address: pageAddress(), hash } satisfies FormDraft));
  } catch {
    // Blocked or full storage: the changes simply will not survive a reload.
  }
}

/** Hash of the draft for this visit of the page. */
export function loadDraft(): string | undefined {
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null') as Partial<FormDraft> | null;
    return isRevisit() && draft?.address === pageAddress() && typeof draft.hash === 'string' ? draft.hash : undefined;
  } catch {
    return undefined;
  }
}

export function forgetDraft(): void {
  try {
    sessionStorage.removeItem(draftKey);
  } catch {
    // Blocked storage holds no draft.
  }
}
