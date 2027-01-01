import type { DatasetCatalog } from '@fbs/data';
import { readSiteBlueprints, SITE_TERRAIN } from '@fbs/engine';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { FieldBuilder, oreGround, wellArea, wellGround } from './fieldBuilder';
import type { FieldRequest, OreBlock, OreOptions, WellBlock } from './fieldBuilder';
import type { MapClient } from './mapClient';
import { resourceIdOf } from './mapProtocol';
import type { MapInfo, MapPatch } from './mapProtocol';
import type { SiteLayouts } from './siteLayouts';
import type { PieceOre, SavedPiece, SavedSite } from './siteStore';
import { useMapNames } from './useMapNames';

/** Wells of a planet where buildings freeze lie in an ocean of ammonia: a field there needs ice platforms and heat first. */
export function canBuildFields(catalog: DatasetCatalog, planet: string): boolean {
  const surface = catalog.getSurface?.(planet);
  return surface !== undefined && !surface.requiresHeating;
}

type Progress = { status: 'idle' | 'building' | 'none-usable' } | { status: 'broken'; message: string };
/** What to build on: the resource by its index on the map and a tile of the deposit. */
type Target = Pick<MapPatch, 'resource' | 'tile' | 'x' | 'y' | 'places'>;
type NewPiece = Omit<SavedPiece, 'id'>;

/** The deposit the player chose, and a block on it: pumpjacks on its wells or drills on its ore. */
export function useFieldBlocks({ client, info, layouts, latestSite, catalog, createWorker, onBuilt }: {
  client: MapClient | null;
  info: MapInfo | undefined;
  layouts: SiteLayouts;
  latestSite: MutableRefObject<SavedSite>;
  catalog: DatasetCatalog;
  createWorker: () => Worker;
  /** `replaced` — the block this one was built instead of. */
  onBuilt: (piece: NewPiece, replaced?: string) => void;
}) {
  const { resourceName } = useMapNames();
  const [field, setField] = useState<MapPatch>();
  const [progress, setProgress] = useState<Progress>({ status: 'idle' });
  const builder = useRef<FieldBuilder>();
  /** The last choice: an answer for an earlier one is late. */
  const turn = useRef(0);

  useEffect(() => {
    const created = new FieldBuilder(createWorker);
    builder.current = created;
    return () => created.dispose();
  }, [createWorker]);

  const chooseField = useCallback((patch: MapPatch | undefined) => {
    turn.current++;
    setField(patch);
    setProgress({ status: 'idle' });
  }, []);

  /** The deposit under a click: a field of wells measured near the start, or whatever the generator knows there. */
  const pickField = (tile: { x: number; y: number }, patches: readonly MapPatch[]) => {
    const isOre = ((client?.bitsAt(tile.x, tile.y) ?? 0) & SITE_TERRAIN.ore) !== 0;
    const near = isOre ? undefined
      : patches.find(({ places, x, y, width, height }) => places?.length && Math.abs(tile.x - x) * 2 <= width && Math.abs(tile.y - y) * 2 <= height);
    chooseField(near);
    if (near || !client) return;
    const mine = turn.current;
    client.field(tile.x, tile.y).then((patch) => {
      if (patch && turn.current === mine) chooseField(patch);
    }, () => undefined);
  };

  const requestFor = async (map: MapClient, patch: Target, resourceId: string, options: OreOptions, replaced?: string): Promise<FieldRequest | undefined> => {
    const { planet } = latestSite.current.settings;
    const area = patch.places && wellArea(patch.places);
    const [bits, ore] = await Promise.all([area && map.ground(area), area ? undefined : map.ore(patch.tile.x, patch.tile.y)]);
    const { base, pieces } = latestSite.current;
    const others = [...(base ? [base] : []), ...pieces.filter(({ id }) => id !== replaced)]
      .map((piece) => ({ layout: layouts.of(piece).layout, x: piece.x, y: piece.y }));
    if (patch.places && area && bits) return { kind: 'wells', resourceId, planet, wells: patch.places, ground: wellGround(area, bits, others) };
    return ore && { kind: 'ore', resourceId, planet, resources: info!.resources.map(resourceIdOf), ground: oreGround(ore, others, catalog), options };
  };

  const pieceOf = (patch: Target, resourceId: string, options: OreOptions, { text, ...block }: WellBlock | OreBlock): NewPiece => {
    const { settings } = latestSite.current;
    const [{ blueprint }] = readSiteBlueprints(text) as [ReturnType<typeof readSiteBlueprints>[number]];
    const label = `${resourceName(info!.resources[patch.resource]!.name)} × ${block.used}`;
    if (block.kind === 'ore') {
      const { kind: _, corner, turns, inputs, ...facts } = block;
      const ore: PieceOre = { ...facts, settings, resourceId, tile: patch.tile, home: { ...corner, turns }, options };
      return { label, blueprint, turns, ...corner, ...(inputs.length && { inputs }), ore };
    }
    const { kind: _, origin, ...facts } = block;
    const { layout } = layouts.of({ id: 'new', label, blueprint, turns: 0 });
    const home = { x: origin.x + layout.origin.x, y: origin.y + layout.origin.y };
    return { label, blueprint, turns: 0, ...home, wells: { settings, resourceId, field: { x: patch.x, y: patch.y }, home, ...facts } };
  };

  const build = async (patch: Target, options: OreOptions, replaced?: string) => {
    const resource = info?.resources[patch.resource];
    if (!client || !builder.current || !resource) return;
    const mine = ++turn.current;
    const { settings } = latestSite.current;
    setProgress({ status: 'building' });
    const resourceId = resourceIdOf(resource);
    const request = await requestFor(client, patch, resourceId, options, replaced);
    const answer = request && await builder.current.build(request);
    if (turn.current !== mine || latestSite.current.settings !== settings) return;
    if (!answer || 'failure' in answer) {
      setProgress(answer?.failure === 'broken' ? { status: 'broken', message: answer.message } : { status: 'none-usable' });
      return;
    }
    chooseField(undefined);
    onBuilt(pieceOf(patch, resourceId, options, answer.block), replaced);
  };

  const start = (...wanted: Parameters<typeof build>) => {
    build(...wanted).catch((error: unknown) => {
      // Another map was opened: the field is gone with the old one.
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setProgress({ status: 'broken', message: error instanceof Error ? error.message : String(error) });
    });
  };
  return { field, progress, chooseField, pickField, build: start };
}
