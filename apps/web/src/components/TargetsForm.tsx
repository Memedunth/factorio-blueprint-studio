import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useGameDataContext } from '../catalog/GameDataContext';
import { newRow } from '../form/factoryForm';
import type { RateUnit, TargetRow } from '../form/factoryForm';
import { useI18n } from '../i18n/I18nProvider';
import { Icon } from './Icon';
import { ItemPicker } from './ItemPicker';

const suggestedItems = ['iron-gear-wheel', 'electronic-circuit', 'iron-plate', 'copper-plate', 'steel-plate'];

export function rateInputId(row: TargetRow): string {
  return `target-rate-${row.key}`;
}

function itemInputId(row: TargetRow): string {
  return `target-item-${row.key}`;
}

/** Targets: a row "item, rate, units" for each. `children` are other ways to add targets, next to "Add target". */
export function TargetsForm({ rows, onChange, children }: {
  rows: readonly TargetRow[]; onChange: (rows: TargetRow[]) => void; children?: ReactNode;
}) {
  const { t, item } = useI18n();
  const { game, producible } = useGameDataContext();
  const added = useRef<number>();
  const group = useRef<HTMLFieldSetElement>(null);
  /** Position of a removed target: its button disappeared together with focus. */
  const removed = useRef<number>();

  // A new target opens the item picker at once: the field expands it when it gets focus.
  useEffect(() => {
    if (added.current === undefined) return;
    const last = rows[rows.length - 1];
    if (last && rows.length > added.current) document.getElementById(itemInputId(last))?.focus();
    added.current = undefined;
  }, [rows]);

  // Focus moves to the × of the adjacent target, or without one to "Add target": the item field would expand its list.
  useEffect(() => {
    if (removed.current === undefined) return;
    const buttons = group.current?.querySelectorAll<HTMLButtonElement>('.target-row > .icon-button');
    const next = buttons?.length ? buttons[Math.min(removed.current, buttons.length - 1)] : group.current?.querySelector<HTMLButtonElement>('.target-adds > button');
    removed.current = undefined;
    next?.focus();
  }, [rows]);

  function update(key: number, patch: Partial<TargetRow>) {
    onChange(rows.map((row) => row.key === key ? { ...row, ...patch } : row));
  }

  function add() {
    const used = new Set(rows.map(({ itemId }) => itemId));
    // Under a Space Age surface, what the surface produces comes first.
    const candidates = [...suggestedItems, ...game.items.map(({ id }) => id)];
    const itemId = candidates.find((id) => !used.has(id) && (!producible || producible.has(id)))
      ?? candidates.find((id) => !used.has(id)) ?? suggestedItems[0]!;
    added.current = rows.length;
    onChange([...rows, newRow(itemId, '1')]);
  }

  function remove(index: number) {
    removed.current = index;
    onChange(rows.filter((_, at) => at !== index));
  }

  return (
    <fieldset className="targets" ref={group}>
      <legend>{t('targets.legend')}</legend>
      {rows.map((row, index) => (
        <div className="target-row" key={row.key}>
          <ItemPicker id={itemInputId(row)} label={t('targets.item')} value={row.itemId} onChange={(itemId) => update(row.key, { itemId })} />
          <div className="target-rate">
            <input id={rateInputId(row)} type="number" min="0" step="any" required aria-label={t('targets.rate')} value={row.rate}
              onChange={(event) => { event.currentTarget.setCustomValidity(''); update(row.key, { rate: event.currentTarget.value }); }} />
            <select aria-label={t('targets.unit')} value={row.unit}
              onChange={(event) => update(row.key, { unit: event.currentTarget.value as RateUnit })}>
              <option value="second">{t('unit.perSecond')}</option>
              <option value="minute">{t(game.isScienceItem(row.itemId) ? 'unit.spmShort' : 'unit.perMinute')}</option>
            </select>
          </div>
          {rows.length > 1 && (
            <button type="button" className="icon-button" aria-label={t('targets.remove', { item: item(row.itemId) })}
              onClick={() => remove(index)}><Icon name="close" /></button>
          )}
        </div>
      ))}
      {!rows.length && <p role="status">{t('targets.empty')}</p>}
      <div className="target-adds">
        <button type="button" className="link-button" onClick={add}>{t('targets.add')}</button>
        {children}
      </div>
    </fieldset>
  );
}
