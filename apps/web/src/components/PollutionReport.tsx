import type { FactoryGraphView } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { useMemo, useState } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { humanizeId } from '../i18n/translate';
import { formatMaterialList } from '../reports/billOfMaterials';
import { distinctEntities } from '../reports/drawingMetrics';
import { pollutionReport } from '../reports/pollution';
import { useBlockName } from './useBlockName';
import type { Emissions } from '../reports/pollution';
import { round } from './reportFormat';
import { useClipboard } from './useClipboard';

type Scope = 'active' | 'factory';

/** Solid-fuel machines with emissions: they lack the fuel emissions multiplier. */
function hasBurnerEmitters(layouts: readonly SpatialBlueprintIR[], catalog: Pick<IGameDataCatalog, 'getEntity'>): boolean {
  return [...distinctEntities(layouts).keys()].some((entities) => entities.some(({ prototypeId }) => {
    const prototype = catalog.getEntity(prototypeId);
    return prototype.energySourceType === 'burner' && !!prototype.emissionsPerMinute;
  }));
}

/** Emissions per minute by block and in total, for the active blueprint or the whole factory. */
export function PollutionReport({ factory, layouts, active, singleDrawing }: {
  factory?: FactoryGraphView;
  layouts: readonly SpatialBlueprintIR[];
  active?: SpatialBlueprintIR;
  singleDrawing: boolean;
}) {
  const { t, number } = useI18n();
  const { catalog } = useGameData();
  const blockName = useBlockName();
  const { copy, copying, status } = useClipboard();
  const [scope, setScope] = useState<Scope>('factory');
  const scoped = useMemo(() => !singleDrawing && active && scope === 'active' ? [active] : layouts,
    [layouts, active, scope, singleDrawing]);
  const report = useMemo(() => pollutionReport(factory, scoped, catalog), [factory, scoped, catalog]);
  const burner = useMemo(() => hasBurnerEmitters(scoped, catalog), [scoped, catalog]);
  const pollutantName = (id: string) => id === 'pollution' ? t('pollutant.pollution') : humanizeId(id);
  const value = (emissions: Emissions, pollutant: string) => number(round(emissions[pollutant] ?? 0));
  const label = (blockLabel: string) => blockName(blockLabel, 'recipe');
  const anyConnections = report.pollutants.some((pollutant) => (report.connections[pollutant] ?? 0) > 0.0005);
  const rows = [
    ...report.blocks.map(({ label: blockLabel, perMinute }) => ({ name: label(blockLabel), perMinute })),
    ...(anyConnections ? [{ name: t('pollution.connections'), perMinute: report.connections }] : []),
    { name: t('pollution.total'), perMinute: report.total }
  ];
  const text = () => formatMaterialList(report.pollutants.map((pollutant) => ({
    title: t('pollution.perMinute', { name: pollutantName(pollutant) }),
    rows: rows.map(({ name, perMinute }) => ({ name, value: value(perMinute, pollutant) }))
  })));

  return (
    <section className="report" aria-labelledby="pollution-heading">
      <header className="report-header">
        <h3 id="pollution-heading">{t('pollution.heading')}</h3>
        {!singleDrawing && layouts.length > 1 && (
          <label className="report-scope">
            {t('materials.scope')}
            <select value={scope} onChange={(event) => setScope(event.target.value as Scope)}>
              <option value="factory">{t('materials.scopeFactory')}</option>
              <option value="active">{t('materials.scopeActive')}</option>
            </select>
          </label>
        )}
        <button className="secondary" type="button" disabled={copying || !report.pollutants.length}
          onClick={() => void copy(text(), 'pollution.copied')}>
          {t('pollution.copy')}
        </button>
      </header>
      {status}
      {report.pollutants.length ? (
        <table className="report-table report-table--wide" aria-labelledby="pollution-heading">
          <thead>
            <tr>
              <th scope="col">{t('pollution.block')}</th>
              {report.pollutants.map((pollutant) => (
                <th scope="col" key={pollutant}>{t('pollution.perMinute', { name: pollutantName(pollutant) })}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, -1).map(({ name, perMinute }, index) => (
              <tr key={`${index}-${name}`}>
                <th scope="row">{name}</th>
                {report.pollutants.map((pollutant) => <td key={pollutant}>{value(perMinute, pollutant)}</td>)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">{t('pollution.total')}</th>
              {report.pollutants.map((pollutant) => <td key={pollutant}>{value(report.total, pollutant)}</td>)}
            </tr>
          </tfoot>
        </table>
      ) : <p className="muted">{t('pollution.none')}</p>}
      <p className="muted">{t('pollution.note')}</p>
      {report.modulePollution && <p className="muted">{t('pollution.modulesNote')}</p>}
      {burner && <p className="muted">{t('pollution.fuelNote')}</p>}
    </section>
  );
}
