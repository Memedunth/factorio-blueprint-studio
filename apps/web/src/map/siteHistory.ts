import type { SavedPiece, SavedSite } from './siteStore';

type Content = Pick<SavedSite, 'base' | 'pieces'>;

/**
 * The open map with the steps back and forward. A step is the base and the blocks as they were: everything the player does
 * with them is a step, or taking back a move would silently take back a later answer. Map settings and the camera are not part
 * of it.
 */
export interface SiteHistory {
  readonly site: SavedSite;
  readonly past: readonly Content[];
  readonly future: readonly Content[];
  /** What the last step belongs to: changes of one drag are one step. */
  readonly group?: string;
  /** Steps forward that the last step removed: they return if it is dropped. */
  readonly replaced?: readonly Content[];
}

const maxSteps = 100;

/** Another map has its own base and blocks, so its history is empty. */
export const openSite = (site: SavedSite): SiteHistory => ({ site, past: [], future: [] });

const contentOf = ({ base, pieces }: Content): Content => ({ ...(base && { base }), pieces });
const withContent = ({ base: _, ...rest }: SavedSite, content: Content): SavedSite => ({ ...rest, ...content });

function samePiece(a: SavedPiece | undefined, b: SavedPiece | undefined): boolean {
  if (a === b || !a || !b) return a === b;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => a[key as keyof SavedPiece] === b[key as keyof SavedPiece]);
}
const sameContent = (a: Content, b: Content) => samePiece(a.base, b.base) && a.pieces.length === b.pieces.length
  && a.pieces.every((piece, i) => samePiece(piece, b.pieces[i]));

/** Changes with the same `group` that follow one another are one step. */
export function changeSite(history: SiteHistory, site: SavedSite, group?: string): SiteHistory {
  const { site: current, past, future, replaced } = history;
  if (site === current) return history;
  if (sameContent(site, current)) return { ...history, site };
  if (group === undefined || group !== history.group) {
    return { site, past: [...past, contentOf(current)].slice(-maxSteps), future: [], group, replaced: future };
  }
  // Dragged back to where it was: a step that changes nothing would look like a broken button.
  const before = past.at(-1)!;
  return sameContent(site, before) ? { site, past: past.slice(0, -1), future: replaced ?? [] } : { ...history, site };
}

export function undoSite(history: SiteHistory): SiteHistory {
  const { site, past, future } = history;
  const before = past.at(-1);
  return before ? { site: withContent(site, before), past: past.slice(0, -1), future: [contentOf(site), ...future] } : history;
}

export function redoSite(history: SiteHistory): SiteHistory {
  const { site, past, future } = history;
  const [next, ...rest] = future;
  return next ? { site: withContent(site, next), past: [...past, contentOf(site)], future: rest } : history;
}

/** Takes back the step of `group` for good, as if it had not begun. */
export function dropSiteStep(history: SiteHistory, group: string): SiteHistory {
  return history.group === group ? { ...undoSite(history), future: history.replaced ?? [] } : history;
}

/** Undo or redo by the letter; on a keyboard without Latin letters by the place of the key. */
export function historyKey({ key, code, ctrlKey, metaKey, altKey, shiftKey }: KeyboardEvent): 'undo' | 'redo' | undefined {
  if (altKey || !(ctrlKey || metaKey)) return undefined;
  const letter = /^[a-z]$/i.test(key) ? key.toUpperCase() : code.replace(/^Key/, '');
  if (letter === 'Z') return shiftKey ? 'redo' : 'undo';
  // Cmd+Y opens the browser history on a Mac.
  return letter === 'Y' && ctrlKey && !shiftKey ? 'redo' : undefined;
}

/** Text fields have their own undo. */
export function isTextField(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.isContentEditable || target.matches('textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="range"])'));
}
