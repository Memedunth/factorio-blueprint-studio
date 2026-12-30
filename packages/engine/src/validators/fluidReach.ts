import type { ProductionNode } from '@fbs/ir';

/**
 * How far above plan recipes sharing a fluid can speed up: machines are placed whole, so there is almost always spare
 * speed, and only a jam at the output stops them. The numbers are multiples of the plan: 1 is exactly the plan.
 */
export interface FluidReach {
  /** The most a recipe will try to take: a product that goes outside or has another producer gives no ceiling. */
  taker(recipeId: string): number;
  /** The least that can be expected from a fluid producer: both slow consumers of its siblings and its own raw material stop it. */
  maker(recipeId: string, itemId: string): number;
}

/** `open` is what is taken outside; `placed` is how many machines of a recipe stand. */
export function fluidReach(nodes: readonly ProductionNode[], open: ReadonlySet<string>, placed: (node: ProductionNode) => number): FluidReach {
  const own = new Map(nodes.map((node) => [node.recipeId, node]));
  const makers = (itemId: string) => nodes.filter(({ outputs }) => outputs.some((flow) => flow.itemId === itemId));
  const spare = (node: ProductionNode) => (node.exactMachineCount > 0 ? Math.max(1, placed(node) / node.exactMachineCount) : 1);
  /** How much product the consumers inside will take. */
  const demand = (itemId: string, of: (recipeId: string) => number) => {
    let [planned, most] = [0, 0];
    for (const { recipeId, inputs } of nodes) for (const flow of inputs) if (flow.itemId === itemId) {
      planned += flow.ratePerSec;
      most += flow.ratePerSec * of(recipeId);
    }
    return planned ? most / planned : Infinity;
  };
  // A catalyst loop closes on its own spare speed.
  const guarded = (find: (node: ProductionNode, own: (recipeId: string) => number) => number) => {
    const known = new Map<string, number>();
    const at = (recipeId: string): number => {
      const node = own.get(recipeId);
      if (!node) return 1;
      if (!known.has(recipeId)) {
        known.set(recipeId, spare(node));
        known.set(recipeId, find(node, at));
      }
      return known.get(recipeId)!;
    };
    return at;
  };
  const taker = guarded((node, at) => Math.min(spare(node), ...node.outputs.map(({ itemId }) =>
    (open.has(itemId) || makers(itemId).length > 1 ? Infinity : demand(itemId, at)))));
  const steady = guarded((node, at) => Math.min(spare(node), ...node.outputs.map(({ itemId }) => (open.has(itemId) ? Infinity : demand(itemId, at)))));
  const maker = (recipeId: string, itemId: string, above: readonly string[] = []): number => {
    const node = own.get(recipeId);
    if (!node || above.includes(recipeId)) return Infinity;
    const outlets = node.outputs.filter((flow) => flow.itemId !== itemId && !open.has(flow.itemId)).map((flow) => demand(flow.itemId, steady));
    const sources = node.inputs.map((flow) => Math.max(-Infinity, ...makers(flow.itemId).map((from) => maker(from.recipeId, flow.itemId, [...above, recipeId]))));
    return Math.min(spare(node), ...outlets, ...sources.filter((ratio) => ratio > -Infinity));
  };
  return { taker, maker };
}
