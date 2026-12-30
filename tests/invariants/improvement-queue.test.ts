import { ImprovementQueue, improvementVariants, ranksBefore } from '@fbs/engine';
import type { BlueprintScore, ImprovementTask } from '@fbs/engine';
import { describe, expect, it } from 'vitest';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios';

const intent = SCENARIOS.find(({ id }) => id === 'pu2-red-compact-dauto')!.intent;
const variants = improvementVariants(intent, 1);
const baseline: BlueprintScore = { area: 100, entities: 50 };

describe('improvement queue', () => {
  it('hands every variant out once, in order, and counts the closed ones', () => {
    const queue = new ImprovementQueue(variants, baseline);
    expect([queue.total, queue.tried, queue.empty, queue.done]).toEqual([27, 0, false, false]);
    const tasks: ImprovementTask[] = [];
    for (let task = queue.take(); task; task = queue.take()) tasks.push(task);
    expect(tasks.map(({ variant }) => variant)).toEqual(variants);
    expect(tasks.map(({ order }) => order)).toEqual(variants.map((_, index) => index));
    expect([queue.tried, queue.empty, queue.done]).toEqual([0, true, false]);
    for (const { order } of [...tasks].reverse()) expect(queue.complete(order)).toBe(false);
    expect([queue.tried, queue.done]).toEqual([27, true]);
    expect(queue.best).toEqual({ score: baseline, order: -1 });
  });

  it('accepts strictly better scores only and breaks ties by the variant order', () => {
    const queue = new ImprovementQueue(variants, baseline);
    const take = () => queue.take()!.order;
    const [first, second, third, fourth] = [take(), take(), take(), take()];
    expect(queue.complete(third!, baseline)).toBe(false);
    expect(queue.complete(second!, { area: 90, entities: 60 })).toBe(true);
    expect(queue.take()!.best).toEqual({ score: { area: 90, entities: 60 }, order: second });
    expect(queue.complete(fourth!, { area: 90, entities: 60 })).toBe(false);
    expect(queue.complete(first!, { area: 90, entities: 60 })).toBe(true);
    expect(queue.best.order).toBe(first);
  });

  it('ends with the same best variant for every arrival order', () => {
    const scores: BlueprintScore[] = [{ area: 80, entities: 9 }, { area: 80, entities: 7 }, { area: 80, entities: 7 }, { area: 110, entities: 1 }];
    const permutations = (items: number[]): number[][] => items.length < 2 ? [items]
      : items.flatMap((item, index) => permutations(items.filter((_, at) => at !== index)).map((rest) => [item, ...rest]));
    const orders = permutations([0, 1, 2, 3]);
    expect(orders).toHaveLength(24);
    for (const arrival of orders) {
      const queue = new ImprovementQueue(variants.slice(0, 4), baseline);
      for (let i = 0; i < 4; i++) queue.take();
      for (const order of arrival) queue.complete(order, scores[order]);
      expect(queue.best).toEqual({ score: scores[1], order: 1 });
    }
  });

  it('ignores an answer to a task that is not running', () => {
    const queue = new ImprovementQueue(variants, baseline);
    const { order } = queue.take()!;
    expect(queue.complete(order + 1, { area: 1, entities: 1 })).toBe(false);
    expect(queue.complete(order)).toBe(false);
    expect(queue.complete(order, { area: 1, entities: 1 })).toBe(false);
    expect([queue.tried, queue.best.score]).toEqual([1, baseline]);
    expect(ranksBefore({ score: baseline, order: 3 }, queue.best)).toBe(false);
  });
});
