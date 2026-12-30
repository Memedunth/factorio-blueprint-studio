import type { BeaconDensity, ModulePreset, OptimizationProfile } from '@fbs/ir';
import { modulePresetRequirements } from '@fbs/engine';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { researchedBeltTiersOf, researchStateOf } from '../catalog/gameData';
import { useGameDataContext } from '../catalog/GameDataContext';
import { beltStackChoices } from '../catalog/spaceAgeOptions';
import type { BeltStackSize } from '../catalog/spaceAgeOptions';
import { machineGroupsFor } from '../catalog/surfaceMachines';
import { humanizeId } from '../i18n/translate';
import { simpleOptions } from '../form/factoryForm';
import type { FactoryOptions, SiteMode } from '../form/factoryForm';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { Fold } from './Fold';
import { MoreSettings } from './MoreSettings';
import { RecipeConstraints } from './RecipeConstraints';
import { ResearchLevel } from './ResearchLevel';
import { settingsSummary } from './settingsSummary';
import type { OtherChoices } from './settingsSummary';
import { TechnologyLevels } from './TechnologyLevels';

const modulePresets: readonly ModulePreset[] = ['none', 'prod-only', 'beaconed-t3'];
const beaconDensities: readonly BeaconDensity[] = ['auto', 1, 4, 8];
const profiles: readonly OptimizationProfile[] = ['compact', 'cheap', 'ups'];
/** Labels of known machine roles; an unknown catalog role is labelled with its ID. */
const roleLabels: Readonly<Record<string, MessageKey>> = { furnace: 'options.furnace', assembler: 'options.assembler', lab: 'options.lab' };

/**
 * Factory settings below the targets. Always visible: `before` (game data), belts and research level (in simple mode only
 * researched belts). The rest is in "More settings": machines, construction and recipes of advanced mode (unresearched ones
 * are marked), then `children`. `others` is a choice outside this form that is also shown in the closed row.
 */
export function OptionsForm({ options, mode, onChange, others, before, children }: {
  options: FactoryOptions; mode: SiteMode; onChange: (options: FactoryOptions) => void;
  others?: OtherChoices; before?: ReactNode; children?: ReactNode;
}) {
  const i18n = useI18n();
  const { t, number, entity } = i18n;
  const set = <K extends keyof FactoryOptions>(key: K, value: FactoryOptions[K]) => onChange({ ...options, [key]: value });
  const { game, surfaceId } = useGameDataContext();
  const { catalog } = game;
  const research = useMemo(() => researchStateOf(game, options.sciencePacks), [game, options.sciencePacks]);
  const simple = mode === 'simple';
  const belts = simple ? researchedBeltTiersOf(game, options.sciencePacks) : game.beltTiers;
  const beltValue = simple ? simpleOptions(options, game, surfaceId).beltTier : options.beltTier;
  const groups = machineGroupsFor(game, surfaceId);
  const stacks = beltStackChoices(game);
  const beacons = options.modulePreset === 'beaconed-t3';
  const ownRecipes = options.enabledRecipes.length > 0 || options.disabledRecipes.length > 0
    || Object.keys(options.technologyLevels ?? {}).length > 0;
  const locked = (label: string, open: boolean) => open ? label : t('options.locked', { name: label });
  const presetOpen = (preset: ModulePreset) => {
    const { moduleItems, beaconEntityId } = modulePresetRequirements(catalog, preset);
    return moduleItems.every((id) => research.itemGap(id) === undefined)
      && (beaconEntityId === undefined || research.entityGap(beaconEntityId) === undefined);
  };

  return (
    <>
      <div className="fields">
        {before}
        <label className="field-row"><span>{t('options.belt')}</span>
          <select value={beltValue} onChange={(event) => set('beltTier', event.currentTarget.value as FactoryOptions['beltTier'])}>
            {belts.map((tier) => (
              <option value={tier} key={tier}>
                {locked(t('options.beltOption', { name: t(`belt.${tier}`), rate: number(catalog.getBeltThroughput(tier)) }),
                  research.entityGap(catalog.getBeltEntityId(tier)) === undefined)}
              </option>
            ))}
          </select>
        </label>
        <ResearchLevel packs={options.sciencePacks} onChange={(packs) => onChange({ ...options, sciencePacks: packs })} />
      </div>
      <MoreSettings value={simple ? t('more.auto') : settingsSummary(options, { game, surfaceId }, i18n, others)}>
        {!simple && <>
          <fieldset className="machine-options">
            <legend>{t('options.machines')}</legend>
            {groups.map(({ role, machines, defaultId }) => (
              <label className="field-row" key={role}><span>{roleLabels[role] ? t(roleLabels[role]) : humanizeId(role)}</span>
                <select value={options.machines[role] ?? defaultId}
                  onChange={(event) => set('machines', { ...options.machines, [role]: event.currentTarget.value })}>
                  {machines.map((id) => (
                    <option value={id} key={id}>{locked(entity(id), research.entityGap(id) === undefined)}</option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>
          <label className="field-row"><span>{t('options.modules')}</span>
            <select value={options.modulePreset} onChange={(event) => set('modulePreset', event.currentTarget.value as ModulePreset)}>
              {modulePresets.map((preset) => (
                <option value={preset} key={preset}>{locked(t(`modules.${preset}`), presetOpen(preset))}</option>
              ))}
            </select>
          </label>
          <label className="field-row"><span>{t('options.beaconDensity')}</span>
            <select value={options.beaconDensity} disabled={!beacons}
              onChange={(event) => {
                const value = event.currentTarget.value;
                set('beaconDensity', value === 'auto' ? 'auto' : Number(value) as BeaconDensity);
              }}>
              {beaconDensities.map((density) => <option value={density} key={density}>{t(`beacon.${density}`)}</option>)}
            </select>
          </label>
          {beacons && <p className="small muted">{t('options.beaconDensityHint')}</p>}
          {stacks.length > 0 && <>
            <label className="field-row"><span>{t('options.beltStack')}</span>
              <select value={options.beltStackSize ?? 'auto'} onChange={(event) => {
                const value = event.currentTarget.value;
                const next = { ...options };
                if (value === 'auto') delete next.beltStackSize;
                else next.beltStackSize = Number(value) as BeltStackSize;
                onChange(next);
              }}>
                <option value="auto">{t('options.beltStackAuto')}</option>
                {stacks.map((size) => <option value={size} key={size}>{t('options.beltStackValue', { count: size })}</option>)}
              </select>
            </label>
            <p className="small muted">{t('options.beltStackHint')}</p>
          </>}
          <h3>{t('more.building')}</h3>
          <label className="field-row"><span>{t('options.profile')}</span>
            <select value={options.optimizationProfile}
              onChange={(event) => set('optimizationProfile', event.currentTarget.value as OptimizationProfile)}>
              {profiles.map((profile) => <option value={profile} key={profile}>{t(`profile.${profile}`)}</option>)}
            </select>
          </label>
          <label className="check-option">
            <input type="checkbox" checked={options.snapToGrid} onChange={(event) => set('snapToGrid', event.currentTarget.checked)} />
            {t('options.snap')}
          </label>
          <Fold name={t('recipes.legend')} value={t(ownRecipes ? 'more.own' : 'more.auto')}>
            <RecipeConstraints enabled={options.enabledRecipes} disabled={options.disabledRecipes}
              onChange={(enabledRecipes, disabledRecipes) => onChange({ ...options, enabledRecipes, disabledRecipes })} />
            <TechnologyLevels levels={options.technologyLevels} onChange={(levels) => {
              const next = { ...options };
              if (levels) next.technologyLevels = levels;
              else delete next.technologyLevels;
              onChange(next);
            }} />
          </Fold>
        </>}
        {children}
      </MoreSettings>
    </>
  );
}
