import type { BlueprintAnalysis, BlueprintUpgrade, PartCount, UpgradeRefusal } from '@fbs/engine';
import type { DrawingFocus } from '../components/drawingTypes';
import { GameIcon } from '../components/GameIcon';
import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';
import type { useAmounts } from '../map/BaseSummary';
import type { UpgradeRequest } from './blueprintReader';

type Amounts = ReturnType<typeof useAmounts>;
const qualities = ['uncommon', 'rare', 'epic', 'legendary'] as const;
/** Tiles named for one reason; the drawing frames them all. */
const shownTiles = 6;

/** What holds the product back after the upgrade, and why it is not raised further. */
export function useLimitLine(before: BlueprintAnalysis): (upgrade: BlueprintUpgrade, areFeedsRaised: boolean) => string {
  const { t, item, number } = useI18n();
  return ({ limit }, areFeedsRaised) => {
    if (!limit) return t('upgrade.limit.unknown');
    const { kind, itemId, entityIds, prototypeIds, block, next } = limit;
    // A player who named the rate of an input knows better than the tier of its belt.
    const isBelt = kind === 'input' && !areFeedsRaised && before.reading.inputs.some(({ id, isRateKnown }) => !isRateKnown && entityIds.some((entity) => id === `belt:${entity}`));
    return [
      t(`upgrade.limit.${isBelt ? 'inputBelt' : kind}`, { item: item(itemId), names: prototypeIds.map(item).join(', '), count: number(entityIds.length) }),
      ...block ? [t(`upgrade.block.${block}`, { name: next ? item(next) : '' })] : []
    ].join(' ');
  };
}

/** The product before and after in one line. */
export function useResultLine(amounts: Amounts): (upgrade: BlueprintUpgrade) => string {
  const { t, item } = useI18n();
  return ({ productId, rates, names, steps, isReached }) => {
    const rate = rates.find(({ itemId }) => itemId === productId);
    if (!rate || productId === undefined) return t('upgrade.noProduct');
    const values = { item: item(productId), before: amounts.rate(rate.before), after: amounts.rate(rate.after), unit: amounts.unit(productId) };
    if (values.before !== values.after) return t('upgrade.result', values);
    if (names.size || steps.length) return t('upgrade.same', values);
    return t(isReached ? 'upgrade.already' : 'upgrade.nothing', values);
  };
}

/** Before and after side by side: rates, what limits now, what to replace and what had to stay. */
export function UpgradeReport({ upgrade, request, before, isRough, amounts, onShow }: {
  upgrade: BlueprintUpgrade;
  request: UpgradeRequest;
  before: BlueprintAnalysis;
  isRough: boolean;
  amounts: Amounts;
  onShow: (target: DrawingFocus['target']) => void;
}) {
  const { t, item, number, fixed, percent } = useI18n();
  const { graphics } = useGameAssets();
  const limitLine = useLimitLine(before);
  const resultLine = useResultLine(amounts);
  const { rates, steps, parts, refusals, isReached, isCut, mostRate = 0, mixedArms, extraPowerMW, productId, limit } = upgrade;
  const { goal, areFeedsRaised } = request;
  const most = productId === undefined ? '' : `${amounts.rate(mostRate)} ${amounts.unit(productId)}`;
  /** More than the search found before it had to stop. */
  const isMore = mostRate > (steps.at(-1)?.ratePerSecond ?? mostRate) * 1.02;
  const change = (old: number, now: number) => {
    if (amounts.rate(old) === amounts.rate(now)) return '—';
    const size = amounts.rate(Math.abs(now - old));
    return `${now > old ? '+' : '−'}${size}${old > 0 ? ` (${now > old ? '+' : '−'}${percent(Math.round(Math.abs(now / old - 1) * 100) / 100)})` : ''}`;
  };
  const partName = ({ prototypeId, quality }: PartCount) => {
    const known = qualities.find((id) => id === quality);
    return quality ? `${item(prototypeId)} (${known ? t(`upgrade.quality.${known}`) : quality})` : item(prototypeId);
  };
  const partList = (title: string, list: readonly PartCount[]) => (
    <table className="report-table">
      <caption>{title}</caption>
      <tbody>{list.map((part) => (
        <tr key={`${part.prototypeId}|${part.quality}`}>
          <th scope="row"><span className="tooltip-value"><GameIcon graphics={graphics} id={part.prototypeId} size={18} />{partName(part)}</span></th><td>{number(part.count)}</td>
        </tr>
      ))}</tbody>
    </table>
  );
  const groups = new Map<string, UpgradeRefusal[]>();
  for (const refusal of refusals) {
    const key = [refusal.reason, refusal.from, refusal.to].join('|');
    groups.set(key, [...groups.get(key) ?? [], refusal]);
  }
  return <>
    <section className="report" aria-labelledby="upgrade-result-heading">
      <h3 id="upgrade-result-heading">{resultLine(upgrade)}</h3>
      {productId !== undefined && <p>{limitLine(upgrade, areFeedsRaised)}</p>}
      {limit && limit.entityIds.length > 0 && <button type="button" className="link-button" onClick={() => onShow({ entityIds: limit.entityIds })}>{t('analysis.show')}</button>}
      {goal.kind === 'rate' && isReached === false && productId !== undefined && <p className="warning-text">{t('upgrade.unreached', { rate: `${amounts.rate(goal.ratePerSecond)} ${amounts.unit(productId)}`, most })}</p>}
      {isRough && <p className="warning-text">{t('upgrade.rough')}</p>}
      {isCut && <p className="warning-text">{t(isMore ? 'upgrade.cutMore' : 'upgrade.cut', { most })}</p>}
      {mixedArms > 0 && <p className="warning-text">{t('upgrade.mixed', { count: number(mixedArms) })}</p>}
      {rates.length > 0 && <table className="report-table report-table--wide">
        <caption>{t('upgrade.rates')}</caption>
        <thead><tr><th scope="col">{t('map.totalItem')}</th><th scope="col">{t('upgrade.before')}</th><th scope="col">{t('upgrade.after')}</th><th scope="col">{t('upgrade.change')}</th></tr></thead>
        <tbody>{rates.map(({ itemId, before: old, after: now }) => (
          <tr key={itemId}>
            <th scope="row"><span className="tooltip-value"><GameIcon graphics={graphics} id={itemId} size={18} />{item(itemId)}</span></th>
            <td>{amounts.rate(old)}</td><td>{amounts.rate(now)}</td><td>{change(old, now)}</td>
          </tr>
        ))}</tbody>
      </table>}
      <p className="small muted">{t(areFeedsRaised ? 'upgrade.noteFeeds' : 'upgrade.note')}</p>
    </section>
    {steps.length > 1 && productId !== undefined && <section className="report" aria-labelledby="upgrade-steps-heading">
      <h3 id="upgrade-steps-heading">{t('upgrade.steps')}</h3>
      <ol className="upgrade-steps">{steps.map(({ raises, ratePerSecond }, index) => (
        <li key={index}>
          <span>{raises.map(({ from, to, count }) => t('upgrade.step', { count: number(count), from: item(from), to: item(to) })).join(', ')}</span>
          <b>{amounts.rate(ratePerSecond)} {amounts.unit(productId)}</b>
        </li>
      ))}</ol>
    </section>}
    {parts.add.length > 0 && <section className="report" aria-labelledby="upgrade-parts-heading">
      <h3 id="upgrade-parts-heading">{t('upgrade.parts')}</h3>
      <div className="report-columns">{partList(t('upgrade.add'), parts.add)}{partList(t('upgrade.free'), parts.free)}</div>
      <dl className="stats"><div><dt>{t('upgrade.power')}</dt><dd>{t('metrics.megawatts', { value: `${extraPowerMW > 0 ? '+' : ''}${fixed(extraPowerMW, 2)}` })}</dd></div></dl>
    </section>}
    {groups.size > 0 && <section className="report" aria-labelledby="upgrade-refusals-heading">
      <h3 id="upgrade-refusals-heading">{t('upgrade.refusals')}</h3>
      <ul className="issues">{[...groups].map(([key, list]) => {
        const { reason, from, to } = list[0]!;
        return (
          <li key={key}>
            <b>{t('upgrade.step', { count: number(list.length), from: item(from), to: item(to) })}</b>
            <p>{t(`upgrade.refusal.${reason}`)}</p>
            <p className="upgrade-tiles">{list.slice(0, shownTiles).map(({ entityId, tx, ty, meets }) => (
              <button key={entityId} type="button" className="link-button" title={t('analysis.show')} onClick={() => onShow({ entityIds: [entityId] })}>
                {t('upgrade.tile', { x: number(tx), y: number(ty) })}{meets && ` ↔ ${t('upgrade.tile', { x: number(meets.tx), y: number(meets.ty) })}`}
              </button>
            ))}{list.length > shownTiles && <span className="muted">{t('upgrade.moreTiles', { count: number(list.length - shownTiles) })}</span>}</p>
          </li>
        );
      })}</ul>
      <p className="small muted">{t('upgrade.tilesNote')}{refusals.some(({ meets }) => meets) && ` ${t('upgrade.tilesMeet')}`}</p>
    </section>}
  </>;
}
