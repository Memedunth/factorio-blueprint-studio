import type { IGameDataCatalog } from '@fbs/ir';
import { TPS } from './clock.js';

/** A pile of identical items: count and average spoil moment (tick). */
export interface Pile { n: number; e: number }

export const merge = (pile: Pile, n: number, e: number): void => {
  if (pile.n + n <= 0) return;
  pile.e = pile.n ? (e === Infinity ? Infinity : (pile.e * pile.n + e * n) / (pile.n + n)) : e;
  pile.n += n;
};

/** Numbers instead of item IDs, with the life of each item in ticks and what it turns into. */
export class Items {
  readonly ids: string[] = [];
  readonly life: number[] = [];
  readonly result: number[] = [];
  private readonly index = new Map<string, number>();
  constructor(private readonly catalog: IGameDataCatalog) {}

  of(id: string): number {
    let i = this.index.get(id);
    if (i !== undefined) return i;
    i = this.ids.length;
    this.index.set(id, i);
    this.ids.push(id);
    const spoil = this.catalog.getSpoilage?.(id);
    this.life.push(spoil ? spoil.spoilTimeSec * TPS : Infinity);
    this.result.push(-1);
    if (spoil?.resultItemId) this.result[i] = this.of(spoil.resultItemId);
    return i;
  }
}
