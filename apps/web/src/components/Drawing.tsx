import { getRotatedFluidBoxes, getRotatedSize } from '@fbs/data';
import type { CardinalDir, IGameDataCatalog, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { Canvas2DRenderer, SchematicSkin, SpriteSkin, zoomStep } from '@fbs/renderer';
import type { EntityHover, EntityStyle } from '@fbs/renderer';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { BlueprintAnalyzer } from '../analysis/types';
import { catalog } from '../catalog/gameCatalog';
import { useGameData } from '../catalog/GameDataContext';
import { useGameAssets } from '../graphics/GameAssets';
import { railwayGraphics } from '../graphics/railwayGraphics';
import { useI18n } from '../i18n/I18nProvider';
import { entityRoles } from '../reports/entityRoles';
import { buildLaneOverlay, laneTileInfo } from '../reports/laneOverlay';
import { DrawingLegend } from './DrawingLegend';
import type { DrawingFocus, LaneView } from './drawingTypes';
import { EntityTooltip } from './EntityTooltip';
import { Fold } from './Fold';
import { Icon } from './Icon';
import { LaneLegend } from './LaneLegend';
import { Menu } from './Menu';
import { PngExport } from './PngExport';
import { SchematicNote } from './SchematicNote';
import { useBlockName } from './useBlockName';

const sides: Readonly<Record<CardinalDir, readonly [number, number]>> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };

/** Footprint, role and fluid connections of a prototype from the data set's catalog, taking rotation into account. */
export function entityResolver(source: Pick<IGameDataCatalog, 'getEntity'>) {
  return (id: string, dir: CardinalDir): EntityStyle => {
    const prototype = source.getEntity(id);
    const fluidConnections = getRotatedFluidBoxes(prototype, dir)
      .map(({ dx, dy, side }) => [dx + sides[side][0], dy + sides[side][1]] as const);
    return { ...getRotatedSize(prototype, dir), category: prototype.category, ...(fluidConnections.length ? { fluidConnections } : {}) };
  };
}

/** The same for the base game (library, factory kinds). */
export const resolveEntity = entityResolver(catalog);

function createSurface(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  return Object.assign(document.createElement('canvas'), { width, height });
}

export function Drawing({ blueprint, issues, compact, name, lanes, focus, intent, caption, layouts, analyzer, resolveEntity: resolveOther, noteOf, previous = false, changed = false }: {
  blueprint?: SpatialBlueprintIR;
  issues: ValidationIssue[];
  compact: boolean;
  /** Name in the caption when the blueprint's own name tells the player nothing (city blocks). */
  name?: string;
  lanes?: LaneView;
  /** The place to move the camera to after the blueprint is shown. */
  focus?: DrawingFocus;
  intent?: ProductionIntent;
  /** PNG caption without a belt factory request (factory kinds); not needed with `intent`. */
  caption?: readonly string[];
  layouts?: readonly SpatialBlueprintIR[];
  analyzer: BlueprintAnalyzer;
  /** Styles of entities when the data set may not know some of them (blueprints made elsewhere). */
  resolveEntity?: (id: string, dir: CardinalDir) => EntityStyle;
  /** A line for the tooltip: what the entity carries or makes. */
  noteOf?: (entityId: number) => string | undefined;
  /** The previous blueprint while a new one is generated. */
  previous?: boolean;
  /** A blueprint from settings other than those in the form. */
  changed?: boolean;
}) {
  const { t, number, item, fixed } = useI18n();
  const game = useGameData();
  const blockName = useBlockName();
  const resolve = useMemo(() => resolveOther ?? (game.id === 'base' ? resolveEntity : entityResolver(game.catalog)), [game, resolveOther]);
  const { graphics, loading, mode } = useGameAssets();
  const host = useRef<HTMLDivElement>(null);
  const renderer = useRef<Canvas2DRenderer | null>(null);
  const [hover, setHover] = useState<EntityHover | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const exportId = useId();
  const createSkin = useMemo(() => () => graphics
    ? new SpriteSkin(graphics.manifest, graphics.pages, createSurface, mode === 'own' ? 'own' : 'game') : new SchematicSkin(), [graphics, mode]);
  const skin = useMemo(createSkin, [createSkin]);
  const skinRef = useRef(skin);
  skinRef.current = skin;
  const latest = useRef({ blueprint, issues });
  latest.current = { blueprint, issues };
  /** The canvas is called what the caption above it says, not by the engine's label. */
  const shownAs = useRef<string>();
  /** `seq` of the request this renderer has already shown; a new renderer (language, StrictMode) shows the place again. */
  const focused = useRef<number>();
  const loads = lanes?.state.status === 'done' ? lanes.state.result.loads : undefined;
  const overlay = useMemo(() => blueprint && loads ? buildLaneOverlay(blueprint, loads, game.catalog) : null, [blueprint, loads, game]);
  const hoverLanes = hover && loads ? laneTileInfo(hover.entity, loads, game.catalog) : undefined;
  const hoverRole = hover && blueprint ? entityRoles(blueprint, game.catalog).get(hover.entity.id) : undefined;

  useEffect(() => {
    const viewer = new Canvas2DRenderer(resolve, {
      empty: t('renderer.empty'),
      blueprint: (label, width, height) => t('renderer.blueprint', {
        label: shownAs.current ?? label, width: number(width), height: number(height)
      })
    }, { skin: skinRef.current, onHover: setHover, railway: railwayGraphics });
    viewer.mount(host.current!);
    renderer.current = viewer;
    focused.current = undefined;
    if (latest.current.blueprint) viewer.render(latest.current.blueprint, latest.current.issues);
    if (import.meta.env?.DEV) (window as unknown as { __fbsRenderer?: Canvas2DRenderer }).__fbsRenderer = viewer;
    return () => {
      viewer.destroy();
      renderer.current = null;
      setHover(null);
    };
    // The canvas is recreated only when the language or data set changes; a new blueprint and styling arrive in the next effects.
  }, [t, number, resolve]);

  useEffect(() => {
    renderer.current?.setSkin(skin);
  }, [skin]);

  useEffect(() => {
    if (blueprint) renderer.current?.render(blueprint, issues);
  }, [blueprint, issues]);

  // Overlay and camera follow the blueprint: the new renderer has just received it in the effect above.
  useEffect(() => {
    renderer.current?.setOverlay(overlay);
  }, [overlay, t, number, item]);

  useEffect(() => {
    if (!focus || !blueprint || focus.layoutId !== blueprint.id || focused.current === focus.seq) return;
    focused.current = focus.seq;
    if (focus.target) renderer.current?.focus(focus.target);
    else renderer.current?.resetViewport();
  }, [focus, blueprint, t, number, item]);

  const shownName = blueprint && (previous ? t('drawing.previous') : name ?? (compact ? t('drawing.factory')
    : blockName(blockName(blueprint.id) === blueprint.id ? blueprint.label : blueprint.id)));
  shownAs.current = shownName;
  // Export of the previous blueprint closes when a new generation starts.
  useEffect(() => {
    if (previous) setExportOpen(false);
  }, [previous]);

  return (
    <section className="drawing" aria-label={t(compact ? 'drawing.factory' : 'drawing.block')}>
      {blueprint && (
        <div className="drawing-header">
          {/* The caption template starts with the name: on a narrow screen only the name remains. */}
          <span>{shownName}<span className="size">{t('drawing.caption', {
            name: '', width: number(blueprint.width), height: number(blueprint.height), count: number(blueprint.entities.length)
          })}</span></span>
          <Menu label={t('view.menu')}>
            {lanes && <button className="quiet" type="button" aria-pressed={lanes.enabled} onClick={lanes.onToggle}>{t('lanes.toggle')}</button>}
            <button className="quiet" type="button" aria-expanded={exportOpen} aria-controls={exportOpen ? exportId : undefined}
              disabled={!intent && !caption} onClick={() => setExportOpen((open) => !open)}>{t('png.open')}</button>
            {exportOpen && (intent || caption) && (
              <PngExport id={exportId} blueprint={blueprint} layouts={layouts ?? [blueprint]} {...(intent ? { intent } : { caption })} issues={issues}
                createSkin={createSkin} overdraw={skin.overdraw} resolveEntity={resolve} analyzer={analyzer}
                includeLanes={lanes?.enabled ?? false} />
            )}
            <Fold name={t('drawing.legend')}><DrawingLegend blueprint={blueprint} graphics={graphics} /></Fold>
            <p className="small muted">{t('drawing.hint')}</p>
            {!graphics && !loading && <SchematicNote />}
          </Menu>
        </div>
      )}
      <div className="canvas-container">
        <div className={previous ? 'canvas-host is-old' : changed ? 'canvas-host is-changed' : 'canvas-host'} ref={host} />
        {!blueprint && <p className="canvas-empty">{t(compact ? 'drawing.emptyFactory' : 'drawing.emptyBlock')}</p>}
        {lanes?.enabled && blueprint && (
          <div className="lane-bar">
            <LaneLegend />
            <p className={lanes.state.status === 'error' ? 'small error-text' : 'small muted'} role="status">
              {lanes.state.status === 'running' && t('lanes.computing')}
              {lanes.state.status === 'error' && t('lanes.failed')}
              {lanes.state.status === 'done' && t('lanes.done', { seconds: fixed(lanes.state.result.elapsedMs / 1000, 1) })}
            </p>
          </div>
        )}
        {blueprint && (
          <div className="canvas-tools">
            <button className="icon-button" type="button" aria-label={t('drawing.resetCamera')} title={t('drawing.resetCamera')} onClick={() => {
              renderer.current?.focus(null);
              renderer.current?.resetViewport();
            }}><Icon name="fit" /></button>
            <button className="icon-button" type="button" aria-label={t('graph.zoomIn')} title={t('graph.zoomIn')} onClick={() => renderer.current?.zoomBy(zoomStep)}><Icon name="plus" /></button>
            <button className="icon-button" type="button" aria-label={t('graph.zoomOut')} title={t('graph.zoomOut')} onClick={() => renderer.current?.zoomBy(1 / zoomStep)}><Icon name="minus" /></button>
          </div>
        )}
        {hover && <EntityTooltip hover={hover} lanes={hoverLanes} role={hoverRole} note={noteOf?.(hover.entity.id)} />}
      </div>
    </section>
  );
}
