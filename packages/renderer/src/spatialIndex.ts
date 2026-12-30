import type { DrawEntity } from './types';

export interface TileRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Uniform grid of buckets for culling invisible entities and finding the one under the cursor.
 * Entities are stored in drawing order, so a query returns indices that only need sorting.
 */
export class SpatialIndex {
  private readonly buckets = new Map<number, number[]>();
  private stamp = new Uint32Array(0);
  private query = 0;

  constructor(readonly entities: readonly DrawEntity[], private readonly bucketSize = 8) {
    this.stamp = new Uint32Array(entities.length);
    entities.forEach((entity, index) => {
      const bx0 = Math.floor(entity.tx / bucketSize);
      const by0 = Math.floor(entity.ty / bucketSize);
      // Rails and rolling stock have fractional drawing bounds; for integer footprints this is the same last tile.
      const bx1 = Math.floor((Math.ceil(entity.tx + entity.width) - 1) / bucketSize);
      const by1 = Math.floor((Math.ceil(entity.ty + entity.height) - 1) / bucketSize);
      for (let by = by0; by <= by1; by++) {
        for (let bx = bx0; bx <= bx1; bx++) {
          const key = this.key(bx, by);
          const bucket = this.buckets.get(key);
          if (bucket) bucket.push(index);
          else this.buckets.set(key, [index]);
        }
      }
    });
  }

  private key(bx: number, by: number): number {
    return (by + 32768) * 65536 + (bx + 32768);
  }

  /** Indices of entities whose footprint intersects a tile rectangle, in drawing order. */
  within(rect: TileRect): number[] {
    this.query = (this.query + 1) >>> 0 || 1;
    const result: number[] = [];
    const size = this.bucketSize;
    const bx0 = Math.floor(rect.x0 / size);
    const by0 = Math.floor(rect.y0 / size);
    const bx1 = Math.floor(rect.x1 / size);
    const by1 = Math.floor(rect.y1 / size);
    for (let by = by0; by <= by1; by++) {
      for (let bx = bx0; bx <= bx1; bx++) {
        const bucket = this.buckets.get(this.key(bx, by));
        if (!bucket) continue;
        for (const index of bucket) {
          if (this.stamp[index] === this.query) continue;
          this.stamp[index] = this.query;
          const entity = this.entities[index]!;
          if (entity.tx + entity.width <= rect.x0 || entity.tx >= rect.x1 || entity.ty + entity.height <= rect.y0 || entity.ty >= rect.y1) continue;
          result.push(index);
        }
      }
    }
    return result.sort((a, b) => a - b);
  }

  /** The top entity that occupies the tile with point `(x, y)`; `accept` skips entities that must not be found. */
  at(x: number, y: number, accept?: (entity: DrawEntity) => boolean): DrawEntity | undefined {
    const bucket = this.buckets.get(this.key(Math.floor(x / this.bucketSize), Math.floor(y / this.bucketSize)));
    if (!bucket) return undefined;
    for (let i = bucket.length - 1; i >= 0; i--) {
      const entity = this.entities[bucket[i]!]!;
      if (accept && !accept(entity)) continue;
      if (x >= entity.tx && x < entity.tx + entity.width && y >= entity.ty && y < entity.ty + entity.height) return entity;
    }
    return undefined;
  }
}
