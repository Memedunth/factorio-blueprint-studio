import { ENGINE_VERSION } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode, RefObject } from 'react';
import type { BlueprintAnalyzer } from '../analysis/types';
import { isKnownId } from '../catalog/gameCatalog';
import { useGameData } from '../catalog/GameDataContext';
import { BrokenBlueprint } from '../components/BrokenBlueprint';
import { Drawing } from '../components/Drawing';
import { Fold } from '../components/Fold';
import { GameIcon } from '../components/GameIcon';
import { GenerateButton } from '../components/GenerateButton';
import { MaterialsReport } from '../components/MaterialsReport';
import { PollutionReport } from '../components/PollutionReport';
import { PowerPlantReport } from '../components/PowerPlantReport';
import { PowerReport } from '../components/PowerReport';
import { ResearchReport } from '../components/ResearchReport';
import { ReportJumps } from '../components/ReportJumps';
import type { LinkNotice } from '../components/ResultPanel';
import { useBlockName } from '../components/useBlockName';
import { StartSeedNotes } from '../components/StartSeedNotes';
import { openInvalid } from '../components/openInvalid';
import { shortRate } from '../components/reportFormat';
import { CopyLink, CopyMain, CopyPiece, FlowStrip, LongStringNote, PieceStrip, Sheet, StatusLine } from '../components/ResultParts';
import type { FlowRate } from '../components/ResultParts';
import { tabKeys } from '../components/tabKeys';
import { useGameAssets } from '../graphics/GameAssets';
import { OpenInAnalysis } from '../blueprint/OpenInAnalysis';
import { PlaceOnMap } from '../map/PlaceOnMap';
import { engineFailureText } from '../i18n/engineFailure';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import type { Translator } from '../i18n/translate';
import { isPlatform } from '../reports/billOfMaterials';
import { pollutionReport } from '../reports/pollution';
import { powerReport } from '../reports/power';
import type { FactoryKindId, FactoryKindUi, KindFact, KindIssue, KindPage, KindPart, KindResult } from './contract';
import { KIND_WORKER_CRASH, KIND_WORKER_START } from './generation';
import type { KindGenerationState } from './useKindGeneration';
import type { KindModuleState } from './useKindModule';
import { hasKindText, kindText } from './useKindText';

/** A kind the switch selects: belt factory (`ProductionIntent`) or one of the registered kinds. */
export type SiteKind = 'belts' | FactoryKindId;

/** Kind icon: the item by which it is recognised in the game. */
const kindIcons: Readonly<Record<SiteKind, string>> = {
  belts: 'assembling-machine-2', mall: 'iron-chest', balancer: 'splitter', mining: 'electric-mining-drill', power: 'steam-turbine', robots: 'logistic-robot', rail: 'locomotive',
  ship: 'space-platform-hub'
};

type Ui = FactoryKindUi<unknown>;

/**
 * What is shown of a kind's result. A factory of parts (city blocks) shows them first and becomes composed by a button; a
 * new result starts with the parts again.
 */
export function useKindView(result: KindResult | undefined) {
  const { t, item } = useI18n();
  const [shown, setShown] = useState<{ result: KindResult | undefined; assembled: boolean; page: number }>();
  const { assembled, page } = shown && shown.result === result ? shown : { assembled: false, page: 0 };
  const success = result?.kind === 'success' ? result : undefined;
  const parts = assembled ? undefined : success?.parts;
  const own: readonly KindPage[] = parts?.pages ?? success?.pages ?? [];
  // The pages of a book of trains have names for the game, in English; here they are in the player's language.
  const pages = useMemo(() => own.map((page, index): KindPage => (page.cargo !== undefined ? { ...page, label: t('kinds.train', { index, item: item(page.cargo) }) }
    : own.length > 1 && !parts && !index ? { ...page, label: t('kinds.field') } : page)), [own, parts, t, item]);
  const index = Math.min(page, Math.max(0, pages.length - 1));
  return {
    pages, index, parts: parts?.pages, hasParts: Boolean(success?.parts),
    blueprintString: parts?.blueprintString ?? success?.blueprintString,
    select: (next: number) => setShown({ result, assembled, page: next }),
    assemble: (next: boolean) => setShown({ result, assembled: next, page: 0 })
  };
}

export type KindView = ReturnType<typeof useKindView>;

/** Factory kind above the form, in both modes; shows only registered kinds. */
export function KindSwitch({ value, kinds, onChange }: { value: SiteKind; kinds: readonly FactoryKindId[]; onChange: (kind: SiteKind) => void }) {
  const { t } = useI18n();
  const { graphics } = useGameAssets();
  const options: readonly SiteKind[] = ['belts', ...kinds];
  return (
    <div className="mode-switch kind-switch" role="radiogroup" aria-label={t('kinds.label')}>
      {options.map((option) => (
        <label key={option}>
          <input type="radio" name="factory-kind" value={option} checked={option === value} onChange={() => onChange(option)} />
          <GameIcon graphics={graphics} id={kindIcons[option]} size={22} />
          {t(`kinds.${option}`)}
        </label>
      ))}
    </div>
  );
}

/** A kind's form and generate button. Fields with an invalid value (`setCustomValidity`) stop generation. */
export function KindParameters({ module, request, advanced, running, next = true, onChange, onGenerate }: {
  module: KindModuleState;
  request: unknown;
  advanced: boolean;
  running: boolean;
  /** Generation is the next step (no result yet or the form has changed): the button is orange. */
  next?: boolean;
  onChange: (request: unknown) => void;
  onGenerate: () => void;
}) {
  const { t } = useI18n();
  if (module.status === 'error') return <p role="alert" className="error-text">{t('kinds.loadFailed', { message: module.message })}</p>;
  if (module.status !== 'ready' || request === undefined) return <p role="status" className="muted">{t('kinds.loading')}</p>;
  const { Form } = module.module.ui;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!event.currentTarget.checkValidity()) {
      event.currentTarget.reportValidity();
      return;
    }
    onGenerate();
  }
  return (
    <form onSubmit={submit} onInvalidCapture={openInvalid}>
      <Form value={request} onChange={onChange} advanced={advanced} />
      <div className="form-end">
        <GenerateButton next={next} busy={running} />
      </div>
    </form>
  );
}

const executorMessages: Readonly<Record<string, MessageKey>> = { [KIND_WORKER_START]: 'error.workerStart', [KIND_WORKER_CRASH]: 'error.workerCrash' };

/**
 * Diagnostic text: the kind's dictionary by `issue.<CODE>`, a Worker failure by the shared dictionary, otherwise raw engine
 * text. Substitutions that are catalog IDs, alone or as a list, are shown by name.
 */
export function issueText(issue: KindIssue, ui: Ui | undefined, { t, locale, item, number }: Pick<Translator, 't' | 'locale' | 'item' | 'number'>, isKnown: (id: string) => boolean = isKnownId): string {
  const shared = executorMessages[issue.code];
  if (shared) return t(shared);
  const key = `issue.${issue.code}`;
  if (!ui || !hasKindText(ui.messages, locale, key)) return issue.message;
  const names = (value: string) => value.split(', ').map((id) => (isKnown(id) ? item(id) : id)).join(', ');
  const params = Object.fromEntries(Object.entries(issue.params ?? {}).map(([name, value]) => [name, typeof value === 'number' ? number(value) : names(value)]));
  return kindText(ui.messages, locale, key, params);
}

/**
 * A summary row: the label is the text of `fact.key` of the kind's dictionary with substitutions, the value is `value`.
 * Numbers are formatted in the site language; strings that are catalog IDs (item, fluid, building) by their name. `isKnown`
 * is an ID of the result's data set (Space Age), the base game by default.
 */
export function factText(
  fact: KindFact, ui: Ui, { locale, item, number }: Pick<Translator, 'locale' | 'item' | 'number'>, isKnown: (id: string) => boolean = isKnownId
): { label: string; value: string } {
  const show = (value: string | number) => typeof value === 'number' ? number(value) : isKnown(value) ? item(value) : value;
  const params = Object.fromEntries(Object.entries({ ...fact.params, value: fact.value }).map(([name, value]) => [name, show(value)]));
  // Text that already contains the value (`{value}` in the template or a substitution equal to `value`) is a whole sentence without a separate value.
  const template = ui.messages[locale]?.[fact.key] ?? '';
  const sentence = template.includes('{value}') || Object.values(fact.params ?? {}).includes(fact.value);
  return { label: kindText(ui.messages, locale, fact.key, params), value: sentence ? '' : show(fact.value) };
}

function IssueList({ issues, ui, isKnown }: { issues: readonly KindIssue[]; ui: Ui | undefined; isKnown: (id: string) => boolean }) {
  const i18n = useI18n();
  if (!issues.length) return null;
  return (
    <ul className="issues" aria-label={i18n.t('result.diagnostics')}>
      {issues.map((issue, index) => (
        <li key={index} className={issue.severity === 'error' ? 'error-text' : 'warning-text'} title={issue.message}>{issueText(issue, ui, i18n, isKnown)}</li>
      ))}
    </ul>
  );
}

/**
 * Where to show a summary row. A whole sentence says what the player should do, so it goes to "How to run", and a label with
 * a value to "Details". Below are the keys for which this rule is wrong.
 */
const detailFacts: ReadonlySet<string> = new Set([
  'fact.computedWorkshop', 'fact.delivered', 'fact.route', 'fact.sharedRoute', 'fact.entities', 'fact.roboports', 'fact.powerMW', 'fact.intakeChests',
  'fact.order', 'fact.stock', 'promise.equal', 'promise.any', 'promise.open', 'promise.full', 'promise.evenInputs', 'promise.unevenInputs', 'promise.stoppedInput', 'promise.lanes'
]);
const startFacts: ReadonlySet<string> = new Set([
  'fact.import.nauvis', 'fact.import.vulcanus', 'fact.import.gleba', 'fact.import.fulgora', 'fact.startMagazines', 'fact.magazines', 'fact.heatingFuel', 'fact.coolantFill'
]);

/**
 * What holds for every result of a kind and asks the player for nothing: plain text in "Details". A yellow mark at each
 * mall and balancer would hide the warnings that matter.
 */
const noteCodes: ReadonlySet<string> = new Set(['MALL_CALCULATED', 'MALL_ROBOTS_CALCULATED', 'BALANCER_CALCULATED', 'MINING_ORE_COVERAGE', 'MINING_DEPLETION']);
const isNote = ({ code, severity }: KindIssue) => severity === 'warning' && noteCodes.has(code);

interface FactLine {
  readonly label: string;
  readonly value: string;
}

/** Summary rows as two lists: before launch and details. */
export function splitFacts(
  facts: readonly KindFact[], ui: Ui, i18n: Pick<Translator, 'locale' | 'item' | 'number'>, isKnown?: (id: string) => boolean
): { start: FactLine[]; details: FactLine[] } {
  const start: FactLine[] = [];
  const details: FactLine[] = [];
  for (const fact of facts) {
    const line = factText(fact, ui, i18n, isKnown);
    const isStart = startFacts.has(fact.key) || (!line.value && !detailFacts.has(fact.key));
    (isStart ? start : details).push(line);
  }
  return { start, details };
}

/** State in the bottom row; "Cancel" stands next to it while generation runs. */
function KindStatus({ state, result, text, blocks, hasStart, changed, goal, elapsedMs, onCancel }: {
  state: KindGenerationState;
  result: KindResult | undefined;
  /** The string of the main copy button. */
  text: string | undefined;
  /** City blocks on screen, if the factory is shown in parts. */
  blocks: number | undefined;
  hasStart: boolean;
  changed: boolean;
  goal: string | undefined;
  elapsedMs: number;
  onCancel: () => void;
}) {
  const { t, fixed, number } = useI18n();
  const hint = (text: string) => <p className="small muted">{text}</p>;
  if (state.status === 'idle') return <StatusLine title={t('result.none')}>{hint(t('kinds.empty'))}</StatusLine>;
  if (state.status === 'cancelled') return <StatusLine tone="warning" title={t('gen.cancelled')} />;
  if (state.status === 'running') {
    const percent = state.progress === undefined ? undefined : Math.floor(state.progress * 100);
    const elapsed = t('gen.elapsed', { seconds: fixed(elapsedMs / 1000, 1) });
    return <>
      <StatusLine title={t('gen.running')}>
        {hint(percent === undefined ? elapsed : `${t('kinds.progress', { percent: String(percent) })} · ${elapsed}`)}
        {percent !== undefined && <progress max={100} value={percent} aria-label={t('gen.progressLabel')} />}
      </StatusLine>
      <button type="button" className="secondary" onClick={onCancel}>{t('gen.cancel')}</button>
    </>;
  }
  // Ready, but the game data for display is still loading.
  if (!result) return <StatusLine title={t('kinds.loading')} />;
  if (result.kind === 'failure') return <StatusLine tone="error" title={t('result.notBuilt')}>{hint(t('result.notBuiltHint'))}</StatusLine>;
  if (changed) return <StatusLine title={t('result.changed')}>{goal && hint(t('result.changedHint', { goal }))}</StatusLine>;
  const warnings = result.issues.filter((issue) => issue.severity === 'warning' && !isNote(issue)).length;
  return (
    <StatusLine tone={warnings ? 'warning' : 'ok'} title={warnings ? t('result.readyWarnings', { count: number(warnings) }) : blocks ? t('result.readyBlocks', { count: number(blocks) }) : t('result.ready')}>
      {hint(t(hasStart ? 'result.startHint' : 'copy.where'))}
      <LongStringNote text={text} />
    </StatusLine>
  );
}

/** Blueprint string of the chosen city block: for copying and for the map. Only city blocks need the encoder here, so it is not in the start bundle. */
function usePartString(view: KindView): string | undefined {
  const { catalog } = useGameData();
  const part = view.parts?.[view.index]?.spatial;
  const [encoded, setEncoded] = useState<{ part: SpatialBlueprintIR; text: string }>();
  useEffect(() => {
    if (!part) return;
    let live = true;
    void import('./partString').then(({ partString }) => live && setEncoded({ part, text: partString(part, catalog) }), () => undefined);
    return () => {
      live = false;
    };
  }, [part, catalog]);
  return encoded?.part === part ? encoded?.text : undefined;
}

/** City blocks above the blueprint: the chosen one is on the canvas. Right of a list with blocks only: copying the chosen one and composing into one field. */
function KindParts({ view, parts, partString, onFailed }: {
  view: KindView; parts: readonly KindPart[]; partString: string | undefined; onFailed: () => void;
}) {
  const { t, item } = useI18n();
  const { graphics } = useGameAssets();
  const assembleNote = useId();
  return (
    <PieceStrip headingId="city-blocks-heading" heading={t('result.cityBlocks')} count={parts.length} action={<div className="kind-actions">
      {partString !== undefined && <CopyPiece text={partString} label={t('copy.cityBlock')} done="copy.cityBlockDone" onFailed={onFailed} />}
      <button type="button" className="secondary" title={t('assemble.city')} aria-describedby={assembleNote} onClick={() => view.assemble(true)}>{t('action.assemble')}</button>
      <span className="visually-hidden" id={assembleNote}>{t('assemble.city')}</span>
    </div>}>
      {parts.map(({ label, products, hasStops }, index) => {
        const makes = products.map(item).join(', ');
        return (
          <li key={label}>
            <button className="block" type="button" aria-pressed={index === view.index} title={makes || undefined} onClick={() => view.select(index)}>
              {products.map((id) => <GameIcon graphics={graphics} id={id} size={24} key={id} />)}
              <span>
                {t('cityBlock.name', { index: index + 1 })}{!products.length && `: ${t(hasStops ? 'cityBlock.stops' : 'cityBlock.roads')}`}
                {makes && <span className="visually-hidden">: {makes}</span>}
              </span>
            </button>
          </li>
        );
      })}
    </PieceStrip>
  );
}

/** Opens the blueprint on screen in the "Analysis" page, if that page can follow it. */
function KindAnalysis({ view: { blueprintString, pages, index, parts }, facts = [], ui, intro }: {
  view: KindView; facts?: readonly KindFact[]; ui: Ui | undefined;
  /** Says above the button what is there. */
  intro?: string;
}) {
  const { t, locale } = useI18n();
  const page = pages[index];
  if (!ui || ui.isBeyondAnalysis || !page || blueprintString === undefined) return null;
  return (
    <div className="kind-analysis">
      {intro && <p className="small muted">{intro}</p>}
      <OpenInAnalysis spatial={page.spatial} text={blueprintString} page={index} ore={facts.find(({ flow }) => flow === 'get')?.params?.item as string | undefined}
        {...(parts ? { name: t('cityBlock.name', { index: index + 1 }) } : pages.length === 1 && { name: kindText(ui.messages, locale, 'title') })} />
    </div>
  );
}

/** Summary, map and blueprint string: everything not needed every time. */
function KindDetails({ built, ui, facts, notes, view, name, partString, text, copied, link, seconds, open, onToggle, stringOpen, onString, field }: {
  built: readonly KindFact[] | undefined;
  ui: Ui | undefined;
  facts: readonly FactLine[];
  notes: readonly string[];
  view: KindView;
  /** What the blueprint makes, briefly. */
  name: string | undefined;
  partString: string | undefined;
  /** String for manual copying: the whole book or a city block that could not be copied. */
  text: string;
  /** What the main button copies. */
  copied: string;
  link: string | undefined;
  seconds: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  stringOpen: boolean;
  onString: (open: boolean) => void;
  field: RefObject<HTMLTextAreaElement>;
}) {
  const { t, item } = useI18n();
  const pairs = facts.filter(({ value }) => value);
  const lines = facts.filter(({ value }) => !value);
  const pages = view.pages.map(({ spatial }) => spatial);
  const part = view.parts?.[view.index];
  return (
    <Sheet label={t('result.details')} name="result-sheet" open={open} onToggle={onToggle}>
      {pairs.length > 0 && (
        <dl className="stats" aria-label={t('kinds.facts')}>
          {pairs.map(({ label, value }, index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      )}
      {lines.length > 0 && <ul className="kind-lines">{lines.map(({ label }, index) => <li key={index}>{label}</li>)}</ul>}
      {notes.map((note) => <p key={note} className="small muted">{note}</p>)}
      <p className="small muted">{t('gen.done', { seconds })}</p>
      {/* A ship is not placed on a planet map. */}
      {!isPlatform(pages) && (part && partString !== undefined ? <PlaceOnMap pages={[part.spatial]} text={partString} name={[t('cityBlock.name', { index: view.index + 1 }), ...part.products.map(item)].join(', ')} />
        : <PlaceOnMap pages={pages} text={view.blueprintString ?? text} name={name} />)}
      <KindAnalysis view={view} ui={ui} {...(built && { facts: built })} />
      <Fold className="blueprint-string" name={t('result.string')} open={stringOpen} onToggle={onString}>
        <textarea ref={field} readOnly rows={4} autoComplete="off" aria-label={t('result.string')} value={text} onFocus={(event) => event.currentTarget.select()} />
      </Fold>
      {link && <BrokenBlueprint link={link} text={copied} blueprints={pages.length} />}
    </Sheet>
  );
}

/** A kind's result panel: messages, city blocks, work area, "Bring / You get" and the bottom row with copying. */
export function KindResultPanel({ state, view, elapsedMs, onCancel, ui, notices, link, children, changed = false, goal }: {
  state: KindGenerationState;
  view: KindView;
  elapsedMs: number;
  onCancel: () => void;
  ui: Ui | undefined;
  notices: readonly LinkNotice[];
  link?: string;
  /** Work area: tabs, blueprint, reports. */
  children?: ReactNode;
  /** The form is no longer the one the blueprint was built from. */
  changed?: boolean;
  /** What the blueprint produces, briefly: for the "The blueprint is still the previous one" line. */
  goal?: string;
}) {
  const i18n = useI18n();
  const game = useGameData();
  const { t, number, fixed } = i18n;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [stringOpen, setStringOpen] = useState(false);
  const [copyFailures, setCopyFailures] = useState(0);
  /** A city block that could not be copied: the field holds its string, not the whole book. */
  const [failedPart, setFailedPart] = useState<string>();
  const stringField = useRef<HTMLTextAreaElement>(null);
  // Clipboard unavailable: the string is already selected, Ctrl+C remains.
  useEffect(() => {
    if (!copyFailures) return;
    stringField.current?.focus();
    // The field may already have had focus with the old string.
    stringField.current?.select();
  }, [copyFailures]);
  function showString(part?: string) {
    setFailedPart(part);
    setDetailsOpen(true);
    setStringOpen(true);
    setCopyFailures((count) => count + 1);
  }

  const result = state.status === 'done' ? state.result : undefined;
  const layouts = useMemo(() => view.pages.map(({ spatial }) => spatial), [view.pages]);
  const failure = result?.kind === 'failure' ? result : undefined;
  // Without the result's game data (`view` is still empty) there is nothing to show or copy.
  const built = result?.kind === 'success' && view.blueprintString !== undefined ? result : undefined;
  const text = built && view.blueprintString;
  const parts = built && view.parts;
  const partString = usePartString(view);
  const facts = useMemo(() => built && ui ? splitFacts(built.facts, ui, i18n, game.isKnownId) : { start: [], details: [] }, [built, ui, i18n, game]);
  const start = parts ? [{ label: t('cityBlock.hint'), value: '' }, ...facts.start] : facts.start;
  const flows = (side: NonNullable<KindFact['flow']>): FlowRate[] => (built?.facts ?? []).filter(({ flow }) => flow === side)
    .map(({ value, params }) => ({ itemId: String(params?.item), rate: `${typeof value === 'number' ? number(shortRate(value)) : value}${t('unit.perSecond')}` }));
  const book = built !== undefined && view.pages.length > 1;
  /** Robot factories and fields of city blocks are told apart by their products, also in the folder with the downloads. */
  const made = new Set(built?.facts.flatMap(({ key, params }) => key === 'fact.goal' || key === 'fact.delivered' ? [params?.item] : []));
  const all: readonly KindIssue[] = failure?.issues ?? built?.issues ?? [];
  const issues = all.filter((issue) => !isNote(issue));
  const noticed = notices.length > 0 || failure !== undefined || issues.length > 0;
  // Without a blueprint the reason takes its place.
  const failed = noticed && state.status !== 'running' && !built;
  return (
    <section className={failed ? 'result is-failed' : 'result'} aria-labelledby="result-heading" aria-busy={state.status === 'running'}>
      <h2 className="visually-hidden" id="result-heading">{t('result.heading')}</h2>
      {noticed && (
        <div className="notices">
          {notices.map(({ key, params, error }) => (
            <p key={key} role={error ? 'alert' : 'status'} className={error ? 'error-text' : 'warning-text'}>{t(key, params)}</p>
          ))}
          {failure && <p role="alert" className="error-text failure-title">{failure.message ? engineFailureText(t, failure.message) : t('kinds.failed')}</p>}
          <IssueList issues={issues} ui={ui} isKnown={game.isKnownId} />
        </div>
      )}
      {built && <StartSeedNotes layouts={layouts} />}
      {parts && <KindParts view={view} parts={parts} partString={partString} onFailed={() => showString(partString)} />}
      {built && view.hasParts && !view.parts && (
        <div className="pieces">
          <p className="muted">{t('assemble.doneCity')}</p>
          <button type="button" className="secondary" onClick={() => view.assemble(false)}>{t('action.separateBlocks')}</button>
        </div>
      )}
      {children}
      <FlowStrip bring={flows('bring')} get={flows('get')} />
      <div className="result-bar">
        <KindStatus state={state} result={failure ?? built} text={text} blocks={parts?.length} hasStart={start.length > 0} changed={changed} goal={goal} elapsedMs={elapsedMs} onCancel={onCancel} />
        {start.length > 0 && (
          <Sheet label={t('result.start')} name="result-sheet">
            <ul className="steps">
              {start.map(({ label, value }, index) => <li key={index} className={value ? 'kind-step' : undefined}><span>{label}</span>{value && <b>{value}</b>}</li>)}
            </ul>
          </Sheet>
        )}
        {text !== undefined && (
          <KindDetails built={built?.facts} ui={ui} facts={facts.details} notes={all.filter(isNote).map((issue) => issueText(issue, ui, i18n, game.isKnownId))} view={view} name={goal} partString={partString} text={partString !== undefined && failedPart === partString ? partString : text} copied={text} link={link}
            seconds={fixed(elapsedMs / 1000, 1)} open={detailsOpen} onToggle={setDetailsOpen} stringOpen={stringOpen} onString={setStringOpen} field={stringField} />
        )}
        {link && state.status === 'done' && <CopyLink link={link} />}
        <CopyMain text={text} file={[book ? 'book' : layouts[0]?.id ?? 'blueprint', ...[...made].slice(0, 2)].join('-')} label={t(book ? 'copy.book' : 'copy.drawing')} done={book ? 'copy.bookDone' : 'copy.drawingDone'}
          next={built !== undefined && !changed} onFailed={() => showString()} />
      </div>
    </section>
  );
}

const kindTabs = ['canvas', 'reports'] as const;
type KindTab = typeof kindTabs[number];
/** While a new one is computed there are no reports: the previous blueprint's numbers would look current. */
const noLayouts: readonly SpatialBlueprintIR[] = [];

/** Blueprints of the result's pages (page tabs if there are several) and reports computed from the blueprint itself. */
export function KindWorkbench({ result, view, ui, title, analyzer, previous = false, changed = false }: {
  result: KindResult | undefined; view: KindView; ui: Ui | undefined; title: string; analyzer: BlueprintAnalyzer;
  /** The canvas shows the previous blueprint: the new one is still being generated. */
  previous?: boolean;
  /** The form is no longer the one the blueprint was built from. */
  changed?: boolean;
}) {
  const { t } = useI18n();
  const blockName = useBlockName();
  const [tab, setTab] = useState<KindTab>('canvas');
  const { pages, index: pageIndex } = view;
  const page = pages[pageIndex];
  // A city block is named by number, as in the list above the blueprint; a book page by its own label.
  const name = view.parts ? t('cityBlock.name', { index: pageIndex + 1 }) : pages.length > 1 && page ? blockName(page.label) : title;
  const layouts = useMemo(() => pages.map(({ spatial }) => spatial), [pages]);
  /** In the reports city blocks have the names of the list above, not those of the engine. */
  const named = useMemo(() => !view.parts ? layouts : layouts.map((layout, index) => {
    const blockName = t('cityBlock.name', { index: index + 1 });
    return { ...layout, id: blockName, label: blockName };
  }), [view.parts, layouts, t]);
  const issues = useMemo(() => result?.kind === 'success' ? result.issues.filter((issue) => !isNote(issue) && (!issue.blockId || issue.blockId === page?.spatial.id)) : [],
    [result, page]);
  const caption = useMemo(() => [title, t('png.engine', { version: ENGINE_VERSION })], [title, t]);
  return (
    <section className="workbench" aria-label={t('workbench.label')}>
      {/* The panel grid has two rows: tabs and content. Both tab rows are in one wrapper. */}
      <div>
        <div className="workspace-tabs" role="tablist" aria-label={t('tabs.label')}>
          {kindTabs.map((id) => (
            <button key={id} id={`kind-tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`kind-view-${id}`}
              tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)} onKeyDown={tabKeys(kindTabs, tab, setTab)}>{t(`tabs.${id}`)}</button>
          ))}
        </div>
        {pages.length > 1 && !view.parts && (
          <div className="workspace-tabs" role="tablist" aria-label={t('kinds.pages')}>
            {pages.map(({ label }, index) => (
              <button key={index} type="button" role="tab" aria-selected={index === pageIndex} tabIndex={index === pageIndex ? 0 : -1}
                onClick={() => view.select(index)} onKeyDown={tabKeys(pages.map((_, at) => at), pageIndex, view.select)}>{blockName(label)}</button>
            ))}
          </div>
        )}
      </div>
      <div id="kind-view-canvas" role="tabpanel" aria-labelledby="kind-tab-canvas" hidden={tab !== 'canvas'}>
        {tab === 'canvas' && <Drawing key={page ? `${pageIndex}:${page.spatial.id}` : 'empty'} blueprint={page?.spatial} compact={!view.parts} name={name} issues={issues}
          {...(!previous && { caption })} layouts={layouts} analyzer={analyzer} previous={previous} changed={changed} />}
      </div>
      <div id="kind-view-reports" role="tabpanel" aria-labelledby="kind-tab-reports" hidden={tab !== 'reports'}>
        {tab === 'reports' && <KindReports layouts={previous ? noLayouts : named} active={previous ? undefined : named[pageIndex]}
          analysis={<KindAnalysis view={view} ui={ui} {...(result?.kind === 'success' && { facts: result.facts })} intro={t('analysis.more')} />} />}
      </div>
    </section>
  );
}

/**
 * Reports for which blueprints are enough: materials, energy and the power plant for it, pollution, research. Reports that
 * need the production plan (`PipelineTrace`, factory graph) — build order, quality, constraints — are not shown here.
 */
function KindReports({ layouts, active, analysis }: { layouts: readonly SpatialBlueprintIR[]; active: SpatialBlueprintIR | undefined; analysis: ReactNode }) {
  const { t } = useI18n();
  const { catalog } = useGameData();
  const single = layouts.length === 1;
  // A space platform has neither pollution nor room for a ground power plant.
  const platform = isPlatform(layouts);
  const power = useMemo(() => layouts.length ? powerReport(undefined, layouts, catalog, undefined) : undefined, [layouts, catalog]);
  const isPolluting = useMemo(() => !platform && Object.values(pollutionReport(undefined, layouts, catalog).total).some((perMinute) => perMinute !== 0), [platform, layouts, catalog]);
  if (!layouts.length || !power) return <div className="factory-empty" role="status">{t('reports.empty')}</div>;
  // Nothing in a balancer runs on electricity or pollutes.
  const isPowered = power.totalMW > 0;
  return (
    <div className="reports" aria-label={t('reports.label')}>
      <ReportJumps ids={['materials', ...(isPowered ? ['power'] as const : []), ...(isPowered && !platform ? ['plants'] as const : []), ...(isPolluting ? ['pollution'] as const : []), 'research']} />
      {analysis}
      <MaterialsReport layouts={layouts} active={active} singleDrawing={single} />
      {isPowered && <PowerReport report={power} />}
      {!platform && isPowered && <PowerPlantReport demandMW={power.totalMW} />}
      {isPolluting && <PollutionReport layouts={layouts} active={active} singleDrawing={single} />}
      <ResearchReport layouts={layouts} />
    </div>
  );
}
