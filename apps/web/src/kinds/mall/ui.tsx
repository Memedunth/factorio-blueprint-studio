import { mallRefusals, planMall } from '@fbs/engine';
import type { MallItem, MallPlan, MallRefusal } from '@fbs/engine';
import type { BeltTier } from '@fbs/ir';
import { useMemo } from 'react';
import { catalog } from '../../catalog/gameCatalog';
import { baseGameData, researchedBeltTiersOf } from '../../catalog/gameData';
import { Fold } from '../../components/Fold';
import { GameIcon } from '../../components/GameIcon';
import { ResearchLevel } from '../../components/ResearchLevel';
import { useGameAssets } from '../../graphics/GameAssets';
import { kindMessages } from '../../i18n/locale';
import { useI18n } from '../../i18n/I18nProvider';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { IdSelect, KindMoreSettings, NumberField } from '../fields';
import { useKindText } from '../useKindText';
import { defaultStacks, inListOrder, mallGroups, mallItemIds, mallPrototypeFields, mallPrototypes, openPresets, presetItems } from './choices';
import { automaticChoice, engineRequest, mallKind, mallLimits, mallListEmpty, mallMachines } from './engine';
import type { MallRequest } from './engine';
import english from '../../i18n/locales/en/mall';

const messages = kindMessages('mall', english);
const prototypes = mallPrototypes(catalog);

/** The request without the field if `next` is "automatic": so the link has no empty keys. */
function withOptional<K extends 'sciencePacks' | 'machineId' | typeof mallPrototypeFields[number]>(request: MallRequest, key: K, next: MallRequest[K] | undefined): MallRequest {
  const { [key]: _old, ...rest } = request;
  return (next === undefined ? rest : { ...rest, [key]: next }) as MallRequest;
}

/** What the engine will build for the request on screen; `undefined` if it refuses the whole request. */
function planOf(request: MallRequest): MallPlan | undefined {
  try {
    return planMall(engineRequest(request, catalog), catalog);
  } catch {
    return undefined;
  }
}

const sameItems = (a: readonly MallItem[], b: readonly MallItem[]) => a.length === b.length && a.every(({ itemId }, index) => itemId === b[index]!.itemId);

/**
 * Visible: research, lists by game stage, items by group with the limit of each chest, belts, machine and trunks. An item
 * that cannot be made says why where it stands. "More settings" in advanced mode: inserter, chest and pole.
 */
function MallForm({ value, onChange, advanced }: KindFormProps<MallRequest>) {
  const { t, item, entity, number } = useI18n();
  const { graphics } = useGameAssets();
  const kt = useKindText(messages);
  const { sciencePacks, machineId } = value;
  const automatic = automaticChoice(value, catalog);
  const machine = machineId ?? automatic.machineId;
  /** What no choice of trunks can change: shown for every item of the list. */
  const closed = useMemo(() => new Map(
    mallRefusals(mallItemIds, { machineId: machine, ...(sciencePacks && { sciencePacks }) }, catalog).map((refusal) => [refusal.itemId, refusal])
  ), [sciencePacks, machine]);
  const plan = useMemo(() => planOf(value), [value]);
  const refused = plan?.refused ?? [];
  const chosen = new Map(value.items.map(({ itemId, stacks }) => [itemId, stacks]));
  const tiers = researchedBeltTiersOf(baseGameData, sciencePacks);
  const beltTiers = baseGameData.beltTiers.filter((tier) => tiers.includes(tier) || tier === value.beltTier);
  const set = (patch: Partial<MallRequest>) => onChange({ ...value, ...patch });
  const names = (ids: readonly string[]) => ids.map(item).join(', ');
  const reason = ({ code, items }: MallRefusal) => kt(`reason.${code}`, { items: names(items) });
  const setStacks = (itemId: string, stacks: number | undefined) => {
    const others = value.items.filter((entry) => entry.itemId !== itemId);
    set({ items: stacks === undefined ? others : inListOrder([...others, { itemId, stacks }]) });
  };

  return (
    <fieldset className="kind-form">
      <legend className="visually-hidden">{kt('title')}</legend>
      <ResearchLevel packs={sciencePacks} onChange={(packs) => onChange(withOptional(value, 'sciencePacks', packs))} />
      <div className="button-choice" role="group" aria-label={kt('form.presets')}>
        {openPresets(sciencePacks).map((preset) => {
          const items = presetItems(preset);
          return (
            <button key={preset.id} type="button" className="secondary" aria-pressed={sameItems(items, value.items)}
              onClick={() => set({ items, trunks: preset.trunks })}>{kt(`preset.${preset.id}`)}</button>
          );
        })}
        <button type="button" className="link-button" disabled={!value.items.length} onClick={() => set({ items: [] })}>{kt('form.clear')}</button>
      </div>
      <div className="mall-groups">
        {mallGroups.map(({ id, items }) => {
          const count = items.filter((itemId) => chosen.has(itemId)).length;
          return (
            <Fold key={id} name={kt(`group.${id}`)} value={kt('form.chosen', { count: number(count), total: number(items.length) })}>
              {items.map((itemId) => {
                const stacks = chosen.get(itemId);
                const refusal = closed.get(itemId) ?? refused.find((entry) => entry.itemId === itemId);
                return (
                  <div className="mall-item" key={itemId}>
                    <label className="check-option">
                      <input type="checkbox" checked={stacks !== undefined} disabled={stacks === undefined && closed.has(itemId)}
                        onChange={(event) => setStacks(itemId, event.currentTarget.checked ? defaultStacks(itemId) : undefined)} />
                      <span className="icon-label"><GameIcon graphics={graphics} id={itemId} size={22} />{item(itemId)}</span>
                    </label>
                    {stacks !== undefined && (
                      <NumberField label={kt('form.stacks', { item: item(itemId) })} hideLabel value={stacks} integer min={1} max={mallLimits.stacks}
                        invalidText={kt('form.invalid')} onChange={(next) => setStacks(itemId, next)} />
                    )}
                    {refusal && <small className={stacks === undefined ? 'muted' : 'warning-text'}>{reason(refusal)}</small>}
                  </div>
                );
              })}
            </Fold>
          );
        })}
      </div>
      <p className="small muted">{kt('form.stacksHint')}</p>
      {!value.items.length && <p className="small warning-text" role="status">{kt(`issue.${mallListEmpty}`)}</p>}
      {plan && plan.trunks.length > 0 && (
        <div className="small" role="status">
          {plan.trunks.map(({ materials }, index) => (
            <p key={index}>{kt('form.trunk', { index: index + 1, items: names(materials) })}</p>
          ))}
        </div>
      )}
      {refused.length > 0 && (
        <div className="small" role="status">
          <p>{kt('form.refused')}</p>
          <ul className="mall-refused">
            {refused.map((refusal) => <li key={refusal.itemId}><b>{item(refusal.itemId)}</b>: {reason(refusal)}</li>)}
          </ul>
        </div>
      )}
      <NumberField label={kt('form.trunks')} value={value.trunks} integer min={1} max={mallLimits.trunks} invalidText={kt('form.invalid')}
        onChange={(trunks) => set({ trunks })} />
      <label className="field-row"><span>{t('options.belt')}</span>
        <select value={value.beltTier} onChange={(event) => set({ beltTier: event.currentTarget.value as BeltTier })}>
          {beltTiers.map((tier) => (
            <option key={tier} value={tier}>{t('options.beltOption', { name: t(`belt.${tier}`), rate: number(catalog.getBeltThroughput(tier)) })}</option>
          ))}
        </select>
      </label>
      <IdSelect label={kt('form.machine')} value={machineId} choices={mallMachines} automatic={kt('form.automatic', { entity: entity(automatic.machineId) })}
        onChange={(id) => onChange(withOptional(value, 'machineId', id))} />
      <KindMoreSettings advanced={advanced} chosen={mallPrototypeFields.map((field) => value[field] && entity(value[field]))}>
        {advanced && mallPrototypeFields.map((field) => (
          <IdSelect key={field} label={kt(`form.${field}`)} value={value[field]} choices={prototypes[field]}
            automatic={field === 'poleId' ? kt('form.automaticPole') : kt('form.automatic', { entity: entity(automatic[field]) })}
            onChange={(id) => onChange(withOptional(value, field, id))} />
        ))}
      </KindMoreSettings>
    </fieldset>
  );
}

export const mallUi: FactoryKindUi<MallRequest> = { id: mallKind.id, Form: MallForm, messages };
