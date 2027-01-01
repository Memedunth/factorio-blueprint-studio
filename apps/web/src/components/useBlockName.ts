import { useCallback } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { spoilageStepsOf } from '../catalog/spoilage';
import { useI18n } from '../i18n/I18nProvider';
import { hasItemName } from '../i18n/translate';

/** A part of a compact factory in the engine's words: group of machines, workshop in it (`whole` if it has only one) and copy. */
const rowPart = /^g(\d+)-(.+)#(\d+)$/;

/**
 * Name of a blueprint or graph block: by recipe or item ID from the catalog; a spoilage step says what spoils into what,
 * not the pseudo-recipe ID; an unknown ID gets the engine's label. `as` says whose name: the item's (cards) or the
 * recipe's (reports).
 */
export function useBlockName(): (label: string, as?: 'item' | 'recipe') => string {
  const { t, item, recipe } = useI18n();
  const { catalog, isKnownId } = useGameData();
  return useCallback((label, as = 'item') => {
    const step = spoilageStepsOf(catalog).get(label);
    if (step) return t('spoilage.block', { from: item(step.fromItemId), to: item(step.toItemId) });
    const [, group, workshop = '', copy] = rowPart.exec(label) ?? [];
    if (workshop === 'whole') return t('graph.copy', { index: Number(group) + 1 });
    if (isKnownId(workshop)) return `${item(workshop)} · ${t('graph.copy', { index: Number(copy) + 1 })}`;
    if (!isKnownId(label)) return label;
    // A recipe without a same-named item (oil processing) has only the recipe name.
    return as === 'recipe' || !hasItemName(label) ? recipe(label) : item(label);
  }, [t, item, recipe, catalog, isKnownId]);
}
