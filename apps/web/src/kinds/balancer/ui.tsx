import type { BeltTier } from '@fbs/ir';
import { baseGameData } from '../../catalog/gameData';
import { useI18n } from '../../i18n/I18nProvider';
import { kindMessages } from '../../i18n/locale';
import english from '../../i18n/locales/en/balancer';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { useKindGameData } from '../useKindGameData';
import { useKindText } from '../useKindText';
import { balancerFor, balancerTiers, mostBelts, nearestSizes, portColumns, promisesOf } from './choices';
import { balancerKind, sizeText } from './engine';
import type { BalancerRequest } from './engine';

const messages = kindMessages('balancer', english);
const counts = Array.from({ length: mostBelts }, (_, index) => index + 1);

/** Sizes, belt colour and throughput; under them what the chosen design guarantees, or which sizes stand nearest to a missing one. */
function BalancerForm({ value, onChange }: KindFormProps<BalancerRequest>) {
  const { t, number } = useI18n();
  const kt = useKindText(messages);
  const { inputs, outputs, beltTier, anyFlow } = value;
  const { game } = useKindGameData(balancerKind.gameData!(value));
  const set = (patch: Partial<BalancerRequest>) => onChange({ ...value, ...patch });
  const size = sizeText(value);
  const design = balancerFor(value, anyFlow);
  const smallest = balancerFor(value, false);
  const hasAny = balancerFor(value, true) !== undefined;
  const isAlready = smallest?.throughputUnlimited === true;
  const isSingle = inputs === 1 && outputs === 1;
  const nearest = design ? [] : nearestSizes(value, anyFlow);

  const tierName = (tier: BeltTier) => {
    const source = baseGameData.beltTiers.includes(tier) ? baseGameData : game;
    const name = t(`belt.${tier}`);
    return source?.beltTiers.includes(tier) ? t('options.beltOption', { name, rate: number(source.catalog.getBeltThroughput(tier)) }) : name;
  };

  return (
    <fieldset className="kind-form">
      <legend className="visually-hidden">{kt('title')}</legend>
      {([['inputs', inputs], ['outputs', outputs]] as const).map(([side, chosen]) => (
        <label className="field-row" key={side}><span>{kt(`form.${side}`)}</span>
          <select value={chosen} onChange={(event) => set({ [side]: Number(event.currentTarget.value) })}>
            {counts.map((count) => <option key={count} value={count}>{number(count)}</option>)}
          </select>
        </label>
      ))}
      <label className="field-row"><span>{t('options.belt')}</span>
        <select value={beltTier} onChange={(event) => set({ beltTier: event.currentTarget.value as BeltTier })}>
          {balancerTiers.map((tier) => <option key={tier} value={tier}>{tierName(tier)}</option>)}
        </select>
      </label>
      {beltTier === 'turbo' && <p className="small muted">{kt('form.turboHint')}</p>}
      <label className="check-option balancer-any">
        <input type="checkbox" checked={anyFlow} disabled={!anyFlow && !hasAny} onChange={(event) => set({ anyFlow: event.currentTarget.checked })} />
        <span>{kt('form.any')}</span>
        {design && <small>{isAlready ? kt('form.anyAlready') : hasAny ? kt('form.anyHint') : kt('form.anyMissing', { size })}</small>}
      </label>
      <div role="status" className="balancer-report">
        {design ? <>
          <h3>{kt('form.design', { size })}</h3>
          <ul>
            {promisesOf(design).map(({ key, params }) => <li key={key}>{kt(key, params)}</li>)}
          </ul>
          <p className="small">{kt('fact.connect', portColumns(design))}</p>
          <p className="small muted">{kt('form.parts', {
            width: number(design.width), height: number(design.height), splitters: number(design.entities.filter(([kind]) => kind === 2).length)
          })}</p>
          <p className="small muted">{kt('issue.BALANCER_CALCULATED')}</p>
        </> : <>
          <p className="warning-text">{isSingle ? kt('form.oneBelt') : kt(anyFlow ? 'form.missingAny' : 'form.missing', { size })}</p>
          {smallest && <p className="small muted">{kt('form.plainExists')}</p>}
          <div className="button-choice" role="group" aria-label={kt('form.nearest')}>
            <span aria-hidden="true">{kt('form.nearest')}</span>
            {nearest.map((other) => <button key={sizeText(other)} type="button" className="secondary" onClick={() => set(other)}>{sizeText(other)}</button>)}
          </div>
          {!isSingle && nearest.some((other) => other.outputs === outputs && other.inputs > inputs) && <p className="small muted">{kt('form.spare')}</p>}
        </>}
      </div>
    </fieldset>
  );
}

export const balancerUi: FactoryKindUi<BalancerRequest> = { id: balancerKind.id, Form: BalancerForm, messages, isBeyondAnalysis: true };
