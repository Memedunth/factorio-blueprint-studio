import { drillAreas, SITE_TERRAIN, siteCell } from '@fbs/engine';
import type { BaseMining, MapWell, PatchField, PatchGround, SitePiece, SkipReason, WellGround } from '@fbs/engine';
import type { BeltTier, CardinalDir, IGameDataCatalog } from '@fbs/ir';
import type { MapArea, OreField } from './mapProtocol';
import type { PieceInput } from './siteStore';

/** Wells of one field of the map, for `fields.worker.ts`. Names are the same as in the game data. */
export interface WellBlockRequest {
  readonly kind: 'wells';
  readonly resourceId: string;
  readonly planet: string;
  readonly wells: readonly MapWell[];
  readonly ground: WellGround;
}

/** What the player chooses for a field of drills: the same as in the "Mining" form. */
export interface OreOptions {
  readonly beltTier: BeltTier;
  readonly drillId: string;
  readonly poleId?: string;
  readonly moduleId?: string;
  readonly productivityLevel: number;
  /** Without it the whole patch is covered. */
  readonly maxBelts?: number;
  /** Where the belts lead; without it, where the patch suits them best. */
  readonly outputSide?: CardinalDir;
}

/** One ore patch of the map. */
export interface OreBlockRequest {
  readonly kind: 'ore';
  readonly resourceId: string;
  readonly planet: string;
  /** The map's resources in its order: `foreign` of the ground holds 1 + an index here. */
  readonly resources: readonly string[];
  readonly ground: PatchGround;
  readonly options: OreOptions;
}

export type FieldRequest = WellBlockRequest | OreBlockRequest;

/** A well without a pumpjack: the tile of its centre, as the game shows it under the cursor. */
export interface LeftWell {
  readonly x: number;
  readonly y: number;
  /** A finite deposit has no percentage. */
  readonly percent?: number;
  readonly reason: SkipReason;
}

interface FieldBlockBase {
  readonly text: string;
  /** How many drills or pumpjacks it has. */
  readonly used: number;
  readonly ratePerSecond: number;
  /** For the reading of the block: "What is missing" must count the same output. */
  readonly mining: BaseMining;
}

export interface WellBlock extends FieldBlockBase {
  readonly kind: 'wells';
  /** Map tile of the point (0, 0) of the blueprint. */
  readonly origin: { readonly x: number; readonly y: number };
  readonly left: readonly LeftWell[];
}

export interface OreBlock extends FieldBlockBase {
  readonly kind: 'ore';
  /** Map tile of the top-left corner of the blueprint after its quarter turns. */
  readonly corner: { readonly x: number; readonly y: number };
  readonly turns: number;
  readonly belts: number;
  /** Ore in reach of the drills, and all ore of the patch that no other drill digs. */
  readonly amount: number;
  readonly patchAmount: number;
  /** Until the ore in reach is gone with every drill at work. */
  readonly lifetimeSeconds: number;
  readonly skipped: PatchField['skipped'];
  /** The belts are full before the patch ends. */
  readonly isBeltLimited: boolean;
  /** Acid for uranium. */
  readonly inputs: readonly PieceInput[];
}

/** Nothing can stand on the deposit; any other failure is a fault of the site. */
export type FieldAnswer = { readonly id: number } & (
  | { readonly block: WellBlock | OreBlock } | { readonly failure: 'none-usable' } | { readonly failure: 'broken'; readonly message: string });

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
export function wellGround({ x: tx, y: ty, width, height }: Omit<MapArea, 'id'>, bits: Uint8Array, others: readonly SitePiece[]): WellGround {
  const obstacle = SITE_TERRAIN.wet | SITE_TERRAIN.cliff;
  const isTaken = (x: number, y: number) => others.some(({ layout, x: left, y: top }) => {
    const cell = siteCell(x - left, y - top);
    return layout.solid.has(cell) || layout.track.has(cell);
  });
  const blocked = bits.map((bit, i) => Number((bit & obstacle) !== 0 || isTaken(tx + i % width, ty + Math.floor(i / width))));
  return { tx, ty, width, height, blocked };
}

/** The same for an ore patch. Ore in reach of drills that stand there already is theirs. */
export function oreGround(field: OreField, others: readonly SitePiece[], catalog: IGameDataCatalog): PatchGround {
  const { x: left, y: top, width, height } = field;
  const ore = field.ore.slice();
  for (const { layout, x, y } of others) for (const area of drillAreas(layout, catalog)) {
    for (let ty = Math.max(top, y + area.y); ty < Math.min(top + height, y + area.y + area.height); ty++) {
      for (let tx = Math.max(left, x + area.x); tx < Math.min(left + width, x + area.x + area.width); tx++) ore[(ty - top) * width + tx - left] = 0;
    }
  }
  return { ...wellGround(field, field.bits, others), ore, foreign: field.foreign };
}

/** Builds in its own Worker: a field takes up to 0.3 s on a computer, and the map must keep moving. */
export class FieldBuilder {
  private worker: Worker | undefined;
  private lastId = 0;
  private readonly waiting = new Map<number, (answer: FieldAnswer) => void>();

  constructor(private readonly createWorker: () => Worker) {}

  build(request: FieldRequest): Promise<FieldAnswer> {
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
    worker.onmessage = ({ data }: MessageEvent<FieldAnswer>) => {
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

export const createFieldWorker = () => new Worker(new URL('./fields.worker.ts', import.meta.url), { type: 'module' });
