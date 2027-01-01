import type { SpatialBlueprintIR } from '@fbs/ir';
import { useState } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { useBlockName } from '../components/useBlockName';
import { mapHref } from './mapRoute';
import { IndexedDbSiteStore } from './siteStore';
import type { PieceInput } from './siteStore';

const inputsOf = ({ ports }: SpatialBlueprintIR): PieceInput[] => (ports ?? []).filter(({ direction }) => direction === 'in')
  .map(({ tx, ty, resourceId, ratePerSecond }) => ({ x: tx, y: ty, itemId: resourceId, ratePerSecond }));

/** Button of a result: passes the blueprint to the "Map" page and opens it. */
export function PlaceOnMap({ text, pages, name }: {
  text: string | (() => string);
  pages: readonly SpatialBlueprintIR[];
  /** What to call it on the map when its outputs do not say: it has none, or too many. */
  name?: string | undefined;
}) {
  const { t, item } = useI18n();
  const blockName = useBlockName();
  const [failed, setFailed] = useState(false);
  if (typeof indexedDB === 'undefined') return null;
  const send = async () => {
    // Many workshops stand on a map: the name says what this one makes.
    const makes = [...new Set(pages[0]!.outputs.map(({ itemId }) => itemId))];
    const label = makes.length && makes.length <= 2 ? makes.map(item).join(', ') : name ?? blockName(pages[0]!.label);
    try {
      await new IndexedDbSiteStore().sendBlueprint({ label, text: typeof text === 'string' ? text : text(), inputs: pages.map(inputsOf) });
      window.location.href = mapHref(window.location);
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
