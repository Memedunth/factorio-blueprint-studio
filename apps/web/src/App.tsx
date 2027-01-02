import { ENGINE_VERSION } from '@fbs/engine';
import type { ProductionIntent, ValidationIssue } from '@fbs/ir';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { catalog } from './catalog/gameCatalog';
import {
  baseGameData, defaultSurfaceId, gameDataOfIntent, loadGameCatalog, loadGameData, surfaceProducible
} from './catalog/gameData';
import type { GameData, GameDataId } from './catalog/gameData';
import { GameDataProvider } from './catalog/GameDataContext';
import type { GameDataContextValue } from './catalog/GameDataContext';
import { GameDataSwitch } from './components/GameDataSwitch';
import type { GameDataLoad } from './components/GameDataSwitch';
import { beltStyleOf, cityBlockedId, FactoryStyleSwitch } from './components/FactoryStyle';
import type { FactoryStyle } from './components/FactoryStyle';
import { SuppliedItems } from './components/SuppliedItems';
import { FactorioLabImport } from './components/FactorioLabImport';
import type { ImportedLink } from './components/FactorioLabImport';
import { GenerationStatus } from './components/GenerationStatus';
import { GenerateButton } from './components/GenerateButton';
import { ImproveBudgetSelect, loadImproveBudget, saveImproveBudget } from './components/ImproveBudgetSelect';
import { ImprovedLink, ImprovementDetails, ImprovementStatus } from './components/ImprovementStatus';
import { SiteModeContext } from './components/MoreSettings';
import { openInvalid } from './components/openInvalid';
import { OptionsForm } from './components/OptionsForm';
import { PlannerSelect } from './components/PlannerSelect';
import { QualityCard } from './components/QualityCard';
import { SiteHeader } from './components/SiteHeader';
import { ResultPanel, useResultView } from './components/ResultPanel';
import type { LinkNotice, ResultView } from './components/ResultPanel';
import { SciencePreset } from './components/SciencePreset';
import { showResultOnPhone } from './components/showResult';
import { rateInputId, TargetsForm } from './components/TargetsForm';
import { Workbench } from './components/Workbench';
import type { WorkspaceTab } from './components/Workbench';
import {
  buildIntent, defaultMachinesOf, defaultOptions, formFromIntent, initialIntent, loadSiteMode, newRow, rowRatePerSecond, saveSiteMode
} from './form/factoryForm';
import type { FactoryOptions, GameChoice, SiteMode, TargetRow } from './form/factoryForm';
import { constraintDiagnostics } from './reports/constraints';
import { surfaceNotes } from './reports/surface';
import { mineOffers, postponedItems, surfaceAdvice, surfaceFixes } from './reports/surfaceAdvice';
import type { MineOffer, SurfaceFix } from './reports/surfaceAdvice';
import { wholeFactory } from './analysis/freshnessCache';
import type { BlueprintAnalyzer } from './analysis/types';
import { useFreshness } from './analysis/useFreshness';
import { useLaneLoads } from './analysis/useLaneLoads';
import type { DrawingFocus, ShowOnDrawing } from './components/drawingTypes';
import type { PlannerId } from './generation/planner';
import type { BlueprintGenerator, GenerationPreliminary, GenerationResult } from './generation/types';
import { useCheckedFixes } from './generation/useCheckedFixes';
import { useGeneration } from './generation/useGeneration';
import { DEFAULT_IMPROVE_BUDGET_MS } from './improve/types';
import type { BlueprintImprover } from './improve/types';
import { randomSeed, useImprovement } from './improve/useImprovement';
import { resultIdFromSearch, resultParam } from './storage/resultStore';
import type { ResultStore, StoredResult } from './storage/resultStore';
import { loadDraft } from './storage/formDraft';
import { useFormDraft } from './storage/useFormDraft';
import { useI18n } from './i18n/I18nProvider';
import { linkVersions as versions } from './share/linkVersions';
import { decodeFactoryHash, decodeKindHash, encodeFactoryHash, encodeKindHash, normalizeIntent } from './share/factoryLink';
import type { DecodedKindLink, DecodedLink, KindLinkRecord } from './share/factoryLink';
import type { Translator } from './i18n/translate';
import type { FactoryKindId, KindResult } from './kinds/contract';
import { chosenGame, rememberGame, withChosenGame } from './kinds/gameChoice';
import type { KindGenerator } from './kinds/generation';
import { KindParameters, KindResultPanel, KindSwitch, KindWorkbench, useKindView } from './kinds/KindViews';
import type { SiteKind } from './kinds/KindViews';
import { isRegisteredKind, registeredKindIds } from './kinds/registry';
import { useKindGameData } from './kinds/useKindGameData';
import { useKindGeneration } from './kinds/useKindGeneration';
import { loadKindModule, useKindModule } from './kinds/useKindModule';
import { kindText } from './kinds/useKindText';
import type { RailRequest } from './kinds/rail/request';
import type { RobotsRequest } from './kinds/robots/engine';
import { applyPageMeta, readPageEntry } from './seo/pageEntry';
import type { SeoTopicId } from './seo/pageEntry';

const initialForm = formFromIntent(initialIntent);

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** The address query string without the `?r=<ID>` of a saved result: a link to a request does not carry it. */
function searchWithoutResult(): string {
  const params = new URLSearchParams(window.location.search);
  params.delete(resultParam);
  const search = params.toString();
  return search ? `?${search}` : '';
}

/** How many targets to name in the "The blueprint is still the previous one" line. */
const maxNamedTargets = 2;

/** What the blueprint produces, briefly: "Processing unit, 1/s". */
function goalText(
  targets: readonly { itemId: string; ratePerSecond?: number }[] | undefined, isScience: (id: string) => boolean, { t, item, number }: Pick<Translator, 't' | 'item' | 'number'>
): string | undefined {
  if (!targets?.length) return undefined;
  const named = targets.slice(0, maxNamedTargets).map(({ itemId, ratePerSecond = 0 }) => `${item(itemId)}, ${isScience(itemId)
    ? t('unit.spm', { value: number(ratePerSecond * 60) }) : `${number(ratePerSecond)}${t('unit.perSecond')}`}`);
  return [...named, ...(targets.length > maxNamedTargets ? [`+${targets.length - maxNamedTargets}`] : [])].join('; ');
}

function shareUrl(intent: ProductionIntent, planner: PlannerId): string {
  const { origin, pathname } = window.location;
  return `${origin}${pathname}${searchWithoutResult()}#${encodeFactoryHash(intent, versions, planner)}`;
}

/** Address of a saved improved result: `?r=<ID>` and its own request for the form (the address may already hold another factory); the example has none. */
function resultUrl(id: string, request?: { intent: ProductionIntent; planner: PlannerId }): string {
  const { origin, pathname } = window.location;
  const params = new URLSearchParams(searchWithoutResult());
  params.set(resultParam, id);
  return `${origin}${pathname}?${params.toString()}${request ? `#${encodeFactoryHash(request.intent, versions, request.planner)}` : ''}`;
}

/** A request from the hash is shown: the `?r=<ID>` of an earlier saved result must not win over it after a reload. */
function forgetResultInAddress(): void {
  if (resultIdFromSearch(window.location.search)) {
    window.history.replaceState(null, '', `${window.location.pathname}${searchWithoutResult()}${window.location.hash}`);
  }
}

/** Whose form a request hash fills; `undefined` without a request in it. */
function kindOfHash(hash: string): SiteKind | undefined {
  const kindLink = decodeKindHash(hash, versions);
  if (kindLink.kind === 'ok') return isRegisteredKind(kindLink.link.kind) ? kindLink.link.kind : undefined;
  return decodeFactoryHash(hash, versions).kind === 'ok' ? 'belts' : undefined;
}

/** The form the address opens, known before its request is read. */
function addressKind(): SiteKind {
  if (resultIdFromSearch(window.location.search)) return 'belts';
  const { kind } = readPageEntry();
  return kindOfHash(window.location.hash) ?? (kind && isRegisteredKind(kind) ? kind : 'belts');
}

/** Hash of a factory kind link; the query string without `?r=<ID>`, as for the belt one. */
function kindHash(link: KindLinkRecord): string {
  return `${window.location.pathname}${searchWithoutResult()}#${encodeKindHash(link, versions)}`;
}

function kindLinkNotices(decoded: DecodedKindLink): LinkNotice[] {
  if (decoded.kind === 'none') return [];
  if (decoded.kind === 'error') {
    return [decoded.reason === 'unsupported-schema'
      ? { key: 'link.unsupportedSchema', params: { version: decoded.schemaVersion ?? '?' }, error: true }
      : { key: 'link.malformed', error: true }];
  }
  return [
    ...(decoded.engineMismatch ? [{ key: 'link.engineMismatch', params: decoded.engineMismatch, error: false } as const] : []),
    ...(decoded.catalogMismatch ? [{ key: 'link.catalogMismatch', params: decoded.catalogMismatch, error: false } as const] : [])
  ];
}

function linkNotices(decoded: DecodedLink): LinkNotice[] {
  if (decoded.kind === 'none') return [];
  if (decoded.kind === 'error') {
    return [decoded.reason === 'unsupported-schema'
      ? { key: 'link.unsupportedSchema', params: { version: decoded.schemaVersion ?? '?' }, error: true }
      : { key: decoded.reason === 'malformed' ? 'link.malformed' : 'link.invalidIntent', error: true }];
  }
  return [
    ...(decoded.engineMismatch ? [{ key: 'link.engineMismatch', params: decoded.engineMismatch, error: false } as const] : []),
    ...(decoded.catalogMismatch ? [{ key: 'link.catalogMismatch', params: decoded.catalogMismatch, error: false } as const] : [])
  ];
}

/**
 * The interface composition point. Generation, analysis, improvement and result storage are done by the ports passed in,
 * so App knows nothing about Worker or IndexedDB. Without `improver` there is no improvement; without `store`
 * `?r=<ID>` links do not open.
 */
export function App({ generator, checker = generator, analyzer, improver, store, kindGenerator, seed = randomSeed }: {
  generator: BlueprintGenerator;
  /** Builds request changes in the background before the site suggests them; without it, the same generator. */
  checker?: BlueprintGenerator;
  analyzer: BlueprintAnalyzer;
  improver?: BlueprintImprover;
  store?: ResultStore;
  /** Generation of factory kinds (mining, power plants…); without it the site shows only belt factories. */
  kindGenerator?: KindGenerator;
  /** Seed of the improver's variant order (tests set their own). */
  seed?: () => number;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const kindIds = useMemo(() => (kindGenerator ? registeredKindIds() : []), [kindGenerator]);
  /** The form left before this visit: the page opens with its kind at once, and the address is opened behind it. */
  const [draft, setDraft] = useState(loadDraft);
  const startDraft = useRef(draft);
  const waitingDraft = useRef(draft);
  const dropDraft = useCallback(() => {
    waitingDraft.current = undefined;
    setDraft(undefined);
  }, []);
  const [siteKind, setSiteKind] = useState<SiteKind>(() => kindGenerator ? (draft !== undefined && kindOfHash(draft)) || addressKind() : 'belts');
  const activeKind = siteKind === 'belts' ? undefined : siteKind;
  /** Kinds whose form holds a request of its own (a link, a saved or a generated one): a data set chosen elsewhere does not change it. */
  const settled = useRef(new Set<SiteKind>());
  /** The production style the player saw last: belts or city blocks. */
  const production = useRef<'belts' | 'rail'>('belts');
  const kindModule = useKindModule(activeKind);
  const [kindRequests, setKindRequests] = useState<Partial<Record<FactoryKindId, unknown>>>({});
  const kindGeneration = useKindGeneration(kindGenerator);
  /** Messages about links and drafts, each list in the panel of its own kind. */
  const [allNotices, setAllNotices] = useState<Partial<Record<SiteKind, readonly LinkNotice[]>>>({});
  const showNotices = useCallback((kind: SiteKind, next: readonly LinkNotice[] | ((previous: readonly LinkNotice[]) => readonly LinkNotice[])) =>
    setAllNotices((all) => ({ ...all, [kind]: typeof next === 'function' ? next(all[kind] ?? []) : next })), []);
  const notices = allNotices[siteKind] ?? [];
  const shownKind = useRef(siteKind);
  shownKind.current = siteKind;
  const [rows, setRows] = useState<TargetRow[]>(initialForm.rows);
  const [options, setOptions] = useState<FactoryOptions>(initialForm.options);
  const [mode, setMode] = useState<SiteMode>(() => loadSiteMode(browserStorage()));
  const [planner, setPlanner] = useState<PlannerId>('linear');
  // Data set of the belt factory: Space Age is loaded only after it is chosen or by a link.
  const [gameId, setGameId] = useState<GameDataId>('base');
  const gameIdRef = useRef<GameDataId>('base');
  gameIdRef.current = gameId;
  /** Raised by everything that replaces a request still being opened: its data may arrive after the player has moved on. */
  const openings = useRef({ belts: 0, kind: 0 });
  const [spaceAgeData, setSpaceAgeData] = useState<GameData>();
  const [gameLoad, setGameLoad] = useState<GameDataLoad>();
  const [surfaceId, setSurfaceId] = useState<string>(defaultSurfaceId);
  const [supplied, setSupplied] = useState<string[]>([]);
  const formGame = gameId === 'space-age' && spaceAgeData ? spaceAgeData : baseGameData;
  const formReady = gameId === 'base' || spaceAgeData !== undefined;
  // The planner is read at the moment of launch: changing it does not restart generation by itself.
  const plannerRef = useRef<PlannerId>('linear');
  plannerRef.current = mode === 'advanced' ? planner : 'linear';
  const [activeId, setActiveId] = useState<string>();
  const [tab, setTab] = useState<WorkspaceTab>('canvas');
  const [lanesOn, setLanesOn] = useState(false);
  const [focus, setFocus] = useState<DrawingFocus>();
  const { state, elapsedMs, start, cancel } = useGeneration(generator);
  const improvement = useImprovement(improver, store);
  const [budgetMs, setBudgetMs] = useState(() => loadImproveBudget(browserStorage(), DEFAULT_IMPROVE_BUDGET_MS));
  const budgetRef = useRef(budgetMs);
  budgetRef.current = budgetMs;
  const seedRef = useRef(seed);
  seedRef.current = seed;
  /** A saved improved result opened by a `?r=<ID>` link: shown instead of generation. */
  const [stored, setStored] = useState<{ id: string; record: StoredResult }>();
  /** The screen shows the first-visit example, not the player's request. */
  const [example, setExample] = useState(false);
  /** What the address asks for is already in the form: only now may a draft change it. */
  const [opened, setOpened] = useState(false);
  /** Runs that built exactly what the form shows: after each one its state is the new baseline for "Settings changed". */
  const [formRun, setFormRun] = useState({ seq: 0, isForm: true });
  const [baseline, setBaseline] = useState<{ seq: number; key?: string }>({ seq: 0 });
  const markForm = useCallback((isForm = true) => setFormRun(({ seq }) => ({ seq: seq + 1, isForm })), []);
  const running = state.status === 'running';
  const generated = state.status === 'done' ? state.result : undefined;
  const improved = improvement.state.status !== 'idle' && improvement.state.base === generated ? improvement.state.best?.result : undefined;
  const preliminary = useMemo<GenerationPreliminary | undefined>(() => state.status === 'running' && state.preliminary
    ? { kind: 'preliminary', artifact: state.preliminary.artifact } : undefined, [state]);
  // Shown: saved result, the improver's better blueprint, final, preliminary — whichever comes first.
  const result: GenerationResult | GenerationPreliminary | undefined = stored?.record.result ?? improved ?? generated ?? preliminary;
  const traced = result?.kind === 'preliminary' ? undefined : result;
  const intent = stored ? stored.record.intent : state.status === 'idle' ? undefined : state.intent;
  const linkPlanner = stored ? stored.record.planner : state.status === 'idle' ? 'linear' : state.planner;
  // A Space Age request is launched only with its data already loaded, so its set is always here.
  const resultGame = gameDataOfIntent(intent) === 'space-age' && spaceAgeData ? spaceAgeData : baseGameData;
  const view = useResultView(result, activeId, resultGame.catalog);
  const freshness = useFreshness(analyzer, result?.kind === 'success' && resultGame.id === 'space-age' ? wholeFactory(result.artifact, result.trace) : undefined,
    resultGame.id);
  const freshnessIssues = freshness.status === 'done' ? freshness.issues : undefined;
  const issues = useMemo(() => [...traced?.trace?.issues ?? [], ...freshnessIssues ?? []], [traced, freshnessIssues]);
  const link = useMemo(() => intent && shareUrl(intent, linkPlanner), [intent, linkPlanner]);
  const savedId = improvement.state.status === 'done' ? improvement.state.savedId : undefined;
  const laneState = useLaneLoads(analyzer, view.active, lanesOn && tab === 'canvas', resultGame.id);
  const lanes = useMemo(() => ({ enabled: lanesOn, state: laneState, onToggle: () => setLanesOn((on) => !on) }), [lanesOn, laneState]);
  const fuelItemId = intent?.options.fuelItemId ?? resultGame.catalog.defaults?.fuelItemId;
  const sciencePacks = intent?.options.constraints?.sciencePacks;
  const constraints = useMemo(() => constraintDiagnostics(intent, resultGame.catalog, traced?.trace?.graph, view.layouts),
    [intent, resultGame, traced, view.layouts]);
  // Without a result the graph is unknown (`undefined`); failure before the calculation is `null`.
  const surface = useMemo(() => surfaceNotes(intent, resultGame.catalog, view.layouts, traced && (traced.trace?.graph ?? null)),
    [intent, resultGame, view.layouts, traced]);
  const advice = useMemo(() => surfaceAdvice(intent, resultGame.catalog), [intent, resultGame]);
  const fixes = useMemo(() => surfaceFixes(intent, advice, resultGame.catalog), [intent, advice, resultGame]);
  const rawNotes = useMemo(() => surface.filter((note) => note.kind === 'raw-target'), [surface]);
  const mines = useMemo(() => kindGenerator ? mineOffers(rawNotes, advice, resultGame.catalog) : [], [kindGenerator, rawNotes, advice, resultGame]);
  const postponed = useMemo(() => postponedItems(resultGame.catalog), [resultGame]);
  const postponedList = useMemo(() => [...postponed], [postponed]);
  const resultContext = useMemo<GameDataContextValue>(() => ({ game: resultGame }), [resultGame]);
  const formSupplied = mode === 'advanced' ? supplied : undefined;
  const producible = useMemo(() => gameId === 'space-age' && spaceAgeData
    ? surfaceProducible(spaceAgeData, surfaceId, formSupplied) : undefined, [gameId, spaceAgeData, surfaceId, formSupplied]);
  const formContext = useMemo<GameDataContextValue>(() => ({
    game: formGame,
    ...(formGame.id === 'space-age' && { surfaceId, ...(formSupplied && { suppliedItems: formSupplied }), ...(producible && { producible }) })
  }), [formGame, surfaceId, formSupplied, producible]);

  // Base game: the request carries no data set and no surface.
  const gameChoice = useMemo<GameChoice | undefined>(() => formGame.id === 'space-age' ? { game: formGame, surfaceId, suppliedItems: supplied }
    : supplied.length ? { game: formGame, suppliedItems: supplied } : undefined, [formGame, surfaceId, supplied]);
  // The baseline is the form state, not the request: a link may carry what the form does not show, and that is not a player's change.
  const formKey = useMemo(() => JSON.stringify([gameId, gameId === 'base' && mode === 'advanced' ? planner : 'linear',
    buildIntent(rows, { ...options, layoutMode: 'modular' }, mode, gameChoice)]), [gameId, planner, rows, options, mode, gameChoice]);
  // The form filled by a link and the launch arrive in one render, so the form is already the new one here.
  if (baseline.seq !== formRun.seq) setBaseline({ seq: formRun.seq, key: formRun.isForm ? formKey : '' });
  // Style is separate: "Show separate workshops" changes it together with the request, and that is not a settings change.
  const formChanged = (baseline.key !== undefined && baseline.key !== formKey)
    || (intent !== undefined && beltStyleOf(intent.layoutMode) !== beltStyleOf(options.layoutMode));

  // The last shown blueprint: while a new one is computed it stays on screen, dimmed.
  const lastDrawing = useRef<{ view: ResultView; issues: ValidationIssue[]; context: GameDataContextValue }>();
  useEffect(() => {
    if (view.active) lastDrawing.current = { view, issues, context: resultContext };
  }, [view, issues, resultContext]);
  const previous = running && !view.active && tab === 'canvas' ? lastDrawing.current : undefined;

  /** Data set: vanilla at once, Space Age as a lazy chunk; a load error stays visible next to the switch. */
  const ensureGame = useCallback((id: GameDataId): Promise<GameData> => {
    if (id === 'base') {
      setGameLoad(undefined);
      return Promise.resolve(baseGameData);
    }
    setGameLoad({ status: 'loading' });
    return loadGameData(id).then((game) => {
      setSpaceAgeData(game);
      setGameLoad(undefined);
      return game;
    }, (error: unknown) => {
      // A set the form does not show (carried over from another kind) is not missed by anybody: the form stays as it is.
      setGameLoad(gameIdRef.current === id ? { status: 'error', message: error instanceof Error ? error.message : String(error) } : undefined);
      throw error;
    });
  }, []);

  const changeBudget = useCallback((next: number) => {
    setBudgetMs(next);
    saveImproveBudget(browserStorage(), next);
  }, []);

  // After a successful fast path the improver looks for a better blueprint within the chosen time.
  const startImprovement = improvement.start;
  useEffect(() => {
    if (state.status !== 'done' || state.result.kind !== 'success' || !improver || budgetRef.current <= 0) return;
    // The book for a too large base-game request: the improver's engine in each Worker would again build the whole factory that already failed.
    if (gameDataOfIntent(state.intent) === 'base' && state.result.trace.issues.some(({ code }) => code === 'FACTORY_SPLIT' || code === 'FACTORY_SPLIT_BLOCKS')) return;
    // Fallback layout: the shown blueprint is improved, not the mode that failed.
    const { fallback } = state.result;
    const drawn = fallback ? { ...state.intent, layoutMode: fallback.used } : state.intent;
    startImprovement({ intent: drawn, planner: state.planner, base: state.result, budgetMs: budgetRef.current, seed: seedRef.current() });
  }, [state, improver, startImprovement]);

  // A better blueprint was saved: the address becomes a `?r=<ID>` link to it. While the player is at another factory kind, the address is that kind's.
  const addressedId = useRef<string>();
  useEffect(() => {
    // The same request built again finds the same blueprint, and its address has lost the ID meanwhile.
    if (!savedId) addressedId.current = undefined;
    if (!savedId || !intent || activeKind || addressedId.current === savedId) return;
    addressedId.current = savedId;
    window.history.replaceState(null, '', resultUrl(savedId, example ? undefined : { intent, planner: linkPlanner }));
  }, [savedId, intent, linkPlanner, example, activeKind]);

  const changeMode = useCallback((next: SiteMode) => {
    setMode(next);
    saveSiteMode(browserStorage(), next);
  }, []);

  const select = useCallback((layoutId: string) => {
    setFocus(undefined);
    setActiveId(layoutId);
  }, []);

  /** Jump from a report or diagnostic to a place on the blueprint: the right block, the blueprint tab, the camera. */
  const showOnDrawing = useCallback<ShowOnDrawing>(({ layoutId, target }) => {
    setActiveId(layoutId);
    setTab('canvas');
    setFocus((previous) => ({ layoutId, ...(target && { target }), seq: (previous?.seq ?? 0) + 1 }));
  }, []);

  const resetImprovement = improvement.reset;
  const run = useCallback((next: ProductionIntent, updateHash: boolean, requestedPlanner: PlannerId = plannerRef.current) => {
    // Space Age factories are planned only by HiGHS: both in the link and in the improver.
    const runPlanner: PlannerId = gameDataOfIntent(next) === 'space-age' ? 'highs' : requestedPlanner;
    openings.current.belts++;
    if (updateHash) settled.current.add('belts');
    setActiveId(undefined);
    setFocus(undefined);
    setStored(undefined);
    setExample(false);
    resetImprovement();
    // New request: the `?r=<ID>` link to a saved result is removed from the address.
    if (updateHash) {
      window.history.replaceState(null, '', `${window.location.pathname}${searchWithoutResult()}#${encodeFactoryHash(next, versions, runPlanner)}`);
    } else {
      forgetResultInAddress();
    }
    start(next, runPlanner);
  }, [start, resetImprovement]);

  /** The default factory when the player has not asked for anything yet: the form shows the same one. */
  const runExample = useCallback(() => {
    run(initialIntent, false);
    markForm();
    setExample(true);
    setOpened(true);
  }, [run, markForm]);

  /**
   * The form from a link's request; options that simple mode does not offer, and HiGHS, open advanced mode. A Space Age
   * request carries its own data set, surface and imported items; HiGHS is mandatory in it, so it does not change the mode.
   */
  const fillForm = useCallback((linked: ProductionIntent, linkedPlanner: PlannerId, game: GameData = baseGameData) => {
    const form = formFromIntent(linked, game);
    setRows(form.rows);
    setOptions(form.options);
    setGameId(game.id);
    setSupplied(linked.options.suppliedItems?.map(({ itemId }) => itemId) ?? []);
    if (game.id === 'space-age') {
      setSurfaceId(linked.options.surfaceId ?? defaultSurfaceId);
    } else {
      setPlanner(linkedPlanner);
    }
    // The mode choice in storage is not changed.
    if (form.mode === 'advanced' || (game.id === 'base' && linkedPlanner !== 'linear')) setMode('advanced');
  }, []);

  /** A request from a link or storage: for Space Age its data is loaded first, and by then the player may want something else. */
  const withGameOf = useCallback((linked: ProductionIntent, then: (game: GameData) => void) => {
    const id = gameDataOfIntent(linked);
    if (id === 'base') {
      then(baseGameData);
      return;
    }
    const opening = openings.current.belts;
    setGameId(id);
    ensureGame(id).then((game) => {
      if (openings.current.belts === opening) then(game);
    }, () => undefined);
  }, [ensureGame]);

  const startKind = kindGeneration.start;
  /** The request of a factory kind from its link record; `undefined` — the record was not parsed. */
  const readKind = useCallback(async ({ kind, schema, record }: KindLinkRecord): Promise<unknown> => {
    const { engine } = await loadKindModule(kind);
    // A record from another data set (Space Age) is parsed with that set's catalog.
    const game = engine.recordGameData?.(record, schema) ?? 'base';
    return engine.decode(record, schema, game === 'base' ? catalog : await loadGameCatalog(game));
  }, []);
  /** A factory kind from a link: its part is loaded, parses the record and starts generation. */
  const openKind = useCallback((decoded: Extract<DecodedKindLink, { kind: 'ok' }>, extra: readonly LinkNotice[]) => {
    const { kind } = decoded.link;
    settled.current.add(kind);
    const opening = openings.current.kind;
    showNotices(kind, [...extra, ...kindLinkNotices(decoded)]);
    readKind(decoded.link).then((request) => {
      if (openings.current.kind !== opening) return;
      setOpened(true);
      if (request === undefined) {
        showNotices(kind, [...extra, { key: 'link.invalidIntent', error: true }]);
        return;
      }
      setKindRequests((previous) => ({ ...previous, [kind]: request }));
      startKind(kind, request);
    }, (error: unknown) => showNotices(kind, [...extra, { key: 'kinds.loadFailed', params: { message: String(error) }, error: true }]));
  }, [readKind, startKind, showNotices]);

  /**
   * `keepsKind` — the form on screen stays (a draft), the request of the address is opened behind it. A link that does not
   * open belongs to no kind: `failedIn` is the kind the player sees instead, and the reason is shown there.
   */
  const openFromHash = useCallback((extra: readonly LinkNotice[] = [], keepsKind = false, failedIn = shownKind.current): boolean => {
    openings.current.belts++;
    openings.current.kind++;
    // A draft may already be back in the form on screen: its message stays.
    const fail = (reasons: readonly LinkNotice[]) => {
      showNotices(failedIn, (previous) => [...extra, ...reasons, ...previous.filter(({ key }) => key === 'draft.restored')]);
      return false;
    };
    const kindLink = decodeKindHash(window.location.hash, versions);
    if (kindLink.kind === 'ok' && kindGenerator && isRegisteredKind(kindLink.link.kind)) {
      forgetResultInAddress();
      if (!keepsKind) setSiteKind(kindLink.link.kind);
      openKind(kindLink, extra);
      return true;
    }
    if (kindLink.kind !== 'none') {
      return fail(kindLink.kind === 'ok'
        ? [{ key: 'link.unknownKind', params: { kind: kindLink.link.kind }, error: true }]
        : kindLinkNotices(kindLink));
    }
    const decoded = decodeFactoryHash(window.location.hash, versions);
    if (decoded.kind !== 'ok') return fail(linkNotices(decoded));
    showNotices('belts', [...extra, ...linkNotices(decoded)]);
    if (!keepsKind) setSiteKind('belts');
    settled.current.add('belts');
    withGameOf(decoded.intent, (game) => {
      fillForm(decoded.intent, decoded.planner, game);
      run(decoded.intent, false, decoded.planner);
      markForm();
      setOpened(true);
    });
    return true;
  }, [run, fillForm, markForm, withGameOf, kindGenerator, openKind, showNotices]);

  /** Saved improved result: the same bytes, without generation. */
  const openStored = useCallback((id: string, record: StoredResult) => {
    settled.current.add('belts');
    withGameOf(record.intent, (game) => {
      fillForm(record.intent, record.planner, game);
      setActiveId(undefined);
      setFocus(undefined);
      resetImprovement();
      setStored({ id, record });
      setExample(false);
      markForm();
      setOpened(true);
      showNotices('belts', record.engine === ENGINE_VERSION ? []
        : [{ key: 'stored.engineMismatch', params: { linked: record.engine, current: ENGINE_VERSION }, error: false }]);
    });
  }, [fillForm, markForm, withGameOf, resetImprovement, showNotices]);

  /** The form with the machines of another data set and without what it does not know. */
  const fitForm = useCallback((game: GameData) => {
    setOptions(({ sciencePacks, ...previous }) => ({
      ...previous,
      machines: defaultMachinesOf(game),
      beltTier: game.beltTiers.includes(previous.beltTier) ? previous.beltTier : defaultOptions.beltTier,
      ...(sciencePacks && { sciencePacks: sciencePacks.filter((id) => game.sciencePacks.includes(id)) }),
      enabledRecipes: previous.enabledRecipes.filter((id) => game.isKnownId(id)),
      disabledRecipes: previous.disabledRecipes.filter((id) => game.isKnownId(id))
    }));
    setSupplied((previous) => previous.filter((itemId) => game.isKnownId(itemId)));
    setRows((previous) => {
      const known = previous.filter(({ itemId }) => game.isKnownId(itemId));
      return known.length ? known : [newRow('iron-plate', '30')];
    });
  }, []);

  /** Another data set: machines are its defaults, targets it does not know are removed. */
  const changeGame = useCallback((next: GameDataId): Promise<void> => {
    openings.current.belts++;
    gameIdRef.current = next;
    setGameId(next);
    return ensureGame(next).then((game) => {
      if (gameIdRef.current === next) fitForm(game);
    }, () => undefined);
  }, [ensureGame, fitForm]);

  const formNow = useRef({ isChanged: false, hasOwnMachines: false });
  formNow.current = { isChanged: formChanged, hasOwnMachines: JSON.stringify(options.machines) !== JSON.stringify(defaultMachinesOf(formGame)) };
  /**
   * The data set chosen in another kind of factory, for a form that has no request of its own. What the player has filled
   * in stays, and the example beside it stays an example: this is not a change of the form.
   */
  const carryGame = useCallback(() => {
    const next = chosenGame('belts');
    const isDraftComing = waitingDraft.current !== undefined && kindOfHash(waitingDraft.current) === 'belts';
    if (next === undefined || next === gameIdRef.current || settled.current.has('belts') || isDraftComing) return;
    const opening = openings.current.belts;
    ensureGame(next).then((game) => {
      const { isChanged, hasOwnMachines } = formNow.current;
      // Space Age has everything of the base game, but not the other way round.
      if (openings.current.belts !== opening || (isChanged && (next === 'base' || hasOwnMachines))) return;
      setGameId(next);
      fitForm(game);
      if (!isChanged) markForm();
    }, () => undefined);
  }, [ensureGame, fitForm, markForm]);

  useEffect(() => {
    const topic: SeoTopicId = siteKind !== 'belts' ? siteKind : gameId === 'space-age' ? 'space-age' : 'belts';
    applyPageMeta(topic, i18n.locale);
  }, [siteKind, gameId, i18n.locale]);

  useEffect(() => {
    let active = true;
    const keepsKind = startDraft.current !== undefined;
    const entry = readPageEntry();
    const entryKind = entry.kind && kindGenerator && isRegisteredKind(entry.kind) ? entry.kind : undefined;
    const openDefault = () => {
      if (entryKind) {
        if (entryKind === 'rail') production.current = 'rail';
        if (!keepsKind) setSiteKind(entryKind);
        setOpened(true);
      } else if (entry.game === 'space-age') {
        settled.current.add('belts');
        void changeGame('space-age').then(() => {
          markForm();
          setOpened(true);
        });
      } else {
        runExample();
        carryGame();
      }
    };
    const id = resultIdFromSearch(window.location.search);
    if (id && store) {
      void store.load(id).catch(() => undefined).then((record) => {
        if (!active) return;
        if (record) openStored(id, record);
        else if (!openFromHash([{ key: 'stored.missing', params: { id }, error: true }], keepsKind, keepsKind ? undefined : entryKind)) openDefault();
      });
    } else if (!openFromHash([], keepsKind)) {
      openDefault();
    }
    const onHashChange = () => {
      setAllNotices({});
      openFromHash();
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      active = false;
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [carryGame, changeGame, kindGenerator, markForm, openFromHash, openStored, runExample, store]);

  function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running || !rows.length) return;
    dropDraft();
    const invalid = rows.find((row) => Number.isNaN(rowRatePerSecond(row)));
    if (invalid) {
      const input = document.getElementById(rateInputId(invalid)) as HTMLInputElement | null;
      input?.setCustomValidity(t('targets.rateInvalid'));
      input?.reportValidity();
      return;
    }
    showNotices('belts', []);
    run(formIntent(rows, options), true);
    markForm();
    showResultOnPhone();
  }

  /** The form's request in the chosen style. The main bus first gives separate workshops: the result's button composes them into one factory. */
  function formIntent(formRows: readonly TargetRow[], formOptions: FactoryOptions): ProductionIntent {
    // Simple mode does not pass a layout, so the style is added to the finished request.
    const layoutMode = beltStyleOf(formOptions.layoutMode) === 'compact-factory' ? 'compact-factory' : 'modular';
    return normalizeIntent({ ...buildIntent(formRows, formOptions, mode, gameChoice), layoutMode });
  }

  /** The form from a FactorioLab link; like our own link, advanced-mode options open advanced mode. */
  const importForm = useCallback(({ form, game, surfaceId: linkedSurface }: ImportedLink) => {
    // A FactorioLab set with planets opens Space Age (the import has already loaded its data), the rest the base game.
    settled.current.add('belts');
    setGameId(game);
    if (game === 'space-age') {
      setSurfaceId(linkedSurface ?? defaultSurfaceId);
    }
    setSupplied([]);
    setRows(form.rows);
    // FactorioLab has no factory style: the chosen one stays.
    setOptions((previous) => ({ ...form.options, layoutMode: previous.layoutMode }));
    if (form.mode === 'advanced') setMode('advanced');
  }, []);

  /** Factory kinds: a mine or wells for a raw-resource target, at the same rate. */
  function openMine({ itemId, surfaceId: mineSurface }: MineOffer) {
    const target = intent?.targets?.find((entry) => entry.itemId === itemId);
    if (!intent || !target) return;
    Promise.all([import('./kinds/mining/engine'), loadKindModule('mining')]).then(([{ miningEngine, miningRequestFor }]) => {
      const request = miningRequestFor(resultGame.catalog, mineSurface, itemId, target.ratePerSecond ?? 0, intent.options.beltTier);
      if (!request) return;
      openings.current.kind++;
      settled.current.add('mining');
      window.history.replaceState(null, '', kindHash({ kind: 'mining', schema: miningEngine.schema, record: miningEngine.encode(request) }));
      showNotices('mining', []);
      setSiteKind('mining');
      setKindRequests((previous) => ({ ...previous, mining: request }));
      startKind('mining', request);
    }, (error: unknown) => showNotices('belts', [{ key: 'kinds.loadFailed', params: { message: String(error) }, error: true }]));
  }

  /** The same request with another layout: separate workshops or a main bus factory. */
  function buildAs(layoutMode: 'modular' | 'main-bus') {
    if (!intent) return;
    setOptions((previous) => ({ ...previous, layoutMode }));
    run({ ...intent, layoutMode }, true, linkPlanner);
  }
  const showWorkshops = () => buildAs('modular');
  // The single factory has already turned a too large request into a book of factories: nothing more to compose, but you can go back to workshops.
  const isSplitFactory = result?.kind === 'success' && result.artifact.blocks.length > 1 && !result.fallback && (intent?.layoutMode ?? 'modular') !== 'modular';
  // When the bus has already failed for this request, there is no point offering it again.
  const canAssemble = result?.kind === 'success' && result.artifact.blocks.length > 1 && !result.fallback && !isSplitFactory;

  /** The request changed so that the surface can produce its targets. */
  function changedIntent({ bring = [], surfaceId: nextSurface }: SurfaceFix): ProductionIntent | undefined {
    if (!intent) return undefined;
    const form = formFromIntent(intent, resultGame);
    const suppliedItems = [...intent.options.suppliedItems?.map(({ itemId }) => itemId) ?? [], ...bring];
    // Simple mode does not pass a layout, and the factory must stay as it was built.
    return normalizeIntent({ ...buildIntent(form.rows, form.options, suppliedItems.length ? 'advanced' : form.mode, {
      game: resultGame, surfaceId: nextSurface ?? intent.options.surfaceId ?? defaultSurfaceId, suppliedItems
    }), layoutMode: form.options.layoutMode });
  }

  const checkedFixes = useCheckedFixes(checker, fixes, changedIntent, postponed);

  /** Builds the changed request at once: the form already shows it. */
  function applySurfaceFix(fix: SurfaceFix) {
    const next = changedIntent(fix);
    if (!next) return;
    fillForm(next, 'highs', resultGame);
    showNotices('belts', []);
    run(next, true);
    markForm();
  }

  // Factory kind. The default request appears once the kind's part has loaded; a request from a link gets ahead of it.
  const kindEngine = kindModule.status === 'ready' ? kindModule.module.engine : undefined;
  const kindUi = kindModule.status === 'ready' ? kindModule.module.ui : undefined;
  const kindRequest = activeKind && kindRequests[activeKind];
  useEffect(() => {
    if (kindModule.status !== 'ready') return;
    const { id, module } = kindModule;
    setKindRequests((previous) => {
      const request = previous[id] ?? module.engine.defaultRequest(catalog);
      const next = settled.current.has(id) ? request : withChosenGame(module, request);
      return next === previous[id] ? previous : { ...previous, [id]: next };
    });
  }, [kindModule]);
  function changeKindRequest(next: unknown) {
    if (!activeKind) return;
    const game = kindEngine?.gameData?.(next);
    if (game !== undefined && kindUi?.changeGameData && game !== kindEngine?.gameData?.(kindRequest)) rememberGame(activeKind, game);
    setKindRequests((current) => ({ ...current, [activeKind]: next }));
  }
  const kindState = kindGeneration.state.status !== 'idle' && kindGeneration.state.kind === activeKind
    ? kindGeneration.state : { status: 'idle' as const };
  // Blueprints, reports and names of a kind's result come from the data set of its request; Space Age is shown once its data is there.
  // The kind's part names the set, so without it the result waits: a Space Age blueprint cannot be drawn with the base-game catalog.
  const kindResultGame = useKindGameData(kindState.status === 'idle' ? 'base' : kindEngine?.gameData?.(kindState.request) ?? 'base').game;
  const kindResultContext = useMemo<GameDataContextValue>(() => ({ game: kindResultGame ?? baseGameData }), [kindResultGame]);
  const kindResult = kindState.status === 'done' && kindEngine?.id === kindState.kind && kindResultGame ? kindState.result : undefined;
  // As for the belt factory: while a new one is computed, the previous blueprint of this kind stays on screen.
  const lastKind = useRef<{ kind: FactoryKindId; result: KindResult; context: GameDataContextValue }>();
  useEffect(() => {
    if (activeKind && kindResult?.kind === 'success') lastKind.current = { kind: activeKind, result: kindResult, context: kindResultContext };
  }, [activeKind, kindResult, kindResultContext]);
  const previousKind = kindState.status === 'running' && lastKind.current?.kind === activeKind ? lastKind.current : undefined;
  const kindView = useKindView(kindResult ?? previousKind?.result);
  const kindLink = useMemo(() => {
    if (kindState.status !== 'done' || !kindEngine || kindEngine.id !== kindState.kind) return undefined;
    const { origin } = window.location;
    return `${origin}${kindHash({ kind: kindState.kind, schema: kindEngine.schema, record: kindEngine.encode(kindState.request) })}`;
  }, [kindState, kindEngine]);

  const kindChanged = useMemo(() => {
    if (kindState.status !== 'done' || kindState.result.kind !== 'success' || kindEngine?.id !== kindState.kind || kindRequest === undefined) return false;
    return JSON.stringify(kindEngine.encode(kindState.request)) !== JSON.stringify(kindEngine.encode(kindRequest));
  }, [kindState, kindEngine, kindRequest]);

  /** The form on screen as a link hash, if a reload would lose it. */
  function changedForm(): string | undefined {
    if (activeKind) {
      if (kindModule.status !== 'ready' || !kindEngine || kindRequest === undefined) return undefined;
      const record = kindEngine.encode(kindRequest);
      // Before the first generation of a kind, a reload of its own page gives the default form, and of another page none.
      const known = kindState.status !== 'idle' ? kindState.request : readPageEntry().kind === activeKind
        ? withChosenGame(kindModule.module, kindEngine.defaultRequest(catalog)) : undefined;
      if (known !== undefined && JSON.stringify(kindEngine.encode(known)) === JSON.stringify(record)) return undefined;
      return encodeKindHash({ kind: activeKind, schema: kindEngine.schema, record }, versions);
    }
    // A form with an invalid rate is not a request, so there is nothing to keep.
    if (!formReady || !formChanged || !rows.length || rows.some((row) => Number.isNaN(rowRatePerSecond(row)))) return undefined;
    return encodeFactoryHash(formIntent(rows, options), versions, gameId === 'space-age' ? 'highs' : plannerRef.current);
  }

  /** Fills the form from a draft; the blueprint stays the one of the address. */
  function applyDraft(hash: string) {
    const restored: LinkNotice = { key: 'draft.restored', error: false };
    /** `false` — the player has changed something while the draft was loading: their choice stays. */
    const take = () => {
      const isWanted = waitingDraft.current === hash;
      dropDraft();
      return isWanted;
    };
    const kindLink = decodeKindHash(hash, versions);
    const decoded = decodeFactoryHash(hash, versions);
    if (kindLink.kind === 'ok' && kindGenerator && isRegisteredKind(kindLink.link.kind)) {
      const { kind } = kindLink.link;
      readKind(kindLink.link).then((request) => {
        if (!take() || request === undefined) return;
        setKindRequests((previous) => ({ ...previous, [kind]: request }));
        showNotices(kind, (previous) => [...previous, restored]);
      }, dropDraft);
    } else if (decoded.kind === 'ok') {
      withGameOf(decoded.intent, (game) => {
        if (!take()) return;
        fillForm(decoded.intent, decoded.planner, game);
        showNotices('belts', (previous) => [...previous, restored]);
      });
    } else {
      dropDraft();
    }
  }

  // The request of the address fills the form of its own kind, so a draft of the same kind waits for it.
  useFormDraft({ draft, isReady: opened || (draft !== undefined && kindOfHash(draft) !== addressKind()), read: changedForm, apply: applyDraft });

  const isInitialForm = () => beltStyleOf(options.layoutMode) === beltStyleOf(initialIntent.layoutMode)
    && formKey === JSON.stringify(['base', 'linear', buildIntent(initialForm.rows, { ...initialForm.options, layoutMode: 'modular' }, mode)]);

  function changeKind(next: SiteKind) {
    // "Production" returns the style the player left from.
    const target = next === 'belts' ? production.current : next;
    setSiteKind(target);
    // A link to a kind opens the site without a belt factory: the first switch to belts builds the default one. A saved
    // result stays, and a form that asks for something else waits for "Generate".
    if (target !== 'belts') return;
    if (state.status === 'idle' && !stored && isInitialForm()) runExample();
    carryGame();
  }

  /** Belt style in the form; a blueprint of another style (or none) is at once replaced by one of this style. */
  function showStyle(style: ReturnType<typeof beltStyleOf>, nextRows: TargetRow[], nextOptions: FactoryOptions) {
    const styled: FactoryOptions = { ...nextOptions, layoutMode: style === 'compact-factory' ? style : 'modular' };
    setRows(nextRows);
    setOptions(styled);
    if (intent && beltStyleOf(intent.layoutMode) === style) return;
    const isValid = nextRows.length > 0 && nextRows.every((row) => !Number.isNaN(rowRatePerSecond(row)));
    if (isValid && formReady) {
      showNotices('belts', []);
      run(formIntent(nextRows, styled), true);
      markForm();
    } else if (!intent) {
      run({ ...initialIntent, layoutMode: styled.layoutMode }, true);
      // The default factory was built instead of an invalid rate: the form shows something else.
      markForm(false);
    }
  }

  /** Another style of the same factory: targets and belt move over with the player. */
  function changeStyle(style: FactoryStyle) {
    if (style !== 'city-block' && siteKind === 'belts') {
      showStyle(style, rows, options);
      return;
    }
    import('./kinds/rail/targetRows').then(({ cityRequest, rowsOf }) => {
      const city = kindRequests.rail as RailRequest | undefined;
      if (style === 'city-block') {
        setKindRequests((previous) => ({ ...previous, rail: cityRequest(rows, options.beltTier, city) }));
        showNotices('rail', []);
        setSiteKind('rail');
        return;
      }
      setSiteKind('belts');
      if (city?.targets?.length) showStyle(style, rowsOf(city.targets), { ...options, beltTier: city.beltTier });
      else showStyle(style, rows, options);
    }, (error: unknown) => showNotices(siteKind, [{ key: 'kinds.loadFailed', params: { message: String(error) }, error: true }]));
  }

  function generateKind() {
    if (!activeKind || !kindEngine || kindRequest === undefined || kindState.status === 'running') return;
    dropDraft();
    openings.current.kind++;
    settled.current.add(activeKind);
    window.history.replaceState(null, '', kindHash({ kind: activeKind, schema: kindEngine.schema, record: kindEngine.encode(kindRequest) }));
    showNotices(activeKind, []);
    kindGeneration.start(activeKind, kindRequest);
    showResultOnPhone();
  }

  // City blocks are a production style, not a separate kind: they are chosen with the cards under the switch.
  const isProduction = siteKind === 'belts' || siteKind === 'rail';
  if (isProduction) production.current = siteKind;
  const cityBlocked = siteKind === 'belts' && gameId === 'space-age' && kindIds.includes('rail');
  const siteMode = { mode, onChange: changeMode };
  const kindSwitch = kindIds.length > 0 && <>
    <KindSwitch value={isProduction ? 'belts' : siteKind} kinds={kindIds.filter((id) => id !== 'rail')} onChange={changeKind} />
    {isProduction && kindIds.includes('rail') && <FactoryStyleSwitch value={siteKind === 'rail' ? 'city-block' : beltStyleOf(options.layoutMode)} onChange={changeStyle}
      {...(cityBlocked && { cityBlocked: t('style.cityBaseOnly') })} />}
  </>;
  if (activeKind) {
    const title = kindUi ? kindText(kindUi.messages, i18n.locale, 'title') : t(`kinds.${activeKind}`);
    const kindGoal = ((activeKind === 'rail' || activeKind === 'robots') && kindState.status !== 'idle'
      ? goalText((kindState.request as RailRequest | RobotsRequest).targets, baseGameData.isScienceItem, i18n) : undefined) ?? title;
    return (
      <main>
        <SiteHeader page="generator" />
        <div className="workspace">
          <SiteModeContext.Provider value={siteMode}>
            <section className="parameters" aria-labelledby="parameters-heading" onChangeCapture={dropDraft}>
              <h2 className="visually-hidden" id="parameters-heading">{t('params.heading')}</h2>
              {kindSwitch}
              <KindParameters module={kindModule} request={kindRequest} advanced={mode === 'advanced'} running={kindState.status === 'running'}
                next={kindChanged || kindResult?.kind !== 'success'}
                onChange={changeKindRequest} onGenerate={generateKind} />
            </section>
          </SiteModeContext.Provider>
          <GameDataProvider value={kindResultContext}>
            <KindResultPanel state={kindState} view={kindView} elapsedMs={kindGeneration.elapsedMs} onCancel={kindGeneration.cancel} ui={kindUi}
              notices={notices} changed={kindChanged} goal={kindGoal} {...(kindLink && { link: kindLink })}>
              <GameDataProvider value={previousKind?.context ?? kindResultContext}>
                <KindWorkbench key={activeKind} result={kindResult ?? previousKind?.result} view={kindView} ui={kindUi} title={title} analyzer={analyzer}
                  previous={Boolean(previousKind)} changed={kindChanged} />
              </GameDataProvider>
            </KindResultPanel>
          </GameDataProvider>
        </div>
      </main>
    );
  }

  const hasBlueprint = traced?.kind === 'success';
  const changed = formChanged && !running && Boolean(view.active);
  const goal = goalText(intent?.targets, resultGame.isScienceItem, i18n);
  const isFailed = generated?.kind === 'failure' || (generated?.kind === 'success' && generated.fallback !== undefined);
  const statusPlace = stored ? 'details' : isFailed ? 'notices' : generated ? 'details' : 'bar';
  return (
    <main>
      <SiteHeader page="generator" />

      <div className="workspace">
        <SiteModeContext.Provider value={siteMode}>
          <section className="parameters" aria-labelledby="parameters-heading" onChangeCapture={dropDraft}>
            <h2 className="visually-hidden" id="parameters-heading">{t('params.heading')}</h2>
            {kindSwitch}
            <GameDataProvider value={formContext}>
              <form onSubmit={generate} onInvalidCapture={openInvalid} noValidate={false}>
                <TargetsForm rows={rows} onChange={setRows}>
                  <SciencePreset key={formGame.id} onApply={setRows} />
                  <FactorioLabImport onImport={importForm} loadGame={ensureGame} />
                </TargetsForm>
                <OptionsForm options={options} mode={mode} onChange={setOptions}
                  others={{ suppliedItems: supplied, ...(gameId === 'base' && { planner }) }}
                  before={<>
                    <GameDataSwitch value={gameId} surfaceId={surfaceId} {...(gameLoad && { load: gameLoad })}
                      onChange={(next) => {
                        rememberGame('belts', next);
                        void changeGame(next);
                      }} onSurface={setSurfaceId} />
                    {cityBlocked && <p className="small muted" id={cityBlockedId}>{t('style.cityBaseOnly')}</p>}
                  </>}>
                  {mode === 'advanced' && (formGame.id === 'space-age' || supplied.length > 0) && <>
                    <h3>{t('more.supply')}</h3>
                    <SuppliedItems items={supplied} exclude={rows.map(({ itemId }) => itemId)} onChange={setSupplied} />
                  </>}
                  {mode === 'advanced' && <PlannerSelect planner={planner} onChange={setPlanner} spaceAge={gameId === 'space-age'} />}
                  {improver && <>
                    <h3>{t('more.after')}</h3>
                    <ImproveBudgetSelect budgetMs={budgetMs} onChange={changeBudget} />
                  </>}
                </OptionsForm>
                <div className="form-end">
                  <GenerateButton next={changed || !hasBlueprint} busy={running} disabled={!rows.length || !formReady} />
                </div>
              </form>
            </GameDataProvider>
          </section>
        </SiteModeContext.Provider>

        <GameDataProvider value={resultContext}>
          <ResultPanel view={view} busy={running} notices={notices} link={link}
            changed={changed} example={example} improved={Boolean(stored ?? improved)} statusPlace={statusPlace} {...(goal && { goal })}
            status={stored ? <StoredStatus id={stored.id} record={stored.record} />
              : <GenerationStatus state={state} elapsedMs={elapsedMs} onCancel={cancel} onModularBook={showWorkshops} rawTarget={rawNotes.length > 0} />}
            improvement={!stored && <ImprovementStatus state={improvement.state} onStop={improvement.stop} />}
            improvementDetails={stored ? <ImprovedLink link={resultUrl(stored.id, stored.record)} />
              : <ImprovementDetails state={improvement.state} linkOf={(id) => resultUrl(id, intent && { intent, planner: linkPlanner })} />}
            canUseModularBook={isSplitFactory || (result?.kind === 'failure' && result.code !== 'request' && result.code !== 'surface' && result.code !== 'constraints'
              && !result.triedLayouts?.includes('modular') && (intent?.layoutMode === 'compact-factory' || intent?.layoutMode === 'main-bus'))}
            onSelect={select} onModularBook={showWorkshops} {...(canAssemble && { onAssemble: () => buildAs('main-bus') })} onShow={showOnDrawing} constraints={constraints}
            surface={surface} surfaceFixes={fixes} checkedFixes={checkedFixes} onSurfaceFix={applySurfaceFix}
            mines={mines} onMine={openMine} postponed={postponedList} freshness={freshness}
            quality={mode === 'advanced' && result?.kind === 'success' && <QualityCard result={result} analyzer={analyzer} />}>
            <GameDataProvider value={previous?.context ?? resultContext}>
              <Workbench view={previous?.view ?? view} issues={previous?.issues ?? issues} tab={tab} onTab={setTab} activeId={activeId} onSelect={select}
                hasResult={Boolean(result)} lanes={lanes} focus={focus} onShow={showOnDrawing} fuelItemId={fuelItemId}
                sciencePacks={sciencePacks} intent={previous ? undefined : intent} analyzer={analyzer} previous={Boolean(previous)} changed={changed}
                improving={!stored && improvement.state.status === 'running'} />
            </GameDataProvider>
          </ResultPanel>
        </GameDataProvider>
      </div>
    </main>
  );
}

/** A saved improved result opened by a link: what this blueprint is. */
function StoredStatus({ id, record }: { id: string; record: StoredResult }) {
  const { t, number } = useI18n();
  return (
    <p className="success-text" role="status">{t('stored.shown', { id, area: number(record.score.area), baseline: number(record.baseline.area) })}</p>
  );
}
