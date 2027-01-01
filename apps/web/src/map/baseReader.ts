import { drillAreas, plannedInputs } from '@fbs/engine';
import type { BaseAnswer, BaseMining, BaseReading, PlannedInput, SiteBlueprintDTO, SiteLayout } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MapClient } from './mapClient';
import type { AreaOres } from './mapProtocol';
import type { PieceInput } from './siteStore';

/** `key` is the base or a block: each has its own answers and queue. */
export type BaseWorkerRequest = { readonly key: string; readonly id: number } & (
  | {
    readonly type: 'read';
    /** Only when the blueprint changed: a large one is not copied with every answer. */
    readonly blueprint?: SiteBlueprintDTO;
    readonly ores: AreaOres;
    readonly answers: Readonly<Record<string, BaseAnswer>>;
    readonly planned: readonly PlannedInput[];
    readonly mining?: BaseMining;
  }
  | { readonly type: 'drop' });

export type BaseWorkerResponse = { readonly key: string; readonly id: number } & ({ readonly reading: BaseReading } | { readonly message: string });

export const createBaseWorker = () => new Worker(new URL('./base.worker.ts', import.meta.url), { type: 'module' });

export type BaseState =
  | { readonly status: 'none' }
  | { readonly status: 'reading' }
  | { readonly status: 'failed'; readonly message: string }
  | { readonly status: 'done'; readonly reading: BaseReading };

/** A base or block on the map: the blueprint is already rotated, `x`, `y` is its top-left tile. */
export interface ReadPart {
  readonly id: string;
  readonly blueprint: SiteBlueprintDTO;
  readonly layout: SiteLayout;
  readonly x: number;
  readonly y: number;
  readonly answers?: Readonly<Record<string, BaseAnswer>>;
  readonly planned?: readonly PlannedInput[];
  /** Belongs to the blueprint: the same one always has the same. */
  readonly mining?: BaseMining;
}

interface Tracked extends Omit<ReadPart, 'x' | 'y' | 'layout'> {
  readonly request: number;
  /** The place matters only when the blueprint has drills: the ore under them comes from the map. */
  readonly place: string;
  readonly map: object;
  ores?: AreaOres;
  timer: number;
  /** A blueprint the Worker already has. */
  sent?: SiteBlueprintDTO;
}

/** After the last move the ore under drills is not asked at once: the player is still dragging. */
const settleMs = 250;
const noAnswers: Readonly<Record<string, BaseAnswer>> = {};
const areasOf = new WeakMap<SiteLayout, ReturnType<typeof drillAreas>>();

/** Parsing of the base and each block in the Worker: first the ore under drills from the map, then what flows where. */
export function useSiteReadings({ catalog, client, map, parts, createWorker }: {
  catalog: IGameDataCatalog;
  client: MapClient | null;
  /** Map settings: with others there is different ore under the drills. */
  map: object;
  parts: readonly ReadPart[];
  createWorker: () => Worker;
}): ReadonlyMap<string, BaseState> {
  const worker = useRef<Worker | null>(null);
  const tracked = useRef(new Map<string, Tracked>());
  const lastRequest = useRef(0);
  const [states, setStates] = useState<ReadonlyMap<string, BaseState>>(new Map());
  const set = useCallback((key: string, state: BaseState | undefined) => setStates((before) => {
    const next = new Map(before);
    if (state) next.set(key, state);
    else next.delete(key);
    return next;
  }), []);

  useEffect(() => {
    const known = tracked.current;
    return () => {
      worker.current?.terminate();
      worker.current = null;
      for (const { timer } of known.values()) window.clearTimeout(timer);
      known.clear();
    };
  }, [createWorker]);

  useEffect(() => {
    if (!client) return;
    const open = () => {
      const created = createWorker();
      created.onmessage = ({ data }: MessageEvent<BaseWorkerResponse>) => {
        if (tracked.current.get(data.key)?.request !== data.id) return;
        set(data.key, 'reading' in data ? { status: 'done', reading: data.reading } : { status: 'failed', message: data.message });
      };
      created.onerror = () => {
        for (const key of tracked.current.keys()) set(key, { status: 'failed', message: 'Worker' });
      };
      return created;
    };
    const post = (message: BaseWorkerRequest) => (worker.current ??= open()).postMessage(message);
    const present = new Set(parts.map(({ id }) => id));
    for (const [key, { timer, sent }] of tracked.current) {
      if (present.has(key)) continue;
      window.clearTimeout(timer);
      tracked.current.delete(key);
      set(key, undefined);
      if (sent) post({ type: 'drop', key, id: ++lastRequest.current });
    }
    for (const { id: key, blueprint, layout, x, y, answers, planned, mining } of parts) {
      let areas = areasOf.get(layout);
      if (!areas) areasOf.set(layout, areas = drillAreas(layout, catalog));
      const place = areas.length ? `${x}:${y}` : '';
      const before = tracked.current.get(key);
      const isSameOre = before?.blueprint === blueprint && before.place === place && before.map === map;
      if (isSameOre && before.answers === answers && before.planned === planned) continue;
      window.clearTimeout(before?.timer);
      const now: Tracked = {
        id: key, request: ++lastRequest.current, blueprint, place, map, timer: 0, answers, planned, sent: before?.sent, ores: isSameOre ? before.ores : undefined
      };
      tracked.current.set(key, now);
      if (before?.blueprint !== blueprint) set(key, { status: 'reading' });
      const send = (ores: AreaOres) => {
        if (tracked.current.get(key) !== now) return;
        now.ores = ores;
        post({ type: 'read', key, id: now.request, ores, answers: answers ?? noAnswers, planned: planned ?? [], ...(mining && { mining }), ...(now.sent !== blueprint && { blueprint }) });
        now.sent = blueprint;
      };
      if (now.ores ?? !areas.length) send(now.ores ?? {});
      else now.timer = window.setTimeout(() => {
        client.ores(areas.map((area) => ({ ...area, x: area.x + x, y: area.y + y }))).then(send, () => undefined);
      }, settleMs);
    }
  }, [catalog, client, map, parts, createWorker, set]);

  return states;
}

const plannedOf = new WeakMap<readonly PieceInput[], readonly PlannedInput[]>();
/** Inputs of a generator block by its unrotated layout; building numbers do not change on rotation. */
export function plannedFor(inputs: readonly PieceInput[] | undefined, layout: () => SiteLayout): readonly PlannedInput[] | undefined {
  if (!inputs) return undefined;
  let planned = plannedOf.get(inputs);
  if (!planned) plannedOf.set(inputs, planned = plannedInputs(layout(), inputs));
  return planned;
}
