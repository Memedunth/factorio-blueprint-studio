import type { SpatialBlueprintIR } from '@fbs/ir';
import { useEffect, useMemo, useState } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { defaultSurfaceId } from '../catalog/gameDataId';
import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';
import { buildCost, countBuildings, formatMaterialList, isPlatform } from '../reports/billOfMaterials';
import type { BuildCost, CountedItem, MaterialAmount } from '../reports/billOfMaterials';
import { materialsCsv } from '../reports/materialsCsv';
import { downloadFile, fileNamePart } from './downloadFile';
import { GameIcon } from './GameIcon';
import { round } from './reportFormat';
import { useClipboard } from './useClipboard';

type Scope = 'active' | 'factory';
type CostState = { items: readonly CountedItem[]; value?: BuildCost; error?: string };

function ItemTable({ caption, rows }: { caption: string; rows: ReadonlyArray<{ itemId: string; value: string }> }) {
  const { t, item } = useI18n();
  const { graphics } = useGameAssets();
  if (!rows.length) return null;
  return (
    <table className="report-table">
      <caption>{caption}</caption>
      <thead><tr><th scope="col">{t('materials.item')}</th><th scope="col">{t('materials.amount')}</th></tr></thead>
      <tbody>
        {rows.map(({ itemId, value }) => (
          <tr key={itemId}>
            <th scope="row">
              <span className="tooltip-value">
                <GameIcon graphics={graphics} rect={graphics?.manifest.icons[itemId] ?? graphics?.manifest.entities[itemId]?.icon} size={18} />
                {item(itemId)}
              </span>
            </th>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Buildings and modules of the active blueprint or the whole factory, and the raw materials to build them. */
export function MaterialsReport({ layouts, active, singleDrawing }: {
  layouts: readonly SpatialBlueprintIR[];
  active?: SpatialBlueprintIR;
  singleDrawing: boolean;
}) {
  const { t, item, number } = useI18n();
  const { catalog } = useGameData();
  const { copy, copying, status } = useClipboard();
  const [scope, setScope] = useState<Scope>('factory');
  const scoped = useMemo(() => !singleDrawing && active && scope === 'active' ? [active] : layouts,
    [layouts, active, scope, singleDrawing]);
  const list = useMemo(() => countBuildings(scoped, catalog), [scoped, catalog]);
  const items = useMemo(() => [...list.buildings, ...list.modules], [list]);
  // The rail field is also built from Nauvis resources, even when the bridges take Space Age data.
  const surfaceId = isPlatform(scoped) || scoped.some(({ rails }) => rails?.length) ? defaultSurfaceId : undefined;
  const [cost, setCost] = useState<CostState>();

  useEffect(() => {
    let live = true;
    buildCost(items, catalog, surfaceId).then(
      (value) => live && setCost({ items, value }),
      (error: unknown) => live && setCost({ items, error: error instanceof Error ? error.message : String(error) })
    );
    return () => {
      live = false;
    };
  }, [items, catalog, surfaceId]);

  const current = cost?.items === items ? cost : undefined;
  const counted = (rows: readonly CountedItem[]) => rows.map(({ itemId, count }) => ({ itemId, value: number(count) }));
  const amounts = (rows: readonly MaterialAmount[]) => rows.map(({ itemId, amount, isFluid }) => ({
    itemId, value: isFluid ? t('materials.fluidAmount', { value: number(round(amount)) }) : number(round(amount))
  }));
  const sections = [
    { title: t('materials.buildings'), rows: counted(list.buildings) },
    { title: t('materials.modules'), rows: counted(list.modules) },
    { title: t('materials.raw'), rows: amounts(current?.value?.raw ?? []) },
    { title: t('materials.intermediates'), rows: amounts(current?.value?.intermediates ?? []) },
    { title: t('materials.unresolved'), rows: counted(current?.value?.unresolved ?? []) },
    { title: t('materials.unplaceable'), rows: counted(list.unplaceable) }
  ];
  const text = () => formatMaterialList(sections.map(({ title, rows }) => ({
    title, rows: rows.map(({ itemId, value }) => ({ name: item(itemId), value }))
  })));

  function downloadCsv() {
    if (!current?.value) return;
    const csv = materialsCsv(list, current.value, item);
    downloadFile(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `factorio-materials-${scoped.length === 1 ? fileNamePart(scoped[0]!.id) : 'factory'}.csv`);
  }

  return (
    <section className="report" aria-labelledby="materials-heading">
      <header className="report-header">
        <h3 id="materials-heading">{t('materials.heading')}</h3>
        {!singleDrawing && layouts.length > 1 && (
          <label className="report-scope">
            {t('materials.scope')}
            <select value={scope} onChange={(event) => setScope(event.target.value as Scope)}>
              <option value="factory">{t('materials.scopeFactory')}</option>
              <option value="active">{t('materials.scopeActive')}</option>
            </select>
          </label>
        )}
        <button className="secondary" type="button" disabled={copying || !current?.value} onClick={() => void copy(text(), 'materials.copied')}>
          {t('materials.copy')}
        </button>
        <button className="secondary" type="button" disabled={!current?.value} onClick={downloadCsv}>{t('materials.csv')}</button>
      </header>
      {status}
      <div className="report-columns">
        {sections.slice(0, 2).map(({ title, rows }) => <ItemTable key={title} caption={title} rows={rows} />)}
        {!current && <p className="muted" role="status">{t('materials.computing')}</p>}
        {current?.error && <p className="error-text" role="alert">{t('materials.failed', { message: current.error })}</p>}
        {sections.slice(2).map(({ title, rows }) => <ItemTable key={title} caption={title} rows={rows} />)}
      </div>
      {current?.value && <p className="muted">{t('materials.costNote')}</p>}
    </section>
  );
}
