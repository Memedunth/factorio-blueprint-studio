import { useI18n } from '../i18n/I18nProvider';
import type { PowerReport as PowerReportData } from '../reports/power';
import { round } from './reportFormat';
import { useBlockName } from './useBlockName';

/**
 * Peak electricity consumption by block and in total, and fuel of solid-fuel machines. A spoilage step
 * has no machines: a dash in the machines column.
 */
export function PowerReport({ report, spoilageBlocks }: { report: PowerReportData; spoilageBlocks?: ReadonlySet<string> }) {
  const { t, item, number, fixed } = useI18n();
  const blockName = useBlockName();
  const mw = (value: number) => t('metrics.megawatts', { value: fixed(value, 2) });
  const anyFuel = report.blocks.some(({ fuelPerSecond }) => fuelPerSecond !== undefined);
  return (
    <section className="report" aria-labelledby="power-heading">
      <header className="report-header"><h3 id="power-heading">{t('power.heading')}</h3></header>
      <table className="report-table report-table--wide">
        <thead>
          <tr>
            <th scope="col">{t('power.block')}</th>
            <th scope="col">{t('power.machines')}</th>
            <th scope="col">{t('power.peak')}</th>
            {anyFuel && <th scope="col">{t('power.fuel')}</th>}
          </tr>
        </thead>
        <tbody>
          {report.blocks.map(({ blockId, label, machines, peakMW, fuelPerSecond, fuelItemId }) => (
            <tr key={blockId}>
              <th scope="row">{blockName(label, 'recipe')}</th>
              <td>{spoilageBlocks?.has(blockId) ? '—' : number(machines)}</td>
              <td>{mw(peakMW)}</td>
              {anyFuel && <td>{fuelPerSecond === undefined ? '—' : fuelItemId === undefined
                ? t('power.fuelRate', { rate: number(round(fuelPerSecond)) })
                : t('power.fuelItemRate', { rate: number(round(fuelPerSecond)), item: item(fuelItemId) })}</td>}
            </tr>
          ))}
          {report.logisticsMW > 0.005 && (
            <tr><th scope="row">{t('power.logistics')}</th><td /><td>{mw(report.logisticsMW)}</td>{anyFuel && <td />}</tr>
          )}
        </tbody>
        <tfoot>
          <tr><th scope="row">{t('power.total')}</th><td /><td>{mw(report.totalMW)}</td>{anyFuel && <td />}</tr>
        </tfoot>
      </table>
      {report.fuels.length > 0 && (
        <dl className="stats">
          <div>
            <dt>{t('power.fuelTotal')}</dt>
            {report.fuels.map((fuel) => (
              <dd key={fuel.itemId}>{t('power.fuelValue', {
                item: item(fuel.itemId), rate: number(round(fuel.perSecond)), mw: fixed(fuel.heatMW, 2)
              })}</dd>
            ))}
          </div>
        </dl>
      )}
      <p className="muted">{t('power.note')}</p>
    </section>
  );
}
