import type { BeltTier, SurfacePrototype } from '@fbs/ir';
import { useMemo } from 'react';
import { baseGameData } from '../../catalog/gameData';
import { defaultSurfaceId, surfaceIds } from '../../catalog/gameDataId';
import type { GameDataId } from '../../catalog/gameDataId';
import { GameDataSwitch } from '../../components/GameDataSwitch';
import { useI18n } from '../../i18n/I18nProvider';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { IdSelect, KindMoreSettings, NumberField } from '../fields';
import { useKindGameData } from '../useKindGameData';
import { useKindText } from '../useKindText';
import { plantFields, plantsFor, powerChoices, powerSurfaces, usesBelt } from './choices';
import type { PowerChoiceField, PowerPlantType } from './choices';
import { maxPowerMW } from './engine';
import type { PowerRequest } from './engine';
import { kindMessages } from '../../i18n/locale';
import english from '../../i18n/locales/en/power';

const messages = kindMessages('power', english);

/**
 * Another data set. A plant the base game lacks (fusion) becomes its first plant; a belt tier, fuel or machine it lacks goes
 * back to the default. Everything else of the request stays the same.
 */
function changeGame(request: PowerRequest, next: GameDataId): PowerRequest {
  if (next === 'space-age') return { ...request, gameData: next, surfaceId: request.surfaceId ?? defaultSurfaceId };
  const { catalog, beltTiers } = baseGameData;
  const plants = plantsFor(next);
  const isKept = plants.includes(request.plant);
  const plant = isKept ? request.plant : plants[0]!;
  const choices = isKept ? powerChoices(catalog, plant, catalog.dataset.items.map(({ id }) => id)) : {};
  return {
    plant, powerMW: request.powerMW, beltTier: beltTiers.includes(request.beltTier) ? request.beltTier : beltTiers[0]!,
    ...Object.fromEntries(plantFields[plant].flatMap((field) => {
      const id = request[field];
      return id !== undefined && choices[field]?.includes(id) ? [[field, id]] : [];
    }))
  };
}

/** Another surface: the plant stays if it can be placed there, otherwise the first possible one (solar by default). */
function changeSurface(request: PowerRequest, surface: SurfacePrototype): PowerRequest {
  const plants = plantsFor('space-age', surface);
  if (plants.includes(request.plant)) return { ...request, surfaceId: surface.id };
  return { plant: plants[0]!, powerMW: request.powerMW, beltTier: request.beltTier, gameData: 'space-age', surfaceId: surface.id };
}

/**
 * Visible: plant type, power and data set; the fusion plant only with Space Age. "More settings" in
 * advanced mode: fuel belts and optional machine IDs of the plant.
 */
function PowerForm({ value, onChange, advanced }: KindFormProps<PowerRequest>) {
  const { t, entity, number } = useI18n();
  const kt = useKindText(messages);
  const gameId: GameDataId = value.gameData ?? 'base';
  const { game, load } = useKindGameData(gameId);
  const items = useMemo(() => game?.catalog.dataset.items.map(({ id }) => id) ?? [], [game]);
  const choices = useMemo(() => (game ? powerChoices(game.catalog, value.plant, items) : {}), [game, value.plant, items]);
  const surface = value.surfaceId === undefined ? undefined : game?.catalog.getSurface?.(value.surfaceId);
  const setChoice = (field: PowerChoiceField, id: string | undefined) => {
    const { [field]: _old, ...rest } = value;
    onChange(id === undefined ? rest : { ...rest, [field]: id });
  };

  return (
    <fieldset className="kind-form">
      <legend className="visually-hidden">{kt('title')}</legend>
      {game && <>
        <label className="field-row"><span>{kt('form.plant')}</span>
          <select value={value.plant} onChange={(event) => {
            // Machine IDs of one plant do not fit another: changing the plant restores defaults.
            onChange({
              plant: event.currentTarget.value as PowerPlantType, powerMW: value.powerMW, beltTier: value.beltTier,
              ...(value.gameData && { gameData: value.gameData }), ...(value.surfaceId !== undefined && { surfaceId: value.surfaceId })
            });
          }}>
            {plantsFor(gameId, surface).map((plant) => <option key={plant} value={plant}>{kt(`plant.${plant}`)}</option>)}
          </select>
        </label>
        <NumberField label={kt('form.power')} value={value.powerMW} max={maxPowerMW} invalidText={kt('form.invalid')}
          onChange={(powerMW) => onChange({ ...value, powerMW })} />
      </>}
      <GameDataSwitch value={gameId} {...(load && { load })} onChange={(next) => onChange(changeGame(value, next))}
        surfaces={powerSurfaces(surfaceIds)} {...(value.surfaceId !== undefined && { surfaceId: value.surfaceId })}
        {...(game && value.gameData && {
          onSurface: (id: string) => {
            const next = game.catalog.getSurface?.(id);
            if (next) onChange(changeSurface(value, next));
          }
        })} />
      <KindMoreSettings advanced={advanced} chosen={[
        game && usesBelt(value.plant) && value.beltTier !== game.beltTiers[0] && `${kt('form.belt')}: ${t(`belt.${value.beltTier}`)}`,
        ...plantFields[value.plant].map((field) => value[field] && entity(value[field]))
      ]}>
        {game && advanced && <>
          {usesBelt(value.plant) && (
            <label className="field-row"><span>{kt('form.belt')}</span>
              <select value={value.beltTier} onChange={(event) => onChange({ ...value, beltTier: event.currentTarget.value as BeltTier })}>
                {game.beltTiers.map((tier) => (
                  <option key={tier} value={tier}>{t('options.beltOption', { name: t(`belt.${tier}`), rate: number(game.catalog.getBeltThroughput(tier)) })}</option>
                ))}
              </select>
            </label>
          )}
          {plantFields[value.plant].map((field) => (
            <IdSelect key={field} label={kt(`field.${field}`)} value={value[field]} choices={choices[field] ?? []}
              automatic={kt('form.automatic')} onChange={(id) => setChoice(field, id)} />
          ))}
        </>}
      </KindMoreSettings>
    </fieldset>
  );
}

export const powerUi: FactoryKindUi<PowerRequest> = { id: 'power', Form: PowerForm, messages, changeGameData: changeGame };
