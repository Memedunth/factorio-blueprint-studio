import { artifactScore } from '@fbs/engine';
import type { BlueprintScore } from '@fbs/engine';
import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { ImprovementState } from '../improve/useImprovement';
import { useI18n } from '../i18n/I18nProvider';
import { StatusLine } from './ResultParts';
import { useClipboard } from './useClipboard';

/** State of the finished blueprint: `ImprovementStatus` shows it when it has nothing of its own to say, and next to its progress. */
export interface ReadyStatus {
  tone: 'ok' | 'warning' | 'error';
  title: ReactNode;
  hint?: ReactNode;
}

export const ReadyStatusContext = createContext<ReadyStatus | undefined>(undefined);

/** By how many percent the area is smaller than the fast path's area. */
function gain(best: BlueprintScore, baseline: BlueprintScore): number {
  return baseline.area > 0 ? Math.round((1 - best.area / baseline.area) * 1000) / 10 : 0;
}

export function ImprovedLink({ link }: { link: string }) {
  const { t } = useI18n();
  const { copy, copying, status } = useClipboard();
  return (
    <div className="copy-actions">
      <button className="secondary" type="button" disabled={copying} onClick={() => void copy(link, 'link.copied')}>
        {t('improve.copyLink')}
      </button>
      <a href={link} className="muted">{link}</a>
      {status}
      <small className="muted">{t('improve.linkNote')}</small>
    </div>
  );
}

/** Seconds of the search for the label. The improver reports only a finished variant, and one may take half a minute. */
function useSearchTime(progress: { readonly elapsedMs: number; readonly budgetMs: number } | undefined): number {
  const [passed, setPassed] = useState(0);
  useEffect(() => {
    setPassed(0);
    if (!progress) return;
    const since = performance.now();
    const timer = setInterval(() => setPassed(performance.now() - since), 1000);
    return () => clearInterval(timer);
  }, [progress]);
  return progress ? Math.min(progress.budgetMs, progress.elapsedMs + passed) : 0;
}

/** Status slot: improver progress with a "Stop" button, success or failure. `ImprovementDetails` says the rest. */
export function ImprovementStatus({ state, onStop }: {
  state: ImprovementState;
  onStop: () => void;
  /** `ImprovementDetails` shows the link; the address is not needed here. */
  linkOf?: (id: string) => string;
}) {
  const { t, number, fixed } = useI18n();
  const ready = useContext(ReadyStatusContext);
  const readyLine = ready ? <StatusLine tone={ready.tone} title={ready.title}>{ready.hint}</StatusLine> : null;
  const searchedMs = useSearchTime(state.status === 'running' ? state.progress : undefined);
  switch (state.status) {
    case 'idle':
      return readyLine;
    case 'running': {
      const { progress, best } = state;
      if (!progress && ready === undefined) return null;
      // A screen reader would read the whole state again every second.
      const text = progress && <span aria-live="off">{t('improve.running', {
        tried: progress.tried, total: progress.total,
        elapsed: fixed(Math.floor(searchedMs / 1000), 0), budget: fixed(progress.budgetMs / 1000, 0)
      })}</span>;
      return (
        <>
          <StatusLine title={ready ? ready.title : text} {...(ready && { tone: ready.tone })}>
            {best && progress
              ? <p className="small success-text">{best.score.area < progress.baseline.area
                ? t('improve.gain', { area: number(best.score.area), percent: fixed(gain(best.score, progress.baseline), 1) })
                : t('improve.gainEntities', { entities: number(best.score.entities), baseline: number(progress.baseline.entities) })}</p>
              : ready?.hint}
            {progress && (
              <p className="small muted improve-progress">
                <progress max={progress.total || 1} value={progress.tried} aria-label={t('improve.progressLabel')} />
                {ready && text}
              </p>
            )}
          </StatusLine>
          <button type="button" className="secondary" onClick={onStop}>{t('improve.stop')}</button>
        </>
      );
    }
    case 'done': {
      const { outcome, best } = state;
      if (outcome.reason === 'failed') {
        const text = t('improve.failed', { message: outcome.message ?? '' });
        return ready
          ? <StatusLine tone={ready.tone} title={ready.title}>{ready.hint}<p className="small warning-text">{text}</p></StatusLine>
          : <StatusLine tone="warning" title={text} />;
      }
      // The progress was here a moment ago: without a word it would seem to have broken off.
      if (!best) return ready && outcome.total > 0 ? <StatusLine tone={ready.tone} title={ready.title}>{ready.hint}<p className="small muted">{t('improve.noneShort')}</p></StatusLine> : readyLine;
      const baseline = artifactScore(state.base.artifact);
      const why = outcome.reason === 'stopped' ? t('improve.stopped') : outcome.reason === 'budget' ? t('improve.budgetSpent') : undefined;
      return (
        <StatusLine tone={ready?.tone ?? 'ok'} title={best.score.area < baseline.area
          ? t('improve.found', { area: number(best.score.area), baseline: number(baseline.area), percent: fixed(gain(best.score, baseline), 1) })
          : t('improve.foundEntities', { entities: number(best.score.entities), baseline: number(baseline.entities) })}>
          {why && <p className="small muted">{why}</p>}
        </StatusLine>
      );
    }
  }
}

/** "Details": how many variants were tried, why there is no smaller one, saving and the `?r=<ID>` link to the better blueprint. */
export function ImprovementDetails({ state, linkOf }: {
  state: ImprovementState;
  /** Address of a saved result by ID. */
  linkOf: (id: string) => string;
}) {
  const { t } = useI18n();
  if (state.status !== 'done' || state.outcome.reason === 'failed') return null;
  const { outcome: { reason, tried, total }, best, saving, savedId, saveFailed } = state;
  if (!best) {
    if (total === 0) return <p className="small muted">{t('improve.nothingToTry')}</p>;
    const why = reason === 'stopped' ? t('improve.stopped') : reason === 'budget' ? t('improve.budgetSpent') : '';
    return <p className="small muted">{[why, t('improve.none', { tried, total })].filter(Boolean).join(' ')}</p>;
  }
  return (
    <>
      <p className="small muted">{t('improve.tried', { tried, total })}</p>
      {saving && <p className="small muted" role="status">{t('improve.saving')}</p>}
      {saveFailed && <p className="small warning-text" role="status">{t('improve.saveFailed')}</p>}
      {savedId && <ImprovedLink link={linkOf(savedId)} />}
    </>
  );
}
