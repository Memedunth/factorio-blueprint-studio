import { shipLimits } from '@fbs/engine';
import { useMemo, useState } from 'react';
import type { MessageKey } from '../../i18n/messages';
import { useI18n } from '../../i18n/I18nProvider';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { KindMoreSettings, NumberField } from '../fields';
import { useKindGameData } from '../useKindGameData';
import { useKindText } from '../useKindText';
import { kindMessages } from '../../i18n/locale';
import {
  cargoBayLimits, changeRequest, defaultTurnBackKm, hasMaximum, heavyShipsReady, isProposed, minPlanets, planetsOf, promethiumRoute, shipArea, shipSpeeds,
  shortestRoute, speedPresets, speedRange, thrusterQualities
} from './request';
import type { ShipKindRequest, ShipProposal, ShipSpeed } from './request';
import english from '../../i18n/locales/en/ship';

const messages = kindMessages('ship', english);
const speeds = Object.keys(shipSpeeds) as ShipSpeed[];

/**
 * Visible: planets or the promethium flight, cargo bays, ready speed or "Maximum" and research levels on which the turret
 * count depends. "More settings": thruster quality, long explanations, in advanced mode also an arbitrary speed as a number.
 * Only `heavy` shows Aquilo and promethium.
 */
function ShipForm({ value, onChange, advanced, heavy }: KindFormProps<ShipKindRequest> & { heavy: boolean }) {
  const { t, number } = useI18n();
  const kt = useKindText(messages);
  const { game } = useKindGameData('space-age');
  const route = useMemo(() => {
    const space = game?.catalog.getSpace?.();
    return space && shortestRoute(value.planets, space);
  }, [game, value.planets]);
  const area = shipArea(value);
  const [proposal, setProposal] = useState<ShipProposal>();
  // Another route or research may have other limits: old values are brought to them at once.
  const set = (patch: Partial<ShipKindRequest>) => {
    const { request, proposal: next } = changeRequest(value, patch, proposal);
    setProposal(next);
    onChange(request);
  };
  const invalid = kt('form.invalid');
  const planet = (id: string) => t(`surface.${id}` as MessageKey);
  const planets = planetsOf(heavy);
  const presets = speedPresets(value);
  const fixed = typeof value.speedKmPerSec === 'number' ? value.speedKmPerSec : undefined;
  const preset = fixed === undefined || speeds.some((speed) => presets[speed] === fixed);
  const range = speedRange(value);
  const quality = value.thrusterQualityId ?? thrusterQualities[0]!;
  const choice = (key: string, checked: boolean, speedKmPerSec: number | 'max', label: string) => (
    <label key={key}>
      <input type="radio" name="ship-speed" value={key} checked={checked} onChange={() => set({ speedKmPerSec })} />
      {label}
    </label>
  );

  return (
    <fieldset className="kind-form">
      <legend className="visually-hidden">{kt('title')}</legend>
      <fieldset className="fields">
        <legend>{kt('form.planets')}</legend>
        {value.turnBackKm === undefined && <div className="ship-planets">
          {planets.map((id) => {
            const checked = value.planets.includes(id);
            return (
              <label key={id} className="check-option">
                <input type="checkbox" checked={checked} disabled={checked && value.planets.length <= minPlanets}
                  onChange={() => set({ planets: planets.filter((other) => other === id ? !checked : value.planets.includes(other)) })} />
                {planet(id)}
              </label>
            );
          })}
        </div>}
        {value.turnBackKm === undefined && <p className="small muted">{route
          ? kt('form.route', { route: [...route.stops, route.stops[0]!].map(planet).join(' → '), km: number(route.lengthKm) })
          : kt('form.planetsHint')}</p>}
        {heavy && (
          <label className="check-option">
            <input type="checkbox" checked={area === 'promethium'} onChange={(event) => set({ turnBackKm: event.currentTarget.checked ? defaultTurnBackKm : undefined })} />
            {kt('form.promethium')}
          </label>
        )}
        {value.turnBackKm !== undefined && <>
          <NumberField label={kt('form.turnBack')} value={value.turnBackKm} {...shipLimits.turnBackKm} invalidText={invalid}
            onChange={(turnBackKm) => set({ turnBackKm })} />
          <p className="small muted">{kt('form.promethiumRoute', { route: promethiumRoute.map(planet).join(' → '), km: number(value.turnBackKm) })}</p>
        </>}
      </fieldset>
      {area !== 'inner' && proposal && isProposed(value, proposal) && <p className="small warning-text" role="status">{kt(`form.proposed.${area}`)}</p>}
      <NumberField label={kt('form.cargoBays')} value={value.cargoBays} integer {...cargoBayLimits(area)} invalidText={invalid}
        onChange={(cargoBays) => set({ cargoBays })} />
      <div className="field-row">
        <span aria-hidden="true">{kt('form.speed')}</span>
        <div className="mode-switch two-rows" role="radiogroup" aria-label={kt('form.speed')}>
          {speeds.map((speed) => {
            const own = presets[speed];
            return own !== undefined && choice(speed, own === fixed, own, kt(`form.speed.${speed}`, { speed: number(own) }));
          })}
          {hasMaximum(value) && choice('max', fixed === undefined, 'max', kt('form.speed.max'))}
        </div>
      </div>
      <div className="fields">
        <NumberField label={kt('form.damage')} value={value.projectileDamageLevel} integer {...shipLimits.projectileDamageLevel}
          invalidText={invalid} onChange={(projectileDamageLevel) => set({ projectileDamageLevel })} />
        <NumberField label={kt('form.shooting')} value={value.shootingSpeedLevel} integer {...shipLimits.shootingSpeedLevel}
          invalidText={invalid} onChange={(shootingSpeedLevel) => set({ shootingSpeedLevel })} />
        <p className="small muted">{kt('form.researchHint')}</p>
        {area !== 'inner' && <>
          <NumberField label={kt('form.rocketDamage')} value={value.rocketDamageLevel ?? 0} integer {...shipLimits.rocketDamageLevel}
            invalidText={invalid} onChange={(rocketDamageLevel) => set({ rocketDamageLevel })} />
          {area === 'promethium' && <>
            <NumberField label={kt('form.railgunDamage')} value={value.railgunDamageLevel ?? 0} integer {...shipLimits.railgunDamageLevel}
              invalidText={invalid} onChange={(railgunDamageLevel) => set({ railgunDamageLevel })} />
            <NumberField label={kt('form.railgunSpeed')} value={value.railgunSpeedLevel ?? 0} integer {...shipLimits.railgunSpeedLevel}
              invalidText={invalid} onChange={(railgunSpeedLevel) => set({ railgunSpeedLevel })} />
          </>}
          <p className="small muted">{kt(`form.heavyResearchHint.${area}`)}</p>
        </>}
      </div>
      <KindMoreSettings advanced={advanced} chosen={[
        !preset && fixed !== undefined && `${kt('form.speed')}: ${number(fixed)}`,
        quality !== thrusterQualities[0] && `${kt('form.quality')}: ${kt(`form.quality.${quality}`)}`
      ]}>
        <label className="field-row"><span>{kt('form.quality')}</span>
          <select value={quality}
            onChange={(event) => {
              const { thrusterQualityId: _thrusterQualityId, ...rest } = value;
              const id = event.currentTarget.value;
              onChange(id === thrusterQualities[0] ? rest : { ...rest, thrusterQualityId: id });
            }}>
            {thrusterQualities.map((id) => <option key={id} value={id}>{kt(`form.quality.${id}`)}</option>)}
          </select>
        </label>
        <p className="small muted">{kt('form.qualityHint')}</p>
        {fixed !== undefined && (!preset || (advanced && range.min < range.max)) && (
          <NumberField label={kt('form.speedNumber')} value={fixed} {...range} invalidText={invalid}
            onChange={(speedKmPerSec) => set({ speedKmPerSec })} />
        )}
        {fixed === undefined && <p className="small muted">{kt('form.maxHint')}</p>}
        {hasMaximum(value) && <p className="small muted">{kt('form.speedLimit')}</p>}
        {area === 'aquilo' && <p className="small muted">{kt('form.aquiloHint')}</p>}
        {area === 'promethium' && <p className="small muted">{kt('form.promethiumHint')} {kt('form.turnBackHint')}</p>}
      </KindMoreSettings>
    </fieldset>
  );
}

/** The form with or without Aquilo and promethium: tests check both, the site takes `heavyShipsReady`. */
export const createShipUi = (heavy: boolean): FactoryKindUi<ShipKindRequest> => ({
  id: 'ship', Form: (props: KindFormProps<ShipKindRequest>) => <ShipForm {...props} heavy={heavy} />, messages, isBeyondAnalysis: true
});

export const shipUi = createShipUi(heavyShipsReady);
