import { lazy, Suspense, useRef } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import type { TestRunPanelProps } from '../testRun/TestRunPanel';

/** A tab must not take the page with it: after an update of the site its file may be gone. */
function LoadFailed() {
  const { t } = useI18n();
  return <p className="factory-empty" role="alert">{t('error.workerStart')}</p>;
}
const TestRunPanel = lazy(() => import('../testRun/TestRunPanel').catch(() => ({ default: LoadFailed })));

/** The content of the "Test run" tab, loaded when it is first opened. Then it stays, so a run goes on while the player looks at the drawing. */
export function TestRunTab({ isOpen, ...props }: TestRunPanelProps & { isOpen: boolean }) {
  const wasOpen = useRef(false);
  wasOpen.current ||= isOpen;
  return wasOpen.current ? <Suspense fallback={null}><TestRunPanel {...props} /></Suspense> : null;
}
