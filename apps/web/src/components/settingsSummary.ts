import type { GameData } from '../catalog/gameData';
import { machineGroupsFor } from '../catalog/surfaceMachines';
import { defaultOptions, machineOf } from '../form/factoryForm';
import type { FactoryOptions } from '../form/factoryForm';
import type { PlannerId } from '../generation/planner';
import type { Translator } from '../i18n/translate';

/** Advanced mode choices outside `FactoryOptions`. */
export interface OtherChoices {
  /** The planner, if the player chooses it (Space Age factories have only one). */
  planner?: PlannerId;
  suppliedItems?: readonly string[];
}

/**
 * The closed "More settings" row in advanced mode: what differs from the default, in the words of the fields themselves
 * ("Beacons + Modules 3, Electric furnace"). Everything default is "own": the mode is advanced anyway.
 */
export function settingsSummary(
  options: FactoryOptions, { game, surfaceId }: { game: GameData; surfaceId?: string },
  { t, entity }: Pick<Translator, 't' | 'entity'>, { planner = 'linear', suppliedItems = [] }: OtherChoices = {}
): string {
  const parts = [
    options.modulePreset !== defaultOptions.modulePreset && t(`modules.${options.modulePreset}`),
    options.modulePreset === 'beaconed-t3' && options.beaconDensity !== defaultOptions.beaconDensity && t(`beacon.${options.beaconDensity}`),
    ...machineGroupsFor(game, surfaceId).map(({ role, defaultId }) => {
      const id = machineOf(options, role, defaultId);
      return id !== defaultId && entity(id);
    }),
    options.beltStackSize !== undefined && t('options.beltStackValue', { count: options.beltStackSize }),
    options.optimizationProfile !== defaultOptions.optimizationProfile && t(`profile.${options.optimizationProfile}`),
    options.snapToGrid && t('options.snap'),
    (options.enabledRecipes.length > 0 || options.disabledRecipes.length > 0) && t('recipes.legend'),
    Object.keys(options.technologyLevels ?? {}).length > 0 && t('techLevels.legend'),
    suppliedItems.length > 0 && t(game.id === 'space-age' ? 'supplied.legend' : 'supplied.legendBase'),
    planner !== 'linear' && t(`planner.${planner}`)
  ].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(', ') : t('more.own');
}
