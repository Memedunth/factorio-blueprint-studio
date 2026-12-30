import type { BlueprintWire, CardinalDir, ControlBehavior, EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { RED_CIRCUIT_CONNECTOR } from '../codec/blueprintCodec.js';
import type { CodecPlacedEntity } from '../codec/blueprintCodec.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import type { ShipParts } from './shipParts.js';

export type Point = readonly [tx: number, ty: number];
type Extra = Omit<Partial<CodecPlacedEntity>, 'id' | 'prototypeId' | 'tx' | 'ty' | 'dir'>;

export const tileKey = (tx: number, ty: number) => `${tx},${ty}`;

/** A condition on the hub contents: platform buildings see it as a logistic network (game 2.1.7 and newer). */
export function hubBelow(itemId: string, limit: number): ControlBehavior {
  return {
    connect_to_logistic_network: true,
    logistic_condition: { first_signal: { name: itemId }, constant: limit, comparator: '<' }
  };
}

/** The opposite condition: the stock is already there. */
export function hubFull(itemId: string, limit: number): ControlBehavior {
  return {
    connect_to_logistic_network: true,
    logistic_condition: { first_signal: { name: itemId }, constant: limit, comparator: '≥' }
  };
}

/** Ship canvas: non-overlapping entities in coordinates where the hub occupies (−4, 0)…(3, 7). */
export class ShipCanvas {
  readonly grid: TileGrid;
  readonly wires: BlueprintWire[] = [];
  /** Foundation tiles beyond those under buildings. */

  constructor(readonly catalog: IGameDataCatalog, readonly parts: ShipParts) {
    this.grid = new TileGrid(catalog);
  }

  free(prototype: EntityPrototype, tx: number, ty: number, dir: CardinalDir = 'N'): boolean {
    return this.grid.canPlace(prototype.id, tx, ty, dir);
  }

  place(prototype: EntityPrototype, tx: number, ty: number, dir: CardinalDir = 'N', extra: Extra = {}): PlacedEntity {
    if (!this.free(prototype, tx, ty, dir)) throw new Error(`Ship layout: ${prototype.id} overlaps at (${tx}, ${ty})`);
    return this.grid.place({ prototypeId: prototype.id, tx, ty, dir, ...extra });
  }

  /** An inserter that takes items from side `from` and puts them on the opposite one. */
  arm(prototype: EntityPrototype, tx: number, ty: number, from: CardinalDir, extra: Extra = {}): PlacedEntity {
    return this.place(prototype, tx, ty, from, extra);
  }

  /** A belt as a polyline through `corners`; the last tile keeps the direction of the last segment or `endDir`. */
  belt(corners: readonly Point[], endDir?: CardinalDir): void {
    for (const { tx, ty, dir } of walk(corners, endDir)) this.place(this.parts.belt, tx, ty, dir);
  }

  /** Pipes as a polyline; already laid pipes stay. */
  pipes(corners: readonly Point[]): void {
    for (const { tx, ty } of walk(corners)) if (this.free(this.parts.pipe, tx, ty)) this.place(this.parts.pipe, tx, ty);
  }

  /** An underground pipe: entrances `from` and `to` on one axis, open outwards. */
  tunnel(from: Point, to: Point): void {
    const dir = heading(from, to);
    this.place(this.parts.pipeToGround, from[0], from[1], oppositeDirection[dir]);
    this.place(this.parts.pipeToGround, to[0], to[1], dir);
  }

  wire(from: PlacedEntity, to: PlacedEntity): void {
    this.wires.push([from.id, RED_CIRCUIT_CONNECTOR, to.id, RED_CIRCUIT_CONNECTOR]);
  }

  /** Entity tiles; the front row of a collector hangs over empty space. */
  groundTiles(entity: PlacedEntity): Point[] {
    const prototype = this.catalog.getEntity(entity.prototypeId);
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const tiles: Point[] = [];
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.push([entity.tx + dx, entity.ty + dy]);
    if (!prototype.asteroidCollector) return tiles;
    const [fx, fy] = directionStep[entity.dir];
    return tiles.filter(([tx, ty]) => isBehindFront(entity, width, height, tx, ty, fx, fy));
  }
}

function isBehindFront(entity: PlacedEntity, width: number, height: number, tx: number, ty: number, fx: number, fy: number): boolean {
  if (fx > 0) return tx < entity.tx + width - 1;
  if (fx < 0) return tx > entity.tx;
  return fy > 0 ? ty < entity.ty + height - 1 : ty > entity.ty;
}

function heading([ax, ay]: Point, [bx, by]: Point): CardinalDir {
  if (ax === bx) return by > ay ? 'S' : 'N';
  if (ay === by) return bx > ax ? 'E' : 'W';
  throw new Error(`Ship layout: (${ax}, ${ay}) and (${bx}, ${by}) are not on one line`);
}

function walk(corners: readonly Point[], endDir?: CardinalDir): Array<{ tx: number; ty: number; dir: CardinalDir }> {
  const steps: Array<{ tx: number; ty: number; dir: CardinalDir }> = [];
  let dir: CardinalDir = endDir ?? 'N';
  for (let i = 0; i + 1 < corners.length; i++) {
    const from = corners[i]!;
    const to = corners[i + 1]!;
    if (from[0] === to[0] && from[1] === to[1]) continue;
    dir = heading(from, to);
    const [dx, dy] = directionStep[dir];
    for (let [tx, ty] = from; tx !== to[0] || ty !== to[1]; tx += dx, ty += dy) steps.push({ tx, ty, dir });
  }
  const [tx, ty] = corners.at(-1)!;
  steps.push({ tx, ty, dir: endDir ?? dir });
  return steps;
}
