import type { ProductionGraphIR, ProductionNode } from '@fbs/ir';
import { workshopGraph } from '../replay.js';
import type { PartitionWorkshop, PlannedLink, RowPartition } from '../replay.js';
import type { RowSplit } from './rowStarts.js';

/**
 * The partition of a recorded factory for another request: who holds which recipes stays, and shares and belts are
 * computed from the flows of this graph. The graph may also be a part of the recorded one (a robot frame from a utility
 * science partition): the extra workshops drop out.
 */

const epsilon = 1e-6;

const rateOf = (flows: ProductionNode['inputs'], item: string) => flows.reduce((sum, { itemId, ratePerSec }) => sum + (itemId === item ? ratePerSec : 0), 0);

/** `undefined`: the graph's recipes differ or the shares do not add up. `usualCap` is the flow of one belt between workshops (a recorded one may be larger), `counts` are other copy counts. */
export function recordedPartition({ workshops: recorded, links: known, load }: RowSplit, graph: ProductionGraphIR, usualCap: number,
  counts: Readonly<Record<string, number>> = {}): RowPartition | undefined {
  const linkCap = Math.max(usualCap, load);
  const nodes = new Map(graph.nodes.map((node) => [node.recipeId, node]));
  if (nodes.size !== graph.nodes.length) return undefined;
  const own = recorded.map(({ id, copies, recipes }) => ({ id, copies: counts[id] ?? copies, recipes: recipes.filter((recipe) => nodes.has(recipe)) })).filter(({ recipes }) => recipes.length);
  const holders = new Map([...nodes.keys()].map((recipe) => [recipe, own.filter(({ recipes }) => recipes.includes(recipe))]));
  if (own.length < 2 || [...holders.values()].some((list) => !list.length)) return undefined;
  const makersOf = (item: string) => graph.nodes.filter(({ outputs }) => outputs.some(({ itemId }) => itemId === item));
  const finals = new Set(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId));

  // Where a workshop takes an item it does not make from: from a recorded link or from the only producer.
  const sources = new Map<string, string[]>();
  const taken: Array<{ item: string; to: string }> = [];
  for (const { id, recipes } of own) {
    const needed = new Set(recipes.flatMap((recipe) => nodes.get(recipe)!.inputs.map(({ itemId }) => itemId)));
    for (const item of [...needed].sort()) {
      const makers = makersOf(item);
      if (!makers.length || makers.some(({ recipeId }) => recipes.includes(recipeId))) continue;
      if (makers[0]!.outputs.find(({ itemId }) => itemId === item)!.isFluid) return undefined;
      const from = known.filter(([linked, giver, to]) => linked === item && to === id && own.some((other) => other.id === giver)).map(([, giver]) => giver);
      const list = from.length ? from : own.filter((other) => makers.some(({ recipeId }) => other.recipes.includes(recipeId))).map((other) => other.id);
      if (!from.length && list.length !== 1) return undefined;
      sources.set(`${item}>${id}`, list);
      taken.push({ item, to: id });
    }
  }

  const shares = new Map(own.map(({ id }) => [id, new Map<string, number>()]));
  const needOf = (id: string, item: string) => [...shares.get(id)!].reduce((sum, [recipe, share]) => sum + share * rateOf(nodes.get(recipe)!.inputs, item), 0);
  // Consumers before producers.
  const state = new Map<string, 'open' | 'done'>();
  const order: ProductionNode[] = [];
  const walk = (node: ProductionNode): boolean => {
    if (state.get(node.recipeId) === 'done') return true;
    // A cycle (enrichment, cracking) happens only inside one workshop.
    if (state.get(node.recipeId) === 'open') return holders.get(node.recipeId)!.length === 1;
    state.set(node.recipeId, 'open');
    for (const { itemId } of node.outputs) for (const consumer of graph.nodes) {
      if (consumer !== node && consumer.inputs.some((flow) => flow.itemId === itemId) && !walk(consumer)) return false;
    }
    state.set(node.recipeId, 'done');
    order.push(node);
    return true;
  };
  if (!graph.nodes.every(walk)) return undefined;
  for (const node of order) {
    const { recipeId, outputs } = node;
    const list = holders.get(recipeId)!;
    if (list.length === 1) {
      shares.get(list[0]!.id)!.set(recipeId, 1);
      continue;
    }
    const [output] = outputs;
    if (outputs.length !== 1 || output!.isFluid || finals.has(output!.itemId)) return undefined;
    const item = output!.itemId;
    let total = 0;
    for (const { id } of list) {
      const given = taken.reduce((sum, { item: linked, to }) => {
        const from = linked === item ? sources.get(`${item}>${to}`)! : [];
        return sum + (from.includes(id) ? needOf(to, item) / from.length : 0);
      }, 0);
      const share = (needOf(id, item) + given) / output!.ratePerSec;
      if (share > epsilon) shares.get(id)!.set(recipeId, share);
      total += share;
    }
    if (Math.abs(total - 1) > 1e-4) return undefined;
    for (const { id } of list) if (shares.get(id)!.has(recipeId)) shares.get(id)!.set(recipeId, shares.get(id)!.get(recipeId)! / total);
  }

  const workshops = own.filter(({ id }) => shares.get(id)!.size).map(({ id, copies }): PartitionWorkshop => {
    const parts = Object.fromEntries([...shares.get(id)!].map(([recipe, share]) => [recipe, share / copies] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
    return { id, copies, shares: parts, graph: workshopGraph(graph, { shares: parts }) };
  });
  const copiesOf = new Map(workshops.map(({ id, copies }) => [id, copies]));
  const links: PlannedLink[] = [];
  for (const { item, to } of taken) for (const from of sources.get(`${item}>${to}`)!) {
    const [givers, takers] = [copiesOf.get(from), copiesOf.get(to)];
    const total = needOf(to, item) / sources.get(`${item}>${to}`)!.length;
    if (!givers || !takers || total < epsilon) continue;
    if (givers > 1 && takers > 1 && givers !== takers) return undefined;
    const pairs = givers === 1 ? takers : givers;
    const merge = givers > 1 && takers === 1 && total <= linkCap + epsilon;
    const belts = pairs * (merge ? 1 : Math.ceil(total / pairs / linkCap - epsilon));
    links.push({ itemId: item, from, to, belts, rate: total / belts, ...(merge && { merge }) });
  }
  return { workshops, links };
}
