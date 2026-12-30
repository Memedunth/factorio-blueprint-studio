import type { ConstraintDiagnostic } from '@fbs/engine';
import { useI18n } from '../i18n/I18nProvider';
import { constraintText } from '../reports/constraints';

const errors = new Set<ConstraintDiagnostic['kind']>(['target-unreachable', 'belt-locked', 'modules-locked']);

/** Research level and recipe choice diagnostics in the user's language: what is missing and what the engine replaced. */
export function ConstraintNotes({ diagnostics }: { diagnostics: readonly ConstraintDiagnostic[] }) {
  const i18n = useI18n();
  if (!diagnostics.length) return null;
  const palette = diagnostics.some(({ kind }) => kind === 'entity-locked');
  return (
    <section className="constraint-notes" aria-labelledby="constraints-heading">
      <h3 id="constraints-heading">{i18n.t('constraints.heading')}</h3>
      <ul className="issues">
        {diagnostics.map((diagnostic, index) => {
          const [first, ...rest] = constraintText(diagnostic, i18n);
          return (
            <li key={index} className={errors.has(diagnostic.kind) ? 'error-text' : 'warning-text'}>
              {first}
              {rest.map((line) => <span className="constraint-detail" key={line}>{line}</span>)}
            </li>
          );
        })}
      </ul>
      {palette && <p className="muted">{i18n.t('constraints.paletteNote')}</p>}
    </section>
  );
}
