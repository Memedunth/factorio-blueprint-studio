import type { MaterialRef, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import type { PlannedLink, RowPartition } from '../replay.js';

/**
 * Pipes do not run between workshops, so everything linked by fluid is one workshop, and the oil of utility science drags
 * in plastic, sulfur, acid, lubricant and robot frames. Here such a factory is split differently: every solid product of
 * fluid recipes gets its own graph with its own oil processing, and the rest of the factory takes it by belt. There are
 * slightly more machines, but the workshops compose.
 */

const epsilon = 1e-6;
/** Products with a shared chain of fluid recipes of this length share one processing: a second one would cost too much. */
const sharedChain = 3;
const maxGroups = 12;
const spillRate = 1e-3;

export interface FluidGroup {
  graph: ProductionGraphIR;
  /** The group it gives each of its products to. */
  only: Readonly<Record<string, number>>;
}

type Solve = (intent: ProductionIntent) => Promise<ProductionGraphIR>;

/** A fluid with nowhere to go: without an outlet it stops processing. */
export function spills(graph: ProductionGraphIR): boolean {
  const balance = new Map<string, number>();
  for (const { inputs, outputs } of graph.nodes) for (const [flows, sign] of [[inputs, -1], [outputs, 1]] as const) {
    for (const { itemId, ratePerSec, isFluid } of flows) if (isFluid) balance.set(itemId, (balance.get(itemId) ?? 0) + sign * ratePerSec);
  }
  return [...balance.values()].some((rate) => rate > spillRate);
}

const makersOf = (graph: ProductionGraphIR) => new Map(graph.nodes.flatMap(({ recipeId, outputs }) => outputs.map(({ itemId }) => [itemId, recipeId] as const)));

/** Group graphs: the first is the product itself, then the suppliers. `undefined`: nothing to split. */
export async function fluidGroups(graph: ProductionGraphIR, intent: ProductionIntent, solve: Solve): Promise<FluidGroup[] | undefined> {
  const finals = new Set(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId));
  const eaten = new Set(graph.nodes.flatMap(({ inputs }) => inputs.map(({ itemId }) => itemId)));
  const cut = [...new Set(graph.nodes.filter(({ inputs, outputs }) => [...inputs, ...outputs].some(({ isFluid }) => isFluid))
    .flatMap(({ outputs }) => outputs.filter(({ itemId, isFluid }) => !isFluid && !finals.has(itemId) && eaten.has(itemId)).map(({ itemId }) => itemId)))].sort();
  if (!cut.length) return undefined;
  const supplied = intent.options.suppliedItems ?? [];
  const solveApart = (targets: ReadonlyMap<string, number>) => {
    const materials: MaterialRef[] = [...supplied, ...cut.filter((itemId) => !targets.has(itemId)).map((itemId) => ({ itemId }))];
    return solve({ ...intent, targets: [...targets].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), options: { ...intent.options, suppliedItems: materials } } as ProductionIntent);
  };
  /** Fluid recipes without which an item cannot be made when the other cut items are given. */
  const chains = new Map<string, string>();
  const needs = new Map<string, Set<string>>();
  const spilling: string[] = [];
  let longest = 0;
  let main: string | undefined;
  for (const itemId of cut) {
    const own = await solveApart(new Map([[itemId, 1]]));
    const chain = own.nodes.filter(({ outputs }) => outputs.some(({ isFluid }) => isFluid)).map(({ recipeId }) => recipeId).sort();
    chains.set(itemId, chain.length >= sharedChain ? chain.join(' ') : itemId);
    if (spills(own)) spilling.push(itemId);
    else if (chain.length > longest) [longest, main] = [chain.length, chains.get(itemId)];
    needs.set(itemId, new Set(own.rawInputs.map((raw) => raw.itemId).filter((id) => cut.includes(id))));
  }
  // A product whose own processing leaves surplus fluid goes to the fullest one: it gets used up there.
  if (spilling.length && !main) return undefined;
  for (const itemId of spilling) chains.set(itemId, main!);
  /** Demand for a cut item by the number of the group that takes it. */
  const demand = new Map<string, Map<number, number>>();
  const groups: FluidGroup[] = [];
  const take = (made: ProductionGraphIR, only: FluidGroup['only'] = {}) => {
    for (const { itemId, ratePerSec } of made.rawInputs) if (cut.includes(itemId)) {
      demand.set(itemId, (demand.get(itemId) ?? new Map<number, number>()).set(groups.length, ratePerSec));
    }
    groups.push({ graph: made, only });
  };
  take(await solveApart(new Map(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId, ratePerSec }) => [itemId, ratePerSec]))));
  let waiting = [...new Set(cut.map((itemId) => chains.get(itemId)!))].map((chain) => cut.filter((itemId) => chains.get(itemId) === chain));
  while (waiting.length && groups.length < maxGroups) {
    // A group is ready when all its consumers are already counted in the demand.
    const ready = waiting.find((items) => !waiting.some((other) => other !== items && other.some((id) => items.some((item) => needs.get(id)!.has(item)))));
    if (!ready) return undefined;
    waiting = waiting.filter((items) => items !== ready);
    // A group makes every item for its largest consumer: workshop machines run evenly, so two different belts from one
    // workshop will not come out. The other consumers get their own processing.
    const wanted = new Map<string, number>();
    const only: Record<string, number> = {};
    const apart: Array<[string, number, number]> = [];
    for (const itemId of ready) {
      const [first, ...others] = [...demand.get(itemId) ?? []].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      if (!first) continue;
      wanted.set(itemId, first[1]);
      only[itemId] = first[0];
      for (const [group, rate] of others) apart.push([itemId, group, rate]);
    }
    if (wanted.size) take(await solveApart(wanted), only);
    for (const [itemId, group, rate] of apart) take(await solveApart(new Map([[itemId, rate]])), { [itemId]: group });
  }
  return waiting.length || groups.length < 2 || groups.some((group) => spills(group.graph)) ? undefined : groups;
}

/** One partition from the group partitions: belts between groups go from the item producer to every workshop that takes it. */
export function joinGroups(groups: readonly FluidGroup[], parts: readonly RowPartition[], linkCap: number): RowPartition | undefined {
  const workshops = parts.flatMap((part, group) => part.workshops.map((workshop) => ({ ...workshop, id: `g${group}-${workshop.id}` })));
  const links: PlannedLink[] = parts.flatMap((part, group) => part.links.map((link) => ({ ...link, from: `g${group}-${link.from}`, to: `g${group}-${link.to}` })));
  const groupOf = parts.flatMap((part, group) => part.workshops.map(() => group));
  // Every group except the first gives its products to others.
  const givers = workshops.flatMap((workshop, index) => (groupOf[index] ? workshop.graph!.edges
    .filter(({ toNodeId, itemId }) => toNodeId === 'FINAL_OUTPUT' && makersOf(workshop.graph!).has(itemId))
    .map(({ itemId }) => ({ itemId, workshop, to: groups[groupOf[index]!]!.only[itemId] })) : []));
  for (const [index, to] of workshops.entries()) for (const { itemId, ratePerSec, isFluid } of to.graph!.rawInputs) {
    const from = isFluid ? undefined : givers.find((giver) => giver.itemId === itemId && giver.to === groupOf[index])?.workshop;
    if (!from || from === to || links.some((link) => link.to === to.id && link.itemId === itemId)) continue;
    if (from.copies > 1 && to.copies > 1 && from.copies !== to.copies) return undefined;
    const total = ratePerSec * to.copies;
    const pairs = from.copies === 1 ? to.copies : from.copies;
    const merge = from.copies > 1 && to.copies === 1 && total <= linkCap + epsilon;
    const belts = pairs * (merge ? 1 : Math.ceil(total / pairs / linkCap - epsilon));
    links.push({ itemId, from: from.id, to: to.id, belts, rate: total / belts, ...(merge && { merge }) });
  }
  return { workshops, links };
}
