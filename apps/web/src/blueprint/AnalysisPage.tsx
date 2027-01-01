import type { AnalysisDoubt, BaseAnswer, BaseOutput, BlueprintAnalysis, Bottleneck, SiteBlueprint } from '@fbs/engine';
import { encodeBlueprintJson, readSiteBlueprints, sumAmounts } from '@fbs/engine';
import type { ValidationIssue } from '@fbs/ir';
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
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
import { SiteHeader } from '../components/SiteHeader';
import { tabKeys } from '../components/tabKeys';
import { TestRunTab } from '../components/TestRunTab';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { InputList, machineKeys, placeLine, useAmounts } from '../map/BaseSummary';
import { siteResolver } from '../map/MapCanvas';
import { PasteBlueprint } from '../map/PasteBlueprint';
import type { PastedSource } from '../map/PasteBlueprint';
import { PlaceOnMap } from '../map/PlaceOnMap';
import { applyPageMeta } from '../seo/pageEntry';
import '../styles/analysis.css';
import type { PastedSubject } from '../testRun/testRun';
import type { Answers, UpgradeRequest } from './blueprintReader';
import { lacking, MachinesReport } from './MachinesReport';
import { UpgradeForm } from './UpgradeForm';
import { UpgradeReport, useLimitLine, useResultLine } from './UpgradeReport';
import { createAnalysisWorker, useBlueprintAnalysis, useBlueprintUpgrade } from './useBlueprintAnalysis';
import type { UpgradeState } from './useBlueprintAnalysis';

const plainTabs = ['drawing', 'machines', 'materials', 'test'] as const;
const allTabs = [...plainTabs, 'upgrade'] as const;
type Tab = typeof allTabs[number];
const versions = ['before', 'after'] as const;
const noAnswers: Answers = {};
type Picked = SiteBlueprint & { readonly source: PastedSource };
const lanesWorker = new WorkerAnalyzer(() => new Worker(new URL('../analysis/analysis.worker.ts', import.meta.url), { type: 'module' }));

/** Doubts that touch the rates themselves. */
const roughKinds: ReadonlySet<AnalysisDoubt['kind']> = new Set(['mixed', 'recyclers', 'unsettled', 'uncertain', 'loops', 'full']);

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
const isRoughReading = ({ doubts }: BlueprintAnalysis) => doubts.some(({ kind }) => roughKinds.has(kind));

/** The "Analysis" page: what a blueprint made by anybody gives, what it needs and where it is stuck. A separate lazy chunk. */
export default function AnalysisPage({ createWorker = createAnalysisWorker }: { createWorker?: () => Worker }) {
  const { t, locale } = useI18n();
  const [game, setGame] = useState<GameData>();
  const [loadFailure, setLoadFailure] = useState<string>();
  const [picked, setPicked] = useState<Picked>();
  const [answers, setAnswers] = useState<Answers>(noAnswers);
  const [request, setRequest] = useState<UpgradeRequest>();
  const { analysis, isReading, failure } = useBlueprintAnalysis(picked?.blueprint, answers, createWorker);
  const upgrade = useBlueprintUpgrade(picked?.blueprint, answers, request, createWorker);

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

  const pick = (blueprint: SiteBlueprint, source: PastedSource | undefined) => {
    if (!source) return;
    setRequest(undefined);
    setAnswers(noAnswers);
    setPicked({ ...blueprint, source });
  };
  const answerInputs = (ids: readonly string[], answer: BaseAnswer | undefined) => {
    // The upgrade was counted with the old answer.
    setRequest(undefined);
    setAnswers((before) => {
      const next = Object.fromEntries(Object.entries(before).filter(([id]) => !ids.includes(id)));
      if (answer) for (const id of ids) next[id] = answer;
      return next;
    });
  };
  const showExample = () => void import('./exampleBlueprint').then(({ exampleBlueprint }) => {
    const [example] = readSiteBlueprints(exampleBlueprint);
    if (example) pick({ ...example, label: t('analysis.exampleName') }, { text: exampleBlueprint, page: 0, isBook: false });
  });
  const paste = (
    <section className="fields" aria-labelledby="analysis-heading">
      <h2 id="analysis-heading">{t('analysis.heading')}</h2>
      <p className="small muted">{t('analysis.hint')}</p>
      <PasteBlueprint label={t('analysis.paste')} action={t('analysis.read')} onPick={pick} />
      {!picked && <button type="button" className="link-button" onClick={showExample}>{t('analysis.example')}</button>}
      {loadFailure && <p className="error-text" role="alert">{t('game.loadFailed', { message: loadFailure })}</p>}
      {failure && <p className="error-text" role="alert">{t('analysis.failed', { message: failure })}</p>}
      {(isReading || (picked && !game && !loadFailure)) && <p className="small muted" role="status">{t('analysis.reading')}</p>}
    </section>
  );

  return (
    <main className="is-analysis">
      <SiteHeader page="analysis" />
      {picked && analysis && game
        ? <AnalysisView key={analysis.spatial.id} picked={picked} before={analysis} game={game} paste={paste} isReading={isReading} onAnswer={answerInputs}
          upgrade={upgrade} onUpgrade={setRequest} />
        : <div className="workspace">
          <div className="parameters">{paste}</div>
          <div className="result"><div className="analysis-empty">{!isReading && <p className="muted">{t('analysis.empty')}</p>}</div></div>
        </div>}
    </main>
  );
}

function AnalysisView({ picked, before, game, paste, isReading, onAnswer, upgrade: state, onUpgrade }: {
  picked: Picked;
  before: BlueprintAnalysis;
  game: GameData;
  paste: ReactNode;
  isReading: boolean;
  onAnswer: (ids: readonly string[], answer: BaseAnswer | undefined) => void;
  upgrade: UpgradeState;
  onUpgrade: (request: UpgradeRequest | undefined) => void;
}) {
  const { t, item, number, fixed, percent } = useI18n();
  const amounts = useAmounts(game.catalog);
  const limitLine = useLimitLine(before);
  const resultLine = useResultLine(amounts);
  const [chosenTab, setTab] = useState<Tab>('drawing');
  const [version, setVersion] = useState<typeof versions[number]>('before');
  const [focus, setFocus] = useState<DrawingFocus>();
  const { done } = state;
  useEffect(() => {
    setVersion(done ? 'after' : 'before');
    if (done) setTab('upgrade');
  }, [done]);
  const upgrade = done?.upgrade;
  const after = version === 'after' ? upgrade : undefined;
  const analysis = after?.after ?? before;
  const tabs: readonly Tab[] = upgrade ? allTabs : plainTabs;
  const tab = tabs.includes(chosenTab) ? chosenTab : 'drawing';
  const { spatial, reading, power, bottlenecks, machines } = analysis;
  // The form speaks of the blueprint as it was pasted, whichever version is shown.
  const { unknown, doubts, guessed } = before;
  const label = picked.label || t('map.unnamed');

  const context = useMemo(() => ({ game: isOfBaseGame(analysis) ? baseGameData : game }), [analysis, game]);
  const wholeGame = useMemo(() => ({ game }), [game]);
  const mayBeBase = useMemo(() => {
    const isCommon = (id: string) => baseGameData.isKnownId(id) || !game.isKnownId(id);
    return before.spatial.entities.every(({ prototypeId, recipeId }) => isCommon(prototypeId) && (!recipeId || isCommon(recipeId)));
  }, [before, game]);
  const resolve = useMemo(() => siteResolver(game.catalog), [game]);
  const issues = useMemo((): ValidationIssue[] => {
    if (after) {
      const frame = (severity: ValidationIssue['severity'], entityIds: number[]): ValidationIssue[] => (entityIds.length ? [{ code: 'UPGRADE', severity, message: '', entityIds }] : []);
      return [...frame('warning', [...after.names.keys()]), ...frame('error', after.refusals.map(({ entityId }) => entityId))];
    }
    const entityIds = reading.places.flatMap((place) => (place.kind === 'machine' && lacking.has(place.state) ? [place.entityId] : []));
    return entityIds.length ? [{ code: 'STARVING', severity: 'warning', message: '', entityIds }] : [];
  }, [reading, after]);
  const lacks = after ? 0 : issues[0]?.entityIds?.length ?? 0;
  const notes = useMemo(() => new Map(reading.places.map((place) => [place.entityId, [
    ...(place.kind === 'machine' ? [`${t(machineKeys[place.state])} · ${percent(Math.round(place.work * 100) / 100)}`] : []), placeLine(place, amounts.text)
  ].filter(Boolean).join(' · ')])), [reading, amounts, t, percent]);
  // A guess is not an answer of the player: there is nothing to forget.
  const inputs = useMemo(() => before.reading.inputs.map((input) => (guessed.includes(input.id) ? { ...input, status: 'derived' as const } : input)), [before, guessed]);
  // An upgrade is read with the inputs fixed as they were, unless the belts that lead here are raised too.
  const rates: PastedSubject['rates'] = before.reading.inputs.some(({ kind, isRateKnown }) => kind === 'belt' && isRateKnown) ? 'named' : after && !done?.request.areFeedsRaised ? 'before' : undefined;
  const pasted = useMemo(() => ({ source: after?.blueprint ?? picked.blueprint, reading, isGuessed: guessed.length > 0, ...(rates && { rates }) }), [after, picked, reading, rates, guessed]);
  const track = useMemo(() => legendEntries({ ...spatial, entities: [] }), [spatial]);

  const show = (target: DrawingFocus['target']) => {
    setTab('drawing');
    setFocus((last) => ({ layoutId: spatial.id, target, seq: (last?.seq ?? 0) + 1 }));
  };
  const strip = (places: Parameters<typeof sumAmounts>[0]) => sumAmounts(places)
    .map(({ itemId, ratePerSecond }) => ({ itemId, rate: `${amounts.rate(ratePerSecond)} ${amounts.unit(itemId)}` }));
  const products = sumAmounts(reading.outputs);
  const isRough = isRoughReading(analysis);
  const title = products.length ? t(isRough ? 'analysis.makesRough' : 'analysis.makesLine', { items: products.slice(0, 3).map(amounts.text).join(' · ') })
    : t(!machines.length ? 'analysis.noMachines' : machines.every(({ states }) => states['unknown-ground']) ? 'analysis.makesUnknown' : 'analysis.makesNothing');
  const reason = ({ kind, itemId, entityIds, productIds }: Bottleneck) => {
    const own = kind === 'machines' && productIds.includes(itemId);
    const key = own ? 'analysis.bottleneck.machinesOwn' as const : `analysis.bottleneck.${kind}` as const;
    return t(key, { products: productIds.map(item).join(', '), item: item(itemId), count: number(entityIds.length) });
  };

  return (
    <div className="workspace">
      <div className="parameters">
        {paste}
        <section className="fields more" aria-labelledby="analysis-result-heading">
          <h2 id="analysis-result-heading">{label}</h2>
          <p className="small muted">{t('map.baseFacts', { width: number(spatial.width), height: number(spatial.height), count: number(picked.blueprint.entities?.length ?? 0) })}</p>
          {lacks > 0 && <p className="small warning-text">{t('analysis.framed', { count: number(lacks) })}</p>}
          <InputList title={t('analysis.inputs')} reading={{ inputs }} guessed={new Set(guessed)} amounts={amounts} onAnswer={onAnswer}
            onShow={({ tx, ty }) => show({ tile: { tx, ty } })} />
          {before.reading.outputs.length > 0 && <Fold name={t('analysis.outputs')} value={number(before.reading.outputs.length)}>
            <ul className="map-inputs">{before.reading.outputs.map((output) => (
              <li key={output.id} className="map-input-head">
                <button type="button" className="link-button" title={t('analysis.show')} onClick={() => show({ tile: { tx: output.tx, ty: output.ty } })}>{t(outputKeys[output.kind])}</button>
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
          <UpgradeForm key={mayBeBase ? 'base' : 'space-age'} analysis={before} game={game} mayBeBase={mayBeBase} amounts={amounts} state={state} isReading={isReading}
            onCalculate={(wanted) => onUpgrade({ ...wanted, before, source: picked.source })} onStop={() => onUpgrade(undefined)} />
        </section>
      </div>

      <GameDataProvider value={context}>
        <div className="result" aria-busy={isReading}>
          <section className="workbench" aria-label={t('workbench.label')}>
            <div className="workspace-tabs" role="tablist" aria-label={t('tabs.label')}>
              {tabs.map((id) => (
                <button key={id} id={`tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`analysis-${id}`} tabIndex={tab === id ? 0 : -1}
                  onClick={() => setTab(id)} onKeyDown={tabKeys(tabs, tab, setTab)}>{t(id === 'test' ? 'tabs.test' : `analysis.tab.${id}`)}</button>
              ))}
            </div>
            {upgrade && tab !== 'upgrade' && <div className="upgrade-versions">
              <div className="mode-switch" role="radiogroup" aria-label={t('upgrade.view')}>
                {versions.map((id) => <label key={id}><input type="radio" name="upgrade-version" checked={version === id} onChange={() => setVersion(id)} />{t(`upgrade.${id}`)}</label>)}
              </div>
              {after && tab === 'drawing' && <p className="small muted">
                {t(after.names.size ? 'upgrade.framed' : 'upgrade.framedNone', { count: number(after.names.size) })}
                {after.refusals.length > 0 && ` ${t('upgrade.framedRefused', { count: number(after.refusals.length) })}`}
              </p>}
            </div>}
            <div id="analysis-drawing" role="tabpanel" aria-labelledby="tab-drawing" hidden={tab !== 'drawing'}>
              {tab === 'drawing' && <Drawing blueprint={spatial} issues={issues} compact name={label} caption={[label]} analyzer={lanesWorker}
                resolveEntity={resolve} noteOf={(id) => notes.get(id)} {...(focus && { focus })} />}
            </div>
            <div id="analysis-machines" className="analysis-panel" role="tabpanel" aria-labelledby="tab-machines" hidden={tab !== 'machines'}>
              {tab === 'machines' && <div className="reports"><MachinesReport analysis={analysis} amounts={amounts} onShow={(entityIds) => show({ entityIds })} /></div>}
            </div>
            <div id="analysis-materials" className="analysis-panel" role="tabpanel" aria-labelledby="tab-materials" hidden={tab !== 'materials'}>
              {tab === 'materials' && <div className="reports">
                <dl className="stats">
                  <div><dt>{t('analysis.size')}</dt><dd>{t('drawing.size', { width: number(spatial.width), height: number(spatial.height) })}</dd></div>
                  <div><dt>{t('analysis.power')}</dt><dd>{t('metrics.megawatts', { value: fixed(power.needsMW, 2) })}</dd></div>
                  {power.givesMW > 0 && <div><dt>{t('analysis.powerGiven')}</dt><dd>{t('metrics.megawatts', { value: fixed(power.givesMW, 2) })}</dd></div>}
                  {track.map(({ prototypeId, count }) => <div key={prototypeId}><dt>{item(prototypeId)}</dt><dd>{number(count)}</dd></div>)}
                </dl>
                <MaterialsReport layouts={[spatial]} active={spatial} singleDrawing />
              </div>}
            </div>
            <div id="analysis-test" className="analysis-panel" role="tabpanel" aria-labelledby="tab-test" hidden={tab !== 'test'}>
              {/* The reading was made with the larger data set, so the run has to take it too. */}
              <GameDataProvider value={wholeGame}>
                <TestRunTab isOpen={tab === 'test'} blueprint={spatial} pasted={pasted} onShow={show} />
              </GameDataProvider>
            </div>
            {done && <div id="analysis-upgrade" className="analysis-panel" role="tabpanel" aria-labelledby="tab-upgrade" hidden={tab !== 'upgrade'}>
              {tab === 'upgrade' && <div className="reports"><UpgradeReport upgrade={done.upgrade} request={done.request} before={before} isRough={isRoughReading(before) || isRoughReading(done.upgrade.after)} amounts={amounts} onShow={(target) => {
                setVersion('after');
                show(target);
              }} /></div>}
            </div>}
          </section>
          <FlowStrip bring={strip(reading.inputs.filter(({ kind }) => kind !== 'drills'))} get={strip(reading.outputs)} />
          <div className="result-bar">
            <StatusLine {...(isRough && { tone: 'warning' as const })} title={after && !after.names.size ? resultLine(after) : after && products.length ? t(isRough ? 'upgrade.makesRough' : 'upgrade.makesLine', { items: products.slice(0, 3).map(amounts.text).join(' · ') }) : title}>
              {after && done ? <p className="small muted">{limitLine(after, done.request.areFeedsRaised)}</p>
                : bottlenecks.slice(0, 2).map((entry) => <p key={entry.productIds.join()} className="small muted">{reason(entry)}</p>)}
              {after && done && after.names.size > 0 && <LongStringNote text={done.text} />}
            </StatusLine>
            <PlaceOnMap text={() => encodeBlueprintJson({ blueprint: after?.blueprint ?? picked.blueprint })} pages={[{ ...spatial, label }]} />
            {after && done && after.names.size > 0 && <CopyMain next text={done.text} file={picked.source.isBook ? 'book' : 'upgrade'} label={t(picked.source.isBook ? 'upgrade.copyBook' : 'upgrade.copy')} done={picked.source.isBook ? 'copy.bookDone' : 'copy.drawingDone'} />}
          </div>
        </div>
      </GameDataProvider>
    </div>
  );
}
