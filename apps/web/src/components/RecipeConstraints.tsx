import { useMemo, useState } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { Icon } from './Icon';

/**
 * Recipe choice (advanced mode): for items with several recipes, permission checkboxes; a recipe the catalog profile does
 * not consider (basic oil processing) is enabled by ticking, a profile recipe is forbidden by unticking.
 * Below, forbidding any other recipe.
 */
export function RecipeConstraints({ enabled, disabled, onChange }: {
  enabled: readonly string[]; disabled: readonly string[]; onChange: (enabled: string[], disabled: string[]) => void
}) {
  const { t, item, recipe } = useI18n();
  const { recipeChoices: catalogRecipeChoices, forbiddableRecipes, isProfileAllowedRecipe } = useGameData();
  const choiceRecipes = useMemo(() => new Set(catalogRecipeChoices.flatMap(({ recipes }) => recipes.map(({ id }) => id))),
    [catalogRecipeChoices]);
  const others = useMemo(() => forbiddableRecipes.filter((id) => !choiceRecipes.has(id))
    .map((id) => ({ id, name: recipe(id) })).sort((a, b) => a.name.localeCompare(b.name)), [recipe, forbiddableRecipes, choiceRecipes]);
  const [pick, setPick] = useState('');
  const allowed = (id: string) => isProfileAllowedRecipe(id) ? !disabled.includes(id) : enabled.includes(id);
  const without = (list: readonly string[], id: string) => list.filter((entry) => entry !== id);

  function toggle(id: string, checked: boolean) {
    if (isProfileAllowedRecipe(id)) onChange([...enabled], checked ? without(disabled, id) : [...without(disabled, id), id]);
    else onChange(checked ? [...without(enabled, id), id] : without(enabled, id), [...disabled]);
  }

  const forbiddenOthers = disabled.filter((id) => !choiceRecipes.has(id));
  const pickable = others.filter(({ id }) => !disabled.includes(id));
  const selected = pickable.some(({ id }) => id === pick) ? pick : pickable[0]?.id ?? '';

  return (
    <fieldset className="recipe-options">
      <legend className="visually-hidden">{t('recipes.legend')}</legend>
      <small className="muted">{t('recipes.hint')}</small>
      {catalogRecipeChoices.map(({ itemId, recipes }) => (
        <fieldset key={itemId} className="recipe-choice">
          <legend>{item(itemId)}</legend>
          {recipes.map(({ id }) => (
            <label className="check-option" key={id}>
              <input type="checkbox" checked={allowed(id)} onChange={(event) => toggle(id, event.currentTarget.checked)} />
              {recipe(id)}
            </label>
          ))}
        </fieldset>
      ))}
      <fieldset className="recipe-choice">
        <legend>{t('recipes.forbidden')}</legend>
        {forbiddenOthers.length ? (
          <ul className="forbidden-recipes">
            {forbiddenOthers.map((id) => (
              <li key={id}>{recipe(id)}
                <button type="button" className="icon-button" aria-label={t('recipes.allow', { recipe: recipe(id) })}
                  onClick={() => onChange([...enabled], without(disabled, id))}><Icon name="close" /></button>
              </li>
            ))}
          </ul>
        ) : <small className="muted">{t('recipes.forbidNone')}</small>}
        <div className="forbid-row">
          <label><span className="visually-hidden">{t('recipes.forbidPick')}</span>
            <select value={selected} onChange={(event) => setPick(event.currentTarget.value)}>
              {pickable.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </select>
          </label>
          <button type="button" className="secondary" disabled={!selected}
            onClick={() => onChange([...enabled], [...disabled, selected])}>{t('recipes.forbid')}</button>
        </div>
      </fieldset>
    </fieldset>
  );
}
