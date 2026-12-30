import { useId } from 'react';
import { gameDataIds, surfaceIds } from '../catalog/gameDataId';
import type { GameDataId } from '../catalog/gameDataId';
import { useI18n } from '../i18n/I18nProvider';
import { surfaceName } from './SurfaceNotes';

export type GameDataLoad = { status: 'loading' } | { status: 'error'; message: string };

/**
 * Game data set (base game or Space Age) and, for Space Age, the factory surface. Both site modes; Space Age data is
 * loaded only after it is chosen. Without `onSurface` there is no surface (a kind that does not need one); `surfaces` are
 * the selectable surfaces, if not all.
 */
export function GameDataSwitch({ value, surfaceId, surfaces = surfaceIds, load, onChange, onSurface }: {
  value: GameDataId;
  surfaceId?: string;
  surfaces?: readonly string[];
  load?: GameDataLoad;
  onChange: (id: GameDataId) => void;
  onSurface?: (id: string) => void;
}) {
  const { t } = useI18n();
  const label = useId();
  return (
    <div className="game-data">
      <div className="field-row"><span id={label}>{t('game.label')}</span>
        <div className="mode-switch" role="radiogroup" aria-labelledby={label}>
          {gameDataIds.map((option) => (
            <label key={option}>
              <input type="radio" name="game-data" value={option} checked={option === value} onChange={() => onChange(option)} />
              {t(`game.${option}`)}
            </label>
          ))}
        </div>
      </div>
      {load?.status === 'loading' && <p className="muted" role="status">{t('game.loading')}</p>}
      {load?.status === 'error' && <p className="error-text" role="alert">{t('game.loadFailed', { message: load.message })}</p>}
      {value === 'space-age' && onSurface && (
        <label className="field-row"><span>{t('surface.label')}</span>
          <select value={surfaceId} onChange={(event) => onSurface(event.currentTarget.value)}>
            {surfaces.map((id) => <option value={id} key={id}>{surfaceName(t, id)}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}
