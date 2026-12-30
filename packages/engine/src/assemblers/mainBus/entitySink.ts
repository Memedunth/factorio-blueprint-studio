import type { CardinalDir, IGameDataCatalog } from '@fbs/ir';
import { getEntityFootprint } from '../../grid/tileGrid.js';
import { logisticPalette } from '../../logisticPalette.js';
import type { LogisticPalette } from '../../logisticPalette.js';
import type { RawEntity } from '../superblocks.js';

/** Tiles with integer coordinates in `[0, 65536)` live in row arrays; any other tile in a map by `"tx,ty"`. */
const inGrid = (tx: number, ty: number): boolean => Number.isInteger(tx) && Number.isInteger(ty) && tx >= 0 && tx < 65536 && ty >= 0 && ty < 65536;

/**
 * Collision-checked collector of every bus, corridor and pole entity emitted by the Main Bus composer.
 * Overlaps are programming errors in the deterministic layout and throw immediately.
 */
export class BusEntitySink {
  readonly entities: RawEntity[] = [];
  /** Occupied tiles: `rows[ty][tx]` for grid tiles (`inGrid`), `others` by `"tx,ty"` otherwise. */
  private rows: Array<Array<RawEntity | undefined> | undefined> = [];
  private readonly others = new Map<string, RawEntity>();
  readonly beltId: string;
  readonly ugBeltId: string;
  readonly splitterId: string;
  readonly pipeRange: number;
  /** Pipe, underground pipe, pump and 1×1 pole from `logisticPalette(catalog)`. */
  private readonly palette: LogisticPalette;

  constructor(private readonly catalog: IGameDataCatalog, beltTier: Parameters<IGameDataCatalog['getBeltEntityId']>[0]) {
    this.beltId = catalog.getBeltEntityId(beltTier);
    this.ugBeltId = catalog.getUndergroundBeltEntityId(beltTier);
    this.splitterId = catalog.getSplitterEntityId(beltTier);
    this.palette = logisticPalette(catalog);
    this.pipeRange = this.palette.pipeToGround.maxUndergroundDistance ?? 10;
  }

  /** Arrow-function form so the sink can be handed to helpers expecting `put(entity)`. */
  readonly put = (entity: RawEntity): void => {
    const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) {
        const tx = entity.tx + dx;
        const ty = entity.ty + dy;
        const existing = this.at(tx, ty);
        if (existing) {
          throw new Error(`MainBus overlap at (${tx},${ty}) between ${existing.prototypeId} and ${entity.prototypeId}`);
        }
        if (inGrid(tx, ty)) (this.rows[ty] ??= [])[tx] = entity;
        else this.others.set(`${tx},${ty}`, entity);
      }
    }
    this.entities.push(entity);
  };

  /** Everything is emitted: drops the grid of occupied tiles, which for a megabase outweighs its entities. */
  seal(): void {
    this.rows = [];
    this.others.clear();
  }

  /** Entity already covering tile `(tx, ty)`, if any. */
  at(tx: number, ty: number): RawEntity | undefined {
    return inGrid(tx, ty) ? this.rows[ty]?.[tx] : this.others.get(`${tx},${ty}`);
  }

  /** ID of the palette underground pipe, for `placePipeTunnelChain`. */
  get pipeToGroundId(): string {
    return this.palette.pipeToGround.id;
  }

  /** Whether tile `(tx, ty)` holds the palette pipe, underground pipe or pump (the sink's own fluid entities). */
  isPipework(tx: number, ty: number): boolean {
    const prototypeId = this.at(tx, ty)?.prototypeId;
    if (prototypeId === undefined) return false;
    const { pipe, pipeToGround, pump } = this.palette;
    return prototypeId === pipe.id || prototypeId === pipeToGround.id || prototypeId === pump.id;
  }

  belt(tx: number, ty: number, dir: CardinalDir): void {
    this.put({ prototypeId: this.beltId, tx, ty, dir });
  }

  ugBelt(tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output'): void {
    this.put({ prototypeId: this.ugBeltId, tx, ty, dir, undergroundType });
  }

  splitter(tx: number, ty: number, dir: CardinalDir, priority?: 'left' | 'right', inputPriority?: 'left' | 'right'): void {
    this.put({
      prototypeId: this.splitterId, tx, ty, dir,
      ...(priority && { splitterOutputPriority: priority }),
      ...(inputPriority && { splitterInputPriority: inputPriority })
    });
  }

  pipe(tx: number, ty: number): void {
    this.put({ prototypeId: this.palette.pipe.id, tx, ty, dir: 'N' });
  }

  pipeToGround(tx: number, ty: number, dir: CardinalDir): void {
    this.put({ prototypeId: this.palette.pipeToGround.id, tx, ty, dir });
  }

  pump(tx: number, ty: number, dir: CardinalDir): void {
    this.put({ prototypeId: this.palette.pump.id, tx, ty, dir });
  }

  pole(tx: number, ty: number): RawEntity {
    const entity: RawEntity = { prototypeId: this.palette.pole.id, tx, ty, dir: 'N' };
    this.put(entity);
    return entity;
  }
}
