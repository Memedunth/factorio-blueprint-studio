import type { BlueprintMetrics, ConstraintDiagnostic, FactoryGraphNode } from '@fbs/engine';
import type { BlueprintQualityMetrics, PipelineTrace, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { IGameDataCatalog } from '@fbs/ir';
import type { FreshnessState } from '../analysis/useFreshness';
import { catalog } from '../catalog/gameCatalog';
import { useGameData } from '../catalog/GameDataContext';
import { useGameAssets } from '../graphics/GameAssets';
import { spoilageBlocksOf } from '../catalog/spoilage';
import type { SpoilageBlock } from '../catalog/spoilage';
import type { GenerationPreliminary, GenerationResult, StandRun } from '../generation/types';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { localizedConstraintCodes } from '../reports/constraints';
import { drawingMetrics } from '../reports/drawingMetrics';
import { localizedSurfaceCodes } from '../reports/surface';
import type { SurfaceNote } from '../reports/surface';
import type { MineOffer, SurfaceFix, SurfaceFixes } from '../reports/surfaceAdvice';
import { issueLocation } from '../reports/issueLocation';
import { issueText } from '../reports/issueText';
import { BrokenBlueprint } from './BrokenBlueprint';
import { useBlockName } from './useBlockName';
import { ConstraintNotes } from './ConstraintNotes';
import { GameIcon } from './GameIcon';
import { StartSeedNotes } from './StartSeedNotes';
import { SurfaceNotes } from './SurfaceNotes';
import { stopsFromSpoilage } from '../analysis/freshnessCache';
import type { CheckedFix } from '../generation/useCheckedFixes';
import type { ShowOnDrawing } from './drawingTypes';
import { OpenInAnalysis } from '../blueprint/OpenInAnalysis';
import { PlaceOnMap } from '../map/PlaceOnMap';
import { Fold } from './Fold';
import { shortRate } from './reportFormat';
import { ReadyStatusContext } from './ImprovementStatus';
import type { ReadyStatus } from './ImprovementStatus';
import { useSwapFocus } from './useSwapFocus';
import { CopyLink, CopyMain, CopyPiece, FlowStrip, LongStringNote, PieceStrip, Sheet, StatusLine } from './ResultParts';

type Flow = PipelineTrace['graph']['rawInputs'][number];

/**
 * What the blueprint, graph and result panel show for the chosen block. A preliminary blueprint has only the
 * artifact: graph, quality report and diagnostics appear with the final result.
 */
export function useResultView(
  result: GenerationResult | GenerationPreliminary | undefined, activeId: string | undefined, source: IGameDataCatalog = catalog
) {
  const artifact = result?.kind === 'success' || result?.kind === 'preliminary' ? result.artifact : undefined;
  const layouts = useMemo(() => result?.kind === 'failure' ? result.layouts : artifact?.blocks.map(({ spatial }) => spatial),
    [result, artifact]);
  const active = layouts?.find(({ id }) => id === activeId) ?? layouts?.[0];
  // One factory blueprint: by the fast path id or by the artifact's single-block mode (layout strategy),
  // otherwise the panel would show the metrics of the plan's first block instead of the whole blueprint.
  const singleDrawing = active?.id === 'compact-factory' || active?.id === 'main-bus'
    || (artifact?.blocks.length === 1 && (artifact.mode === 'compact-factory' || artifact.mode === 'main-bus'));
  const blockNodes = (result?.kind === 'preliminary' ? undefined : result?.factoryGraph)?.nodes.filter((node): node is Extract<FactoryGraphNode, { kind: 'block' }> => node.kind === 'block');
  const singleMetrics = useMemo(() => active && singleDrawing ? drawingMetrics(active, source) : undefined, [active, singleDrawing, source]);
  const quality = result?.kind === 'success' ? result.quality : undefined;
  const plan = result?.kind === 'preliminary' ? undefined : result?.trace?.plan;
  // Spoilage steps by plan block ID and by blueprint ID.
  const spoilage = useMemo(() => spoilageBlocksOf(plan, source), [plan, source]);
  const activeBlockId = blockNodes?.find(({ layoutId }) => layoutId === active?.id)?.blockId ?? active?.id;
  return {
    artifact, layouts, active, singleDrawing, spoilage,
    activeSpoilage: activeBlockId === undefined || singleDrawing ? undefined : spoilage.get(activeBlockId),
    factory: result?.kind === 'preliminary' ? undefined : result?.factoryGraph,
    activeMetrics: singleMetrics ?? blockNodes?.find(({ layoutId }) => layoutId === active?.id)?.metrics,
    activeQuality: singleDrawing ? quality?.factory : active && quality?.blocks[active.id],
    activeExport: artifact?.blocks.find(({ spatial }) => spatial.id === active?.id),
    machines: blockNodes?.reduce((sum, { metrics }) => sum + metrics.machineCount, 0),
    trace: result?.kind === 'preliminary' ? undefined : result?.trace,
    standRun: result?.kind === 'success' ? result.standRun : undefined
  };
}

export type ResultView = ReturnType<typeof useResultView>;

/** How many errors and warnings the blueprint has together with the freshness check. */
function countIssues(trace: PipelineTrace, freshness?: FreshnessState) {
  const issues = freshness?.status === 'done' ? [...trace.issues, ...freshness.issues] : trace.issues;
  const errors = issues.filter(({ severity }) => severity === 'error').length;
  return { issues, errors, warnings: issues.length - errors };
}

/** "Bring / You get": the factory's raw materials and its targets. */
function Flows({ trace }: { trace: PipelineTrace }) {
  const rate = useRateText();
  const outputs = new Map<string, Flow>();
  for (const { toNodeId, itemId, isFluid, ratePerSec } of trace.graph.edges) {
    if (toNodeId !== 'FINAL_OUTPUT') continue;
    outputs.set(itemId, { itemId, isFluid, ratePerSec: (outputs.get(itemId)?.ratePerSec ?? 0) + ratePerSec });
  }
  const rates = (flows: Iterable<Flow>) => [...flows].map(({ itemId, ratePerSec }) => ({ itemId, rate: rate(itemId, ratePerSec) }));
  return <FlowStrip bring={rates(trace.graph.rawInputs)} get={rates(outputs.values())} />;
}

/** Blueprint diagnostics; a line with a location shows it on the blueprint. */
function IssueList({ issues, layouts, onShow }: { issues: readonly ValidationIssue[]; layouts?: readonly SpatialBlueprintIR[]; onShow: ShowOnDrawing }) {
  const i18n = useI18n();
  return (
    <ul className="issues" aria-label={i18n.t('result.diagnostics')}>
      {issues.map((issue, index) => {
        const location = layouts && issueLocation(issue, layouts);
        return (
          <li className={issue.severity === 'error' ? 'error-text' : 'warning-text'} key={index}>
            {location
              ? <button type="button" className="issue-link" onClick={() => onShow(location)}>{issueText(issue, i18n)}</button>
              : issueText(issue, i18n)}
          </li>
        );
      })}
    </ul>
  );
}

/** Rate with its unit: science packs per minute, the rest per second. */
function useRateText() {
  const { t, number } = useI18n();
  const { isScienceItem } = useGameData();
  return (itemId: string, ratePerSec: number) => isScienceItem(itemId) ? t('unit.spm', { value: number(shortRate(ratePerSec * 60)) })
    : `${number(shortRate(ratePerSec))}${t('unit.perSecond')}`;
}

/** Machines of the whole factory, the check summary and the run on the in-game stand, if this very blueprint had one. */
function FactoryFacts({ trace, machines, freshness, standRun }: { trace: PipelineTrace; machines?: number; freshness?: FreshnessState; standRun?: StandRun }) {
  const { t, number } = useI18n();
  const rate = useRateText();
  const { errors, warnings } = countIssues(trace, freshness);
  return (
    <dl className="stats">
      {machines !== undefined && <div><dt>{t('result.machines')}</dt><dd>{number(machines)}</dd></div>}
      <div><dt>{t('result.validation')}</dt><dd className={errors ? 'error-text' : warnings ? 'warning-text' : 'success-text'}>
        {freshness?.status === 'checking' && !errors ? t('result.checkingFreshness') : errors || warnings ? t('result.issueCounts', { errors, warnings }) : t('result.passed')}
      </dd></div>
      {standRun && <div><dt>{t('result.standRun', { game: standRun.game })}</dt><dd>{t('result.standRunValue', {
        measured: rate(standRun.itemId, standRun.measured), planned: rate(standRun.itemId, standRun.planned)
      })}</dd></div>}
    </dl>
  );
}

function DrawingMetrics({ metrics, size, quality, issues, compact, spoilage }: {
  metrics: BlueprintMetrics;
  /** Blueprint size: on a narrow screen the caption above it does not show it. */
  size?: Pick<SpatialBlueprintIR, 'width' | 'height'>;
  quality?: BlueprintQualityMetrics; issues: ValidationIssue[]; compact: boolean;
  /** The block is a spoilage step: items waiting and spoil time instead of machines. */
  spoilage?: SpoilageBlock;
}) {
  const { t, number, percent, item } = useI18n();
  const throughputErrors = issues.filter(({ code, severity }) => code.startsWith('THROUGHPUT_') && severity === 'error').length;
  return (
    <dl className="stats" aria-label={t(compact ? 'metrics.factory' : 'metrics.block')}>
      {spoilage ? <SpoilageFacts spoilage={spoilage} item={item} />
        : !compact && <div><dt>{t('metrics.blockMachines')}</dt><dd>{number(metrics.machineCount)}</dd></div>}
      {size && <div><dt>{t('tooltip.size')}</dt><dd>{t('drawing.size', { width: number(size.width), height: number(size.height) })}</dd></div>}
      <div><dt>{t('metrics.area')}</dt><dd>{t('metrics.tiles', { count: number(metrics.area) })}</dd></div>
      {!spoilage && <div><dt>{t('metrics.density')}</dt><dd>{percent(quality?.machineDensity ?? metrics.machineDensity)}</dd></div>}
      {quality && <>
        <div><dt>{t('metrics.routing')}</dt><dd>{percent(quality.routingOverheadRatio)}</dd></div>
        <div><dt>{t('metrics.buildCost')}</dt><dd>{number(quality.buildCostIndex)}</dd></div>
        <div><dt>{t('metrics.ups')}</dt><dd>{number(quality.upsCost)}</dd></div>
      </>}
      <div><dt>{t('metrics.entities')}</dt><dd>{number(metrics.entityCount)}</dd></div>
      <div><dt>{t('metrics.poles')}</dt><dd>{number(metrics.powerPoleCount)}</dd></div>
      <div><dt>{t('metrics.peakPower')}</dt><dd>{t('metrics.megawatts', { value: number(metrics.peakPowerMW) })}</dd></div>
      <div><dt>{t('metrics.throughput')}</dt><dd className={throughputErrors ? 'error-text' : 'success-text'}>
        {throughputErrors ? t('metrics.throughputErrors', { count: throughputErrors }) : t('result.passed')}
      </dd></div>
    </dl>
  );
}

/** Spoilage step: what waits, how much and for how long. */
export function SpoilageFacts({ spoilage, item }: { spoilage: SpoilageBlock; item: (id: string) => string }) {
  const { t, number } = useI18n();
  return (
    <>
      <div><dt>{t('spoilage.waiting')}</dt><dd>{t('spoilage.waitingValue', { count: number(spoilage.waiting), item: item(spoilage.fromItemId) })}</dd></div>
      <div><dt>{t('spoilage.time')}</dt><dd>{t('spoilage.seconds', { value: number(spoilage.spoilTimeSec) })}</dd></div>
      <div><dt>{t('spoilage.result')}</dt><dd>{t('spoilage.resultValue', { item: item(spoilage.toItemId), rate: number(spoilage.ratePerSec) })}</dd></div>
    </>
  );
}

/** A longer string gets into the page only when it is opened. */
const eagerStringLength = 200_000;

/**
 * Blueprint string for manual copying. The browser lays out field text even in a closed block: 11 million characters of a
 * book of 43 factories stalled the page for two seconds. `autoComplete="off"` so it does not copy the field into tab history.
 */
function BlueprintString({ value, open, onToggle, field }: {
  value: string; open: boolean; onToggle: (open: boolean) => void; field: RefObject<HTMLTextAreaElement>;
}) {
  const { t } = useI18n();
  return (
    <Fold name={t('result.string')} className="blueprint-string" open={open} onToggle={onToggle}>
      <textarea ref={field} readOnly rows={4} autoComplete="off" aria-label={t('result.string')} value={open || value.length <= eagerStringLength ? value : ''}
        onFocus={(event) => event.currentTarget.select()} />
    </Fold>
  );
}

export interface LinkNotice {
  key: MessageKey;
  params?: Readonly<Record<string, string | number>>;
  error: boolean;
}

export function ResultPanel({
  view, busy, status, notices, link, canUseModularBook, onAssemble, onSelect, onModularBook, onShow, constraints = [], surface = [], surfaceFixes, checkedFixes, onSurfaceFix,
  mines, onMine, postponed, freshness, quality, children, changed = false, goal, statusPlace = 'bar', improvement, improvementDetails, example = false, improved = false
}: {
  view: ResultView;
  busy: boolean;
  status: ReactNode;
  notices: readonly LinkNotice[];
  /** Link to the current factory; absent until something has been generated. */
  link?: string;
  /** Composes workshops onto a main bus; absent when there is nothing to compose or it has already failed. */
  onAssemble?: () => void;
  /** The single factory or the bus failed: separate workshops can be tried. */
  canUseModularBook: boolean;
  onSelect: (layoutId: string) => void;
  onModularBook: () => void;
  /** Show the diagnostic's location on the blueprint. */
  onShow: ShowOnDrawing;
  /** Research level and recipe choice diagnostics (present only if the request has constraints). */
  constraints?: readonly ConstraintDiagnostic[];
  /** Space Age surface diagnostics. */
  surface?: readonly SurfaceNote[];
  /** Request changes with which the surface produces all targets, and launching them. */
  surfaceFixes?: SurfaceFixes;
  /** The same changes after the background build: only the one that builds has a button. */
  checkedFixes?: readonly CheckedFix[];
  onSurfaceFix?: (fix: SurfaceFix) => void;
  /** Mines for raw-material targets and launching them. */
  mines?: readonly MineOffer[];
  onMine?: (mine: MineOffer) => void;
  postponed?: readonly string[];
  /** Freshness check of a single Space Age factory. */
  freshness?: FreshnessState;
  /** The "Quality" card: advanced mode only. */
  quality?: ReactNode;
  /** Work area: tabs, blueprint, graph, reports. */
  children?: ReactNode;
  /** The form is no longer the one the blueprint was built from. */
  changed?: boolean;
  /** What the blueprint produces, briefly ("Processing unit, 1/s"): for the "The blueprint is still the previous one" line. */
  goal?: string;
  /** Where to show `status`: bottom row, message above the blueprint (error, fallback layout) or "Details" (success). */
  statusPlace?: 'bar' | 'notices' | 'details';
  /** Improver progress and success: the status slot. */
  improvement?: ReactNode;
  /** The rest about the improver (nothing found, link): "Details". */
  improvementDetails?: ReactNode;
  /** First build without a link: the screen shows an example, not the player's request. */
  example?: boolean;
  /** The improver made the blueprint: the link alone builds another one. */
  improved?: boolean;
}) {
  const { t, number } = useI18n();
  const blockName = useBlockName();
  const { graphics } = useGameAssets();
  const assembleNote = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [stringOpen, setStringOpen] = useState(false);
  const [copyFailures, setCopyFailures] = useState(0);
  /** The string of a workshop that could not be copied: it is in the field instead of the whole book. A new result has another string. */
  const [failedPiece, setFailedPiece] = useState<string>();
  const stringField = useRef<HTMLTextAreaElement>(null);
  // Clipboard unavailable: the string is already selected, Ctrl+C remains.
  useEffect(() => {
    if (!copyFailures) return;
    stringField.current?.focus();
    stringField.current?.select();
  }, [copyFailures]);
  function showString(piece?: string) {
    setFailedPiece(piece);
    setDetailsOpen(true);
    setStringOpen(true);
    setCopyFailures((count) => count + 1);
  }

  // A dead factory is not copied (a saved result bypasses the generator's check); while freshness is unknown, neither.
  const stops = freshness?.status === 'done' && stopsFromSpoilage(freshness.issues);
  const checking = freshness?.status === 'checking';
  const { layouts, active, singleDrawing, activeMetrics, activeQuality, artifact, activeExport, trace, machines, activeSpoilage, standRun } = view;
  const book = artifact !== undefined && artifact.blocks.length > 1;
  const copyable = artifact && activeExport && !stops && !checking ? { active: activeExport, text: book ? artifact.blueprintString : activeExport.blueprintString } : undefined;
  /** What the file with the string is named after: a player with ten factories has ten of them. */
  const made = [...new Set(trace?.graph.edges.flatMap(({ toNodeId, itemId }) => toNodeId === 'FINAL_OUTPUT' ? [itemId] : []))].slice(0, 2);
  const several = layouts !== undefined && layouts.length > 1 && !singleDrawing;
  const { issues, errors, warnings } = trace ? countIssues(trace, freshness) : { issues: [], errors: 0, warnings: 0 };
  // `ConstraintNotes` and `SurfaceNotes` report constraints and surface in their own words; the raw-material target has been covered too.
  const listed = issues.filter(({ code }) => !(constraints.length > 0 && localizedConstraintCodes.has(code))
    && !(surface.length > 0 && localizedSurfaceCodes.has(code)) && !(code === 'NO_BUILDABLE_BLOCKS' && surface.some(({ kind }) => kind === 'raw-target')));

  // Progress while computing; a finished blueprint speaks for itself, and generation time is in "Details".
  const place = busy ? 'bar' : statusPlace === 'bar' && artifact ? 'details' : statusPlace;
  const outdated = changed && active !== undefined;
  // The chosen style promises one factory on a bus, so composing it comes before copying.
  const isAssembleNext = several && onAssemble !== undefined && !busy && !outdated;
  const ready: ReadyStatus = {
    ...(errors ? { tone: 'error', title: t('result.issueCounts', { errors, warnings }) }
      : warnings ? { tone: 'warning', title: t('result.readyWarnings', { count: number(warnings) }) }
        : { tone: 'ok', title: several ? t('result.readyWorkshops', { count: number(layouts.length) }) : t(standRun ? 'result.readyMeasured' : 'result.ready') }),
    hint: <><p className="small muted">{t(example ? 'result.example' : isAssembleNext ? 'result.assembleHint' : 'copy.where')}</p><LongStringNote text={copyable?.text} /></>
  };
  const bar = place === 'bar' ? status
    : !artifact ? <StatusLine tone="error" title={t('result.notBuilt')}><p className="small muted">{t('result.notBuiltHint')}</p></StatusLine>
      : stops ? <StatusLine tone="error" title={t('result.notBuilt')}><p className="small">{t('copy.stops')}</p></StatusLine>
        : checking ? <StatusLine title={t('result.checkingFreshness')} />
          : outdated ? <StatusLine title={t('result.changed')}>{goal && <p className="small muted">{t('result.changedHint', { goal })}</p>}</StatusLine>
            : improvement ? <ReadyStatusContext.Provider value={ready}>{improvement}</ReadyStatusContext.Provider>
              : <StatusLine tone={ready.tone} title={ready.title}>{ready.hint}</StatusLine>;

  const swap = useSwapFocus();
  const splitButton = (canUseModularBook || stops || (singleDrawing && !busy)) && (
    <button ref={swap.button} type="button" className="secondary" onClick={() => {
      swap.leave();
      onModularBook();
    }}>{t('action.modularBook')}</button>
  );
  const splitInStrip = several || singleDrawing;
  const noticed = notices.length > 0 || place === 'notices' || constraints.length > 0 || surface.length > 0 || listed.length > 0 || Boolean(splitButton && !splitInStrip);
  // Without a blueprint the reason and the suggestion buttons take its place.
  const failed = noticed && !busy && !active;
  return (
    <section className={failed ? 'result is-failed' : 'result'} aria-labelledby="result-heading" aria-busy={busy}>
      <h2 className="visually-hidden" id="result-heading">{t('result.heading')}</h2>
      {noticed && (
        <div className="notices">
          {notices.map(({ key, params, error }) => (
            <p key={key} role={error ? 'alert' : 'status'} className={error ? 'error-text' : 'warning-text'}>{t(key, params)}</p>
          ))}
          {place === 'notices' && status}
          <ConstraintNotes diagnostics={constraints} />
          <SurfaceNotes notes={surface} {...(surfaceFixes && { fixes: surfaceFixes })} {...(onSurfaceFix && { onFix: onSurfaceFix })}
            {...(checkedFixes && { checked: checkedFixes })} {...(mines && { mines })} {...(onMine && { onMine })} {...(postponed && { postponed })} />
          {listed.length > 0 && <IssueList issues={listed} layouts={layouts} onShow={onShow} />}
          {!splitInStrip && splitButton}
        </div>
      )}
      {artifact && layouts && <StartSeedNotes layouts={layouts} />}
      {several && (
        <PieceStrip headingId="blocks-heading" heading={t('result.blocks')} count={layouts.length} action={<>
          {onAssemble && !busy && (
            <>
              <button ref={swap.button} type="button" className={isAssembleNext ? 'primary is-next' : 'secondary'} title={t('assemble.bus')} aria-describedby={assembleNote} onClick={() => {
                swap.leave();
                onAssemble();
              }}>{t('action.assemble')}</button>
              <span className="visually-hidden" id={assembleNote}>{t('assemble.bus')}</span>
            </>
          )}
          {splitButton}
        </>}>
          {layouts.map(({ id, label }) => ({ id, name: blockName(blockName(id) === id ? label : id) })).map(({ id, name }) => (
            <li key={id}>
              <button className="block" type="button" title={name} aria-pressed={id === active?.id} onClick={() => onSelect(id)}>
                <GameIcon graphics={graphics} id={graphics?.manifest.recipeIcons[id] ?? id} size={24} /><span>{name}</span>
              </button>
              {id === active?.id && copyable && (
                <CopyPiece text={copyable.active.blueprintString} label={t('copy.activeBlock')} done="copy.blockDone"
                  onFailed={() => showString(copyable.active.blueprintString)} />
              )}
            </li>
          ))}
        </PieceStrip>
      )}
      {singleDrawing && splitButton && (
        <div className="pieces">
          <p className="muted">{artifact?.mode === 'main-bus' && t('assemble.done')}</p>
          {splitButton}
        </div>
      )}
      {children}
      {trace && <Flows trace={trace} />}
      <div className="result-bar">
        {bar}
        {(active || trace || place === 'details') && (
          <Sheet label={t('result.details')} name="result-sheet" open={detailsOpen} onToggle={setDetailsOpen}>
            {trace && <FactoryFacts trace={trace} machines={machines} freshness={freshness} standRun={standRun} />}
            {activeMetrics && <>
              {several && <h3>{t('metrics.block')}</h3>}
              <DrawingMetrics metrics={activeMetrics} size={active} quality={activeQuality} compact={singleDrawing} spoilage={activeSpoilage}
                issues={trace?.issues.filter(({ blockId }) => blockId === active?.id) ?? []} />
            </>}
            {quality}
            {place === 'details' && status}
            {/* The form has changed and the improver is still running: its progress and "Stop" button stay here. */}
            {(outdated || stops || checking) && !busy && improvement}
            {improvementDetails}
            {copyable && <>
              <PlaceOnMap pages={[copyable.active.spatial]} text={copyable.active.blueprintString} {...(singleDrawing && goal && { name: goal })} />
              <OpenInAnalysis spatial={copyable.active.spatial} text={copyable.text} page={artifact!.blocks.indexOf(copyable.active)} />
              <BlueprintString value={failedPiece === copyable.active.blueprintString ? failedPiece : copyable.text} open={stringOpen} onToggle={setStringOpen} field={stringField} />
              {link && !busy && <BrokenBlueprint link={link} text={copyable.text} blueprints={artifact?.blocks.length ?? 1} improved={improved} />}
            </>}
          </Sheet>
        )}
        {link && !busy && <CopyLink link={link} />}
        <CopyMain text={copyable?.text} file={book ? ['book', ...made].join('-') : singleDrawing && made.length ? made.join('-') : copyable?.active.blockId} label={t(book ? 'copy.book' : 'copy.drawing')} done={book ? 'copy.bookDone' : 'copy.drawingDone'}
          next={!busy && !outdated && !isAssembleNext} onFailed={() => showString()} />
      </div>
    </section>
  );
}
