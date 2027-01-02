import type { DatasetCatalog } from '@fbs/data';
import { exportSitePieces, readSiteBlueprints, siteCell, snapSiteCorner } from '@fbs/engine';
import type { BaseAnchor, BaseAnswer, BaseInput, SiteBlueprint, SiteLayout, SiteProblem, SiteReport } from '@fbs/engine';
import { cameraKey, zoomStep } from '@fbs/renderer';
import type { SiteMapLabel, SiteMapLayer, SiteMapOutline, SiteMapRenderer } from '@fbs/renderer';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { baseGameData } from '../catalog/gameData';
import { loadGameCatalog } from '../catalog/gameDataId';
import { Fold } from '../components/Fold';
import { Icon } from '../components/Icon';
import { StatusLine } from '../components/ResultParts';
import { SiteHeader } from '../components/SiteHeader';
import { useClipboard } from '../components/useClipboard';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { useLabelText } from '../i18n/useLabelText';
import { applyPageMeta } from '../seo/pageEntry';
import { createBaseWorker, plannedFor, useSiteReadings } from './baseReader';
import type { BaseState, ReadPart } from './baseReader';
import { BaseSummary, InputList, placeLine, useAmounts } from './BaseSummary';
import { createFieldWorker } from './fieldBuilder';
import type { OreOptions } from './fieldBuilder';
import { FieldNotes, homeOf, isHome } from './FieldNotes';
import { MapCanvas } from './MapCanvas';
import { MapClient, mapWorkerCount } from './mapClient';
import { resourceIdOf } from './mapProtocol';
import type { MapInfo, MapPatch } from './mapProtocol';
import { mainPageHref, mapSearch, parseMapRoute } from './mapRoute';
import type { MapIdentity } from './mapRoute';
import { defaultMapSettings, isSameLand } from './mapSettings';
import type { MapSettings } from './mapSettings';
import { MapSettingsForm } from './MapSettingsForm';
import { beltsFor, OreForm, oreOptionsFor } from './OreForm';
import { PasteBlueprint } from './PasteBlueprint';
import { changeSite, dropSiteStep, historyKey, isTextField, openSite, redoSite, undoSite } from './siteHistory';
import type { SiteHistory } from './siteHistory';
import { freeCorner, SiteChecks, SiteLayouts, snapGrid, snapModes } from './siteLayouts';
import type { SnapMode } from './siteLayouts';
import { SiteNeedsPanel } from './SiteNeedsPanel';
import { mineHref, siteBeltTier, siteGameId } from './siteOffers';
import { IndexedDbSiteStore } from './siteStore';
import type { IncomingBlueprint, PieceInput, PieceOre, SavedPiece, SavedSite, SiteStore } from './siteStore';
import { canBuildFields, useFieldBlocks } from './useFieldBlocks';
import { useMapNames } from './useMapNames';

const baseId = 'base';
/** Radius within which the page names deposits. */
const patchRadius = 500;
/** The camera of a map without blocks: the start with its first deposits. */
const startView = { x: 0, y: 0, scale: 1.5 };
/** Arrow presses with a longer pause between them are separate steps of the history. */
const runPauseMs = 1000;
const defaultStore = typeof indexedDB === 'undefined' ? undefined : new IndexedDbSiteStore();
const createMapWorker = () => new Worker(new URL('./map.worker.ts', import.meta.url), { type: 'module' });

/** The blueprint being placed: from the generator, together with its inputs. */
type PickedBlueprint = SiteBlueprint & Pick<SavedPiece, 'inputs' | 'answers'>;
interface PassedBlueprint { readonly blueprint: IncomingBlueprint; readonly isPlaced: boolean }
type Search = { status: 'searching' } | { status: 'none' } | { status: 'found'; anchor: BaseAnchor };
const problemKeys: Readonly<Record<SiteProblem, MessageKey>> = {
  'on-water': 'map.problem.water', 'on-cliff': 'map.problem.cliff', occupied: 'map.problem.occupied', 'needs-water': 'map.problem.pump'
};

/** The found place of the base is not unique or not everything matches: the player should check the coordinates. */
const isUnsure = ({ matched, total, alternatives }: BaseAnchor) => matched < total || Boolean(alternatives);

const newSite = (settings: MapSettings): SavedSite => ({ schema: 1, settings, pieces: [] });
/** On a phone the map can be off screen above the lists, and with it the button that builds on the chosen deposit. */
const showMap = () => document.querySelector('.map-stage')?.scrollIntoView?.({ block: 'nearest' });
const freeId = (pieces: readonly SavedPiece[]) => {
  let n = pieces.length + 1;
  while (pieces.some(({ id }) => id === `piece-${n}`)) n++;
  return `piece-${n}`;
};

/** The "Map" page: map by seed, the player's base and the blocks they place themselves. A separate lazy chunk. */
export default function MapPage({ store = defaultStore, createWorker = createMapWorker, createReader = createBaseWorker, createBuilder = createFieldWorker }: {
  store?: SiteStore;
  createWorker?: () => Worker;
  createReader?: () => Worker;
  createBuilder?: () => Worker;
}) {
  const { t, locale } = useI18n();
  const [catalog, setCatalog] = useState<DatasetCatalog>();
  const [history, setHistory] = useState<SiteHistory>();
  /** No map has been chosen yet: it is neither in the address nor in storage. */
  const [isFirst, setFirst] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [storageFailed, setStorageFailed] = useState(false);

  useEffect(() => {
    applyPageMeta('map', locale);
  }, [locale]);

  useEffect(() => {
    let live = true;
    void loadGameCatalog('space-age').then((loaded) => live && setCatalog(loaded), (error: unknown) => live && setFailure(String(error)));
    const route = parseMapRoute(window.location.search);
    void (async () => {
      let saved: SavedSite | undefined;
      try {
        saved = await (route ? store?.load(route) : store?.last());
      } catch {
        if (live) setStorageFailed(true);
      }
      if (!live) return;
      setFirst(saved ? saved.isSample === true : !route);
      setHistory(openSite(saved ?? newSite({ ...defaultMapSettings, ...route })));
    })();
    return () => {
      live = false;
    };
  }, [store]);

  return (
    <main className="is-map">
      <SiteHeader page="map" />
      {catalog && history
        ? <MapWorkspace catalog={catalog} history={history} isFirst={isFirst} onChosen={() => setFirst(false)} onHistory={setHistory} store={store} createWorker={createWorker} createReader={createReader}
          createBuilder={createBuilder} storageFailed={storageFailed} onStorageFailed={() => setStorageFailed(true)} />
        : <p className={failure ? 'page-loading error-text' : 'page-loading'} role={failure ? 'alert' : 'status'}>
          {failure ? t('game.loadFailed', { message: failure }) : t('map.loading')}
        </p>}
    </main>
  );
}

function MapWorkspace({ catalog, history, isFirst, onChosen, onHistory, store, createWorker, createReader, createBuilder, storageFailed, onStorageFailed }: {
  catalog: DatasetCatalog;
  history: SiteHistory;
  isFirst: boolean;
  /** The player has named a seed. */
  onChosen: () => void;
  onHistory: (update: (history: SiteHistory | undefined) => SiteHistory | undefined) => void;
  store: SiteStore | undefined;
  createWorker: () => Worker;
  createReader: () => Worker;
  createBuilder: () => Worker;
  storageFailed: boolean;
  onStorageFailed: () => void;
}) {
  const { t, number, locale } = useI18n();
  const labelOf = useLabelText();
  const { resourceName, compact } = useMapNames();
  const view = useRef<SiteMapRenderer | null>(null);
  const [client, setClient] = useState<MapClient | null>(null);
  const [info, setInfo] = useState<MapInfo>();
  const [found, setPatches] = useState<readonly MapPatch[]>();
  const patches = useMemo(() => found ?? [], [found]);
  const [mapError, setMapError] = useState<string>();
  const [tiles, setTiles] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  /** Clicked tile of the base, from its corner. */
  const [picked, setPicked] = useState<{ x: number; y: number } | null>(null);
  const [snap, setSnap] = useState<SnapMode>('auto');
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const [search, setSearch] = useState<Search>();
  /** A space platform was pasted: it does not go on a planet. */
  const [refused, setRefused] = useState<'base' | 'piece'>();
  const [isMapOpen, setMapOpen] = useState(isFirst);
  /** The base location opens by itself when its place is uncertain. */
  const [isPositionOpen, setPositionOpen] = useState(false);
  /** Whether the player expanded "Add blueprint"; without their choice, while there are no blocks. */
  const [addOpen, setAddOpen] = useState<boolean>();
  const [offered, setOffered] = useState<readonly PickedBlueprint[]>();
  const [saved, setSaved] = useState<readonly MapIdentity[]>([]);
  const layouts = useMemo(() => new SiteLayouts(catalog), [catalog]);
  const checks = useRef(new SiteChecks());
  const { site } = history;
  const { settings, base, pieces } = site;
  /** Changes with the same `group` in a row are one step of undo. */
  const update = useCallback((change: (site: SavedSite) => SavedSite, group?: string) =>
    onHistory((current) => current && changeSite(current, change(current.site), group)), [onHistory]);
  const steps = useRef(0);
  const run = useRef({ name: '', at: 0, count: 0 });
  /** The group of repeated small moves: an arrow held down, a number being typed. */
  const runOf = (name: string, at: number) => {
    const isSame = run.current.name === name && at - run.current.at < runPauseMs;
    run.current = { name, at, count: run.current.count + (isSame ? 0 : 1) };
    return `${name}:${run.current.count}`;
  };

  // Map Workers live while the page is open; a new map arrives to the same ones.
  useEffect(() => {
    let timer = 0;
    const created = new MapClient(createWorker, mapWorkerCount(navigator.hardwareConcurrency), {
      onInfo: setInfo, onError: setMapError,
      onTiles: () => {
        view.current?.refresh();
        // The block check waits for several pictures at once instead of redrawing the page for each.
        timer ||= window.setTimeout(() => {
          timer = 0;
          setTiles((count) => count + 1);
        }, 120);
      }
    });
    setClient(created);
    return () => {
      window.clearTimeout(timer);
      created.dispose();
    };
  }, [createWorker]);

  useEffect(() => {
    if (!client) return;
    let live = true;
    setMapError(undefined);
    setPatches(undefined);
    checks.current.clear();
    client.open(settings);
    view.current?.refresh();
    client.patches(patchRadius).then((found) => live && setPatches([...found].sort((a, b) => Number(b.starting) - Number(a.starting) || Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y))), () => undefined);
    window.history.replaceState(null, '', `${window.location.pathname}${mapSearch(settings, window.location.search)}${window.location.hash}`);
    return () => {
      live = false;
    };
  }, [client, settings]);

  // Camera of the saved map or the start; later camera changes are saved with the map.
  const opened = useRef<MapSettings>();
  useEffect(() => {
    if (!view.current || opened.current === settings) return;
    const isOther = opened.current?.seed !== settings.seed || opened.current.planet !== settings.planet;
    opened.current = settings;
    if (isOther) view.current.setCamera(site.camera ?? startView);
  }, [settings, site.camera]);

  const saveTimer = useRef<number>();
  const latestSite = useRef(site);
  latestSite.current = site;
  const isSample = useRef(isFirst);
  isSample.current = isFirst;
  /** The storage has blocks on this map. */
  const wasKept = useRef(Boolean(site.base) || site.pieces.length > 0);
  const camera = useRef(site.camera);
  /** The blueprint another page passed. State, like the map: it becomes placed in the same render in which the block is on the map. */
  const [passed, setPassed] = useState<PassedBlueprint>();
  const latestPassed = useRef(passed);
  latestPassed.current = passed;
  /** The passed blueprint that this page has already saved on the map. */
  const settled = useRef<IncomingBlueprint>();
  const saveNow = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    const { isSample: _, ...current } = latestSite.current;
    const arrived = latestPassed.current;
    const placed = arrived?.isPlaced && arrived.blueprint !== settled.current ? arrived.blueprint : undefined;
    const hasBlocks = Boolean(current.base) || current.pieces.length > 0;
    // The map of a seed nobody named is worth keeping only with blocks on it, and without them once they are removed.
    if (!store || (isSample.current && !hasBlocks && !wasKept.current && !placed)) return;
    wasKept.current = hasBlocks;
    if (placed) settled.current = placed;
    store.save({ ...current, ...(camera.current && { camera: camera.current }), ...(isSample.current && { isSample: true }) }, placed)
      .then(() => store.list()).then(setSaved, onStorageFailed);
  }, [store, onStorageFailed]);
  const save = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(saveNow, 600);
  }, [saveNow]);
  useEffect(save, [save, site, passed]);
  // The last move must not be lost with a quick "Back"; a phone may close a hidden page without `pagehide`.
  useEffect(() => {
    const flush = () => {
      if (saveTimer.current !== undefined) saveNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [saveNow]);

  /** `isSaved` — a map from the list: its settings are in storage, not in the form. */
  const openMap = (next: MapSettings, isSaved = false) => {
    setMapOpen(false);
    setSelected(null);
    chooseField(undefined);
    setSearch(undefined);
    const isSame = next.seed === settings.seed && next.planet === settings.planet && next.game === settings.game;
    // The last change belongs to the map being left. What is on the map the site showed first goes along instead.
    if (!isSame && !isFirst && saveTimer.current !== undefined) saveNow();
    camera.current = undefined;
    onChosen();
    if (isSame) {
      update((current) => ({ ...current, settings: next }));
      save();
      return;
    }
    // Another map has its own base and blocks. Those on the map the site showed first were meant for the player's own; only
    // fields stand on the ore and wells of that very map and stay there.
    const { base: ownBase, pieces: own } = latestSite.current;
    const isField = ({ wells, ore }: SavedPiece) => Boolean(wells ?? ore);
    const moved = isFirst ? { ...(ownBase && { base: { ...ownBase, locked: false } }), pieces: own.filter((piece) => !isField(piece)) } : undefined;
    void Promise.resolve(store?.load(next)).catch(() => undefined).then((known) => {
      onHistory(() => openSite(known ? { ...known, ...(!isSaved && { settings: next }) } : { ...newSite(next), ...moved }));
      if (moved && !known) void store?.save({ ...newSite(settings), pieces: own.filter(isField) }).catch(() => undefined);
    });
  };

  const baseLayout = base && layouts.of(base).layout;
  const placed = useMemo(() => pieces.map((piece) => ({ ...piece, ...layouts.of(piece) })), [pieces, layouts]);
  const placedBase = useMemo(() => base && { ...base, ...layouts.of(base) }, [base, layouts]);
  const readParts = useMemo((): ReadPart[] => [...placedBase ? [placedBase] : [], ...placed].map(({ id, blueprint, layout, x, y, answers, inputs, turns, label, wells, ore }) => {
    const own = turns ? pieces.find((piece) => piece.id === id) : undefined;
    const mining = (wells ?? ore)?.mining;
    return { id, blueprint, layout, x, y, answers, planned: plannedFor(inputs, () => own ? layouts.of({ id, label, blueprint: own.blueprint, turns: 0 }).layout : layout), ...(mining && { mining }) };
  }), [placedBase, placed, pieces, layouts]);
  const readings = useSiteReadings({ catalog, client, map: settings, parts: readParts, createWorker: createReader });
  const reading: BaseState = (base && readings.get(baseId)) ?? { status: 'none' };
  const amounts = useAmounts(catalog);
  const placeAt = (tile: { x: number; y: number } | null) => {
    if (!tile || reading.status !== 'done') return undefined;
    const index = reading.reading.cells.get(siteCell(tile.x, tile.y));
    return index === undefined ? null : reading.reading.places[index];
  };
  const pickedPlace = placeAt(picked);
  const hovered = hover && base ? placeAt({ x: hover.x - base.x, y: hover.y - base.y }) : undefined;
  const hoverText = hovered && placeLine(hovered, amounts.text);
  const answerInputs = (part: string, ids: readonly string[], answer: BaseAnswer | undefined) => update((current) => {
    const answered = <T extends SavedPiece>(piece: T): T => {
      const answers = Object.fromEntries(Object.entries(piece.answers ?? {}).filter(([id]) => !ids.includes(id)));
      if (answer) for (const id of ids) answers[id] = answer;
      return { ...piece, answers };
    };
    if (part === baseId) return current.base ? { ...current, base: answered(current.base) } : current;
    return { ...current, pieces: current.pieces.map((piece) => piece.id === part ? answered(piece) : piece) };
  });

  /** `group` — the step of pasting the base: finding its place belongs to it. */
  const findBase = (piece: SavedPiece, group?: string) => {
    const { bodies, parity, grid, spatial: { width, height } } = layouts.of(piece).layout;
    // Nothing of it stands on ore, wells or water: without this the whole map would be calculated to find no place.
    if (!bodies.some(({ mining, intake }) => mining || intake)) {
      setSearch({ status: 'none' });
      setPositionOpen(true);
      return;
    }
    if (!client) return;
    const searching: Search = { status: 'searching' };
    setSearch(searching);
    const part = { bodies, spatial: { width, height }, ...(parity && { parity }), ...(grid && { grid }) };
    void (async () => {
      let anchor = await client.anchor(part, 2);
      if (!anchor || anchor.matched < anchor.total * 0.6) anchor = await client.anchor(part, 4) ?? anchor;
      // Meanwhile the base was removed or the paste undone: the place is not for the base of now, which may have its own search.
      if (latestSite.current.base?.blueprint !== piece.blueprint) {
        setSearch((current) => current === searching ? undefined : current);
        return;
      }
      setPositionOpen(!anchor || isUnsure(anchor));
      if (!anchor) {
        setSearch({ status: 'none' });
        return;
      }
      const { x, y } = anchor;
      setSearch({ status: 'found', anchor });
      update((current) => current.base ? { ...current, base: { ...current.base, x, y, locked: true } } : current, group);
      view.current?.focus({ x0: x, y0: y, x1: x + width, y1: y + height });
    })().catch(() => setSearch(undefined));
  };

  const setBase = ({ label, blueprint }: SiteBlueprint) => {
    const piece = { id: baseId, label: label || t('map.unnamed'), blueprint, turns: 0 };
    const { layout } = layouts.of(piece);
    if (layout.isPlatform) {
      setRefused('base');
      return;
    }
    setRefused(undefined);
    setPicked(null);
    const placed = { ...piece, ...snapSiteCorner(-layout.spatial.width / 2, -layout.spatial.height / 2, layout) };
    const group = `paste:${++steps.current}`;
    update((current) => ({ ...current, base: { ...placed, locked: false } }), group);
    findBase(placed, group);
  };

  const addPiece = useCallback(async ({ label, blueprint, inputs, answers }: PickedBlueprint, turns = 0) => {
    const { layout } = layouts.of({ id: 'new', label, blueprint, turns });
    if (layout.isPlatform) {
      setRefused('piece');
      return;
    }
    setRefused(undefined);
    const { x: left, y: top } = view.current?.camera ?? { x: 0, y: 0 };
    const { width, height } = layout.spatial;
    const wish = { x: left - width / 2, y: top - height / 2 };
    await client?.load({ x0: wish.x - width, y0: wish.y - height, x1: wish.x + 2 * width, y1: wish.y + 2 * height }).catch(() => undefined);
    const { base: current, pieces: placedNow } = latestSite.current;
    const others = [...(current ? [current] : []), ...placedNow].map((piece) => ({ layout: layouts.of(piece).layout, x: piece.x, y: piece.y }));
    const at = freeCorner(layout, wish, others, client?.bitsAt ?? (() => undefined));
    const id = freeId(placedNow);
    update((site) => ({ ...site, pieces: [...site.pieces, { id, label: label || t('map.unnamed'), blueprint, turns, ...at, ...(inputs && { inputs }), ...(answers && { answers }) }] }));
    setSelected(id);
    view.current?.focus({ x0: at.x - 20, y0: at.y - 20, x1: at.x + width + 20, y1: at.y + height + 20 });
  }, [client, layouts, t, update]);

  // A blueprint passed from the generator by the "Put on map" button.
  const isPassedRead = useRef(false);
  useEffect(() => {
    if (!client || !store || isPassedRead.current) return;
    isPassedRead.current = true;
    void store.passedBlueprint().then(async (incoming) => {
      if (!incoming) return;
      setPassed({ blueprint: incoming, isPlaced: false });
      try {
        const pages = readSiteBlueprints(incoming.text);
        const inputs: ReadonlyArray<readonly PieceInput[]> = incoming.inputs?.length === pages.length ? incoming.inputs : [];
        const found = pages.map((page, i): PickedBlueprint => ({ ...page, ...(inputs[i] && { inputs: inputs[i] }) }));
        if (found.length > 1) {
          setOffered(found);
          setAddOpen(true);
        }
        await addPiece({ ...found[0]!, label: incoming.label || found[0]!.label });
      } finally {
        // Also one that could not be placed: it would fail again on every visit.
        setPassed({ blueprint: incoming, isPlaced: true });
      }
    }).catch(() => undefined);
  }, [store, client, addPiece, t]);

  const fieldBlocks = useFieldBlocks({ client, info, layouts, latestSite, catalog, createWorker: createBuilder, onBuilt: (piece, replaced) => {
    const { pieces: placedNow } = latestSite.current;
    // Removed while it was being built again.
    if (replaced && !placedNow.some((known) => known.id === replaced)) return;
    const id = replaced ?? freeId(placedNow);
    update((current) => ({ ...current, pieces: id === replaced ? current.pieces.map((known) => known.id === id ? { ...piece, id } : known) : [...current.pieces, { ...piece, id }] }));
    setSelected(id);
  } });
  const { field, progress, chooseField, pickField } = fieldBlocks;
  const allLayouts = useMemo(() => [...placedBase ? [placedBase] : [], ...placed].map(({ layout }) => layout), [placedBase, placed]);
  /** What the player chose for fields of drills; the rest is what their map already has. */
  const [oreChoice, setOreChoice] = useState<Partial<OreOptions>>({});
  const oreOptions = useCallback((resourceId: string) => oreOptionsFor(catalog, {
    gameId: siteGameId(settings.planet, allLayouts, catalog), planet: settings.planet, resourceId, beltTier: siteBeltTier({ catalog }, allLayouts)
  }, oreChoice), [catalog, settings.planet, allLayouts, oreChoice]);
  /** The chosen patch of solid ore with what a field on it would be built with. */
  const chosenOre = useMemo(() => {
    const resource = field && !field.wells ? info?.resources[field.resource] : undefined;
    const resourceId = resource && resourceIdOf(resource);
    const options = resourceId && oreOptions(resourceId);
    return field && resource && resourceId && options ? { field, resource, resourceId, options } : undefined;
  }, [field, info, oreOptions]);
  /** `ratePerSecond` — what is missing: then a part of a large patch can be enough. */
  const buildField = (patch: MapPatch, ratePerSecond?: number) => {
    // A field with pumpjacks already in place shows them instead of building others. Ore may have room for a second block.
    const known = pieces.find((piece) => piece.wells?.field.x === patch.x && piece.wells.field.y === patch.y && isHome(piece)
      && info && isSameLand(piece.wells.settings, settings, info));
    chooseField(known ? undefined : patch);
    setSelected(known?.id ?? null);
    const options = info && oreOptions(resourceIdOf(info.resources[patch.resource]!));
    const maxBelts = options && (options.maxBelts ?? (ratePerSecond && beltsFor(catalog, options, ratePerSecond)));
    if (!known && options) fieldBlocks.build(patch, { ...options, ...(maxBelts && { maxBelts }) });
    const { x, y, width, height } = patch;
    view.current?.focus({ x0: x - width / 2 - 10, y0: y - height / 2 - 10, x1: x + width / 2 + 10, y1: y + height / 2 + 10 });
    showMap();
  };
  const rebuildOre = ({ id, ore }: SavedPiece, options: OreOptions) => {
    const resource = info?.resources.findIndex((entry) => resourceIdOf(entry) === ore?.resourceId) ?? -1;
    if (ore && resource >= 0) fieldBlocks.build({ resource, tile: ore.tile, ...ore.tile }, options, id);
  };
  const isBuildable = canBuildFields(catalog, settings.planet);

  const movePiece = (id: string, x: number, y: number, { isFree = false, group }: { isFree?: boolean; group?: string } = {}) => update((current) => {
    if (id === baseId) {
      if (!current.base) return current;
      return { ...current, base: { ...current.base, ...snapSiteCorner(x, y, layouts.of(current.base).layout) } };
    }
    return { ...current, pieces: current.pieces.map((piece) => {
      if (piece.id !== id) return piece;
      const { layout } = layouts.of(piece);
      const at = snapSiteCorner(x, y, layout, isFree ? undefined : snapGrid(snap, layout));
      return at.x === piece.x && at.y === piece.y ? piece : { ...piece, ...at };
    }) };
  }, group);

  const returnHome = (id: string) => update((current) => ({ ...current, pieces: current.pieces.map((piece) =>
    piece.id === id ? { ...piece, ...homeOf(piece) } : piece) }));

  const turnPiece = (id: string) => update((current) => ({ ...current, pieces: current.pieces.map((piece) => {
    if (piece.id !== id) return piece;
    const turned = { ...piece, turns: (piece.turns + 1) % 4 };
    const { spatial: { width, height } } = layouts.of(piece).layout;
    const { layout } = layouts.of(turned);
    // Rotate around the middle: the block stays where the player sees it.
    return { ...turned, ...snapSiteCorner(piece.x + (width - layout.spatial.width) / 2, piece.y + (height - layout.spatial.height) / 2, layout, snapGrid(snap, layout)) };
  }) }));

  const removePiece = (id: string) => {
    setSelected(null);
    update((current) => ({ ...current, pieces: current.pieces.filter((piece) => piece.id !== id) }));
  };

  const step = useCallback((isRedo: boolean) => {
    // The clicked building is counted from the corner of a base that may be gone now.
    setPicked(null);
    onHistory((current) => current && (isRedo ? redoSite : undoSite)(current));
  }, [onHistory]);
  // On the whole page: a removed block takes its buttons away, and the focus with them.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const key = historyKey(event);
      if (!key || event.defaultPrevented || isTextField(event.target)) return;
      event.preventDefault();
      step(key === 'redo');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [step]);

  const reports = useMemo(() => client
    ? checks.current.run(placed, base && baseLayout && { layout: baseLayout, x: base.x, y: base.y }, client.bitsAt, tiles)
    : new Map<string, SiteReport>(), [client, placed, base, baseLayout, tiles]);
  const layers = useMemo((): SiteMapLayer[] => [
    ...(base && baseLayout ? [{ id: baseId, blueprint: baseLayout.spatial, x: base.x, y: base.y, movable: !base.locked, ...(!base.locked && { frame: 'selected' as const }) }] : []),
    ...placed.map(({ id, layout, x, y }): SiteMapLayer => ({
      id, blueprint: layout.spatial, x, y, movable: true,
      ...(reports.get(id)?.blocked.length ? { frame: 'blocked' } : id === selected ? { frame: 'selected' } : {})
    }))
  ], [base, baseLayout, placed, reports, selected]);
  const marks = useMemo(() => [...reports.values()].flatMap(({ blocked }) => blocked), [reports]);
  const active = placed.find(({ id }) => id === selected);
  const grid = useMemo(() => {
    const lines = snapGrid(snap, active?.layout);
    return lines ? { width: lines.width, height: lines.height, x: lines.at.x, y: lines.at.y } : null;
  }, [snap, active?.layout]);
  const labels = useMemo((): SiteMapLabel[] => patches.map(({ resource, x, y, amount, wells }) => {
    const { name, color } = info?.resources[resource] ?? { name: '', color: '#fff' };
    return { x, y, color, text: `${resourceName(name)} · ${wells ? t('map.wells', { count: wells }) : compact(amount)}` };
  }), [patches, info, resourceName, compact, t]);

  const outlines = useMemo((): SiteMapOutline[] => {
    const asked = [...base ? [base] : [], ...pieces].flatMap(({ id, x, y }) => {
      const state = readings.get(id);
      return state?.status !== 'done' ? [] : state.reading.inputs.filter(({ status }) => status === 'ask')
        .map(({ tx, ty }) => ({ x: x + tx, y: y + ty, width: 1, height: 1, kind: 'question' as const }));
    });
    const { box } = pickedPlace ?? {};
    const chosen = field && { x: Math.round(field.x - field.width / 2), y: Math.round(field.y - field.height / 2), width: field.width, height: field.height, kind: 'selected' as const };
    return [...asked, ...chosen ? [chosen] : [], ...base && box ? [{ ...box, x: base.x + box.x, y: base.y + box.y, kind: 'selected' as const }] : []];
  }, [base, pieces, readings, pickedPlace, field]);

  const blockedPieces = placed.filter(({ id }) => reports.get(id)?.blocked.length).length;
  const exportPieces = () => exportSitePieces(placed, t('map.exportLabel', { seed: settings.seed }), catalog);

  /** The base and all blocks; without them the start. */
  const showAll = () => {
    if (!layers.length) {
      view.current?.setCamera(startView);
      return;
    }
    view.current?.focus({
      x0: Math.min(...layers.map(({ x }) => x)), y0: Math.min(...layers.map(({ y }) => y)),
      x1: Math.max(...layers.map(({ x, blueprint }) => x + blueprint.width)), y1: Math.max(...layers.map(({ y, blueprint }) => y + blueprint.height))
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // Arrows in the "Grid" field switch it, not the block.
    if (event.target instanceof HTMLSelectElement || event.ctrlKey || event.metaKey || event.altKey) return;
    const act = (active && pieceKey(active, event)) ?? viewKey(event);
    if (!act) return;
    event.preventDefault();
    act();
  };

  const pieceKey = (piece: NonNullable<typeof active>, { code, timeStamp }: KeyboardEvent): (() => void) | undefined => {
    const { id, x, y, layout } = piece;
    // With a grid an arrow moves to the next cell, without one by a tile; rails move by two.
    const [stepX, stepY] = [grid?.width ?? 1, grid?.height ?? 1].map((size) => layout.parity && size === 1 ? 2 : size) as [number, number];
    const move = (dx: number, dy: number) => () => movePiece(id, x + dx * stepX, y + dy * stepY, { group: runOf(`keys:${id}`, timeStamp) });
    const keys: Record<string, () => void> = {
      ArrowLeft: move(-1, 0), ArrowRight: move(1, 0), ArrowUp: move(0, -1), ArrowDown: move(0, 1),
      KeyR: () => turnPiece(id), Delete: () => removePiece(id), Escape: () => setSelected(null)
    };
    return keys[code];
  };

  const viewKey = (event: KeyboardEvent): (() => void) | undefined => {
    const key = cameraKey(event);
    if (!key) return undefined;
    if (key === 'fit') return showAll;
    return 'zoom' in key ? () => view.current?.zoomBy(key.zoom) : () => view.current?.panBy(...key.pan);
  };

  const nearest = info?.resources.map((resource, index) => ({ resource, found: patches.filter((patch) => patch.resource === index) })).filter(({ found }) => found.length) ?? [];
  const isTerrainKnown = settings.planet === 'nauvis';

  /** The same ore in the generator, where a patch always has the right shape. */
  const idealHref = () => {
    const resourceId = chosenOre?.resourceId ?? active?.ore?.resourceId;
    const itemId = resourceId && catalog.getResource(resourceId)?.results[0]?.itemId;
    if (!itemId) return undefined;
    const isBase = siteGameId(settings.planet, allLayouts, catalog) === 'base';
    return mineHref(window.location, isBase ? baseGameData : { id: 'space-age', catalog }, settings.planet, itemId, 0, (chosenOre?.options ?? active?.ore?.options)?.beltTier);
  };

  const isAddOpen = addOpen ?? !placed.length;
  const isAnotherSaved = !saved.some(({ game, planet, seed }) => game === settings.game && planet === settings.planet && seed === settings.seed);

  return (
    <div className="workspace">
      <div className="parameters">
        <section className="fields" aria-labelledby="map-heading">
          <h2 className="visually-hidden" id="map-heading">{t('map.heading')}</h2>
          {saved.length > 1 && (
            <label className="field-row"><span>{t('map.saved')}</span>
              <select value={`${settings.game}:${settings.planet}:${settings.seed}`} onChange={(event) => {
                const next = saved.find(({ game, planet, seed }) => `${game}:${planet}:${seed}` === event.currentTarget.value);
                if (next) openMap({ ...defaultMapSettings, ...next }, true);
              }}>
                {isAnotherSaved && <option value={`${settings.game}:${settings.planet}:${settings.seed}`}>{settings.seed}</option>}
                {saved.map(({ game, planet, seed }) => <option key={`${game}:${planet}:${seed}`} value={`${game}:${planet}:${seed}`}>{seed} · {t(`surface.${planet}`)} · {game}</option>)}
              </select>
            </label>
          )}
          <Fold strong name={`${t('map.seed')} ${settings.seed}`} value={`${t(`surface.${settings.planet}`)} · ${settings.game}`} open={isMapOpen} onToggle={setMapOpen}>
            <MapSettingsForm settings={settings} info={info} onApply={(next) => openMap(next)} />
          </Fold>
          {mapError && <p className="error-text" role="alert">{t('map.failed', { message: mapError })}</p>}
          {storageFailed && <p className="small warning-text" role="status">{t('map.storageFailed')}</p>}
        </section>

        <section className="fields more" aria-labelledby="map-base-heading">
          <h2 id="map-base-heading">{t('map.base')}</h2>
          {!base && <>
            <p className="small muted">{t('map.baseHint')}</p>
            <PasteBlueprint label={t('map.basePaste')} action={t('map.baseUse')} onPick={setBase} />
          </>}
          {refused === 'base' && <p className="error-text" role="alert">{t('map.platform')}</p>}
          {base && baseLayout && <>
            <BaseSummary catalog={catalog} state={reading} place={pickedPlace} onAnswer={(ids, answer) => answerInputs(baseId, ids, answer)} onShow={({ tx, ty }) => {
              setPicked({ x: tx, y: ty });
              view.current?.setCamera({ x: base.x + tx, y: base.y + ty, scale: 16 });
            }}>
              <p><strong>{labelOf(base.label)}</strong><br /><span className="small muted">{t('map.baseFacts', {
                width: number(baseLayout.spatial.width), height: number(baseLayout.spatial.height), count: number(base.blueprint.entities?.length ?? 0)
              })}</span></p>
              {baseLayout.unknown.size > 0 && <p className="small warning-text">{t('map.unknown', {
                count: [...baseLayout.unknown.values()].reduce((sum, count) => sum + count, 0), names: [...baseLayout.unknown.keys()].slice(0, 4).join(', ')
              })}</p>}
              {search && <p role="status" className={`small ${search.status === 'found' && !isUnsure(search.anchor) ? 'success-text' : search.status === 'searching' ? 'muted' : 'warning-text'}`}>
                {search.status === 'searching' ? t('map.baseSearching') : search.status === 'none' ? t('map.baseNotFound')
                  : t(search.anchor.matched < search.anchor.total ? 'map.basePartial' : search.anchor.alternatives ? 'map.baseLikely' : 'map.baseExact',
                    { matched: search.anchor.matched, total: search.anchor.total })}
              </p>}
            </BaseSummary>
            <Fold name={t('map.position')} value={`${base.x}, ${base.y}`} open={isPositionOpen} onToggle={setPositionOpen}>
              <PlaceFields x={base.x} y={base.y} onChange={(x, y) => movePiece(baseId, x, y, { group: runOf('fields:base', performance.now()) })} />
              <label className="check-option"><input type="checkbox" checked={base.locked} onChange={(event) => {
                const locked = event.currentTarget.checked;
                update((current) => current.base ? { ...current, base: { ...current.base, locked } } : current);
              }} />{t('map.baseLocked')}</label>
              <div className="map-actions">
                <button type="button" className="secondary" disabled={search?.status === 'searching'} onClick={() => findBase(base)}>{t('map.baseFind')}</button>
                <button type="button" className="secondary" onClick={() => view.current?.focus({
                  x0: base.x, y0: base.y, x1: base.x + baseLayout.spatial.width, y1: base.y + baseLayout.spatial.height
                })}>{t('map.showOnMap')}</button>
                <button type="button" className="secondary" onClick={() => {
                  setSearch(undefined);
                  setPicked(null);
                  setPositionOpen(false);
                  update(({ base: _, ...rest }) => rest);
                }}>{t('map.remove')}</button>
              </div>
            </Fold>
          </>}
        </section>

        <section className="fields more" aria-labelledby="map-pieces-heading">
          <h2 id="map-pieces-heading">{t('map.pieces')}</h2>
          {placed.length > 0 && (
            <ul className="map-pieces">
              {placed.map((piece) => {
                const report = reports.get(piece.id);
                const { width, height } = piece.layout.spatial;
                return (
                  <li key={piece.id}>
                    <button type="button" className="block" aria-pressed={piece.id === selected} title={labelOf(piece.label)} onClick={() => {
                      chooseField(undefined);
                      setSelected(piece.id);
                      view.current?.focus({ x0: piece.x - 20, y0: piece.y - 20, x1: piece.x + width + 20, y1: piece.y + height + 20 });
                    }}>
                      <span>{labelOf(piece.label)}</span><small className={report?.blocked.length ? 'error-text' : 'success-text'}>{t(report?.blocked.length ? 'map.blocked' : 'map.fits')}</small>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {passed && !passed.isPlaced && <p className="small muted" role="status">{t('map.placing', { label: labelOf(passed.blueprint.label) })}</p>}
          {active && <ActivePiece piece={active} layout={active.layout} report={reports.get(active.id)} onMove={(x, y) => movePiece(active.id, x, y, { isFree: true, group: runOf(`fields:${active.id}`, performance.now()) })}
            state={readings.get(active.id)} catalog={catalog} onAnswer={(ids, answer) => answerInputs(active.id, ids, answer)}
            onShow={({ tx, ty }) => view.current?.setCamera({ x: active.x + tx, y: active.y + ty, scale: 16 })}>
            <FieldNotes piece={active} settings={settings} info={info} catalog={catalog} onReturn={() => returnHome(active.id)} />
            {active.ore && <OreSettings key={active.id} ore={active.ore} catalog={catalog} planet={settings.planet} isBuilding={progress.status === 'building'}
              onBuild={(options) => {
                setOreChoice(options);
                rebuildOre(active, options);
              }} />}
          </ActivePiece>}
          {chosenOre && !active && isBuildable && <ShownPanel of={chosenOre.field}>
            <p><strong>{resourceName(chosenOre.resource.name)}</strong> <span className="small muted">{t('map.oreSize', {
              amount: compact(chosenOre.field.amount), width: number(chosenOre.field.width), height: number(chosenOre.field.height)
            })}</span></p>
            <OreForm catalog={catalog} planet={settings.planet} resourceId={chosenOre.resourceId} value={chosenOre.options} onChange={setOreChoice} />
            <div className="map-actions"><button type="button" className="secondary" disabled={progress.status === 'building'} onClick={() => buildField(chosenOre.field)}>
              {t(progress.status === 'building' ? 'map.oreBuilding' : 'map.oreBuild')}</button></div>
          </ShownPanel>}
          <Fold name={t('map.add')} open={isAddOpen} onToggle={(open) => {
            // The event also comes from the page itself (a block appeared, the row collapsed): only a change is the player's choice.
            if (open !== isAddOpen) setAddOpen(open);
          }}>
            <p className="small muted">{t('map.piecesHint')} <a href={mainPageHref(window.location)}>{t('map.openGenerator')}</a></p>
            {isBuildable && patches.length > 0 && <p className="small muted">{t('map.fieldsHint')}</p>}
            <PasteBlueprint label={t('map.piecePaste')} action={t('map.pieceAdd')} offered={offered} onPick={(blueprint: PickedBlueprint) => void addPiece(blueprint)} />
          </Fold>
          {refused === 'piece' && <p className="error-text" role="alert">{t('map.platform')}</p>}
        </section>

        <SiteNeedsPanel catalog={catalog} planet={settings.planet} base={placedBase} pieces={placed} readings={readings} patches={found} info={info} client={client}
          onBuild={isBuildable ? buildField : undefined}
          onShow={({ x, y }) => view.current?.setCamera({ x, y, scale: 6 })} />

        <section className="fields more" aria-labelledby="map-patches-heading">
          <Fold name={<span id="map-patches-heading">{t('map.patches')}</span>}>
            {!nearest.length && <p className="small muted" role="status">{t(found ? 'map.patchesNone' : 'map.patchesLoading')}</p>}
            <ul className="map-patches">
              {nearest.map(({ resource, found }) => (
                <li key={resource.name}>
                  <span className="map-swatch" style={{ background: resource.color }} aria-hidden="true" />
                  <span>{resourceName(resource.name)}</span>
                  <span className="map-patch-links">
                    {found.slice(0, 3).map((patch) => {
                      const { x, y, amount, wells } = patch;
                      return (
                        <button key={`${x}:${y}`} type="button" className="link-button" title={`${x}, ${y}`} onClick={() => {
                          view.current?.setCamera({ x, y, scale: 6 });
                          setSelected(null);
                          chooseField(patch);
                          showMap();
                        }}>
                          {wells ? t('map.wells', { count: wells }) : compact(amount)}
                        </button>
                      );
                    })}
                  </span>
                </li>
              ))}
            </ul>
          </Fold>
        </section>
      </div>

      <div className="result">
        <section className="map-stage" aria-label={t('map.canvas')} onKeyDown={onKeyDown} lang={locale}>
          <MapCanvas catalog={catalog} terrain={client} layers={layers} marks={marks} labels={labels} outlines={outlines} grid={grid} view={view} events={{
            onSelect: (id, tile) => {
              setSelected(id === baseId ? null : id);
              if (id === null) pickField(tile, patches);
              else chooseField(undefined);
              const isOnBase = base && baseLayout && (id === null || id === baseId) && tile.x >= base.x && tile.y >= base.y
                && tile.x < base.x + baseLayout.spatial.width && tile.y < base.y + baseLayout.spatial.height;
              setPicked(isOnBase ? { x: tile.x - base.x, y: tile.y - base.y } : null);
            }, onHover: setHover, onDrag: (id, x, y) => movePiece(id, x, y, { group: `drag:${steps.current}` }),
            onDragEnd: (_, isCancelled) => {
              const group = `drag:${steps.current++}`;
              if (isCancelled) onHistory((current) => current && dropSiteStep(current, group));
            },
            onCamera: (next) => {
              camera.current = next;
              save();
            }
          }} />
          <div className="map-top">
            <div className="map-tools" role="toolbar" aria-label={t(active ? 'map.toolbar' : 'map.tools')}>
              {/* First: several undos in a row must not move the button when the selected block goes. */}
              <button type="button" className="icon-button" aria-label={t('map.undo')} title={t('map.undo')} disabled={!history.past.length} onClick={() => step(false)}><Icon name="undo" /></button>
              <button type="button" className="icon-button" aria-label={t('map.redo')} title={t('map.redo')} disabled={!history.future.length} onClick={() => step(true)}><Icon name="redo" /></button>
              {active && <>
                <button type="button" className="quiet" onClick={() => turnPiece(active.id)}>{t('map.turn')}</button>
                <button type="button" className="quiet" onClick={() => void addPiece(active, active.turns)}>{t('map.duplicate')}</button>
                <button type="button" className="quiet" onClick={() => removePiece(active.id)}>{t('map.remove')}</button>
              </>}
              {field && !active && isBuildable
                ? <button type="button" className="secondary" disabled={progress.status === 'building'} onClick={() => buildField(field)}>
                  {progress.status === 'building' ? t(chosenOre ? 'map.oreBuilding' : 'map.wellsBuilding')
                    : chosenOre ? t('map.oreBuild') : t('map.wellsBuild', { count: number(field.wells) })}</button>
                : <select aria-label={t('map.snap')} title={t('map.snap')} value={snap} onChange={(event) => setSnap(snapModes.find((id) => id === event.currentTarget.value)!)}>
                  {snapModes.map((id) => <option key={id} value={id}>{t(`map.snap.${id}`)}</option>)}
                </select>}
            </div>
            {field && !isBuildable && <p className="map-warning" role="status">{t('map.wellsFrozen')}</p>}
            {progress.status === 'none-usable' && <p className="map-warning" role="alert">{chosenOre || active?.ore
              ? <>{t('map.oreNone')} <a href={idealHref()}>{t('map.oreIdeal')}</a></> : t('map.wellsNone')}</p>}
            {progress.status === 'broken' && <p className="map-warning" role="alert">{t('map.wellsFailed', { message: progress.message })}</p>}
            {!isTerrainKnown && <p className="map-warning">{t('map.planetNote')}</p>}
          </div>
          {client && !client.isDrawn && !mapError && <p className="map-drawing" role="status">{t('map.drawing')}</p>}
          <p className="map-status">{hover ? `${hover.x}, ${hover.y}${hoverText ? ` · ${hoverText}` : ''}` : <>
            <span className="for-mouse">{t('map.canvasHint')}</span><span className="for-touch">{t('map.canvasHintTouch')}</span>
          </>}</p>
          <div className="canvas-tools">
            <button type="button" className="quiet" onClick={() => view.current?.setCamera(startView)}>{t('map.toStart')}</button>
            <button type="button" className="icon-button" aria-label={t('graph.zoomIn')} title={t('graph.zoomIn')} onClick={() => view.current?.zoomBy(zoomStep)}><Icon name="plus" /></button>
            <button type="button" className="icon-button" aria-label={t('graph.zoomOut')} title={t('graph.zoomOut')} onClick={() => view.current?.zoomBy(1 / zoomStep)}><Icon name="minus" /></button>
          </div>
        </section>
        <div className="result-bar">
          <StatusLine title={t('map.newBlocks', { count: number(placed.length) })}>
            {blockedPieces > 0 && <p className="small error-text">{t('map.exportBlocked', { count: blockedPieces })}</p>}
            {placed.length > 0 && <p className="small muted">{t('map.exportHint')}</p>}
          </StatusLine>
          <CopyPieces content={placed} disabled={!placed.length} next={placed.length > 0 && !blockedPieces} text={exportPieces} />
        </div>
      </div>
    </div>
  );
}

/** The page's main button, in the place of the generator's "Copy". The string is built only on press: blocks are dragged every frame. */
function CopyPieces({ content, text, next, disabled }: { content: unknown; text: () => string; next: boolean; disabled: boolean }) {
  const { t } = useI18n();
  const { copy, copying, copied, failed, reset, status } = useClipboard();
  useEffect(reset, [reset, content]);
  return (
    <div className="copy-main">
      <button type="button" className={next ? 'primary is-next' : 'primary'} disabled={disabled} onClick={() => { if (!copying) void copy(text(), 'map.exportDone'); }}>
        <Icon name={copied ? 'ok' : 'copy'} />{t(copied ? 'copy.short' : 'map.export')}
      </button>
      <div className={failed ? 'copy-note' : 'visually-hidden'}>{status}</div>
    </div>
  );
}

/** One coordinate. It keeps its own text while the player types: an empty one or a lone minus is not a number yet. */
function CoordinateField({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  const [text, setText] = useState<string>();
  const last = useRef(value);
  const isTyped = useRef(false);
  // A passive effect could run after the next key and drop it.
  useLayoutEffect(() => {
    // Moved by something else (a drag, undo): the typed text is no longer about this place.
    if (last.current !== value && !isTyped.current) setText(undefined);
    last.current = value;
    isTyped.current = false;
  });
  return (
    <label className="field-row number"><span>{label}</span><input type="number" step={1} value={text ?? String(value)} onBlur={() => setText(undefined)} onChange={(event) => {
      const next = event.currentTarget.valueAsNumber;
      setText(event.currentTarget.value);
      if (!Number.isInteger(next)) return;
      isTyped.current = true;
      onChange(next);
    }} /></label>
  );
}

/** Exact place in numbers: game coordinates (F4 → coordinates under the cursor). */
function PlaceFields({ x, y, onChange }: { x: number; y: number; onChange: (x: number, y: number) => void }) {
  const { t } = useI18n();
  return <>
    <CoordinateField label={t('map.x')} value={x} onChange={(next) => onChange(next, y)} />
    <CoordinateField label={t('map.y')} value={y} onChange={(next) => onChange(x, next)} />
  </>;
}

/** The chosen block below the list; rotating, copying and removing it are on the map panel. */
function ActivePiece({ piece, layout, report, state, catalog, onMove, onAnswer, onShow, children }: {
  piece: SavedPiece;
  layout: SiteLayout;
  report: SiteReport | undefined;
  onMove: (x: number, y: number) => void;
  state: BaseState | undefined;
  catalog: DatasetCatalog;
  onAnswer: (ids: readonly string[], answer: BaseAnswer | undefined) => void;
  onShow: (input: BaseInput) => void;
  children?: ReactNode;
}) {
  const { t, number } = useI18n();
  const amounts = useAmounts(catalog);
  const counts = new Map<SiteProblem, number>();
  for (const { problem } of report?.blocked ?? []) counts.set(problem, (counts.get(problem) ?? 0) + 1);
  return (
    <ShownPanel of={piece.id}>
      <p className="small muted">{t('drawing.size', { width: number(layout.spatial.width), height: number(layout.spatial.height) })}</p>
      {children}
      <ul className="issues small">
        {[...counts].map(([problem, count]) => <li key={problem} className="error-text">{t(problemKeys[problem], { count: number(count) })}</li>)}
        {!!report?.shared && <li className="muted">{t('map.shared', { count: number(report.shared) })}</li>}
        {!!report?.trees && <li className="warning-text">{t('map.trees', { count: number(report.trees) })}</li>}
        {!!report?.ore && !homeOf(piece) && <li className="warning-text">{t('map.ore', { count: number(report.ore) })}</li>}
        {layout.unknown.size > 0 && <li className="warning-text">{t('map.unknown', {
          count: [...layout.unknown.values()].reduce((sum, count) => sum + count, 0), names: [...layout.unknown.keys()].slice(0, 4).join(', ')
        })}</li>}
      </ul>
      <Fold name={t('map.position')} value={`${piece.x}, ${piece.y}`}><PlaceFields x={piece.x} y={piece.y} onChange={onMove} /></Fold>
      {state?.status === 'done' && <InputList title={t('map.blockInputs')} reading={state.reading} amounts={amounts} onAnswer={onAnswer} onShow={onShow} />}
    </ShownPanel>
  );
}

/** What was chosen on the map. Its fields come into view even if the panel is scrolled; `of` changes with the choice. */
function ShownPanel({ of, children }: { of: unknown; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Where the whole page scrolls (phone), the map with the block buttons stays on screen.
    const scroller = panel.current?.closest('.parameters');
    if (scroller && getComputedStyle(scroller).overflowY === 'auto') panel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [of]);
  return <div className="map-active" ref={panel}>{children}</div>;
}

/** The same patch with another belt, drill or research: the new block takes the place of this one. */
function OreSettings({ ore, catalog, planet, isBuilding, onBuild }: {
  ore: PieceOre;
  catalog: DatasetCatalog;
  planet: string;
  isBuilding: boolean;
  onBuild: (options: OreOptions) => void;
}) {
  const { t } = useI18n();
  const [options, setOptions] = useState(ore.options);
  useEffect(() => setOptions(ore.options), [ore.options]);
  return (
    <Fold name={t('map.oreSettings')}>
      <OreForm catalog={catalog} planet={planet} resourceId={ore.resourceId} value={options} onChange={setOptions} />
      <div className="map-actions"><button type="button" className="secondary" disabled={isBuilding} onClick={() => onBuild(options)}>
        {t(isBuilding ? 'map.oreBuilding' : 'map.oreRebuild')}</button></div>
    </Fold>
  );
}
