import type { DatasetCatalog } from '@fbs/data';
import type { SkipReason } from '@fbs/engine';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { useAmounts } from './BaseSummary';
import { isSameLand } from './mapSettings';
import type { MapSettings } from './mapSettings';
import type { MapInfo } from './mapProtocol';
import type { PieceOre, PieceWells, SavedPiece } from './siteStore';
import { useMapNames } from './useMapNames';

const reasonKeys: Readonly<Record<SkipReason, MessageKey>> = {
  blocked: 'map.wellBlocked', overlap: 'map.wellOverlap', unreachable: 'map.wellUnreachable', unpowered: 'map.wellUnpowered'
};

/** Where the drills of a block stand on their deposit; a block of anything else has no such place. */
export function homeOf({ wells, ore }: Pick<SavedPiece, 'wells' | 'ore'>): PieceOre['home'] | undefined {
  return wells ? { ...wells.home, turns: 0 } : ore?.home;
}

export function isHome(piece: Pick<SavedPiece, 'x' | 'y' | 'turns' | 'wells' | 'ore'>): boolean {
  const home = homeOf(piece);
  return home !== undefined && piece.turns === home.turns && piece.x === home.x && piece.y === home.y;
}

/** A block on a deposit of the map: what it gives, what it leaves out and why, and how exact the deposit is. */
export function FieldNotes({ piece, settings, info, catalog, onReturn }: {
  piece: SavedPiece;
  settings: MapSettings;
  info: MapInfo | undefined;
  catalog: DatasetCatalog;
  onReturn: () => void;
}) {
  const { t } = useI18n();
  const { wells, ore } = piece;
  const built = wells ?? ore;
  if (!built) return null;
  return <>
    {wells && <WellFacts wells={wells} catalog={catalog} />}
    {ore && <OreFacts ore={ore} catalog={catalog} />}
    {info && !isSameLand(built.settings, settings, info) ? <p className="small error-text">{t('map.fieldOutdated')}</p>
      : isHome(piece) ? <p className="small muted">{t(wells ? 'map.wellsNote' : 'map.oreNote')}</p> : <>
      <p className="small error-text">{t(wells ? 'map.wellsMoved' : 'map.oreMoved')}</p>
      <div className="map-actions"><button type="button" className="secondary" onClick={onReturn}>{t(wells ? 'map.wellsReturn' : 'map.oreReturn')}</button></div>
    </>}
  </>;
}

function WellFacts({ wells: { resourceId, used, ratePerSecond, left }, catalog }: { wells: PieceWells; catalog: DatasetCatalog }) {
  const { t, number } = useI18n();
  const amounts = useAmounts(catalog);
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
  </>;
}

function OreFacts({ ore, catalog }: { ore: PieceOre; catalog: DatasetCatalog }) {
  const { t, number } = useI18n();
  const { compact } = useMapNames();
  const amounts = useAmounts(catalog);
  const { resourceId, used, belts, ratePerSecond, amount, patchAmount, lifetimeSeconds, skipped, isBeltLimited } = ore;
  const itemId = catalog.getResource(resourceId)!.results[0]!.itemId;
  return <>
    <p className="small">{t('map.oreUsed', { drills: number(used), belts: number(belts), amount: amounts.text({ itemId, ratePerSecond }) })}</p>
    <p className="small">{t('map.oreLasts', { amount: compact(amount), total: compact(patchAmount), hours: compact(lifetimeSeconds / 3600) })}</p>
    {isBeltLimited && <p className="small warning-text">{t('map.oreFull')}</p>}
    {skipped.mixed + skipped.blocked > 0 && <ul className="issues small">
      {skipped.mixed > 0 && <li>{t('map.oreMixed', { count: number(skipped.mixed) })}</li>}
      {skipped.blocked > 0 && <li>{t('map.oreBlocked', { count: number(skipped.blocked) })}</li>}
    </ul>}
  </>;
}
