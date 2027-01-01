import { buildingFootprints } from '@fbs/data';
import type { CardinalDir, IGameDataCatalog } from '@fbs/ir';
import { SchematicSkin, SiteMapRenderer, SpriteSkin } from '@fbs/renderer';
import type { EntityStyle, MapTerrain, SiteMapLabel, SiteMapLayer, SiteMapOutline } from '@fbs/renderer';
import { useEffect, useMemo, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { entityResolver } from '../components/Drawing';
import { useGameAssets } from '../graphics/GameAssets';
import { railwayGraphics } from '../graphics/railwayGraphics';
import { useI18n } from '../i18n/I18nProvider';

function createSurface(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  return Object.assign(document.createElement('canvas'), { width, height });
}

/** The same as on the rest of the site, and what the catalog does not know by footprint from the table of all game buildings. */
export function siteResolver(catalog: IGameDataCatalog) {
  const known = entityResolver(catalog);
  return (id: string, dir: CardinalDir): EntityStyle => {
    try {
      return known(id, dir);
    } catch {
      const [width = 1, height = 1] = Object.hasOwn(buildingFootprints, id) ? buildingFootprints[id]! : [];
      const turned = dir === 'E' || dir === 'W';
      return { width: turned ? height : width, height: turned ? width : height, category: 'unknown' };
    }
  };
}

export interface MapCanvasEvents {
  onSelect: (id: string | null, tile: { x: number; y: number }) => void;
  onDrag: (id: string, x: number, y: number) => void;
  onDragEnd: (id: string, isCancelled: boolean) => void;
  onHover: (tile: { x: number; y: number } | null) => void;
  onCamera: (camera: { x: number; y: number; scale: number }) => void;
}

/** Map canvas: React holds only the data, `SiteMapRenderer` draws and listens to the mouse and the fingers. */
export function MapCanvas({ catalog, terrain, layers, marks, labels, outlines, grid, events, view }: {
  catalog: IGameDataCatalog;
  terrain: MapTerrain | null;
  layers: readonly SiteMapLayer[];
  marks: ReadonlyArray<{ readonly x: number; readonly y: number }>;
  labels: readonly SiteMapLabel[];
  outlines: readonly SiteMapOutline[];
  grid: { width: number; height: number; x: number; y: number } | null;
  events: MapCanvasEvents;
  /** Renderer for the page: camera, zoom, redraw. */
  view: MutableRefObject<SiteMapRenderer | null>;
}) {
  const { t } = useI18n();
  const { graphics, mode } = useGameAssets();
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(events);
  latest.current = events;
  const camera = useRef<{ x: number; y: number; scale: number }>();
  const resolve = useMemo(() => siteResolver(catalog), [catalog]);

  useEffect(() => {
    const sprites = graphics && new SpriteSkin(graphics.manifest, graphics.pages, createSurface, mode === 'own' ? 'own' : 'game');
    const renderer = new SiteMapRenderer({
      resolveEntity: resolve, createSkin: () => sprites ? sprites.fork() : new SchematicSkin(), railway: railwayGraphics, label: t('map.canvas'),
      onSelect: (id, tile) => latest.current.onSelect(id, tile), onDrag: (id, x, y) => latest.current.onDrag(id, x, y),
      onDragEnd: (id, isCancelled) => latest.current.onDragEnd(id, isCancelled), onHover: (tile) => latest.current.onHover(tile),
      onCamera: (next) => {
        camera.current = next;
        latest.current.onCamera(next);
      }
    });
    renderer.mount(host.current!);
    if (camera.current) renderer.setCamera(camera.current);
    view.current = renderer;
    if (import.meta.env?.DEV) (window as unknown as { __fbsMap?: SiteMapRenderer }).__fbsMap = renderer;
    return () => {
      renderer.destroy();
      view.current = null;
    };
  }, [graphics, mode, resolve, t, view]);

  // A new renderer (language, graphics) gets everything anew, so all effects depend on the same thing.
  useEffect(() => view.current?.setTerrain(terrain), [terrain, view, graphics, mode, resolve, t]);
  useEffect(() => view.current?.setLayers(layers), [layers, view, graphics, mode, resolve, t]);
  useEffect(() => view.current?.setMarks(marks), [marks, view, graphics, mode, resolve, t]);
  useEffect(() => view.current?.setLabels(labels), [labels, view, graphics, mode, resolve, t]);
  useEffect(() => view.current?.setOutlines(outlines), [outlines, view, graphics, mode, resolve, t]);
  useEffect(() => view.current?.setGrid(grid), [grid, view, graphics, mode, resolve, t]);

  return <div className="map-canvas" ref={host} />;
}
