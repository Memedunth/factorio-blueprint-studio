import { upgradeLadder } from '@fbs/data';
import { mainProduct, ResearchState, sumAmounts, upgradeOptions, upgradeRungs } from '@fbs/engine';
import type { BlueprintAnalysis, UpgradeGoal, UpgradeGroup } from '@fbs/engine';
import { useId, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { GameDataProvider } from '../catalog/GameDataContext';
import { baseGameData } from '../catalog/gameData';
import type { GameData } from '../catalog/gameData';
import type { GameDataId } from '../catalog/gameDataId';
import { GameDataSwitch } from '../components/GameDataSwitch';
import { ResearchLevel } from '../components/ResearchLevel';
import { useI18n } from '../i18n/I18nProvider';
import type { useAmounts } from '../map/BaseSummary';
import type { UpgradeWish } from './lastAnalysis';
import { useResultLine } from './UpgradeReport';
import type { UpgradeState } from './useBlueprintAnalysis';

const goals = ['largest', 'rate', 'chosen'] as const;

function optionsOf({ spatial: { entities } }: BlueprintAnalysis, { catalog }: GameData, sciencePacks?: readonly string[]) {
  const research = new ResearchState(catalog, sciencePacks);
  return upgradeOptions(entities.map(({ prototypeId }) => prototypeId), upgradeRungs(upgradeLadder(catalog.dataset), catalog), catalog,
    (prototypeId) => research.entityGap(prototypeId) === undefined);
}

/** What to raise in the analysed blueprint: a search for the best or for a rate, or whole groups by hand. */
export function UpgradeForm({ analysis, game, mayBeBase, amounts, state, isReading, first, onCalculate, onStop }: {
  analysis: BlueprintAnalysis;
  /** Space Age data. */
  game: GameData;
  /** Nothing in the blueprint is from Space Age, so the player may not have it. */
  mayBeBase: boolean;
  amounts: ReturnType<typeof useAmounts>;
  state: UpgradeState;
  /** An answer about the inputs is being counted in: `analysis` is out of date. */
  isReading: boolean;
  /** What the form begins with. */
  first?: UpgradeWish;
  onCalculate: (wish: UpgradeWish) => void;
  onStop: () => void;
}) {
  const { t, item, number } = useI18n();
  const resultLine = useResultLine(amounts);
  const goalLabel = useId();
  const [chosenKind, setKind] = useState<UpgradeGoal['kind']>(first?.goal.kind ?? 'largest');
  const [rateText, setRateText] = useState(first?.goal.kind === 'rate' ? String(first.goal.ratePerSecond) : '');
  const [levels, setLevels] = useState<Partial<Record<UpgradeGroup, number>>>(first?.goal.kind === 'chosen' ? first.goal.levels : {});
  const [chosenProduct, setProduct] = useState(first?.productId);
  const [areFeedsRaised, setFeedsRaised] = useState(first?.areFeedsRaised ?? false);
  const [chosenGame, setGame] = useState<GameDataId>(first?.game ?? (mayBeBase ? 'base' : 'space-age'));
  const [sciencePacks, setSciencePacks] = useState(first?.sciencePacks);
  const own = chosenGame === 'base' ? baseGameData : game;
  const context = useMemo(() => ({ game: own }), [own]);
  const options = useMemo(() => optionsOf(analysis, own, sciencePacks), [own, sciencePacks, analysis]);
  /** Space Age has every ladder of the base game, and longer ones. */
  const hasOptions = useMemo(() => optionsOf(analysis, game).length > 0, [analysis, game]);
  const products = useMemo(() => sumAmounts(analysis.reading.outputs), [analysis]);
  // Another answer about the inputs may have taken the chosen product away.
  const productId = products.some(({ itemId }) => itemId === chosenProduct) ? chosenProduct : mainProduct(analysis);
  // A search needs a rate to compare; a balancer with unknown belts can still be raised by hand.
  const kind = productId === undefined ? 'chosen' : chosenKind;
  const ratePerSecond = Number(rateText.replace(',', '.'));
  /** What was chosen at another research level or for another game may be gone. */
  const chosen = options.flatMap(({ group, levels: list }) => {
    const level = levels[group];
    return level !== undefined && list.some((entry) => entry.level === level && entry.isResearched) ? [[group, level] as const] : [];
  });
  const isReady = !isReading && (kind === 'chosen' ? chosen.length > 0 : productId !== undefined && (kind === 'largest' || ratePerSecond > 0));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isReady) return;
    onCalculate({
      goal: kind === 'chosen' ? { kind, levels: Object.fromEntries(chosen) } : kind === 'rate' ? { kind, ratePerSecond } : { kind },
      game: chosenGame, areFeedsRaised, ...(productId !== undefined && { productId }), ...(sciencePacks && { sciencePacks })
    });
  };
  if (!hasOptions) return <p className="small muted">{t('upgrade.none')}</p>;
  return (
    <form className="upgrade-form" onSubmit={submit}>
      <p className="small muted">{t('upgrade.hint')}</p>
      {productId !== undefined && <>
        <span id={goalLabel} className="visually-hidden">{t('upgrade.goal')}</span>
        <div className="mode-switch" role="radiogroup" aria-labelledby={goalLabel}>
          {goals.map((id) => <label key={id}><input type="radio" name="upgrade-goal" checked={kind === id} onChange={() => setKind(id)} />{t(`upgrade.goal.${id}`)}</label>)}
        </div>
      </>}
      <p className="small muted">{t(productId === undefined ? 'upgrade.goalHint.noProduct' : `upgrade.goalHint.${kind}`)}</p>
      {kind !== 'chosen' && products.length > 1 && <label className="field-row"><span>{t('upgrade.product')}</span>
        <select value={productId} onChange={(event) => setProduct(event.currentTarget.value)}>{products.map(({ itemId }) => <option key={itemId} value={itemId}>{item(itemId)}</option>)}</select>
      </label>}
      {kind === 'rate' && productId !== undefined && <label className="field-row wide"><span>{t('upgrade.rate', { unit: amounts.unit(productId) })}</span>
        <input type="text" inputMode="decimal" value={rateText} onChange={(event) => setRateText(event.currentTarget.value)} />
      </label>}
      {kind === 'chosen' && options.map(({ group, count, levels: list }) => (
        <label className="field-row upgrade-group" key={group}><span>{t(`upgrade.group.${group}`)} <small>{number(count)}</small></span>
          <select value={chosen.find(([id]) => id === group)?.[1] ?? ''} onChange={(event) => {
            const { value } = event.currentTarget;
            setLevels(({ [group]: _, ...rest }) => (value ? { ...rest, [group]: Number(value) } : rest));
          }}>
            <option value="">{t('upgrade.keep')}</option>
            {list.map(({ level, prototypeId, isResearched }) => (
              <option key={level} value={level} disabled={!isResearched}>{isResearched ? item(prototypeId) : t('upgrade.notResearched', { name: item(prototypeId) })}</option>
            ))}
          </select>
        </label>
      ))}
      {kind === 'chosen' && !options.length && <p className="small muted">{t('upgrade.none')}</p>}
      {productId !== undefined && <label className="check-option">
        <input type="checkbox" checked={areFeedsRaised} onChange={(event) => setFeedsRaised(event.currentTarget.checked)} />{t('upgrade.feeds')}
        <small>{t('upgrade.feedsHint')}</small>
      </label>}
      {mayBeBase && <GameDataSwitch value={chosenGame} onChange={(id) => {
        setGame(id);
        setSciencePacks(undefined);
      }} />}
      <GameDataProvider value={context}><ResearchLevel packs={sciencePacks} onChange={setSciencePacks} /></GameDataProvider>
      <div className="upgrade-run">
        <button type="submit" className="secondary" disabled={!isReady}>{t('upgrade.run')}</button>
        {state.isRunning && <button type="button" className="link-button" onClick={onStop}>{t('upgrade.stop')}</button>}
      </div>
      <p className="small" role="status">{!state.isRunning ? state.done && resultLine(state.done.upgrade) : state.progress && productId !== undefined
        ? t('upgrade.progress', { count: number(state.progress.count), rate: `${amounts.rate(state.progress.ratePerSecond)} ${amounts.unit(productId)}` }) : t('upgrade.running')}</p>
      {state.failure && <p className="error-text" role="alert">{t('upgrade.failed', { message: state.failure })}</p>}
    </form>
  );
}
