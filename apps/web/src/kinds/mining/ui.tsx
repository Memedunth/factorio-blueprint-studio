import type { BeltTier } from '@fbs/ir';
import { useMemo } from 'react';
import { catalog } from '../../catalog/gameCatalog';
import { defaultSurfaceId, surfaceIds } from '../../catalog/gameDataId';
import type { GameDataId } from '../../catalog/gameDataId';
import { baseGameData } from '../../catalog/gameData';
import type { GameData } from '../../catalog/gameData';
import { GameDataSwitch } from '../../components/GameDataSwitch';
import { useI18n } from '../../i18n/I18nProvider';
import { mapHref } from '../../map/mapRoute';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { IdSelect, KindMoreSettings, NumberField } from '../fields';
import { useKindGameData } from '../useKindGameData';
import { useKindText } from '../useKindText';
import { drillChoices, isFluidResource, miningResources, miningSurfaces, moduleChoices, poleChoices, surfaceResources } from './choices';
import { miningEngine, miningLimits } from './engine';
import type { MiningRequest } from './engine';
import { kindMessages } from '../../i18n/locale';
import english from '../../i18n/locales/en/mining';

const messages = kindMessages('mining', english);

/** What the form shows from the data set: resources (for Space Age, the surface's deposits), belts, poles, modules. */
function formChoices(game: GameData, surfaceId: string | undefined) {
  const source = game.catalog;
  return {
    resources: surfaceId === undefined ? miningResources(source) : surfaceResources(source, surfaceId),
    beltTiers: game.beltTiers,
    poles: poleChoices(source).map(({ id }) => id),
    modules: surfaceId === undefined ? [] : moduleChoices(source),
    surfaces: miningSurfaces(source, surfaceIds)
  };
}

/** The request without the field if `next` is "automatic": so the link has no empty keys. */
function withOptional(request: MiningRequest, key: 'drillId' | 'poleId' | 'moduleId', next: string | undefined): MiningRequest {
  const copy = { ...request };
  if (next === undefined) delete copy[key];
  else copy[key] = next;
  return copy;
}

/**
 * Another data set. To Space Age the request moves unchanged, only with the Nauvis surface: the base game's resources,
 * drills and belts are there. Back to the base game without surface and modules; a resource, drill and belt the base game
 * does not know become defaults.
 */
function changeGame(request: MiningRequest, next: GameDataId): MiningRequest {
  if (next === 'space-age') return request.surfaceId === undefined ? { ...request, surfaceId: defaultSurfaceId } : request;
  const { surfaceId: _surface, moduleId: _module, ...rest } = request;
  const base = miningEngine.defaultRequest(catalog);
  const resource = miningResources(catalog).find(({ id }) => id === rest.resourceId);
  const drillOk = rest.drillId === undefined || drillChoices(catalog, resource).some(({ id }) => id === rest.drillId);
  const poleOk = rest.poleId === undefined || poleChoices(catalog).some(({ id }) => id === rest.poleId);
  let result: MiningRequest = {
    ...rest, ...(!resource && { resourceId: base.resourceId }), ...(!baseGameData.beltTiers.includes(rest.beltTier) && { beltTier: base.beltTier })
  };
  if (!resource || !drillOk) result = withOptional(result, 'drillId', undefined);
  if (!poleOk) result = withOptional(result, 'poleId', undefined);
  return result;
}

/** Another surface: the resource stays if it is there, otherwise the surface's first solid ore; the drill if it can be placed there. */
function changeSurface(request: MiningRequest, game: GameData, surfaceId: string): MiningRequest {
  const resources = surfaceResources(game.catalog, surfaceId);
  const resource = resources.find(({ id }) => id === request.resourceId) ?? resources.find((candidate) => !isFluidResource(candidate)) ?? resources[0];
  const next: MiningRequest = { ...request, surfaceId, resourceId: resource?.id ?? request.resourceId };
  const drillOk = next.drillId === undefined || drillChoices(game.catalog, resource, surfaceId).some(({ id }) => id === next.drillId);
  return drillOk ? next : withOptional(next, 'drillId', undefined);
}

/**
 * Visible: resource, rate or area (for a fluid, wells and their yield), data set with surface, belt.
 * "More settings": productivity level, in advanced mode also drill and pole. Space Age shows drill and modules in both
 * modes: the big drill exists only there.
 */
function MiningForm({ value, onChange, advanced }: KindFormProps<MiningRequest>) {
  const { t, item, entity, number } = useI18n();
  const kt = useKindText(messages);
  const spaceAge = value.surfaceId !== undefined;
  const { game, load } = useKindGameData(spaceAge ? 'space-age' : 'base');
  const choices = useMemo(() => game && formChoices(game, value.surfaceId), [game, value.surfaceId]);
  const resource = choices?.resources.find(({ id }) => id === value.resourceId);
  const fluid = isFluidResource(resource);
  const drills = useMemo(() => game ? drillChoices(game.catalog, resource, value.surfaceId).map(({ id }) => id) : [], [game, resource, value.surfaceId]);
  const set = (patch: Partial<MiningRequest>) => onChange({ ...value, ...patch });
  const invalid = kt('form.invalid');

  return (
    <fieldset className="kind-form">
      <legend className="visually-hidden">{kt('title')}</legend>
      {game && choices && <>
        {choices.resources.length === 0 && <p className="warning-text">{kt('form.noResources')}</p>}
        <label className="field-row"><span>{kt('form.resource')}</span>
          <select value={value.resourceId} onChange={(event) => {
            // The drill depends on the resource: choosing another resource restores the default.
            const { drillId: _drill, ...rest } = value;
            onChange({ ...rest, resourceId: event.currentTarget.value });
          }}>
            {choices.resources.map(({ id }) => <option key={id} value={id}>{item(id)}</option>)}
          </select>
        </label>
        {fluid ? <>
          <NumberField label={kt('form.wells')} value={value.wellCount} integer min={1} max={miningLimits.wells} invalidText={invalid}
            onChange={(wellCount) => set({ wellCount })} />
          {resource?.infinite && <NumberField label={kt('form.yield')} value={value.yieldPercent} invalidText={invalid} onChange={(yieldPercent) => set({ yieldPercent })} />}
          <p className="small muted">{kt('form.wellsHint')} <a href={mapHref(window.location)}>{kt('form.wellsMap')}</a></p>
        </> : <>
          <div className="field-row">
            <span aria-hidden="true">{kt('form.target')}</span>
            <div className="mode-switch" role="radiogroup" aria-label={kt('form.target')}>
              {(['rate', 'area'] as const).map((target) => (
                <label key={target}>
                  <input type="radio" name="mining-target" value={target} checked={target === value.target} onChange={() => set({ target })} />
                  {kt(`form.target.${target}`)}
                </label>
              ))}
            </div>
          </div>
          {value.target === 'rate'
            ? <NumberField label={kt('form.rate')} value={value.ratePerSecond} max={miningLimits.ratePerSecond} invalidText={invalid} onChange={(ratePerSecond) => set({ ratePerSecond })} />
            : <>
              <NumberField label={kt('form.width')} value={value.areaWidth} integer min={1} max={miningLimits.areaSide} invalidText={invalid}
                onChange={(areaWidth) => set({ areaWidth })} />
              <NumberField label={kt('form.height')} value={value.areaHeight} integer min={1} max={miningLimits.areaSide} invalidText={invalid}
                onChange={(areaHeight) => set({ areaHeight })} />
            </>}
          <p className="small muted">{kt('form.oreHint')} <a href={mapHref(window.location)}>{kt('form.wellsMap')}</a></p>
        </>}
      </>}
      <GameDataSwitch value={spaceAge ? 'space-age' : 'base'} {...(value.surfaceId !== undefined && { surfaceId: value.surfaceId })}
        {...(load && { load })} {...(choices && { surfaces: choices.surfaces })} onChange={(next) => onChange(changeGame(value, next))}
        {...(game && spaceAge && { onSurface: (surfaceId: string) => onChange(changeSurface(value, game, surfaceId)) })} />
      {game && choices && !fluid && (
        <label className="field-row"><span>{t('options.belt')}</span>
          <select value={value.beltTier} onChange={(event) => set({ beltTier: event.currentTarget.value as BeltTier })}>
            {choices.beltTiers.map((tier) => (
              <option key={tier} value={tier}>{t('options.beltOption', { name: t(`belt.${tier}`), rate: number(game.catalog.getBeltThroughput(tier)) })}</option>
            ))}
          </select>
        </label>
      )}
      <KindMoreSettings advanced={advanced} chosen={[
        value.productivityLevel > 0 && `${kt('form.productivity')}: ${number(value.productivityLevel)}`,
        value.drillId && entity(value.drillId), !fluid && value.moduleId && entity(value.moduleId), value.poleId && entity(value.poleId)
      ]}>
        {game && choices && <>
          <NumberField label={kt('form.productivity')} value={value.productivityLevel} integer min={0} max={miningLimits.productivityLevel}
            invalidText={invalid} onChange={(productivityLevel) => set({ productivityLevel })} />
          {(advanced || spaceAge) && (
            <IdSelect label={kt('form.drill')} value={value.drillId} choices={drills} automatic={kt('form.automatic')}
              onChange={(drillId) => onChange(withOptional(value, 'drillId', drillId))} />
          )}
          {spaceAge && !fluid && (
            <IdSelect label={kt('form.module')} value={value.moduleId} choices={choices.modules} automatic={kt('form.noModules')}
              onChange={(moduleId) => onChange(withOptional(value, 'moduleId', moduleId))} />
          )}
          {advanced && (
            <IdSelect label={kt('form.pole')} value={value.poleId} choices={choices.poles} automatic={kt('form.automatic')}
              onChange={(poleId) => onChange(withOptional(value, 'poleId', poleId))} />
          )}
        </>}
      </KindMoreSettings>
    </fieldset>
  );
}

export const miningUi: FactoryKindUi<MiningRequest> = { id: 'mining', Form: MiningForm, messages, changeGameData: changeGame };
