import type { GenerationState } from '../generation/useGeneration';
import type { GenerationFailure, GenerationFailureCode, GenerationProgress, LayoutFallback } from '../generation/types';
import { engineFailureText } from '../i18n/engineFailure';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { issueText } from '../reports/issueText';
import { StatusLine } from './ResultParts';

const failureMessages: Readonly<Record<Exclude<GenerationFailureCode, 'engine'>, MessageKey>> = {
  'routing-budget': 'error.routingBudget',
  'routing-unreachable': 'error.routingUnreachable',
  validation: 'error.validation',
  request: 'error.request',
  constraints: 'error.constraints',
  surface: 'error.surface',
  'worker-start': 'error.workerStart',
  'worker-crash': 'error.workerCrash'
};

const stageMessages: Readonly<Record<NonNullable<GenerationProgress['step']> | GenerationProgress['stage'], MessageKey>> = {
  plan: 'gen.stage.plan',
  blocks: 'gen.stage.blocks',
  compose: 'gen.stage.compose',
  encode: 'gen.stage.encode',
  flat: 'gen.stage.flat',
  workshops: 'gen.stage.workshops',
  top: 'gen.stage.top',
  bus: 'gen.stage.bus'
};

/** How many different reasons to show under the sentence about the fallback layout. */
const maxReasons = 5;

function useFailureText() {
  const { t } = useI18n();
  return ({ code, message }: Pick<GenerationFailure, 'code' | 'message'>) =>
    code === 'engine' ? engineFailureText(t, message ?? '') : t(failureMessages[code]);
}

/** One sentence on why another layout is shown, and expandable details on why the chosen one failed. */
function FallbackNote({ fallback: { requested, used, reason, failure, issues = [] } }: { fallback: LayoutFallback }) {
  const i18n = useI18n();
  const { t } = i18n;
  const failureText = useFailureText();
  const names = { requested: t(`layout.${requested}`), used: t(`layout.${used}`) };
  const reasons = [...new Set([...failure ? [failureText(failure)] : [], ...issues.map((issue) => issueText(issue, i18n))])].slice(0, maxReasons);
  return (
    <>
      <p className="warning-text" role="status">{t(`gen.fallback.${reason}`, names)}</p>
      {reasons.length > 0 && (
        <details>
          <summary>{t('gen.fallbackWhy', names)}</summary>
          <ul className="issues">{reasons.map((text) => <li key={text}>{text}</li>)}</ul>
        </details>
      )}
    </>
  );
}

/** After this many milliseconds a single blueprint offers to be replaced by a modular book. */
const slowLayoutMs = 15_000;

/**
 * Generation status: progress (percentage of engine work and stage) with time and cancel, duration, cancellation or error.
 * `onModularBook` builds the same request as a modular book when a single blueprint takes long. `rawTarget` — all targets of
 * the request are raw materials: this is not a failure, so an explanation replaces the error.
 */
export function GenerationStatus({ state, elapsedMs, onCancel, onModularBook, rawTarget = false }: {
  state: GenerationState; elapsedMs: number; onCancel: () => void; onModularBook?: () => void; rawTarget?: boolean;
}) {
  const { t, fixed } = useI18n();
  const failureText = useFailureText();
  const elapsed = fixed(elapsedMs / 1000, 1);
  switch (state.status) {
    case 'idle':
      return <StatusLine title={t('result.none')} />;
    case 'running': {
      const { progress } = state;
      // After a fallback layout the book is either being computed or has just failed: nothing to offer.
      const single = (state.intent.layoutMode ?? 'modular') !== 'modular' && !state.fallback && !state.checkingFreshness;
      const slow = onModularBook && single && !state.preliminary && elapsedMs >= slowLayoutMs;
      const percent = progress ? Math.floor(progress.fraction * 100) : undefined;
      return (
        <>
          <StatusLine title={t('gen.running')}>
            {state.fallback && (
              <p className="small warning-text">{t(`gen.trying.${state.fallback.reason}`, {
                requested: t(`layout.${state.fallback.requested}`), used: t(`layout.${state.fallback.used}`)
              })}</p>
            )}
            {state.preliminary && (
              <p className="small success-text">{t('gen.preliminary', { seconds: fixed(state.preliminary.elapsedMs / 1000, 1) })}</p>
            )}
            {slow && <p className="small">{t('gen.slowLayout')}</p>}
            <p className="small muted">
              {[
                ...(state.checkingFreshness ? [t('result.checkingFreshness')] : []),
                ...(progress && percent !== undefined
                  ? [t('gen.progress', { percent: String(percent), stage: t(stageMessages[progress.step ?? progress.stage]) })] : []),
                t('gen.elapsed', { seconds: elapsed })
              ].join(' · ')}
            </p>
            {percent !== undefined && <progress max={100} value={percent} aria-label={t('gen.progressLabel')} />}
          </StatusLine>
          {slow && <button type="button" className="secondary" onClick={onModularBook}>{t('action.modularBook')}</button>}
          <button type="button" className="secondary" onClick={onCancel}>{t('gen.cancel')}</button>
        </>
      );
    }
    case 'cancelled':
      return <StatusLine title={t('gen.cancelled')} />;
    case 'done': {
      const { result } = state;
      if (result.kind === 'success') {
        return (
          <>
            {result.fallback && <FallbackNote fallback={result.fallback} />}
            <p className="small muted" role="status">{state.firstMs === undefined
              ? t('gen.done', { seconds: elapsed })
              : t('gen.doneFirst', { first: fixed(state.firstMs / 1000, 1), seconds: elapsed })}</p>
          </>
        );
      }
      if (rawTarget && result.code === 'request') return <p role="status" className="failure-title">{t('error.rawTarget')}</p>;
      return (
        <p role="alert" className="error-text failure-title">
          {failureText(result)}
          {result.triedLayouts && <small>{` ${t('error.triedLayouts', { list: result.triedLayouts.map((mode) => t(`layout.${mode}`)).join(', ') })}`}</small>}
        </p>
      );
    }
  }
}
