import { useGameData } from '../catalog/GameDataContext';
import { productivityTechnologies } from '../catalog/spaceAgeOptions';
import { useI18n } from '../i18n/I18nProvider';

/**
 * Recipe productivity technology levels (advanced mode): a level field for every technology with the
 * `change-recipe-productivity` effect in the data set, up to its highest level. A set without such technologies (vanilla)
 * shows nothing. An empty field or 0 means the technology is not researched.
 */
export function TechnologyLevels({ levels, onChange }: {
  levels: Readonly<Record<string, number>> | undefined;
  onChange: (levels: Readonly<Record<string, number>> | undefined) => void;
}) {
  const { t, technology, recipe } = useI18n();
  const game = useGameData();
  const technologies = productivityTechnologies(game);
  if (!technologies.length) return null;

  function set(id: string, text: string) {
    const value = Number(text);
    const next: Record<string, number> = { ...levels };
    if (!text.trim() || !Number.isFinite(value) || value === 0) delete next[id];
    else next[id] = value;
    onChange(Object.keys(next).length ? next : undefined);
  }

  return (
    <fieldset className="recipe-options technology-levels">
      <legend>{t('techLevels.legend')}</legend>
      <small className="muted">{t('techLevels.hint')}</small>
      {technologies.map(({ id, maxLevel, recipes }) => (
        <label className="field-row number" key={id} title={t('techLevels.recipes', { list: recipes.map(recipe).join(', ') })}>
          <span>{maxLevel === undefined ? t('techLevels.infinite', { name: technology(id) })
            : t('techLevels.limited', { name: technology(id), max: maxLevel })}</span>
          <input type="number" inputMode="numeric" min={0} step={1} {...(maxLevel !== undefined && { max: maxLevel })}
            value={levels?.[id] ?? ''} placeholder="0" onChange={(event) => set(id, event.currentTarget.value)} />
        </label>
      ))}
    </fieldset>
  );
}
