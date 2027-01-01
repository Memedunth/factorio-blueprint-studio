import { useState } from 'react';
import type { FormEvent } from 'react';
import { Fold } from '../components/Fold';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { humanizeId } from '../i18n/translate';
import type { MapInfo } from './mapProtocol';
import { mapGames, mapPlanets, parseSeed } from './mapRoute';
import { nearestStep, sliderSteps } from './mapSettings';
import type { ControlField, MapControl, MapSettings } from './mapSettings';
import { useMapNames } from './useMapNames';

const presetKeys: Readonly<Record<string, MessageKey>> = {
  default: 'map.preset.default', 'rich-resources': 'map.preset.rich', marathon: 'map.preset.marathon', 'death-world': 'map.preset.death',
  'death-world-marathon': 'map.preset.deathMarathon', 'rail-world': 'map.preset.rail', 'ribbon-world': 'map.preset.ribbon', lakes: 'map.preset.lakes', island: 'map.preset.island'
};

function StepSelect({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  const { percent } = useI18n();
  return (
    <select aria-label={label} value={nearestStep(value)} onChange={(event) => onChange(Number(event.currentTarget.value))}>
      {sliderSteps.map((step) => <option key={step} value={step}>{percent(Math.round(step * 100) / 100)}</option>)}
    </select>
  );
}

function ControlRow({ control, settings, onChange }: { control: MapControl; settings: MapSettings; onChange: (settings: MapSettings) => void }) {
  const { t } = useI18n();
  const { controlName } = useMapNames();
  const { name, category, richness, preset } = control;
  const value = { ...preset, ...settings.controls[name] };
  // The game shows terrain as scale, that is, inverse frequency.
  const isScale = category === 'terrain';
  const set = (field: ControlField, next: number) => onChange({
    ...settings, controls: { ...settings.controls, [name]: { ...settings.controls[name], [field]: next } }
  });
  const label = controlName(name);
  return (
    <tr>
      <th scope="row">{label}</th>
      <td><StepSelect label={`${label}: ${t(isScale ? 'map.scale' : 'map.frequency')}`} value={isScale ? 1 / value.frequency : value.frequency}
        onChange={(next) => set('frequency', isScale ? 1 / next : next)} /></td>
      <td><StepSelect label={`${label}: ${t('map.size')}`} value={value.size || 1 / 6} onChange={(next) => set('size', next)} /></td>
      <td>{richness && <StepSelect label={`${label}: ${t('map.richness')}`} value={value.richness} onChange={(next) => set('richness', next)} />}</td>
    </tr>
  );
}

/** The map to show: seed, planet, generator version, preset and sliders. The map changes on the button, not with every digit. */
export function MapSettingsForm({ settings, info, onApply }: { settings: MapSettings; info: MapInfo | undefined; onApply: (settings: MapSettings) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(settings);
  const [seed, setSeed] = useState(String(settings.seed));
  const [shown, setShown] = useState(settings);
  // Not in an effect: one also runs after the first picture, and would take back what was typed before it.
  if (shown !== settings) {
    setShown(settings);
    setDraft(settings);
    setSeed(String(settings.seed));
  }
  const parsed = parseSeed(seed);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (parsed !== undefined) onApply({ ...draft, seed: parsed });
  };
  const presets = info?.presets.length ? info.presets : [draft.preset];
  return (
    <form onSubmit={submit}>
      <label className="field-row"><span>{t('map.seed')}</span>
        <input type="text" inputMode="numeric" autoComplete="off" value={seed} aria-invalid={parsed === undefined} onChange={(event) => setSeed(event.currentTarget.value)} />
      </label>
      {parsed === undefined ? <p className="small error-text" role="alert">{t('map.seedInvalid')}</p> : <p className="small muted">{t('map.seedHint')}</p>}
      <label className="field-row"><span>{t('map.planet')}</span>
        <select value={draft.planet} onChange={(event) => {
          const planet = mapPlanets.find((id) => id === event.currentTarget.value)!;
          setDraft({ ...draft, planet, controls: {} });
        }}>
          {mapPlanets.map((id) => <option key={id} value={id}>{t(`surface.${id}`)}</option>)}
        </select>
      </label>
      <label className="field-row"><span>{t('map.game')}</span>
        <select value={draft.game} onChange={(event) => setDraft({ ...draft, game: mapGames.find((id) => id === event.currentTarget.value)! })}>
          {mapGames.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <p className="small muted">{t(draft.planet === 'nauvis' ? 'map.gameHint' : 'map.planetHint')}</p>
      {draft.planet === 'nauvis' && <label className="field-row"><span>{t('map.preset')}</span>
        <select value={draft.preset} onChange={(event) => {
          const { startingArea: _, ...rest } = draft;
          setDraft({ ...rest, preset: event.currentTarget.value, controls: {} });
        }}>
          {presets.map((id) => <option key={id} value={id}>{presetKeys[id] ? t(presetKeys[id]!) : humanizeId(id)}</option>)}
        </select>
      </label>}
      {info && draft.planet === settings.planet && draft.preset === settings.preset && (
        <Fold className="map-controls" name={t('map.controls')}>
          <p className="small muted">{t('map.controlsHint')}</p>
          <table>
            <thead><tr><th />{(['map.frequencyOrScale', 'map.size', 'map.richness'] as const).map((key) => <th key={key} scope="col">{t(key)}</th>)}</tr></thead>
            <tbody>
              {info.controls.map((control) => <ControlRow key={control.name} control={control} settings={draft} onChange={setDraft} />)}
              <tr>
                <th scope="row">{t('map.startingArea')}</th>
                <td />
                <td><StepSelect label={t('map.startingArea')} value={draft.startingArea ?? info.startingArea} onChange={(startingArea) => setDraft({ ...draft, startingArea })} /></td>
                <td />
              </tr>
            </tbody>
          </table>
        </Fold>
      )}
      <button type="submit" className="secondary" disabled={parsed === undefined}>{t('map.show')}</button>
    </form>
  );
}
