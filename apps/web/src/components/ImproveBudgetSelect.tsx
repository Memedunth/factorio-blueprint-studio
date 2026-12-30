import { useId } from 'react';
import { useI18n } from '../i18n/I18nProvider';

/** Improvement time limits to choose from, ms; 0 means do not improve. The default is 2 minutes (`DEFAULT_IMPROVE_BUDGET_MS`). */
export const improveBudgets = [0, 30_000, 60_000, 120_000, 300_000] as const;

const budgetKey = 'fbs.improveBudget';

export function loadImproveBudget(storage: Pick<Storage, 'getItem'> | undefined, fallback: number): number {
  try {
    const value = Number(storage?.getItem(budgetKey));
    return (improveBudgets as readonly number[]).includes(value) && storage?.getItem(budgetKey) !== null ? value : fallback;
  } catch {
    return fallback;
  }
}

export function saveImproveBudget(storage: Pick<Storage, 'setItem'> | undefined, budgetMs: number): void {
  try {
    storage?.setItem(budgetKey, String(budgetMs));
  } catch {
    // Storage unavailable: the choice holds until reload.
  }
}

/** The improver's time limit for the next generations. */
export function ImproveBudgetSelect({ budgetMs, onChange }: { budgetMs: number; onChange: (budgetMs: number) => void }) {
  const { t } = useI18n();
  const hint = useId();
  const label = (ms: number) => ms === 0 ? t('improve.budget.off')
    : ms < 60_000 ? t('improve.budget.seconds', { seconds: ms / 1000 }) : t('improve.budget.minutes', { minutes: ms / 60_000 });
  const options = (improveBudgets as readonly number[]).includes(budgetMs) ? improveBudgets : [...improveBudgets, budgetMs];
  return (
    <div className="fields">
      <label className="field-row wide"><span>{t('improve.budget')}</span>
        <select value={budgetMs} aria-describedby={hint} onChange={(event) => onChange(Number(event.currentTarget.value))}>
          {options.map((ms) => <option value={ms} key={ms}>{label(ms)}</option>)}
        </select>
      </label>
      <p className="small muted" id={hint}>{t('improve.budgetHint')}</p>
    </div>
  );
}
