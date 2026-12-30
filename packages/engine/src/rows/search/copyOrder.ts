import type { RowPartition } from '../replay.js';

/** A workshop copy in a stack: name `<workshop>#<copy>` (as in `composeFactory`) and height. */
export interface OrderedCopy {
  name: string;
  workshop: string;
  height: number;
}

const maxExact = 7;
const maxPasses = 12;

/**
 * Copy orders of one linked stack, best first: the fewest belts through one cross-section (trunk tracks), then the
 * shortest belts. Up to seven copies all permutations, beyond that moving one copy from several fixed starts. This is
 * only an estimate: `composeFactory` checks whether the trunk composes.
 */
export function copyOrders(copies: readonly OrderedCopy[], { workshops, links }: RowPartition, count: number): string[][] {
  if (!links.length || copies.length < 2) return [copies.map(({ name }) => name)];
  const at = new Map(copies.map(({ name }, index) => [name, index]));
  const copiesOf = new Map(workshops.map(({ id, copies: own }) => [id, own]));
  const belts: Array<[number, number]> = [];
  for (const { from, to, belts: total } of links) {
    const [a, b] = [copiesOf.get(from)!, copiesOf.get(to)!];
    for (let index = 0; index < total; index++) {
      belts.push([at.get(`${from}#${Math.floor(index * a / total)}`)!, at.get(`${to}#${Math.floor(index * b / total)}`)!]);
    }
  }
  const score = (order: readonly number[]): number => {
    const place = new Array<number>(order.length);
    const middle = new Array<number>(order.length);
    let y = 0;
    order.forEach((copy, index) => {
      place[copy] = index;
      middle[copy] = y + copies[copy]!.height / 2;
      y += copies[copy]!.height;
    });
    const crossing = new Array<number>(order.length).fill(0);
    let length = 0;
    for (const [a, b] of belts) {
      const [low, high] = place[a]! < place[b]! ? [place[a]!, place[b]!] : [place[b]!, place[a]!];
      for (let index = low; index < high; index++) crossing[index]!++;
      length += Math.abs(middle[a]! - middle[b]!);
    }
    return Math.max(...crossing) * 1e6 + length;
  };
  const found = new Map<string, { order: number[]; score: number }>();
  // Copies of one workshop are indistinguishable: they are ordered by number.
  const offer = (order: readonly number[]) => {
    const key = order.map((index) => copies[index]!.workshop).join(' ');
    const value = score(order);
    const known = found.get(key);
    if (!known || value < known.score) found.set(key, { order: [...order], score: value });
    return value;
  };
  const start = copies.map((_, index) => index);
  if (copies.length <= maxExact) {
    const walk = (prefix: number[], rest: readonly number[]) => {
      if (!rest.length) offer(prefix);
      for (const next of rest) walk([...prefix, next], rest.filter((index) => index !== next));
    };
    walk([], start);
  } else {
    const climb = (from: readonly number[]) => {
      let order = [...from];
      let best = offer(order);
      for (let pass = 0, moved = true; moved && pass < maxPasses; pass++) {
        moved = false;
        for (let index = 0; index < order.length; index++) for (let to = 0; to < order.length; to++) {
          if (to === index) continue;
          const next = [...order];
          const [copy] = next.splice(index, 1);
          next.splice(to, 0, copy!);
          const value = score(next);
          if (value >= best - 1e-9) continue;
          order = next;
          best = value;
          offer(order);
          moved = true;
        }
      }
    };
    climb(start);
    climb([...start].reverse());
    climb([...start].sort((a, b) => a % 2 - b % 2 || a - b));
  }
  return [...found.values()].sort((a, b) => a.score - b.score).slice(0, count).map(({ order }) => order.map((index) => copies[index]!.name));
}
