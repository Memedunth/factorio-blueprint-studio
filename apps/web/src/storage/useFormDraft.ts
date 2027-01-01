import { useEffect, useRef } from 'react';
import { forgetDraft, saveDraft } from './formDraft';

/**
 * Keeps the changed form over a reload. `draft` is the one of this visit, until it is in the form or the player has changed
 * the form first. `read` gives the form as a link hash, or nothing when it has no changes; `apply` fills the form from the
 * draft once nothing of the address can overwrite it (`isReady`).
 */
export function useFormDraft({ draft, isReady, read, apply }: {
  draft: string | undefined; isReady: boolean; read: () => string | undefined; apply: (hash: string) => void;
}): void {
  const applied = useRef<string>();
  const latest = useRef({ draft, read, apply });
  latest.current = { draft, read, apply };

  useEffect(() => {
    // The draft is taken only once: if it breaks the page, the next reload is without it.
    forgetDraft();
    const save = () => {
      const { draft: waiting, read: current } = latest.current;
      const hash = waiting ?? current();
      if (hash === undefined) forgetDraft();
      else saveDraft(hash);
    };
    // A phone may close a hidden page without `pagehide`.
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') save();
    };
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!isReady || draft === undefined || applied.current === draft) return;
    applied.current = draft;
    latest.current.apply(draft);
  }, [isReady, draft]);
}
