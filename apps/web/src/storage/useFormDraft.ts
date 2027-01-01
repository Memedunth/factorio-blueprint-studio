import { useEffect, useRef, useState } from 'react';
import { forgetDraft, loadDraft, saveDraft } from './formDraft';

/**
 * Keeps the changed form over a reload. `read` gives the form as a link hash, or nothing when it has no changes; `apply`
 * fills the form from the draft once the page has opened what its address asks for (`opened`), so that the request of the
 * address does not overwrite it.
 */
export function useFormDraft({ opened, read, apply }: { opened: boolean; read: () => string | undefined; apply: (hash: string) => void }): void {
  const [draft, setDraft] = useState(loadDraft);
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
    if (!opened || draft === undefined) return;
    setDraft(undefined);
    latest.current.apply(draft);
  }, [opened, draft]);
}
