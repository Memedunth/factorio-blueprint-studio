import type { BlockSpec, BuildContext, MaterialFlow, ProductionEdge, ProductionGraphIR, ProductionNode } from '@fbs/ir';
import { ejectsProducts } from '../grid/ejection.js';
import { HeatedRecyclerStamp } from '../stamps/heatedRecycler.js';
import { overflowParts } from '../stamps/recyclerOverflow.js';
import { RecyclerSortingStamp } from '../stamps/recyclerSortingStamp.js';

/** The yield of this long a stretch, in seconds, is what the margin has to hold. */
const yieldPeriodSec = 3600;
/** Deviations of a random yield the margin covers. */
const deviations = 3;
/** The most a plan adds for one product. Players take 25–50 % more scrap than the average yield asks for. */
export const maxScrapMargin = 0.5;
const epsilon = 1e-9;
/** The stamps that sort by chance and say how many rows a flow takes; the first that fits the surface counts. */
const sorters = [new HeatedRecyclerStamp(), new RecyclerSortingStamp()];
/** Steps between the planned flow and the wished one in the search for the largest margin that adds no row. */
const marginSteps = 100;

const scaled = <T extends { ratePerSec: number }>(flow: T, factor: number): T => ({ ...flow, ratePerSec: flow.ratePerSec * factor });

function scaledNode(node: ProductionNode, factor: number): ProductionNode {
  const exactMachineCount = node.exactMachineCount * factor;
  return {
    ...node, exactMachineCount, ceilMachineCount: Math.max(node.ceilMachineCount, Math.ceil(exactMachineCount - epsilon)),
    inputs: node.inputs.map((flow) => scaled(flow, factor)), outputs: node.outputs.map((flow) => scaled(flow, factor))
  };
}

/**
 * A recycler rolls a chance for every product, so a plan that takes just enough scrap on average runs short of the rare
 * product it lives on whenever the rolls are poor, and nothing refills the belts and pipes afterwards. In the game
 * `supercapacitor` 0.1/s on Fulgora (one holmium ore in 100 scrap, 0.056/s) gave 0.080/s at the planned scrap and 0.100/s
 * with a third more. So a machine that sorts raw items by chance gets more of them: enough that three deviations below
 * the average of an hour still cover what the factory takes of each product. The excess is surplus like the rest of its
 * products: overflow recyclers destroy it. Flows of the other machines stay as planned, and the margin ends where it would
 * take another sorter row with its own overflow recyclers (`electromagnetic-science-pack` 0.1/s: 66×110 → 164×67 tiles).
 */
export function withScrapMargin(graph: ProductionGraphIR, ctx: BuildContext): ProductionGraphIR {
  const factors = new Map<string, number>();
  for (const node of graph.nodes) {
    const factor = marginOf(node, graph.edges, ctx);
    if (factor > 1 + epsilon) factors.set(node.id, factor);
  }
  if (!factors.size) return graph;
  const nodes = graph.nodes.map((node) => factors.has(node.id) ? scaledNode(node, factors.get(node.id)!) : node);
  const added = new Map<string, number>();
  const edges = graph.edges.filter(({ fromNodeId, toNodeId }) => !(factors.has(fromNodeId) && toNodeId === 'SURPLUS_OUTPUT')).map((edge) => {
    const factor = factors.get(edge.toNodeId);
    if (!factor) return edge;
    added.set(edge.itemId, (added.get(edge.itemId) ?? 0) + edge.ratePerSec * (factor - 1));
    return scaled(edge, factor);
  });
  for (const { id, outputs } of nodes) {
    if (!factors.has(id)) continue;
    for (const { itemId, isFluid, ratePerSec } of outputs) {
      const surplus = ratePerSec - takenOf(id, itemId, graph.edges);
      if (surplus > epsilon) edges.push({ fromNodeId: id, toNodeId: 'SURPLUS_OUTPUT', itemId, isFluid, ratePerSec: surplus });
    }
  }
  return {
    ...graph, nodes, edges,
    rawInputs: graph.rawInputs.map((flow) => ({ ...flow, ratePerSec: flow.ratePerSec + (added.get(flow.itemId) ?? 0) }))
  };
}

const takenOf = (nodeId: string, item: string, edges: readonly ProductionEdge[]): number =>
  edges.reduce((sum, { fromNodeId, toNodeId, itemId, ratePerSec }) =>
    (fromNodeId === nodeId && toNodeId !== 'SURPLUS_OUTPUT' && itemId === item ? sum + ratePerSec : sum), 0);

/**
 * The largest factor up to `wanted` whose flow takes no more sorter rows than the planned one; 1 where nothing destroys the
 * surplus. The stamp itself counts the rows. Their number may fall and rise again with the flow, so the search goes down from
 * the wished factor and then narrows the last step.
 */
function withoutNewRow(node: ProductionNode, wanted: number, ctx: BuildContext): number {
  const blockAt = (factor: number): BlockSpec => {
    const scaledUp = scaledNode(node, factor);
    const port = (flow: MaterialFlow, side: 'left' | 'right') => ({ ...flow, id: flow.itemId, laneCount: 1, side });
    return {
      id: node.id, label: node.id, tags: [], nodes: [scaledUp],
      inputs: scaledUp.inputs.map((flow) => port(flow, 'left')), outputs: scaledUp.outputs.map((flow) => port(flow, 'right'))
    };
  };
  const rowsAt = (factor: number): number => {
    const block = blockAt(factor);
    try {
      return sorters.find((sorter) => sorter.score(block, ctx) > 0)?.rows(block, ctx) ?? Infinity;
    } catch {
      // The stamp refuses this sorter itself and says why.
      return Infinity;
    }
  };
  const planned = blockAt(1);
  const rows = rowsAt(1);
  if (rows === Infinity || !overflowParts(planned, ctx)) return 1;
  const fits = (factor: number) => rowsAt(factor) <= rows;
  if (fits(wanted)) return wanted;
  const at = (step: number) => 1 + (wanted - 1) * step / marginSteps;
  let step = marginSteps - 1;
  while (step > 0 && !fits(at(step))) step--;
  let [good, bad] = [at(step), at(step + 1)];
  for (let round = 0; round < 40; round++) {
    const middle = (good + bad) / 2;
    if (fits(middle)) good = middle; else bad = middle;
  }
  return good;
}

function marginOf(node: ProductionNode, edges: readonly ProductionEdge[], ctx: BuildContext): number {
  const { catalog } = ctx;
  if (node.outputs.length < 2 || !ejectsProducts(node, catalog)) return 1;
  if (edges.some(({ fromNodeId, toNodeId }) => toNodeId === node.id && fromNodeId !== 'RAW_INPUT')) return 1;
  const byChance = new Set(catalog.getRecipe(node.recipeId).results.filter(({ amount }) => amount < 1).map(({ itemId }) => itemId));
  const wanted = Math.max(1, ...node.outputs.filter(({ itemId }) => byChance.has(itemId)).map(({ itemId, ratePerSec }) => {
    const taken = takenOf(node.id, itemId, edges);
    if (taken <= epsilon) return 1;
    return taken / ratePerSec * (1 + Math.min(maxScrapMargin, deviations / Math.sqrt(taken * yieldPeriodSec)));
  }));
  return wanted > 1 ? withoutNewRow(node, wanted, ctx) : 1;
}
