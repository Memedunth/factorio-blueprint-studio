import type { Answers, UpgradeRequest } from './blueprintReader';

/** What the player asked of the upgrade, without what the page knows itself. */
export type UpgradeWish = Omit<UpgradeRequest, 'before' | 'source'>;

/**
 * The blueprint on the "Analysis" page. The address does not hold it, so without this a reload, the way back from the map or
 * a look at the generator would lose the string with the answers about it. It lives as long as the tab.
 */
export interface LastAnalysis {
  readonly text: string;
  /** Number of the blueprint in its book, as `readSiteBlueprints` counts. */
  readonly page: number;
  /** A name of the page itself: the example has one. */
  readonly label?: string;
  readonly answers: Answers;
  readonly upgrade?: UpgradeWish;
  /** It comes from a result and has not been shown yet. */
  readonly isNew?: true;
}

const key = 'fbs.analysis';

/** Whether the storage of the tab has it now. */
export function saveAnalysis(last: LastAnalysis | undefined): boolean {
  try {
    if (last) sessionStorage.setItem(key, JSON.stringify(last));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    // Blocked storage, or a base larger than all of it: an older blueprint must not come back in the place of this one.
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Blocked storage holds nothing.
    }
    return false;
  }
}

export function loadAnalysis(): LastAnalysis | undefined {
  try {
    const last = JSON.parse(sessionStorage.getItem(key) ?? 'null') as LastAnalysis | null;
    return last ?? undefined;
  } catch {
    return undefined;
  }
}
