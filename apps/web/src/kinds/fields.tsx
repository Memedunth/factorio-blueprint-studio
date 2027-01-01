import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { MoreSettings } from '../components/MoreSettings';
import { useI18n } from '../i18n/I18nProvider';

/**
 * Fields of kind forms. A number keeps its own text while the person types: the request changes only to a valid value, and
 * an invalid one is marked (`setCustomValidity`), so the generate button gets the last valid one.
 */
export function NumberField({ label, hideLabel = false, value, onChange, min, max, step = 'any', integer = false, invalidText }: {
  label: string;
  /** The label is for screen readers only: the name stands next to the field. */
  hideLabel?: boolean;
  value: number;
  onChange: (value: number) => void;
  /** The smallest allowed value; without `integer`, strictly greater than zero if `min` is not given. */
  min?: number;
  max?: number;
  step?: number | 'any';
  integer?: boolean;
  invalidText: string;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => {
    // A new value from outside (link, resource change) replaces the text if it means a different number.
    setText((current) => (Number(current) === value ? current : String(value)));
  }, [value]);
  const valid = (parsed: number) => Number.isFinite(parsed) && (integer ? Number.isInteger(parsed) : true)
    && (min === undefined ? parsed > 0 : parsed >= min) && (max === undefined || parsed <= max);
  return (
    <label className={hideLabel ? undefined : 'field-row number'}><span className={hideLabel ? 'visually-hidden' : undefined}>{label}</span>
      <input type="number" inputMode="decimal" value={text} min={min} max={max} step={integer ? 1 : step}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setText(next);
          const parsed = next.trim() === '' ? Number.NaN : Number(next);
          event.currentTarget.setCustomValidity(valid(parsed) ? '' : invalidText);
          if (valid(parsed)) onChange(parsed);
        }} />
    </label>
  );
}

/** Choice of an optional ID: the first item is "as the engine decides" (`undefined`), then catalog candidates. */
export function IdSelect({ label, value, choices, onChange, automatic }: {
  label: string;
  value: string | undefined;
  choices: readonly string[];
  onChange: (value: string | undefined) => void;
  /** Label of the no-choice item. */
  automatic: string;
}) {
  const { entity } = useI18n();
  return (
    <label className="field-row"><span>{label}</span>
      <select value={value ?? ''} onChange={(event) => onChange(event.currentTarget.value || undefined)}>
        <option value="">{automatic}</option>
        {choices.map((id) => <option key={id} value={id}>{entity(id)}</option>)}
      </select>
    </label>
  );
}

/**
 * "More settings" of a kind's form. The closed row shows `chosen` — what differs from the default; it applies in both
 * modes. Nothing changed is "automatic", and "own" in advanced mode, so that it is visible when closed too.
 */
export function KindMoreSettings({ advanced, chosen, children }: { advanced: boolean; chosen: readonly (string | false | undefined)[]; children?: ReactNode }) {
  const { t } = useI18n();
  const shown = chosen.filter(Boolean).join(', ');
  return <MoreSettings value={shown || t(advanced ? 'more.own' : 'more.auto')}>{children}</MoreSettings>;
}
