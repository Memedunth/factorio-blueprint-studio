import { readRichText } from '@fbs/engine';
import { isSurfaceId } from '../catalog/gameDataId';
import type { Translator } from './translate';

const qualities = ['uncommon', 'rare', 'epic', 'legendary'] as const;

/** A name or description from a blueprint as people read it: icons of the game's rich text become names in the language of the site. */
export function labelText(label: string, { t, item, recipe, technology }: Pick<Translator, 't' | 'item' | 'recipe' | 'technology'>): string {
  return readRichText(label, (thing, id) => {
    const quality = thing === 'quality' && qualities.find((known) => known === id);
    if (quality) return t(`upgrade.quality.${quality}`);
    if ((thing === 'planet' || thing === 'space-location') && isSurfaceId(id)) return t(`surface.${id}`);
    if (thing === 'recipe') return recipe(id);
    if (thing === 'technology') return technology(id);
    return item(thing === 'virtual-signal' ? id.replace(/^signal-/, '') : id);
  });
}
