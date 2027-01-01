import type { BaseAnswer, BaseOutput, BlueprintAnalysis, Bottleneck, SiteBlueprint } from '@fbs/engine';
import { encodeBlueprintJson, isBeyondModel, isRoughAnalysis, lackingMachines, readSiteBlueprints, sumAmounts } from '@fbs/engine';
import type { ValidationIssue } from '@fbs/ir';
import { useEffect, useMemo, useRef, useState } from 'react';
import { WorkerAnalyzer } from '../analysis/workerAnalyzer';
import { GameDataProvider } from '../catalog/GameDataContext';
import { baseGameData, loadGameData } from '../catalog/gameData';
import type { GameData } from '../catalog/gameData';
import { Drawing } from '../components/Drawing';
import type { DrawingFocus } from '../components/drawingTypes';
import { legendEntries } from '../components/DrawingLegend';
import { Fold } from '../components/Fold';
import { MaterialsReport } from '../components/MaterialsReport';
import { CopyMain, FlowStrip, LongStringNote, StatusLine } from '../components/ResultParts';
import { showResultOnPhone } from '../components/showResult';
import { SiteHeader } from '../components/SiteHeader';
import { tabKeys } from '../components/tabKeys';
import { TestRunTab } from '../components/TestRunTab';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { useLabelText } from '../i18n/useLabelText';
import { InputList, machineKeys, placeLine, useAmounts } from '../map/BaseSummary';
import { siteResolver } from '../map/MapCanvas';
import { pageLabels, PasteBlueprint } from '../map/PasteBlueprint';
import type { PastedSource } from '../map/PasteBlueprint';
import { PlaceOnMap } from '../map/PlaceOnMap';
import { applyPageMeta } from '../seo/pageEntry';
import '../styles/analysis.css';
import type { PastedSubject } from '../testRun/testRun';
import type { Answers, UpgradeRequest } from './blueprintReader';
import { loadAnalysis, saveAnalysis } from './lastAnalysis';
import type { LastAnalysis, UpgradeWish } from './lastAnalysis';
import { MachinesReport } from './MachinesReport';
import { UpgradeForm } from './UpgradeForm';
import { UpgradeReport, useLimitLine, useResultLine } from './UpgradeReport';
import { createAnalysisWorker, useBlueprintAnalysis, useBlueprintUpgrade } from './useBlueprintAnalysis';
import type { UpgradeState } from './useBlueprintAnalysis';

const plainTabs = ['drawing', 'machines', 'materials', 'test'] as const;
const allTabs = [...plainTabs, 'upgrade'] as const;
type Tab = typeof allTabs[number];
const versions = ['before', 'after'] as const;
const noAnswers: Answers = {};
/** The blueprint on the page, with everything else its string holds. */
type Picked = SiteBlueprint & { readonly source: PastedSource; readonly pages: readonly SiteBlueprint[] };
interface View {
  readonly tab: Tab;
  /** Which of the two blueprints of an upgrade is shown. */
  readonly version: typeof versions[number];
  readonly focus?: DrawingFocus;
}
const firstView: View = { tab: 'drawing', version: 'before' };
const lanesWorker = new WorkerAnalyzer(() => new Worker(new URL('../analysis/analysis.worker.ts', import.meta.url), { type: 'module' }));

const outputKeys: Readonly<Record<BaseOutput['kind'], MessageKey>> = {
  belt: 'map.input.belt', chest: 'map.input.chest', train: 'map.input.train', robots: 'map.input.robots', fluid: 'map.input.fluid', machine: 'analysis.output.machine'
};

/** A blueprint of the base game costs what it costs there, even though it was read with the larger data set. */
const isOfBaseGame = ({ spatial, unknown }: BlueprintAnalysis) => !unknown.size && spatial.entities.every(({ prototypeId, recipeId }) => {
  try {
    baseGameData.catalog.getEntity(prototypeId);
    return !recipeId || baseGameData.isKnownId(recipeId);
  } catch {
    return false;
  }
});

/** The blueprint this tab had before. */
function restore() {
  const last = loadAnalysis();
  if (!last) return undefined;
  try {
    const { text, page, label, answers, upgrade, isNew = false } = last;
    const pages = readSiteBlueprints(text);
    const chosen = pages[page];
    return chosen && { picked: { ...chosen, ...(label && { label }), pages, source: { text, page, isBook: pages.length > 1 } }, answers, upgrade, isNew };
  } catch {
    return undefined;
  }
}

/** The "Analysis" page: what a blueprint made by anybody gives, what it needs and where it is stuck. A separate lazy chunk. */
export default function AnalysisPage({ createWorker = createAnalysisWorker }: { createWorker?: () => Worker }) {
  const { t, locale } = useI18n();
  const labelOf = useLabelText();
  const [game, setGame] = useState<GameData>();
  const [loadFailure, setLoadFailure] = useState<string>();
  const [restored] = useState(restore);
  const [picked, setPicked] = useState<Picked | undefined>(restored?.picked);
  const [answers, setAnswers] = useState(restored?.answers ?? noAnswers);
  const [wish, setWish] = useState(restored?.upgrade);
  const [view, setView] = useState(firstView);
  const { analysis, isReading, failure } = useBlueprintAnalysis(picked?.blueprint, answers, createWorker);
  const request = useMemo((): UpgradeRequest | undefined => picked && analysis && !isReading && wish ? { ...wish, before: analysis, source: picked.source } : undefined,
    [picked, analysis, isReading, wish]);
  const upgrade = useBlueprintUpgrade(picked?.blueprint, answers, request, createWorker);
  const { done } = upgrade;
  const shown = picked && analysis && game ? { picked, before: analysis, game, isReading, upgrade } : undefined;
  /** The player has just asked for this blueprint or this upgrade. */
  const isAwaited = useRef(restored?.isNew ?? false);

  useEffect(() => {
    applyPageMeta('analysis', locale);
  }, [locale]);

  useEffect(() => {
    let live = true;
    loadGameData('space-age').then((loaded) => live && setGame(loaded), (error: unknown) => live && setLoadFailure(String(error)));
    return () => {
      live = false;
    };
  }, []);

  const isSettled = Boolean(shown) && !isReading && !upgrade.isRunning;
  const last = useMemo((): LastAnalysis | undefined => picked && { text: picked.source.text, page: picked.source.page, label: picked.label, answers, ...(wish && { upgrade: wish }) },
    [picked, answers, wish]);
  const latest = useRef(last);
  latest.current = last;
  // A blueprint is kept only once its answer is on the page: one that breaks the page must not break it after every reload.
  useEffect(() => {
    saveAnalysis(undefined);
  }, [picked]);
  useEffect(() => {
    if (isSettled) saveAnalysis(last);
  }, [isSettled, last]);
  // Leaving while it is still being read is not a failure; a phone may close a hidden page without `pagehide`.
  useEffect(() => {
    const save = () => saveAnalysis(latest.current);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') save();
    };
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    setView((before) => ({ ...before, version: done ? 'after' : 'before', ...(done && { tab: 'upgrade' as const }) }));
  }, [done]);

  const isAnswered = isSettled && (!wish || Boolean(done));
  useEffect(() => {
    if (!isAnswered || !isAwaited.current) return;
    isAwaited.current = false;
    showResultOnPhone();
  }, [isAnswered, done]);

  const pick = (pages: readonly SiteBlueprint[], text: string, page = 0) => {
    isAwaited.current = true;
    setWish(undefined);
    setAnswers(noAnswers);
    setView(firstView);
    setPicked({ ...pages[page]!, pages, source: { text, page, isBook: pages.length > 1 } });
  };
  const answerInputs = (ids: readonly string[], answer: BaseAnswer | undefined) => {
    // The upgrade was counted with the old answer.
    setWish(undefined);
    setAnswers((before) => {
      const next = Object.fromEntries(Object.entries(before).filter(([id]) => !ids.includes(id)));
      if (answer) for (const id of ids) next[id] = answer;
      return next;
    });
  };
  const showExample = () => void import('./exampleBlueprint').then(({ exampleBlueprint }) => {
    const [example] = readSiteBlueprints(exampleBlueprint);
    if (example) pick([{ ...example, label: t('analysis.exampleName') }], exampleBlueprint);
  });
  const show = (layoutId: string) => (target: DrawingFocus['target']) =>
    setView(({ version, focus }) => ({ version, tab: 'drawing', focus: { layoutId, target, seq: (focus?.seq ?? 0) + 1 } }));

  return (
    <main className="is-analysis">
      <SiteHeader page="analysis" />
      <div className="workspace">
        <div className="parameters">
          {/* One place with and without a result: what is wrong with a new string is said after the old result has gone. */}
          <section className="fields" aria-labelledby="analysis-heading">
            <h2 id="analysis-heading">{t('analysis.heading')}</h2>
            <p className="small muted">{t('analysis.hint')}</p>
            <PasteBlueprint label={t('analysis.paste')} onRead={pick} onFail={() => setPicked(undefined)} />
            {picked?.source.isBook && <label className="field-row"><span>{t('map.paste.page')}</span>
              <select value={picked.source.page} onChange={(event) => pick(picked.pages, picked.source.text, Number(event.currentTarget.value))}>
                {pageLabels(picked.pages).map((label, i) => <option key={i} value={i}>{labelOf(label)}</option>)}
              </select>
            </label>}
            {!picked && <button type="button" className="link-button" onClick={showExample}>{t('analysis.example')}</button>}
            {loadFailure && <p className="error-text" role="alert">{t('game.loadFailed', { message: loadFailure })}</p>}
            {failure && <p className="error-text" role="alert">{t('analysis.failed', { message: failure })}</p>}
            {(isReading || (picked && !game && !loadFailure)) && <p className="small muted" role="status">{t('analysis.reading')}</p>}
          </section>
          {shown && <AnalysisForms {...shown} isUpgradeShown={view.version === 'after' && Boolean(done)} onAnswer={answerInputs} onShow={show(shown.before.spatial.id)}
            {...(shown.picked === restored?.picked && restored?.upgrade && { first: restored.upgrade })} onUpgrade={(wanted) => {
              isAwaited.current = Boolean(wanted);
              setWish(wanted);
            }} />}
        </div>
        {shown ? <AnalysisResult {...shown} view={view} onView={(change) => setView((before) => ({ ...before, ...change }))} onShow={show(shown.before.spatial.id)} />
          : <div className="result"><div className="analysis-empty">{!isReading && <p className="muted">{t('analysis.empty')}</p>}</div></div>}
      </div>
    </main>
  );
}

interface ShownProps {
  picked: Picked;
  before: BlueprintAnalysis;
  game: GameData;
  isReading: boolean;
  upgrade: UpgradeState;
  onShow: (target: DrawingFocus['target']) => void;
}

/** The side panel under the field: inputs, outputs, how exact the numbers are and the upgrade. It speaks of the blueprint as it was pasted. */
function AnalysisForms({ picked, before, game, isReading, upgrade, first, isUpgradeShown, onAnswer, onShow, onUpgrade }: ShownProps & {
  /** The upgrade this tab had before: the form begins with it. */
  first?: UpgradeWish;
  isUpgradeShown: boolean;
  onAnswer: (ids: readonly string[], answer: BaseAnswer | undefined) => void;
  onUpgrade: (wish: UpgradeWish | undefined) => void;
}) {
  const { t, number } = useI18n();
  const labelOf = useLabelText();
  const amounts = useAmounts(game.catalog);
  const { spatial, reading, unknown, doubts, guessed } = before;
  const mayBeBase = useMemo(() => {
    const isCommon = (id: string) => baseGameData.isKnownId(id) || !game.isKnownId(id);
    return spatial.entities.every(({ prototypeId, recipeId }) => isCommon(prototypeId) && (!recipeId || isCommon(recipeId)));
  }, [spatial, game]);
  const lacks = useMemo(() => (isUpgradeShown ? 0 : lackingMachines(before).length), [before, isUpgradeShown]);
  // A guess is not an answer of the player: there is nothing to forget.
  const inputs = useMemo(() => reading.inputs.map((input) => (guessed.includes(input.id) ? { ...input, status: 'derived' as const } : input)), [reading, guessed]);

  return <>
    <section className="fields more" aria-labelledby="analysis-result-heading">
      <h2 id="analysis-result-heading">{labelOf(picked.label)}</h2>
      <p className="small muted">{t('map.baseFacts', { width: number(spatial.width), height: number(spatial.height), count: number(picked.blueprint.entities?.length ?? 0) })}</p>
      {lacks > 0 && <p className="small warning-text">{t('analysis.framed', { count: number(lacks) })}</p>}
      <InputList title={t('analysis.inputs')} reading={{ inputs }} guessed={new Set(guessed)} amounts={amounts} onAnswer={onAnswer}
        onShow={({ tx, ty }) => onShow({ tile: { tx, ty } })} />
      {reading.outputs.length > 0 && <Fold name={t('analysis.outputs')} value={number(reading.outputs.length)}>
        <ul className="map-inputs">{reading.outputs.map((output) => (
          <li key={output.id} className="map-input-head">
            <button type="button" className="link-button" title={t('analysis.show')} onClick={() => onShow({ tile: { tx: output.tx, ty: output.ty } })}>{t(outputKeys[output.kind])}</button>
            <span>{output.amounts.map(amounts.text).join(' · ')}</span>
          </li>
        ))}</ul>
      </Fold>}
      <Fold name={t('analysis.accuracy')} value={doubts.length ? <span className="warning-text">{t('analysis.doubtCount', { count: number(doubts.length) })}</span> : undefined}
        {...(doubts.length && { open: true })}>
        <ul className="issues small">{doubts.map(({ kind, count }) => (
          <li key={kind} className="warning-text">{t(`analysis.doubt.${kind}`, { count: number(count), names: [...unknown.keys()].slice(0, 4).join(', ') })}</li>
        ))}</ul>
        <p className="small muted">{t('analysis.accuracyNote')}</p>
      </Fold>
    </section>
    <section className="fields more" aria-labelledby="upgrade-heading">
      <h2 id="upgrade-heading">{t('upgrade.heading')}</h2>
      <UpgradeForm key={String(mayBeBase)} analysis={before} game={game} mayBeBase={mayBeBase} amounts={amounts} state={upgrade} isReading={isReading}
        {...(first && { first })} onCalculate={onUpgrade} onStop={() => onUpgrade(undefined)} />
    </section>
  </>;
}

/** The drawing with its tabs, what goes in and out, and the answer in one line: before the upgrade or after it. */
function AnalysisResult({ picked, before, game, isReading, upgrade: { done }, view: { tab: chosenTab, version, focus }, onView, onShow }: ShownProps & {
  view: View;
  onView: (change: Partial<View>) => void;
}) {
  const { t, item, number, fixed, percent } = useI18n();
  const labelOf = useLabelText();
  const amounts = useAmounts(game.catalog);
  const limitLine = useLimitLine(before);
  const resultLine = useResultLine(amounts);
  const upgrade = done?.upgrade;
  const after = version === 'after' ? upgrade : undefined;
  const analysis = after?.after ?? before;
  const tabs: readonly Tab[] = upgrade ? allTabs : plainTabs;
  const tab = tabs.includes(chosenTab) ? chosenTab : 'drawing';
  const setTab = (next: Tab) => onView({ tab: next });
  const { spatial, reading, power, bottlenecks, machines, doubts } = analysis;
  const { guessed } = before;
  const label = labelOf(picked.label);

  // On a phone the row of tabs scrolls, and a tab that opens by itself may lie off the screen.
  const tabList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = tabList.current;
    const chosen = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (list && chosen) list.scrollLeft = chosen.offsetLeft - list.offsetLeft - (list.clientWidth - chosen.offsetWidth) / 2;
  }, [tab]);

  /** Saved files are named after the ID. */
  const drawn = useMemo(() => ({ ...spatial, id: label }), [spatial, label]);
  const context = useMemo(() => ({ game: isOfBaseGame(analysis) ? baseGameData : game }), [analysis, game]);
  const wholeGame = useMemo(() => ({ game }), [game]);
  const resolve = useMemo(() => siteResolver(game.catalog), [game]);
  const issues = useMemo((): ValidationIssue[] => {
    const frame = (code: string, severity: ValidationIssue['severity'], entityIds: number[]): ValidationIssue[] => (entityIds.length ? [{ code, severity, message: '', entityIds }] : []);
    return after ? [...frame('UPGRADE', 'warning', [...after.names.keys()]), ...frame('UPGRADE', 'error', after.refusals.map(({ entityId }) => entityId))]
      : frame('STARVING', 'warning', lackingMachines(analysis));
  }, [analysis, after]);
  const notes = useMemo(() => new Map(reading.places.map((place) => [place.entityId, [
    ...(place.kind === 'machine' ? [`${t(machineKeys[place.state])} · ${percent(Math.round(place.work * 100) / 100)}`] : []), placeLine(place, amounts.text)
  ].filter(Boolean).join(' · ')])), [reading, amounts, t, percent]);
  // An upgrade is read with the inputs fixed as they were, unless the belts that lead here are raised too.
  const rates: PastedSubject['rates'] = before.reading.inputs.some(({ kind, isRateKnown }) => kind === 'belt' && isRateKnown) ? 'named' : after && !done?.request.areFeedsRaised ? 'before' : undefined;
  /** Why no rate could be worked out. */
  const beyond = isBeyondModel(analysis) ? doubts.find(({ kind }) => kind === 'robots' || kind === 'platform') : undefined;
  /** The run cannot follow these either, and nothing leaves a mall. */
  const unfit = (beyond ?? doubts.find(({ kind }) => kind === 'mall'))?.kind as PastedSubject['unfit'];
  const pasted = useMemo(() => ({ source: after?.blueprint ?? picked.blueprint, reading, isGuessed: guessed.length > 0, ...(rates && { rates }), ...(unfit && { unfit }) }),
    [after, picked, reading, rates, guessed, unfit]);
  const track = useMemo(() => legendEntries({ ...spatial, entities: [] }), [spatial]);

  const strip = (places: Parameters<typeof sumAmounts>[0]) => sumAmounts(places)
    .map(({ itemId, ratePerSecond }) => ({ itemId, rate: `${amounts.rate(ratePerSecond)} ${amounts.unit(itemId)}` }));
  const products = sumAmounts(reading.outputs);
  const isRough = isRoughAnalysis(analysis);
  const title = products.length ? t(isRough ? 'analysis.makesRough' : 'analysis.makesLine', { items: products.slice(0, 3).map(amounts.text).join(' · ') })
    : !beyond && power.givesMW > power.needsMW ? t('analysis.makesPower', { value: number(power.givesMW) })
    : t(!machines.length ? 'analysis.noMachines' : beyond ? 'analysis.makesBeyond'
      : machines.every(({ states }) => states['unknown-ground']) ? 'analysis.makesUnknown' : 'analysis.makesNothing');
  const reason = ({ kind, itemId, entityIds, productIds }: Bottleneck) => {
    const own = kind === 'machines' && productIds.includes(itemId);
    const key = own ? 'analysis.bottleneck.machinesOwn' as const : `analysis.bottleneck.${kind}` as const;
    return t(key, { products: productIds.map(item).join(', '), item: item(itemId), count: number(entityIds.length) });
  };

  return (
    <GameDataProvider value={context}>
      <div className="result" aria-busy={isReading}>
        <section className="workbench" aria-label={t('workbench.label')}>
          <div className="workspace-tabs" role="tablist" ref={tabList} aria-label={t('tabs.label')}>
            {tabs.map((id) => (
              <button key={id} id={`tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`analysis-${id}`} tabIndex={tab === id ? 0 : -1}
                onClick={() => setTab(id)} onKeyDown={tabKeys(tabs, tab, setTab)}>{t(id === 'test' ? 'tabs.test' : `analysis.tab.${id}`)}</button>
            ))}
          </div>
          {upgrade && tab !== 'upgrade' && <div className="upgrade-versions">
            <div className="mode-switch" role="radiogroup" aria-label={t('upgrade.view')}>
              {versions.map((id) => <label key={id}><input type="radio" name="upgrade-version" checked={version === id} onChange={() => onView({ version: id })} />{t(`upgrade.${id}`)}</label>)}
            </div>
            {after && tab === 'drawing' && <p className="small muted">
              {t(after.names.size ? 'upgrade.framed' : 'upgrade.framedNone', { count: number(after.names.size) })}
              {after.refusals.length > 0 && ` ${t('upgrade.framedRefused', { count: number(after.refusals.length) })}`}
            </p>}
          </div>}
          <div id="analysis-drawing" role="tabpanel" aria-labelledby="tab-drawing" hidden={tab !== 'drawing'}>
            {tab === 'drawing' && <Drawing blueprint={drawn} issues={issues} compact name={label} caption={[label]} analyzer={lanesWorker}
              resolveEntity={resolve} noteOf={(id) => notes.get(id)} {...(focus && { focus: { ...focus, layoutId: label } })} />}
          </div>
          <div id="analysis-machines" className="analysis-panel" role="tabpanel" aria-labelledby="tab-machines" hidden={tab !== 'machines'}>
            {tab === 'machines' && <div className="reports"><MachinesReport analysis={analysis} amounts={amounts} onShow={(entityIds) => onShow({ entityIds })} /></div>}
          </div>
          <div id="analysis-materials" className="analysis-panel" role="tabpanel" aria-labelledby="tab-materials" hidden={tab !== 'materials'}>
            {tab === 'materials' && <div className="reports">
              <dl className="stats">
                <div><dt>{t('analysis.size')}</dt><dd>{t('drawing.size', { width: number(spatial.width), height: number(spatial.height) })}</dd></div>
                <div><dt>{t('analysis.power')}</dt><dd>{t('metrics.megawatts', { value: fixed(power.needsMW, 2) })}</dd></div>
                {power.givesMW > 0 && <div><dt>{t('analysis.powerGiven')}</dt><dd>{t('metrics.megawatts', { value: fixed(power.givesMW, 2) })}</dd></div>}
                {track.map(({ prototypeId, count }) => <div key={prototypeId}><dt>{item(prototypeId)}</dt><dd>{number(count)}</dd></div>)}
              </dl>
              <MaterialsReport layouts={[drawn]} active={drawn} singleDrawing />
            </div>}
          </div>
          <div id="analysis-test" className="analysis-panel" role="tabpanel" aria-labelledby="tab-test" hidden={tab !== 'test'}>
            {/* The reading was made with the larger data set, so the run has to take it too. */}
            <GameDataProvider value={wholeGame}>
              <TestRunTab isOpen={tab === 'test'} blueprint={spatial} pasted={pasted} onShow={onShow} />
            </GameDataProvider>
          </div>
          {done && <div id="analysis-upgrade" className="analysis-panel" role="tabpanel" aria-labelledby="tab-upgrade" hidden={tab !== 'upgrade'}>
            {tab === 'upgrade' && <div className="reports"><UpgradeReport upgrade={done.upgrade} request={done.request} before={before} isRough={isRoughAnalysis(before) || isRoughAnalysis(done.upgrade.after)} amounts={amounts} onShow={(target) => {
              onView({ version: 'after' });
              onShow(target);
            }} /></div>}
          </div>}
        </section>
        <FlowStrip bring={strip(reading.inputs.filter(({ kind }) => kind !== 'drills'))} get={strip(reading.outputs)} />
        <div className="result-bar">
          <StatusLine {...(isRough && { tone: 'warning' as const })} title={after && !after.names.size ? resultLine(after) : after && products.length ? t(isRough ? 'upgrade.makesRough' : 'upgrade.makesLine', { items: products.slice(0, 3).map(amounts.text).join(' · ') }) : title}>
            {after && done ? <p className="small muted">{limitLine(after, done.request.areFeedsRaised)}</p>
              : beyond ? <p className="small muted">{t(`analysis.doubt.${beyond.kind}`, { count: number(beyond.count) })}</p> : bottlenecks.slice(0, 2).map((entry) => <p key={entry.productIds.join()} className="small muted">{reason(entry)}</p>)}
            {after && done && after.names.size > 0 && <LongStringNote text={done.text} />}
          </StatusLine>
          <PlaceOnMap text={() => encodeBlueprintJson({ blueprint: after?.blueprint ?? picked.blueprint })} pages={[{ ...spatial, label }]} />
          {after && done && after.names.size > 0 && <CopyMain next text={done.text} file={picked.source.isBook ? 'book' : 'upgrade'} label={t(picked.source.isBook ? 'upgrade.copyBook' : 'upgrade.copy')} done={picked.source.isBook ? 'copy.bookDone' : 'copy.drawingDone'} />}
        </div>
      </div>
    </GameDataProvider>
  );
}
