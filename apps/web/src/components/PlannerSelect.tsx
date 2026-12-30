import { useId } from 'react';
import { planners } from '../generation/planner';
import type { PlannerId } from '../generation/planner';
import { useI18n } from '../i18n/I18nProvider';

/**
 * Production planner choice; advanced mode only. It goes into the factory link (schema 3). Space Age factories
 * (`spaceAge`) are planned only by HiGHS: the choice is fixed and the hint says why.
 */
export function PlannerSelect({ planner, onChange, spaceAge = false }: {
  planner: PlannerId; onChange: (planner: PlannerId) => void; spaceAge?: boolean
}) {
  const { t } = useI18n();
  const hint = useId();
  return (
    <div className="fields">
      <label className="field-row"><span>{t('planner.label')}</span>
        <select value={spaceAge ? 'highs' : planner} disabled={spaceAge} aria-describedby={hint}
          onChange={(event) => onChange(event.currentTarget.value as PlannerId)}>
          {planners.map((id) => <option value={id} key={id}>{t(`planner.${id}`)}</option>)}
        </select>
      </label>
      <p className="small muted" id={hint}>{t(spaceAge ? 'planner.spaceAge' : 'planner.hint')}</p>
    </div>
  );
}
