import type { SpatialBlueprintIR } from '@fbs/ir';
import { useState } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { useBlockName } from '../components/useBlockName';
import { mapSearch } from './mapRoute';
import { IndexedDbSiteStore } from './siteStore';
import type { PieceInput } from './siteStore';

const inputsOf = ({ ports }: SpatialBlueprintIR): PieceInput[] => (ports ?? []).filter(({ direction }) => direction === 'in')
  .map(({ tx, ty, resourceId, ratePerSecond }) => ({ x: tx, y: ty, itemId: resourceId, ratePerSecond }));

/** Button of the generator result: passes the blueprint to the "Map" page and opens it. */
export function PlaceOnMap({ text, pages }: { text: string; pages: readonly SpatialBlueprintIR[] }) {
  const { t, item } = useI18n();
  const blockName = useBlockName();
  const [failed, setFailed] = useState(false);
  if (typeof indexedDB === 'undefined') return null;
  const send = async () => {
    // Many workshops stand on a map: the name says what this one makes.
    const makes = [...new Set((pages[0]!.ports ?? []).filter(({ direction }) => direction === 'out').map(({ resourceId }) => resourceId))];
    const label = makes.length && makes.length <= 2 ? makes.map(item).join(', ') : blockName(pages[0]!.label);
    try {
      await new IndexedDbSiteStore().sendBlueprint({ label, text, inputs: pages.map(inputsOf) });
      window.location.href = `${window.location.pathname}${mapSearch(undefined, window.location.search)}${window.location.hash}`;
    } catch {
      setFailed(true);
    }
  };
  return (
    <>
      <button className="secondary" type="button" onClick={() => void send()}>{t('map.place')}</button>
      {failed && <p className="error-text" role="alert">{t('map.storageFailed')}</p>}
    </>
  );
}
