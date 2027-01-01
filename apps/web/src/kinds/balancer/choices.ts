import { balancers } from '@fbs/data';
import type { BalancerDesign } from '@fbs/data';
import type { BeltTier } from '@fbs/ir';

/**
 * Which balancer stands behind a choice on the form; no React or DOM. The designs are data (`packages/data/src/balancers.ts`):
 * this kind only looks them up.
 */
export interface BalancerSize {
  readonly inputs: number;
  readonly outputs: number;
}

/** Belts on one side: the form offers 1 to this many. */
export const mostBelts = Math.max(...balancers.flatMap(({ inputs, outputs }) => [inputs, outputs]));
/** Turbo belts are of Space Age; its data set loads only for them. */
export const balancerTiers: readonly BeltTier[] = ['yellow', 'red', 'blue', 'turbo'];

const area = ({ width, height }: BalancerDesign) => width * height;

/** The smallest design of the size; `anyFlow` asks for full throughput between any belts. */
export function balancerFor({ inputs, outputs }: BalancerSize, anyFlow: boolean): BalancerDesign | undefined {
  return balancers
    .filter((design) => design.inputs === inputs && design.outputs === outputs && (!anyFlow || design.throughputUnlimited))
    .sort((a, b) => area(a) - area(b) || Number(b.throughputUnlimited) - Number(a.throughputUnlimited))[0];
}

/**
 * What to take instead of a missing size. First the same outputs with a few more inputs: an input without items changes nothing
 * for the others, while an output that leads nowhere would spoil the equal shares. Then the sizes that differ least.
 */
export function nearestSizes(size: BalancerSize, anyFlow: boolean, count = 3): BalancerSize[] {
  const known = new Map<string, BalancerSize>();
  for (const { inputs, outputs, throughputUnlimited } of balancers) {
    if (throughputUnlimited || !anyFlow) known.set(`${inputs}-${outputs}`, { inputs, outputs });
  }
  const spare = ({ inputs, outputs }: BalancerSize) => outputs === size.outputs && inputs > size.inputs;
  const distance = ({ inputs, outputs }: BalancerSize) => Math.abs(inputs - size.inputs) + Math.abs(outputs - size.outputs);
  return [...known.values()]
    .sort((a, b) => Number(spare(b)) - Number(spare(a)) || distance(a) - distance(b) || a.inputs - b.inputs || a.outputs - b.outputs)
    .slice(0, count);
}

/** One promise of a design: a key of the dictionary with its numbers in percent. */
export interface BalancerPromise {
  readonly key: string;
  readonly params?: Readonly<Record<string, number>>;
}

const percent = (part: number) => Math.floor(part * 100);

/** What the design guarantees, in the words of the dictionary; `tests/invariants/balancer-proofs.test.ts` proves each of them. */
export function promisesOf({ throughputUnlimited, worstOpen = 1, worstAny = 1, evenInputs, outputs }: BalancerDesign): BalancerPromise[] {
  return [
    ...(outputs > 1 ? [{ key: 'promise.equal' }] : []),
    throughputUnlimited ? { key: 'promise.any' }
      : worstOpen === 1 ? { key: 'promise.open', params: { any: percent(worstAny) } }
        : { key: 'promise.full', params: { open: percent(worstOpen), any: percent(worstAny) } },
    { key: evenInputs ? 'promise.evenInputs' : 'promise.unevenInputs' },
    { key: 'promise.lanes' }
  ];
}
