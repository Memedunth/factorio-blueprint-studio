import type { SpatialBlueprintIR } from '@fbs/ir';
import { useMemo } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { formatMaterialList } from '../reports/billOfMaterials';
import { researchReport } from '../reports/research';
import type { PackAmount, TriggeredTechnology } from '../reports/research';
import { round } from './reportFormat';
import { useClipboard } from './useClipboard';

/** Technologies for the recipes and buildings of the whole factory with prerequisites, and the total science packs. */
export function ResearchReport({ layouts, sciencePacks }: { layouts: readonly SpatialBlueprintIR[]; sciencePacks?: readonly string[] }) {
  const { t, item, recipe, technology, number, fixed } = useI18n();
  const { catalog } = useGameData();
  const { copy, copying, status } = useClipboard();
  const report = useMemo(() => researchReport(layouts, catalog, sciencePacks), [layouts, catalog, sciencePacks]);
  const packsText = (packs: readonly PackAmount[]) => packs.map(({ itemId, amount }) => `${item(itemId)} × ${number(amount)}`).join(', ');
  const condition = ({ trigger }: TriggeredTechnology) => {
    const items = (trigger.ids ?? []).map(item).join(', ');
    switch (trigger.type) {
      case 'craft-item': return t('research.triggerCraft', { count: number(trigger.count ?? 1), items });
      case 'mine-entity': return t('research.triggerMine', { items });
      case 'send-item-to-orbit': return t('research.triggerOrbit', { items });
      default: return t('research.triggerOther', { type: trigger.type, items });
    }
  };
  const unlocksText = (unlocks: readonly string[]) => unlocks.length ? unlocks.map(recipe).join(', ') : t('research.prerequisite');
  const hours = t('research.hours', { value: fixed(report.labSeconds / 3600, 1) });
  const text = () => formatMaterialList([
    { title: t('research.totalPacks'), rows: [
      ...report.packs.map(({ itemId, amount }) => ({ name: item(itemId), value: number(amount) })),
      { name: t('research.labTime'), value: hours }
    ] },
    { title: t('research.heading'), rows: report.technologies.map(({ id, packs, countFormula }) => ({
      name: technology(id), value: packs ? packsText(packs) : t('research.leveled', { formula: countFormula ?? '' })
    })) },
    { title: t('research.triggered'), rows: report.triggered.map((entry) => ({ name: technology(entry.id), value: condition(entry) })) }
  ]);
  const empty = !report.technologies.length && !report.triggered.length;

  return (
    <section className="report" aria-labelledby="research-heading">
      <header className="report-header">
        <h3 id="research-heading">{t('research.heading')}</h3>
        <button className="secondary" type="button" disabled={copying || empty} onClick={() => void copy(text(), 'research.copied')}>
          {t('research.copy')}
        </button>
      </header>
      {status}
      {empty && <p className="muted">{t(report.missingOnly ? 'research.allDone' : 'research.none')}</p>}
      {report.missingOnly && !empty && <p className="muted">{t('research.missingOnly')}</p>}
      {report.packs.length > 0 && (
        <dl className="stats" aria-label={t('research.totalPacks')}>
          {report.packs.map(({ itemId, amount }) => (
            <div key={itemId}><dt>{item(itemId)}</dt><dd>{number(round(amount))}</dd></div>
          ))}
          <div><dt>{t('research.labTime')}</dt><dd>{hours}</dd></div>
        </dl>
      )}
      {report.technologies.length > 0 && (
        <table className="report-table report-table--wide" aria-labelledby="research-heading">
          <thead>
            <tr>
              <th scope="col">{t('research.technology')}</th>
              <th scope="col">{t('research.unlocks')}</th>
              <th scope="col">{t('research.packs')}</th>
            </tr>
          </thead>
          <tbody>
            {report.technologies.map(({ id, unlocks, packs, countFormula }) => (
              <tr key={id}>
                <th scope="row">{technology(id)}</th>
                <td>{unlocksText(unlocks)}</td>
                <td>{packs ? packsText(packs) : t('research.leveled', { formula: countFormula ?? '' })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {report.triggered.length > 0 && (
        <table className="report-table report-table--wide">
          <caption>{t('research.triggered')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('research.technology')}</th>
              <th scope="col">{t('research.unlocks')}</th>
              <th scope="col">{t('research.condition')}</th>
            </tr>
          </thead>
          <tbody>
            {report.triggered.map((entry) => (
              <tr key={entry.id}>
                <th scope="row">{technology(entry.id)}</th>
                <td>{unlocksText(entry.unlocks)}</td>
                <td>{condition(entry)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {report.unknown.length > 0 && <p className="muted">{t('research.unknown', { recipes: report.unknown.map(recipe).join(', ') })}</p>}
      <p className="muted">{t('research.note')}</p>
    </section>
  );
}
