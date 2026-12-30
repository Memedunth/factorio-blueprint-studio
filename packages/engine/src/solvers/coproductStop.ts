import type { ProductionEdge, ProductionGraphIR, ProductionNode } from '@fbs/ir';

/**
 * A recipe with several fluids (oil refining) stops as soon as any one of them is full. A port to the outside takes a
 * fluid without limit, so the surplus that recipes would get "by plan" cannot be relied on: when it runs short inside,
 * less product is made, the side fluid needed only by it accumulates, refining stops and the fluid runs even shorter. On
 * the test stand red robot frames at 0.6/s and 1/s with a light oil port gave none at all: heavy oil, which goes only to
 * lubricant, stalled. Cracking starves because of the port: it waits for a full pipe. Other consumers have enough as long
 * as refining itself gives by plan no less than they take: red express splitter 1/s and exoskeleton 1/s with a gas port
 * held 102.3 % and 100.5 %.
 */
export interface CoproductStop {
  /** The recipe that will stop. */
  recipeId: string;
  /** Its fluid that then has nowhere to go. */
  blocked: string;
  /** Fluids the port takes although they are needed inside; empty means `blocked` has no outlet at all. */
  leaking: readonly string[];
}

const slack = 1e-3;

/** `open` is what is taken outside. `undefined` means every side fluid has an outlet even when its consumer is backed up. */
export function coproductStop(nodes: readonly ProductionNode[], open: ReadonlySet<string>): CoproductStop | undefined {
  const makers = nodes.filter(({ outputs }) => outputs.filter(({ isFluid }) => isFluid).length > 1);
  if (!makers.length) return undefined;
  const takers = (itemId: string) => nodes.filter(({ inputs }) => inputs.some((flow) => flow.itemId === itemId));
  const rateOf = (flows: ProductionNode['inputs'], itemId: string) => flows.find((flow) => flow.itemId === itemId)?.ratePerSec ?? 0;
  for (const maker of makers) {
    const together = new Set(maker.outputs.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId));
    const leaking = [...together].filter((itemId) => open.has(itemId) && takers(itemId).length);
    /** Cracking of a fluid that the port takes too. */
    const waits = ({ outputs }: ProductionNode, itemId: string) => leaking.includes(itemId) && outputs.every((flow) => together.has(flow.itemId));
    const starves = (node: ProductionNode, itemId: string, full: string, short: ReadonlySet<string>) => short.has(itemId) || (itemId !== full && waits(node, itemId));
    /** Whether a recipe waits for `full` or for something made only from it. */
    const needs = (node: ProductionNode, full: string, above: ReadonlySet<ProductionNode> = new Set()): boolean => !above.has(node) && node.inputs.some(({ itemId }) => {
      const sources = nodes.filter(({ outputs }) => outputs.some((flow) => flow.itemId === itemId));
      return itemId === full || (sources.length > 0 && sources.every((source) => source !== maker && needs(source, full, new Set([...above, node]))));
    });
    /** Whether everything from the recipe goes where `full` is awaited: then it stops together with them and takes no more than planned. */
    const tied = (node: ProductionNode, full: string, above: ReadonlySet<ProductionNode> = new Set()): boolean => needs(node, full) || (!above.has(node)
      && node.outputs.every(({ itemId }) => !open.has(itemId) && takers(itemId).length > 0 && takers(itemId).every((taker) => tied(taker, full, new Set([...above, node])))));
    /**
     * How much fluid the recipes will take. Those not tied to `full` run at full power while their product is taken: on
     * the test stand sulfur at 1/s took three times more gas than planned, and red express splitter 0.5/s next to it gave
     * nothing.
     */
    const demand = (itemId: string, full: string) => takers(itemId).filter((node) => !waits(node, itemId)).reduce((sum, node) =>
      sum + rateOf(node.inputs, itemId) * (tied(node, full) ? 1 : node.ceilMachineCount / node.exactMachineCount), 0);
    /**
     * What will run short when the port takes the surplus and there is plenty of fluid `full`: first cracking from the
     * other refining fluids, then everything made from them. What would be short only because of `full` itself is not
     * included here: its consumers share it equally.
     */
    const shortWith = (full: string): ReadonlySet<string> => {
      const short = new Set<string>();
      const hungry = (node: ProductionNode) => node.inputs.some(({ itemId }) => starves(node, itemId, full, short));
      for (let before = -1; before < short.size;) {
        before = short.size;
        for (const { itemId } of nodes.flatMap(({ outputs }) => outputs)) {
          const sources = nodes.filter(({ outputs }) => outputs.some((flow) => flow.itemId === itemId));
          const starved = sources.some(hungry);
          if (itemId === full || short.has(itemId) || !(starved || leaking.includes(itemId))) continue;
          const steady = sources.filter((node) => !hungry(node)).reduce((sum, { outputs }) => sum + rateOf(outputs, itemId), 0);
          const needed = demand(itemId, full);
          if ((starved && !needed) || needed > steady * (1 + slack)) short.add(itemId);
        }
      }
      return short;
    };
    /**
     * Someone else does the same, and from a fluid that there is always enough of, because the port takes only its
     * surplus: it will take up room on the belt. Test stand: solid fuel from light oil crowded out fuel from gas, refining
     * stalled on gas: lubricant 57 %, light oil 0.
     */
    const crowded = (node: ProductionNode, made: string, itemId: string): boolean => nodes.some((other) => other !== node
      && rateOf(other.outputs, made) > 0 && other.inputs.some((flow) => flow.itemId !== itemId && leaking.includes(flow.itemId)));
    /** A recipe is not stopped by a fluid when it lacks only what is made from that fluid itself. */
    const drains = (itemId: string, short: ReadonlySet<string>, above: ReadonlySet<string>): boolean => {
      const path = new Set([...above, itemId]);
      return open.has(itemId) || (!above.has(itemId) && takers(itemId).some((node) =>
        node.inputs.every((flow) => path.has(flow.itemId) || !starves(node, flow.itemId, itemId, short)) && node.outputs.every((flow) => open.has(flow.itemId) || (!crowded(node, flow.itemId, itemId) && drains(flow.itemId, short, path)))));
    };
    for (const itemId of together) {
      if (!open.has(itemId) && !takers(itemId).length) return { recipeId: maker.recipeId, blocked: itemId, leaking: [] };
      if (leaking.length && !drains(itemId, shortWith(itemId), new Set())) return { recipeId: maker.recipeId, blocked: itemId, leaking };
    }
  }
  return undefined;
}

/** The same for the solver graph: both the product and the surplus go outside. */
export const graphStop = ({ nodes, edges }: { nodes: readonly ProductionNode[]; edges: readonly ProductionEdge[] }): CoproductStop | undefined =>
  coproductStop(nodes, new Set(edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT' || toNodeId === 'SURPLUS_OUTPUT').map(({ itemId }) => itemId)));

/**
 * A surplus fluid that the factory both outputs and processes further by cracking. Cracking waits for a full pipe
 * (`fluidReserves`), and the player empties it: the second fluid runs short, the product slows down and takes less from
 * refining, until that stops entirely. On the test stand robot frames 0.6/s with such a light oil surplus gave none in
 * two hours.
 */
export function stalls({ nodes, edges }: ProductionGraphIR): boolean {
  return edges.some(({ toNodeId, itemId, isFluid }) => toNodeId === 'SURPLUS_OUTPUT' && isFluid && nodes.some((maker) => {
    const together = new Set(maker.outputs.map((flow) => flow.itemId));
    return together.size > 1 && together.has(itemId)
      && nodes.some(({ inputs, outputs }) => inputs.some((flow) => flow.itemId === itemId) && outputs.every((flow) => together.has(flow.itemId)));
  }));
}
