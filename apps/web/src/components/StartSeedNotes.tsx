import { useMemo } from 'react';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { startSeeds, startSeedText } from '../reports/startSeeds';

/** The seed the player inserts by hand: the blueprint does not carry items, and without it the loop does not start. */
export function StartSeedNotes({ layouts }: { layouts: readonly SpatialBlueprintIR[] }) {
  const i18n = useI18n();
  const { catalog } = useGameData();
  const seeds = useMemo(() => startSeeds(layouts, catalog), [layouts, catalog]);
  if (!seeds.length) return null;
  return (
    <section className="notices constraint-notes" aria-labelledby="start-seeds-heading">
      <h3 id="start-seeds-heading">{i18n.t('startSeeds.heading')}</h3>
      <ul className="issues">
        {seeds.map((seed, index) => {
          const [first, ...rest] = startSeedText(seed, i18n);
          return (
            <li key={index} className="warning-text">
              {first}
              {rest.map((line) => <span className="constraint-detail" key={line}>{line}</span>)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
