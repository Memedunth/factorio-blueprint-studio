import { SITE_TERRAIN, siteCell } from '@fbs/engine';
import type { MapWell, SitePiece, SkipReason, WellGround } from '@fbs/engine';

/** Wells of one field of the map, for `wells.worker.ts`. */
export interface WellBlockRequest {
  /** Names are the same as in the game data. */
  readonly resourceId: string;
  readonly planet: string;
  readonly wells: readonly MapWell[];
  readonly ground: WellGround;
}

/** A well without a pumpjack: the tile of its centre, as the game shows it under the cursor. */
export interface LeftWell {
  readonly x: number;
  readonly y: number;
  /** A finite deposit has no percentage. */
  readonly percent?: number;
  readonly reason: SkipReason;
}

export interface WellBlock {
  readonly text: string;
  /** Map tile of the point (0, 0) of the blueprint. */
  readonly origin: { readonly x: number; readonly y: number };
  readonly used: number;
  readonly ratePerSecond: number;
  readonly left: readonly LeftWell[];
}

/** No well of the field can get a pumpjack; any other failure is a fault of the site. */
export type WellBlockAnswer = { readonly id: number } & (
  | { readonly block: WellBlock } | { readonly failure: 'none-usable' } | { readonly failure: 'broken'; readonly message: string });

/** Tiles around the wells where a pipe may go round an obstacle. */
const margin = 12;

/** The rectangle of the map a block on these wells can take. */
export function wellArea(wells: readonly MapWell[]) {
  const x = Math.min(...wells.map((well) => well.x)) - margin;
  const y = Math.min(...wells.map((well) => well.y)) - margin;
  const width = Math.max(...wells.map((well) => well.x)) + margin + 1 - x;
  const height = Math.max(...wells.map((well) => well.y)) + margin + 1 - y;
  return { x, y, width, height };
}

/** Where not to build: water and cliffs by the `SITE_TERRAIN` bits of the area, and what stands there already. */
export function wellGround({ x: tx, y: ty, width, height }: ReturnType<typeof wellArea>, bits: Uint8Array, others: readonly SitePiece[]): WellGround {
  const obstacle = SITE_TERRAIN.wet | SITE_TERRAIN.cliff;
  const isTaken = (x: number, y: number) => others.some(({ layout, x: left, y: top }) => {
    const cell = siteCell(x - left, y - top);
    return layout.solid.has(cell) || layout.track.has(cell);
  });
  const blocked = bits.map((bit, i) => Number((bit & obstacle) !== 0 || isTaken(tx + i % width, ty + Math.floor(i / width))));
  return { tx, ty, width, height, blocked };
}

/** Builds in its own Worker: a field of 20 wells takes up to 0.3 s on a computer, and the map must keep moving. */
export class WellBuilder {
  private worker: Worker | undefined;
  private lastId = 0;
  private readonly waiting = new Map<number, (answer: WellBlockAnswer) => void>();

  constructor(private readonly createWorker: () => Worker) {}

  build(request: WellBlockRequest): Promise<WellBlockAnswer> {
    const id = ++this.lastId;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      (this.worker ??= this.open()).postMessage({ ...request, id });
    });
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.waiting.clear();
  }

  private open(): Worker {
    const worker = this.createWorker();
    worker.onmessage = ({ data }: MessageEvent<WellBlockAnswer>) => {
      this.waiting.get(data.id)?.(data);
      this.waiting.delete(data.id);
    };
    worker.onerror = () => {
      const waiting = [...this.waiting];
      this.dispose();
      for (const [id, settle] of waiting) settle({ id, failure: 'broken', message: 'Worker' });
    };
    return worker;
  }
}

export const createWellWorker = () => new Worker(new URL('./wells.worker.ts', import.meta.url), { type: 'module' });
