import { useMemo } from 'react';
import type { MessageKey } from '../i18n/en';
import { useI18n } from '../i18n/I18nProvider';

const terrainKeys: Readonly<Record<string, MessageKey>> = {
  water: 'map.control.water', gleba_water: 'map.control.water', trees: 'map.control.trees', rocks: 'map.control.rocks',
  starting_area_moisture: 'map.control.moisture', nauvis_cliff: 'map.control.cliffs', gleba_cliff: 'map.control.cliffs', fulgora_cliff: 'map.control.cliffs',
  'enemy-base': 'map.control.enemies', gleba_enemy_base: 'map.control.enemies', vulcanus_volcanism: 'map.control.volcanism',
  gleba_plants: 'map.control.plants', fulgora_islands: 'map.control.islands', 'sulfuric-acid-geyser': 'map.resource.geyser', sulfuric_acid_geyser: 'map.resource.geyser',
  'fluorine-vent': 'map.resource.vent', fluorine_vent: 'map.resource.vent'
};
/** Planet sliders are named after the planet: `vulcanus_coal`, `gleba_stone`. */
const planetPrefix = /^(vulcanus|gleba|aquilo)_/;

/** Names of map resources and sliders, and short numbers. */
export function useMapNames() {
  const { t, item, locale } = useI18n();
  return useMemo(() => {
    const compact = new Intl.NumberFormat(locale === 'uk' ? 'uk-UA' : 'en-US', { notation: 'compact', maximumSignificantDigits: 3 });
    const controlName = (name: string) => terrainKeys[name] ? t(terrainKeys[name]!) : item(name.replace(planetPrefix, '').replaceAll('_', '-'));
    return { controlName, resourceName: controlName, compact: (value: number) => compact.format(value) };
  }, [t, item, locale]);
}
