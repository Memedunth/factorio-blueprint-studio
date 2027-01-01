import type { DatasetCatalog } from '@fbs/data';
import { readSiteBlueprints, SITE_TERRAIN } from '@fbs/engine';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import type { MapClient } from './mapClient';
import type { MapInfo, MapPatch } from './mapProtocol';
import type { SiteLayouts } from './siteLayouts';
import type { SavedPiece, SavedSite } from './siteStore';
import { useMapNames } from './useMapNames';
import { WellBuilder, wellGround } from './wellBuilder';

/** Wells of a planet where buildings freeze lie in an ocean of ammonia: a field there needs ice platforms and heat first. */
export function canBuildWells(catalog: DatasetCatalog, planet: string): boolean {
  const surface = catalog.getSurface?.(planet);
  return surface !== undefined && !surface.requiresHeating;
}

type Progress = { status: 'idle' | 'building' | 'none-usable' } | { status: 'broken'; message: string };

/** The oil field the player chose, and pumpjacks on its wells. */
export function useWellBlocks({ client, info, layouts, latestSite, createWorker, onBuilt }: {
  client: MapClient | null;
  info: MapInfo | undefined;
  layouts: SiteLayouts;
  latestSite: MutableRefObject<SavedSite>;
  createWorker: () => Worker;
  onBuilt: (piece: Omit<SavedPiece, 'id'>) => void;
}) {
  const { t } = useI18n();
  const { resourceName } = useMapNames();
  const [field, setField] = useState<MapPatch>();
  const [progress, setProgress] = useState<Progress>({ status: 'idle' });
  const builder = useRef<WellBuilder>();
  /** The last choice: an answer for an earlier one is late. */
  const turn = useRef(0);

  useEffect(() => {
    const created = new WellBuilder(createWorker);
    builder.current = created;
    return () => created.dispose();
  }, [createWorker]);

  const chooseField = useCallback((patch: MapPatch | undefined) => {
    turn.current++;
    setField(patch);
    setProgress({ status: 'idle' });
  }, []);

  /** The field under a click: one of those measured near the start, or the one whose well was hit. */
  const pickField = (tile: { x: number; y: number }, patches: readonly MapPatch[]) => {
    const near = patches.find(({ places, x, y, width, height }) => places?.length && Math.abs(tile.x - x) * 2 <= width && Math.abs(tile.y - y) * 2 <= height);
    chooseField(near);
    if (near || !client || !((client.bitsAt(tile.x, tile.y) ?? 0) & SITE_TERRAIN.well)) return;
    const mine = turn.current;
    client.field(tile.x, tile.y).then((patch) => {
      if (turn.current === mine) chooseField(patch);
    }, () => undefined);
  };

  const build = async (patch: MapPatch) => {
    const resource = info?.resources[patch.resource];
    if (!client || !builder.current || !resource || !patch.places) return;
    const mine = ++turn.current;
    const { settings } = latestSite.current;
    setProgress({ status: 'building' });
    const { places: wells } = patch;
    // The ground is known only where the map was drawn in full detail.
    const empty = wellGround(wells, () => 0, []);
    await client.load({ x0: empty.tx, y0: empty.ty, x1: empty.tx + empty.width, y1: empty.ty + empty.height });
    const { base, pieces } = latestSite.current;
    const others = [...(base ? [base] : []), ...pieces].map((piece) => ({ layout: layouts.of(piece).layout, x: piece.x, y: piece.y }));
    // Names are the same as in the game data.
    const resourceId = resource.name.replaceAll('_', '-');
    const answer = await builder.current.build({ resourceId, planet: settings.planet, wells, ground: wellGround(wells, client.bitsAt, others) });
    if (turn.current !== mine || latestSite.current.settings !== settings) return;
    if ('failure' in answer) {
      setProgress(answer.failure === 'broken' ? { status: 'broken', message: answer.message } : { status: 'none-usable' });
      return;
    }
    const { block: { text, origin, ...built } } = answer;
    const [{ blueprint }] = readSiteBlueprints(text) as [ReturnType<typeof readSiteBlueprints>[number]];
    const label = `${resourceName(resource.name)} · ${t('map.wells', { count: built.used })}`;
    const { layout } = layouts.of({ id: 'new', label, blueprint, turns: 0 });
    const home = { x: origin.x + layout.origin.x, y: origin.y + layout.origin.y };
    chooseField(undefined);
    onBuilt({ label, blueprint, turns: 0, ...home, wells: { resourceId, field: { x: patch.x, y: patch.y }, home, ...built } });
  };

  const start = (patch: MapPatch) => {
    build(patch).catch((error: unknown) => {
      // Another map was opened: the field is gone with the old one.
      const isGone = error instanceof DOMException && error.name === 'AbortError';
      setProgress(isGone ? { status: 'idle' } : { status: 'broken', message: error instanceof Error ? error.message : String(error) });
    });
  };
  return { field, progress, chooseField, pickField, build: start };
}
