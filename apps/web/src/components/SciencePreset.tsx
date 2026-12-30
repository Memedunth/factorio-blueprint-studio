import { useState } from 'react';
import { useGameDataContext } from '../catalog/GameDataContext';
import { useGameAssets } from '../graphics/GameAssets';
import { sciencePresetData, scienceRows } from '../form/factoryForm';
import type { TargetRow } from '../form/factoryForm';
import { useI18n } from '../i18n/I18nProvider';
import { GameIcon } from './GameIcon';

/**
 * Quick filling of targets with science: SPM, packs, labs, rocket silo or rocket components. Packs come from the form's
 * data set (in Space Age, all packs of its technologies); under a Space Age surface those it does not produce are marked,
 * as in the item picker, and are not selected at first: no surface makes all of them, so the full set would always be an error.
 * The component is remounted with the data set (`key`); a new surface changes only the pack selection, while the rate,
 * labs and rocket stay as typed.
 */
export function SciencePreset({ onApply }: { onApply: (rows: TargetRow[]) => void }) {
  const { t, item } = useI18n();
  const { graphics } = useGameAssets();
  const { game, producible, surfaceId } = useGameDataContext();
  const data = sciencePresetData(game);
  const [spm, setSpm] = useState('60');
  const surfacePacks = () => new Set<string>(data.packs.filter((id) => !producible || producible.has(id)));
  const [packs, setPacks] = useState(surfacePacks);
  const [packsSurface, setPacksSurface] = useState(surfaceId);
  if (packsSurface !== surfaceId) {
    setPacksSurface(surfaceId);
    setPacks(surfacePacks());
  }
  const [labs, setLabs] = useState(false);
  const [silo, setSilo] = useState(false);
  const [rocket, setRocket] = useState(false);
  const researchReady = data.researchPacks.length > 0 && data.researchPacks.every((id) => packs.has(id));
  const rate = Number(spm);
  const valid = Number.isFinite(rate) && rate > 0 && packs.size > 0;

  function togglePack(itemId: string, checked: boolean) {
    setPacks((previous) => {
      const next = new Set(previous);
      if (checked) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }

  return (
    <details className="science-preset">
      <summary className="link-button">{t('science.summary')}</summary>
      <div className="fold-body">
        <label className="field-row number"><span>{t('science.rate')}</span>
          <input type="number" min="0" step="any" value={spm} onChange={(event) => setSpm(event.currentTarget.value)} />
        </label>
        <fieldset className="science-options">
          <legend>{t('science.packs')}</legend>
          {data.packs.map((id) => (
            <label className="check-option" key={id}>
              <input type="checkbox" checked={packs.has(id)} onChange={(event) => togglePack(id, event.currentTarget.checked)} />
              <span className="icon-label"><GameIcon graphics={graphics} id={id} size={22} />{item(id)}</span>
              {producible && !producible.has(id) && <small className="off-surface">{t('picker.offSurface')}</small>}
            </label>
          ))}
          {!packs.size && <p role="status">{t('science.noPacks')}</p>}
        </fieldset>
        <label className="check-option">
          <input type="checkbox" checked={labs && researchReady} disabled={!researchReady}
            onChange={(event) => setLabs(event.currentTarget.checked)} aria-describedby="labs-rate" />
          <span>{t('science.labs')}</span>
          <small id="labs-rate">{t(game.id === 'space-age' ? 'science.labsHintSpaceAge' : 'science.labsHint')}</small>
        </label>
        <label className="check-option">
          <input type="checkbox" checked={silo} onChange={(event) => setSilo(event.currentTarget.checked)} aria-describedby="silo-rate" />
          <span>{t('science.silo')}</span>
          <small id="silo-rate">{t('science.siloHint')}</small>
        </label>
        <label className="check-option">
          <input type="checkbox" checked={rocket && !silo} disabled={silo}
            onChange={(event) => setRocket(event.currentTarget.checked)} aria-describedby="rocket-rate" />
          <span>{t('science.rocket')}</span>
          <small id="rocket-rate">{t('science.rocketHint')}</small>
        </label>
        <button type="button" className="secondary" disabled={!valid}
          onClick={() => onApply(scienceRows({ spm: rate, packs, labs: labs && researchReady, silo, rocket }, game))}>{t('science.apply')}</button>
      </div>
    </details>
  );
}
