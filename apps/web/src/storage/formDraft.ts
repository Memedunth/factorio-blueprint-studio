import { isAnalysisPath, isAnalysisSearch } from '../blueprint/analysisRoute';
import { isMapPath, isMapSearch } from '../map/mapRoute';
import { resultParam } from './resultStore';

/**
 * Draft of a form that was changed but not generated. The address holds the last generated request, so without the draft
 * an accidental reload or a look at the map loses the changes. The draft lives in tab storage and belongs to one address: a
 * link opened on purpose, the same one included, always wins over it.
 */
interface FormDraft {
  address: string;
  /** The form as the hash of a link (`factoryLink.ts`): it is checked like any link when it is read. */
  hash: string;
}

const draftKey = 'fbs.draft';

/** Without `?r=`: an improvement that ends after the draft was saved adds it to the address of the same request. */
function pageAddress(): string {
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  params.delete(resultParam);
  return `${pathname}?${params.toString()}${hash}`;
}

/** The player was on the map or the analysis and returned by a link of the site. */
function isFromOtherPage(): boolean {
  if (!document.referrer) return false;
  const { origin, pathname, search } = new URL(document.referrer);
  return origin === window.location.origin
    && (isMapSearch(search) || isMapPath(pathname) || isAnalysisSearch(search) || isAnalysisPath(pathname));
}

/** The page came back by a reload, by "Back" and "Forward" or from another page of the site, not by a link from outside. */
function isRevisit(): boolean {
  const entry = globalThis.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  return entry?.type === 'reload' || entry?.type === 'back_forward' || isFromOtherPage();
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
