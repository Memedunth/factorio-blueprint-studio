import type { AnchorBase, BaseAnchor } from '@fbs/engine';
import type { MapTerrain } from '@fbs/renderer';
import { mapTileSize } from './mapProtocol';
import type { AreaOres, MapArea, MapInfo, MapJob, MapJobResult, MapPatch, MapTileResult, OreField, MapWorkerRequest, MapWorkerResponse } from './mapProtocol';
import type { MapSettings } from './mapSettings';

/** Terrain pictures in memory: each is 256 KB. */
const maxImages = 420;
/** Pictures the canvas has not asked for longer are already off screen. */
const staleMs = 400;
/** The land of a block needs no more tiles; of a large base it would keep the screen empty for long. */
const maxAwaitedTiles = 16;

export interface MapClientEvents {
  /** A picture or tile data appeared: redraw and check the blocks again. */
  onTiles?: () => void;
  onInfo?: (info: MapInfo) => void;
  onError?: (message: string) => void;
}

interface Slot { worker: Worker; busy: boolean }
interface Pending { job: MapJob; settle: (result: MapJobResult) => void; fail: (error: Error) => void; slot: Slot; tile?: string }

const tileKey = (level: number, cx: number, cy: number) => `${level}:${cx}:${cy}`;

/** Several Workers computing the map together: first what is visible, coarse pictures before detailed ones. */
export class MapClient implements MapTerrain {
  private readonly slots: Slot[];
  private generation = 0;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly images = new Map<string, ImageBitmap>();
  private readonly tiles = new Map<string, MapTileResult>();
  private readonly wanted = new Map<string, { level: number; cx: number; cy: number; at: number }>();
  /** Jobs waiting for a free Worker outside the screen queue: tile data, deposits, base anchoring. */
  private readonly queue: Array<Omit<Pending, 'slot'>> = [];
  private readonly urgent: Array<Omit<Pending, 'slot'>> = [];
  private readonly awaited = new Map<string, { promise: Promise<MapTileResult>; resolve: (tile: MapTileResult) => void; reject: (error: Error) => void }>();
  private lastCell: { cx: number; cy: number; bits: Uint8Array | undefined } | undefined;
  private isReady = false;

  constructor(createWorker: () => Worker, count: number, private readonly events: MapClientEvents = {}) {
    this.slots = Array.from({ length: count }, () => {
      const slot: Slot = { worker: createWorker(), busy: false };
      slot.worker.onmessage = ({ data }: MessageEvent<MapWorkerResponse>) => this.receive(data);
      slot.worker.onerror = () => this.events.onError?.('Worker');
      return slot;
    });
  }

  open(settings: MapSettings): void {
    this.generation++;
    this.isReady = false;
    for (const image of this.images.values()) image.close();
    this.images.clear();
    this.tiles.clear();
    this.wanted.clear();
    this.lastCell = undefined;
    const dropped = [...this.pending.values(), ...this.urgent, ...this.queue].map(({ fail }) => fail).concat([...this.awaited.values()].map(({ reject }) => reject));
    this.pending.clear();
    this.awaited.clear();
    this.urgent.length = 0;
    this.queue.length = 0;
    for (const fail of dropped) fail(new DOMException('Another map was opened', 'AbortError'));
    for (const slot of this.slots) {
      slot.busy = false;
      slot.worker.postMessage({ type: 'open', generation: this.generation, settings } satisfies MapWorkerRequest);
    }
  }

  /** Something of this map can be drawn. */
  get isDrawn(): boolean {
    return this.images.size > 0;
  }

  dispose(): void {
    for (const { worker } of this.slots) worker.terminate();
    for (const image of this.images.values()) image.close();
    this.images.clear();
  }

  image(level: number, cx: number, cy: number): ImageBitmap | undefined {
    const key = tileKey(level, cx, cy);
    const image = this.images.get(key);
    if (image) {
      this.images.delete(key);
      this.images.set(key, image);
      return image;
    }
    this.wanted.set(key, { level, cx, cy, at: performance.now() });
    queueMicrotask(() => this.pump());
    return undefined;
  }

  /** Bits of a map tile; unknown data is ordered. */
  readonly bitsAt = (x: number, y: number): number | undefined => {
    const cx = Math.floor(x / mapTileSize);
    const cy = Math.floor(y / mapTileSize);
    if (this.lastCell?.cx !== cx || this.lastCell.cy !== cy || !this.lastCell.bits) {
      const tile = this.tiles.get(tileKey(0, cx, cy));
      if (!tile) void this.tile(cx, cy);
      this.lastCell = { cx, cy, bits: tile?.bits };
    }
    return this.lastCell.bits?.[(y - cy * mapTileSize) * mapTileSize + x - cx * mapTileSize];
  };

  async patches(radius: number): Promise<MapPatch[]> {
    // Row bands: each Worker measures its own, and a deposit belongs to the band of its centre.
    const count = this.slots.length;
    const edge = (i: number) => Math.round(-radius + (2 * radius * i) / count);
    const parts = await Promise.all(this.slots.map((_, i) => this.run({ type: 'patches', x0: -radius, y0: edge(i), x1: radius, y1: edge(i + 1) })));
    const seen = new Set<string>();
    return parts.flatMap((part) => part.type === 'patches' ? part.patches : []).filter(({ resource, x, y }) => {
      const key = `${resource}:${x}:${y}`;
      return !seen.has(key) && seen.add(key);
    });
  }

  /** The ore patch or oil field on a tile, however far from the start. */
  async field(x: number, y: number): Promise<MapPatch | undefined> {
    const result = await this.run({ type: 'field', x, y }, true);
    return result.type === 'field' ? result.patch : undefined;
  }

  /** Ore by ore and tile by tile: the patch on a tile with the land around it. */
  async ore(x: number, y: number): Promise<OreField | undefined> {
    const result = await this.run({ type: 'ore', x, y }, true);
    return result.type === 'ore' ? result.field : undefined;
  }

  /** What hinders building in a small rectangle: sooner than the pictures of it, which cover much more. */
  async ground(area: { x: number; y: number; width: number; height: number }): Promise<Uint8Array> {
    const result = await this.run({ type: 'ground', ...area }, true);
    return result.type === 'ground' ? result.bits : new Uint8Array();
  }

  /** Looks for the base's place in a square of side `2 × tiles × 256` around the start. */
  async anchor(base: AnchorBase, tiles: number): Promise<BaseAnchor | undefined> {
    const side = 2 * tiles;
    const width = side * mapTileSize;
    const bits = new Uint8Array(width * width);
    const wells: Array<{ x: number; y: number }> = [];
    await Promise.all(Array.from({ length: side * side }, async (_, i) => {
      const [col, row] = [i % side, Math.floor(i / side)];
      const tile = await this.tile(col - tiles, row - tiles);
      wells.push(...tile.wells ?? []);
      for (let y = 0; y < mapTileSize; y++) {
        bits.set(tile.bits!.subarray(y * mapTileSize, (y + 1) * mapTileSize), (row * mapTileSize + y) * width + col * mapTileSize);
      }
    }));
    wells.sort((a, b) => a.y - b.y || a.x - b.x);
    const result = await this.run({ type: 'anchor', base, map: { x0: -tiles * mapTileSize, y0: -tiles * mapTileSize, width, height: width, bits, wells } });
    return result.type === 'anchor' ? result.anchor : undefined;
  }

  /** Ore under drills: Workers split the rectangles equally. */
  async ores(areas: readonly MapArea[]): Promise<AreaOres> {
    const size = Math.ceil(areas.length / this.slots.length);
    const parts = Array.from({ length: size && Math.ceil(areas.length / size) }, (_, i) => areas.slice(i * size, (i + 1) * size));
    const results = await Promise.all(parts.map((part) => this.run({ type: 'ores', areas: part })));
    return Object.assign({}, ...results.map((result) => result.type === 'ores' ? result.ores : {})) as AreaOres;
  }

  /** The surface fluid nearest to a point; `undefined` — there is none nearby. */
  async shore(x: number, y: number): Promise<{ x: number; y: number } | undefined> {
    const result = await this.run({ type: 'shore', x: Math.round(x), y: Math.round(y) });
    return result.type === 'shore' ? result.at : undefined;
  }

  /** Waits for the map data under a rectangle so as to check the place at once. The player waits too: a small one goes before the pictures. */
  async load({ x0, y0, x1, y1 }: { x0: number; y0: number; x1: number; y1: number }): Promise<void> {
    const cells: Array<{ cx: number; cy: number }> = [];
    for (let cy = Math.floor(y0 / mapTileSize); cy * mapTileSize < y1; cy++) {
      for (let cx = Math.floor(x0 / mapTileSize); cx * mapTileSize < x1; cx++) cells.push({ cx, cy });
    }
    await Promise.all(cells.map(({ cx, cy }) => this.tile(cx, cy, cells.length <= maxAwaitedTiles)));
  }

  /** Level 0 tiles together with their data: however many times they are asked for, the job is one. `isAwaited` as in `run`. */
  private tile(cx: number, cy: number, isAwaited = false): Promise<MapTileResult> {
    const key = tileKey(0, cx, cy);
    const known = this.tiles.get(key);
    if (known) return Promise.resolve(known);
    let waiting = this.awaited.get(key);
    if (!waiting) {
      let resolve!: (tile: MapTileResult) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<MapTileResult>((onTile, onError) => {
        resolve = onTile;
        reject = onError;
      });
      promise.catch(() => undefined);
      waiting = { promise, resolve, reject };
      this.awaited.set(key, waiting);
      // A picture of this area may already be computed for the screen.
      if (![...this.pending.values()].some((job) => job.tile === key)) {
        (isAwaited ? this.urgent : this.queue).push({ job: { type: 'tile', level: 0, cx, cy }, tile: key, settle: () => undefined, fail: () => undefined });
        this.pump();
      }
    } else if (isAwaited) {
      const at = this.queue.findIndex(({ tile }) => tile === key);
      if (at >= 0) this.urgent.push(...this.queue.splice(at, 1));
    }
    return waiting.promise;
  }

  /** `isAwaited` — the player has pressed something and waits: the screen queue lets it through. */
  private run(job: MapJob, isAwaited = false): Promise<MapJobResult> {
    return new Promise((settle, fail) => {
      (isAwaited ? this.urgent : this.queue).push({ job, settle, fail });
      this.pump();
    });
  }

  private pump(): void {
    if (!this.isReady) return;
    for (const slot of this.slots) {
      if (slot.busy) continue;
      const next = this.urgent.shift() ?? this.nextWanted() ?? this.nextQueued();
      if (!next) return;
      const id = ++this.nextId;
      slot.busy = true;
      this.pending.set(id, { ...next, slot });
      slot.worker.postMessage({ type: 'job', generation: this.generation, id, job: next.job } satisfies MapWorkerRequest);
    }
  }

  private nextQueued(): Omit<Pending, 'slot'> | undefined {
    let next = this.queue.shift();
    // While the area waited, it may have been computed for the screen.
    while (next?.tile && (this.tiles.has(next.tile) || [...this.pending.values()].some(({ tile }) => tile === next!.tile))) next = this.queue.shift();
    return next;
  }

  private nextWanted(): Omit<Pending, 'slot'> | undefined {
    const now = performance.now();
    const inWork = new Set([...this.pending.values()].map(({ tile }) => tile));
    let best: { key: string; level: number; cx: number; cy: number; at: number } | undefined;
    for (const [key, entry] of this.wanted) {
      if (now - entry.at > staleMs * (1 + this.slots.length) || this.images.has(key)) this.wanted.delete(key);
      else if (!inWork.has(key) && (!best || entry.level > best.level || (entry.level === best.level && entry.at > best.at))) best = { key, ...entry };
    }
    if (!best) return undefined;
    const { key, level, cx, cy } = best;
    this.wanted.delete(key);
    return { job: { type: 'tile', level, cx, cy }, tile: key, settle: () => undefined, fail: () => undefined };
  }

  private receive(message: MapWorkerResponse): void {
    if (message.generation !== this.generation) return;
    if (message.type === 'opened') {
      if (!this.isReady) {
        this.isReady = true;
        this.events.onInfo?.(message.info);
      }
      this.events.onTiles?.();
      this.pump();
      return;
    }
    if (message.type === 'failed' && message.id === undefined) {
      this.events.onError?.(message.message);
      return;
    }
    const entry = this.pending.get(message.id!);
    if (!entry) return;
    this.pending.delete(message.id!);
    entry.slot.busy = false;
    if (message.type === 'failed') {
      const error = new Error(message.message);
      entry.fail(error);
      if (entry.tile) this.awaited.get(entry.tile)?.reject(error);
      if (entry.tile) this.awaited.delete(entry.tile);
      this.events.onError?.(message.message);
    } else {
      const { result } = message;
      if (result.type === 'tile' && entry.tile) {
        this.images.get(entry.tile)?.close();
        this.images.set(entry.tile, result.image);
        if (result.bits) this.tiles.set(entry.tile, result);
        this.awaited.get(entry.tile)?.resolve(result);
        this.awaited.delete(entry.tile);
        for (const [key, image] of this.images) {
          if (this.images.size <= maxImages) break;
          image.close();
          this.images.delete(key);
        }
        this.events.onTiles?.();
      }
      entry.settle(result);
    }
    this.pump();
  }
}

/** How many Workers compute the map: the interface and the game itself want CPU too. */
export function mapWorkerCount(cores: number | undefined): number {
  return Math.min(6, Math.max(2, Math.floor((cores ?? 4) / 2)));
}
