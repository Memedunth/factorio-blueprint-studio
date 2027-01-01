import { useGameData } from '../catalog/GameDataContext';
import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';
import { Fold } from './Fold';
import { GameIcon } from './GameIcon';

/** One click for the usual game stages: every pack up to this colour. */
const stages = [
  { id: 'red', packs: ['automation-science-pack'] },
  { id: 'green', packs: ['automation-science-pack', 'logistic-science-pack'] },
  { id: 'blue', packs: ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack'] }
] as const;

/**
 * Research level: science packs the player already produces. "Everything researched" means no limits; unticking it
 * first ticks all packs (the same factory), then the player removes the extra ones. The closed row says what is chosen.
 */
export function ResearchLevel({ packs, onChange }: {
  packs: readonly string[] | undefined; onChange: (packs: readonly string[] | undefined) => void
}) {
  const { t, item } = useI18n();
  const { graphics } = useGameAssets();
  const catalogSciencePacks = useGameData().sciencePacks;
  const all = packs === undefined;

  function toggle(id: string, checked: boolean) {
    const next = new Set(packs ?? []);
    if (checked) next.add(id);
    else next.delete(id);
    onChange(catalogSciencePacks.filter((pack) => next.has(pack)));
  }

  const isStage = (stage: readonly string[]) => packs?.length === stage.length && stage.every((pack) => packs.includes(pack));
  const value = packs === undefined ? t('level.valueAll')
    : packs.length ? t('level.valueSome', { count: packs.length }) : t('level.valueNone');
  return (
    <Fold name={t('level.short')} value={value}>
      <fieldset className="research-level">
        <legend className="visually-hidden">{t('level.legend')}</legend>
        <div className="button-choice" role="group" aria-label={t('level.stages')}>
          {stages.map(({ id, packs: stage }) => (
            <button key={id} type="button" className="secondary" aria-pressed={isStage(stage)} onClick={() => onChange([...stage])}>{t(`level.stage.${id}`)}</button>
          ))}
        </div>
        <label className="check-option">
          <input type="checkbox" checked={all} onChange={(event) => onChange(event.currentTarget.checked ? undefined : [...catalogSciencePacks])} />
          {t('level.all')}
        </label>
        {catalogSciencePacks.map((id) => (
          <label className="check-option" key={id}>
            <input type="checkbox" disabled={all} checked={all || packs.includes(id)} onChange={(event) => toggle(id, event.currentTarget.checked)} />
            <span className="icon-label"><GameIcon graphics={graphics} id={id} size={22} />{item(id)}</span>
          </label>
        ))}
        <small className="muted">{packs?.length === 0 ? t('level.none') : t('level.hint')}</small>
      </fieldset>
    </Fold>
  );
}
