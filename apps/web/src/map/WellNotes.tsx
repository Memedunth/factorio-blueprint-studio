import type { DatasetCatalog } from '@fbs/data';
import type { SkipReason } from '@fbs/engine';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { useAmounts } from './BaseSummary';
import type { PieceWells, SavedPiece } from './siteStore';

const reasonKeys: Readonly<Record<SkipReason, MessageKey>> = {
  blocked: 'map.wellBlocked', overlap: 'map.wellOverlap', unreachable: 'map.wellUnreachable', unpowered: 'map.wellUnpowered'
};

/** Whether the pumpjacks of the block still stand on their wells. */
export const isHome = ({ x, y, turns }: Pick<SavedPiece, 'x' | 'y' | 'turns'>, { home }: PieceWells) => !turns && x === home.x && y === home.y;

/** A block on the wells of the map: what it gives, which wells it leaves out and why, and how exact their places are. */
export function WellNotes({ piece, wells, catalog, onReturn }: {
  piece: SavedPiece;
  wells: PieceWells;
  catalog: DatasetCatalog;
  onReturn: () => void;
}) {
  const { t, number } = useI18n();
  const amounts = useAmounts(catalog);
  const { resourceId, used, ratePerSecond, left } = wells;
  const itemId = catalog.getResource(resourceId)?.results[0]?.itemId;
  return <>
    <p className="small">{t('map.wellsUsed', { used: number(used), total: number(used + left.length) })}
      {itemId && <> {t('map.wellsGive', { amount: amounts.text({ itemId, ratePerSecond }) })}</>}</p>
    {left.length > 0 && <>
      <p className="small warning-text">{t('map.wellsLeft')}</p>
      <ul className="issues small">{left.map(({ x, y, percent, reason }) => (
        <li key={`${x}:${y}`}>{x}, {y}{percent !== undefined && ` (${number(Math.round(percent))} %)`}: {t(reasonKeys[reason])}</li>
      ))}</ul>
    </>}
    {isHome(piece, wells) ? <p className="small muted">{t('map.wellsNote')}</p> : <>
      <p className="small error-text">{t('map.wellsMoved')}</p>
      <div className="map-actions"><button type="button" className="secondary" onClick={onReturn}>{t('map.wellsReturn')}</button></div>
    </>}
  </>;
}
