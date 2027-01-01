import { useCallback } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { spoilageStepsOf } from '../catalog/spoilage';
import { useI18n } from '../i18n/I18nProvider';
import { labelText } from '../i18n/labelText';
import { hasItemName } from '../i18n/translate';

/**
 * A part of a compact factory in the engine's words: group of machines, workshop in it and copy. Groups may be copies of one
 * another or make different things, and a workshop may have no item's name.
 */
const rowPart = /^g(\d+)-(.+)#(\d+)$/;

/**
 * Name of a blueprint or graph block: by recipe or item ID from the catalog; a spoilage step says what spoils into what,
 * not the pseudo-recipe ID; any other label stays, with its rich text made readable. `as` says whose name: the item's (cards) or the
 * recipe's (reports).
 */
export function useBlockName(): (label: string, as?: 'item' | 'recipe') => string {
  const { t, item, recipe, technology } = useI18n();
  const { catalog, isKnownId } = useGameData();
  return useCallback((label, as = 'item') => {
    const step = spoilageStepsOf(catalog).get(label);
    if (step) return t('spoilage.block', { from: item(step.fromItemId), to: item(step.toItemId) });
    const part = rowPart.exec(label);
    if (part) {
      const [, group, workshop = '', copy] = part;
      const number = t('graph.part', { index: `${Number(group) + 1}${copy === '0' ? '' : `.${Number(copy) + 1}`}` });
      return isKnownId(workshop) ? `${item(workshop)} · ${number}` : number;
    }
    if (!isKnownId(label)) return labelText(label, { t, item, recipe, technology });
    // A recipe without a same-named item (oil processing) has only the recipe name.
    return as === 'recipe' || !hasItemName(label) ? recipe(label) : item(label);
  }, [t, item, recipe, technology, catalog, isKnownId]);
}
