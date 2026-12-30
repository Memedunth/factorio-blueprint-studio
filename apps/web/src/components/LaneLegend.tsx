import { laneLoadBands } from '@fbs/renderer';
import { useI18n } from '../i18n/I18nProvider';

/** Overlay colour scale: the same limits the renderer draws. */
export function LaneLegend() {
  const { t } = useI18n();
  return (
    <ul className="legend lane-legend" aria-label={t('lanes.legend')}>
      {laneLoadBands.map(({ id, color }) => (
        <li key={id}>
          <span className="lane-swatch" aria-hidden="true" style={{ background: color }} />
          {t(`lanes.band.${id}`)}
        </li>
      ))}
    </ul>
  );
}
