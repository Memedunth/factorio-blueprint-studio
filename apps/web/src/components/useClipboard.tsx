import { useCallback, useEffect, useState } from 'react';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';

/** How long the button shows "Copied". */
const copiedMs = 2000;

/** Copies text to the clipboard and shows the result next to the buttons. `copied` is true for two seconds after a successful copy. */
export function useClipboard() {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<{ key: MessageKey; error: boolean }>();
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), copiedMs);
    return () => clearTimeout(timer);
  }, [copied]);
  /** Forgets the last copy: another blueprint is on screen now. */
  const reset = useCallback(() => {
    setFeedback(undefined);
    setCopied(false);
  }, []);
  /** Whether copying succeeded. */
  async function copy(value: string, done: MessageKey): Promise<boolean> {
    setCopying(true);
    try {
      await navigator.clipboard.writeText(value);
      setFeedback({ key: done, error: false });
      setCopied(true);
      return true;
    } catch {
      setFeedback({ key: 'copy.failed', error: true });
      setCopied(false);
      return false;
    } finally {
      setCopying(false);
    }
  }
  const status = <p className={feedback?.error ? 'error-text' : 'success-text'} role="status">{feedback && t(feedback.key)}</p>;
  return { copy, copying, copied, failed: Boolean(feedback?.error), reset, status };
}
