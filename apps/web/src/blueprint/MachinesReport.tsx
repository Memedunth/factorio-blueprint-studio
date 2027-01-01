import type { BaseAmount, BlueprintAnalysis, MachineGroup } from '@fbs/engine';
import { GameIcon } from '../components/GameIcon';
import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';
import { machineKeys } from '../map/BaseSummary';
import type { useAmounts } from '../map/BaseSummary';

type Amounts = ReturnType<typeof useAmounts>;
/** The worst first: what stands still, then what lacks something. */
const order: ReadonlyArray<keyof MachineGroup['states']> = ['no-recipe', 'unknown-recipe', 'nothing-arrives', 'short', 'unknown-ground', 'waits', 'works'];

/** States that are worth a yellow frame: the machine could work, and something is missing for it. */
export const lacking: ReadonlySet<keyof MachineGroup['states']> = new Set(['no-recipe', 'unknown-recipe', 'nothing-arrives', 'short']);

/** Machines by recipe with their load and the reason for it, and everything the blueprint makes and uses. */
export function MachinesReport({ analysis: { machines, reading }, amounts, onShow }: {
  analysis: BlueprintAnalysis;
  amounts: Amounts;
  onShow: (entityIds: readonly number[]) => void;
}) {
  const { t, item, recipe, number, percent } = useI18n();
  const { graphics } = useGameAssets();
  const totals = reading.totals.filter(({ made, used }) => made > 0 || used > 0);
  const list = (rows: readonly BaseAmount[]) => rows.map((row) => <span key={row.itemId}>{amounts.text(row)}</span>);
  const balance = (value: number) => {
    const size = amounts.rate(Math.abs(value));
    return size === amounts.rate(0) ? size : `${value > 0 ? '+' : '−'}${size}`;
  };
  const nameOf = ({ recipeId, gives }: MachineGroup) => recipeId ? recipe(recipeId) : gives.map(({ itemId }) => item(itemId)).join(' + ') || '—';
  if (!machines.length) return <p className="muted">{t('analysis.noMachines')}</p>;
  return <>
    <section className="report" aria-labelledby="machines-heading">
      <header className="report-header"><h3 id="machines-heading">{t('analysis.machines')}</h3></header>
      <div className="analysis-table">
        <table className="report-table">
          <thead><tr>
            <th scope="col">{t('analysis.makes')}</th><th scope="col">{t('analysis.machine')}</th><th scope="col">{t('analysis.load')}</th>
            <th scope="col">{t('analysis.rate')}</th><th scope="col">{t('analysis.state')}</th>
          </tr></thead>
          <tbody>{machines.map((group) => {
            const { prototypeId, recipeId, entityIds, work, states, gives, lacks } = group;
            const icon = gives[0]?.itemId ?? recipeId;
            return (
              <tr key={`${prototypeId}|${recipeId}|${entityIds[0]}`}>
                <th scope="row">
                  <button type="button" className="issue-link" title={t('analysis.show')} onClick={() => onShow(entityIds)}>
                    <span className="tooltip-value">{icon && <GameIcon graphics={graphics} id={icon} size={20} />}{nameOf(group)}</span>
                  </button>
                </th>
                <td>{number(entityIds.length)} × {item(prototypeId)}</td>
                <td className="analysis-load"><span>{percent(Math.round(work * 100) / 100)}</span><progress value={work} max={1} aria-hidden="true" /></td>
                <td>{gives.length === 1 ? `${amounts.rate(gives[0]!.ratePerSecond)} ${amounts.unit(gives[0]!.itemId)}` : list(gives)}</td>
                <td>
                  {order.filter((state) => states[state]).map((state) => (
                    <span key={state} className={lacking.has(state) ? 'warning-text' : undefined}>{number(states[state]!)} — {t(machineKeys[state])}</span>
                  ))}
                  {lacks.length > 0 && <span className="muted">{t('analysis.lacks', { items: lacks.slice(0, 4).map(amounts.text).join(', ') })}</span>}
                </td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      <p className="small muted">{t('analysis.statesNote')}</p>
    </section>
    {totals.length > 0 && <section className="report" aria-labelledby="totals-heading">
      <header className="report-header"><h3 id="totals-heading">{t('analysis.totals')}</h3></header>
      <table className="report-table analysis-totals">
        <thead><tr><th scope="col">{t('map.totalItem')}</th><th scope="col">{t('map.totalMade')}</th><th scope="col">{t('map.totalUsed')}</th><th scope="col">{t('analysis.balance')}</th></tr></thead>
        <tbody>{totals.map(({ itemId, made, used }) => (
          <tr key={itemId}>
            <th scope="row"><span className="tooltip-value"><GameIcon graphics={graphics} id={itemId} size={18} />{item(itemId)}</span></th>
            <td>{amounts.rate(made)}</td><td>{amounts.rate(used)}</td><td>{balance(made - used)}</td>
          </tr>
        ))}</tbody>
      </table>
    </section>}
  </>;
}
