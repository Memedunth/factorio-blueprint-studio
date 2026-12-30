import { useMemo } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { formatMaterialList } from '../reports/billOfMaterials';
import { powerPlants } from '../reports/powerPlant';
import type { FuelNeed, PowerPlant } from '../reports/powerPlant';
import { rateText, round } from './reportFormat';
import { useClipboard } from './useClipboard';

interface PlantRow {
  name: string;
  value: string;
}

const titles: Readonly<Record<PowerPlant['kind'], MessageKey>> = {
  steam: 'plants.steam', nuclear: 'plants.nuclear', solar: 'plants.solar'
};
const notes: Readonly<Record<'steam' | 'nuclear', MessageKey>> = { steam: 'plants.steamNote', nuclear: 'plants.nuclearNote' };

/** How many energy sources cover the factory's peak consumption: steam, nuclear plant, solar. */
export function PowerPlantReport({ demandMW, fuelItemId }: { demandMW: number; fuelItemId?: string }) {
  const i18n = useI18n();
  const { catalog, isScienceItem } = useGameData();
  const { t, entity, item, number, fixed } = i18n;
  const { copy, copying, status } = useClipboard();
  const report = useMemo(() => powerPlants(demandMW, catalog, fuelItemId), [demandMW, catalog, fuelItemId]);
  const fuelText = (fuel: FuelNeed) => fuel.itemId && fuel.perSecond !== undefined
    ? t('plants.fuelItem', { item: item(fuel.itemId), rate: number(round(fuel.perSecond)), mw: fixed(fuel.energyMW, 2) })
    : t('plants.fuelEnergy', { mw: fixed(fuel.energyMW, 2) });
  const pollution = (plant: PowerPlant) => t('plants.pollutionValue', {
    value: number(round(Object.values(plant.pollution).reduce((sum, value) => sum + value, 0)))
  });

  const rowsOf = (plant: PowerPlant): PlantRow[] => {
    if (plant.kind === 'solar') {
      return [
        { name: entity(plant.panel.entityId), value: number(plant.panel.count) },
        ...(plant.accumulatorId ? [{ name: entity(plant.accumulatorId), value: t('plants.notCounted') }] : []),
        { name: t('plants.pollution'), value: pollution(plant) }
      ];
    }
    return [
      { name: entity(plant.generator.entityId), value: number(plant.generator.count) },
      { name: entity(plant.heater.entityId), value: number(plant.heater.count) },
      ...(plant.kind === 'nuclear' ? [{ name: entity(plant.reactor.entityId), value: t('plants.reactors', {
        count: number(plant.reactor.count), rows: plant.reactor.rows, columns: plant.reactor.columns, mw: number(round(plant.reactor.heatMW))
      }) }] : []),
      { name: t('plants.fuel'), value: fuelText(plant.fuel) },
      ...(plant.coldFluid ? [{ name: item(plant.coldFluid.fluidId), value: rateText(i18n, plant.coldFluid.fluidId, plant.coldFluid.perSecond, true, isScienceItem) }] : []),
      { name: t('plants.pollution'), value: pollution(plant) }
    ];
  };
  const plants = report.plants.map((plant) => ({ plant, title: t(titles[plant.kind]), rows: rowsOf(plant) }));
  const text = () => formatMaterialList([
    { title: t('plants.heading'), rows: [{ name: t('plants.demand'), value: t('metrics.megawatts', { value: fixed(report.demandMW, 2) }) }] },
    ...plants.map(({ title, rows }) => ({ title, rows }))
  ]);

  return (
    <section className="report" aria-labelledby="plants-heading">
      <header className="report-header">
        <h3 id="plants-heading">{t('plants.heading')}</h3>
        <button className="secondary" type="button" disabled={copying || !plants.length} onClick={() => void copy(text(), 'plants.copied')}>
          {t('plants.copy')}
        </button>
      </header>
      {status}
      <dl className="stats">
        <div><dt>{t('plants.demand')}</dt><dd>{t('metrics.megawatts', { value: fixed(report.demandMW, 2) })}</dd></div>
      </dl>
      {!plants.length && <p className="muted">{t('plants.none')}</p>}
      <div className="report-columns">
        {plants.map(({ plant, title, rows }) => (
          <table className="report-table" key={`${plant.kind}-${title}`}>
            <caption>{title}</caption>
            <thead><tr><th scope="col">{t('plants.part')}</th><th scope="col">{t('plants.amount')}</th></tr></thead>
            <tbody>
              {rows.map(({ name, value }) => <tr key={name}><th scope="row">{name}</th><td>{value}</td></tr>)}
            </tbody>
          </table>
        ))}
      </div>
      {plants.map(({ plant }) => plant.kind === 'solar'
        ? <p className="muted" key={plant.kind}>{t('plants.solarNote', {
          average: number(plant.averageKW), peak: number(plant.peakKW), share: number(plant.dayNightAverage)
        })}</p>
        : <p className="muted" key={plant.kind}>{t(notes[plant.kind])}</p>)}
    </section>
  );
}
