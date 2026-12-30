import type { LayoutMode } from '@fbs/ir';
import { useId } from 'react';
import { useI18n } from '../i18n/I18nProvider';

/** Factory style: workshops along a main bus, blocks between railways or one dense blueprint. */
export type FactoryStyle = 'main-bus' | 'city-block' | 'compact-factory';

/** The belt style the request's layout belongs to: separate workshops are the first step of the main bus. */
export const beltStyleOf = (layoutMode: LayoutMode | undefined) => layoutMode === 'compact-factory' ? layoutMode : 'main-bus';

/** A line explaining why city blocks are unavailable: the visible text is under the game data choice. */
export const cityBlockedId = 'city-blocked';

/** The player's first choice. `cityBlocked` is why city blocks are unavailable now (element `cityBlockedId`). */
export function FactoryStyleSwitch({ value, onChange, cityBlocked }: {
  value: FactoryStyle; onChange: (style: FactoryStyle) => void; cityBlocked?: string;
}) {
  const { t } = useI18n();
  const name = useId();
  const styles = (['main-bus', 'city-block', 'compact-factory'] as const).map((style) => ({
    style, note: t(`style.${style}.note`), blocked: style === 'city-block' && value !== style ? cityBlocked : undefined
  }));
  return (
    <fieldset className="factory-style">
      <legend className="visually-hidden">{t('style.label')}</legend>
      <div className="mode-switch">
        {styles.map(({ style, note, blocked }) => (
          <label key={style} title={blocked ?? note}>
            <input type="radio" name={name} value={style} checked={style === value} disabled={Boolean(blocked)}
              aria-describedby={blocked ? cityBlockedId : `${name}-${style}`} onChange={() => onChange(style)} />
            {t(`style.${style}`)}
          </label>
        ))}
      </div>
      {styles.map(({ style, note }) => <span hidden key={style} id={`${name}-${style}`}>{note}</span>)}
    </fieldset>
  );
}
