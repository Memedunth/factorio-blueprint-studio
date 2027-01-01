import type { ProductionEdge, ProductionGraphIR, ProductionNode, ValidationIssue } from '@fbs/ir';
import type { ProductionModel } from './linearProductionSolver.js';
import { flowTolerance } from './simplex.js';

/** A machine whose solid needs a way out of the factory. */
export interface CoproductOutlet {
  nodeId: string;
  itemId: string;
}

const leaves = ({ toNodeId }: ProductionEdge): boolean => toNodeId === 'FINAL_OUTPUT' || toNodeId === 'SURPLUS_OUTPUT';
const makes = ({ outputs }: ProductionNode, item: string): number => outputs.find(({ itemId }) => itemId === item)?.ratePerSec ?? 0;
const takes = ({ inputs }: ProductionNode, item: string): boolean => inputs.some(({ itemId }) => itemId === item);

/**
 * A recipe stops as soon as one of its products is full, and the other one stops with it. On Vulcanus molten iron and molten
 * copper come with stone. A factory that uses the stone exactly has no room for a mistake: while its belts fill, or when a maker of
 * surplus copper plates runs ahead, the stone piles up, the foundry stops, its iron is missing, and whatever would use the stone
 * waits for that iron for good. So a solid needs a way out of the factory, beside its consumers, when everything that takes it
 * also waits for something that stops with its maker. `open` is what leaves the factory.
 *
 * A solid whose maker is the only one and lets its fluids out through ports of their own is left alone: such a port takes only what
 * the consumers leave in the pipes, so it is the solid that runs short (ice beside ammonia in `ice-platform`).
 */
export function lockedCoproducts(nodes: readonly ProductionNode[], open: ReadonlySet<string>): CoproductOutlet[] {
  const makersOf = (itemId: string) => nodes.filter((node) => makes(node, itemId) > 0);
  const locked: CoproductOutlet[] = [];
  for (const maker of nodes) {
    const net = maker.outputs.filter(({ itemId }) => !takes(maker, itemId));
    const fluids = net.filter(({ isFluid }) => isFluid);
    if (!fluids.length) continue;
    for (const { itemId: solid, isFluid } of net) {
      if (isFluid || !nodes.some((node) => takes(node, solid)) || (makersOf(solid).length === 1 && fluids.every(({ itemId }) => open.has(itemId)))) continue;
      // What stands still together with the maker while the solid itself lies ready everywhere.
      const stopped = new Set([maker]);
      const starved = ({ inputs }: ProductionNode) => inputs.some(({ itemId }) => {
        const makers = makersOf(itemId);
        return itemId !== solid && makers.length > 0 && makers.every((source) => stopped.has(source));
      });
      for (let before = 0; before < stopped.size;) {
        before = stopped.size;
        for (const node of nodes) if (starved(node)) stopped.add(node);
      }
      const drains = (itemId: string, above: ReadonlySet<string>): boolean => (itemId !== solid && open.has(itemId)) || (!above.has(itemId)
        && nodes.some((node) => takes(node, itemId) && !stopped.has(node) && node.outputs.every((flow) => drains(flow.itemId, new Set([...above, itemId])))));
      if (!drains(solid, new Set())) locked.push({ nodeId: maker.id, itemId: solid });
    }
  }
  return locked;
}

const lockedIn = ({ nodes, edges }: ProductionGraphIR) => lockedCoproducts(nodes, new Set(edges.filter(leaves).map(({ itemId }) => itemId)));

/** Solids that some machine of the plan gives no way out, although it needs one. */
export function solidsWithoutOutlet(graph: ProductionGraphIR): ReadonlySet<string> {
  return new Set(lockedIn(graph).filter(({ nodeId, itemId }) =>
    !graph.edges.some((edge) => leaves(edge) && edge.fromNodeId === nodeId && edge.itemId === itemId)).map(({ itemId }) => itemId));
}

/** Surplus of the factory that is made, over any number of steps, from a fluid of this machine. */
function surplusFrom(maker: ProductionNode, { nodes, edges }: ProductionGraphIR): string[] {
  const items = new Set(maker.outputs.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId));
  for (let before = 0; before < items.size;) {
    before = items.size;
    for (const node of nodes) if (node.inputs.some(({ itemId }) => items.has(itemId))) for (const { itemId } of node.outputs) items.add(itemId);
  }
  return [...new Set(edges.filter(({ toNodeId, itemId }) => toNodeId === 'SURPLUS_OUTPUT' && items.has(itemId)).map(({ itemId }) => itemId))];
}

/**
 * What the player has to know about a plan that uses a solid made together with a fluid. One warning for each solid that needs an
 * outlet, and one for each surplus that uses the fluid up (copper plates beside stone from lava): when it backs up, the fluid does
 * too, and the solid runs short. In the simulation `rail` 0.3/s stood still for good when nobody took the iron sticks away.
 */
export function coproductOutletWarnings(graph: ProductionGraphIR): ValidationIssue[] {
  const locked = lockedIn(graph);
  const recipe = (id: string) => graph.nodes.find((node) => node.id === id)!.recipeId;
  const solids = [...new Set(locked.map(({ itemId }) => itemId))];
  const leftovers = new Map<string, Set<string>>();
  for (const maker of graph.nodes) {
    const used = maker.outputs.filter(({ itemId, isFluid }) => !isFluid && !takes(maker, itemId) && graph.nodes.some((node) => takes(node, itemId)));
    for (const { itemId: solid } of used) for (const itemId of surplusFrom(maker, graph)) {
      if (itemId !== solid && !solids.includes(itemId)) leftovers.set(itemId, (leftovers.get(itemId) ?? new Set()).add(solid));
    }
  }
  const warning = (message: string): ValidationIssue => ({ code: 'COPRODUCT_OUTLET', severity: 'warning', message });
  return [
    ...solids.map((solid) => warning(`Surplus ${solid} has to be taken away: ${[...new Set(locked.filter(({ itemId }) => itemId === solid).map(({ nodeId }) => recipe(nodeId)))].join(', ')} `
      + 'makes it together with what the factory needs and stops when its output belts are full')),
    ...[...leftovers].map(([itemId, needed]) => warning(`Surplus ${itemId} has to be taken away: it uses up what comes with ${[...needed].join(', ')}, `
      + 'which the factory needs and runs short of when this surplus backs up'))
  ];
}

/**
 * Gives each machine that needs an outlet its own share of the surplus of its solid; the consumers take the rest, from the first
 * maker first. A maker whose fluid the product needs comes before one that runs only for the solid, so the latter works no
 * more than it has to. Makers that had a surplus before keep a share, except for the solids of `added`: theirs was put into the plan only
 * for those who need it.
 */
export function withCoproductOutlets(graph: ProductionGraphIR, added: ReadonlySet<string> = new Set()): ProductionGraphIR {
  const locked = lockedIn(graph);
  let { edges } = graph;
  for (const solid of new Set(locked.map(({ itemId }) => itemId))) {
    const own = edges.filter(({ itemId, fromNodeId }) => itemId === solid && fromNodeId !== 'RAW_INPUT');
    const surplus = own.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT');
    const rest = edges.filter((edge) => !own.includes(edge));
    const spare = surplus.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    const hasOutlet = ({ id }: ProductionNode) => locked.some(({ nodeId, itemId }) => nodeId === id && itemId === solid)
      || (!added.has(solid) && surplus.some(({ fromNodeId }) => fromNodeId === id));
    const rank = (node: ProductionNode) => 2 * Number(!hasOutlet(node)) + Number(surplusFrom(node, { ...graph, edges: rest }).length > 0);
    const makers = graph.nodes.filter((node) => makes(node, solid) > 0).sort((a, b) => rank(a) - rank(b));
    const total = makers.filter(hasOutlet).reduce((sum, node) => sum + makes(node, solid), 0);
    const outlets = new Map(makers.filter(hasOutlet).map((node) => [node.id, spare * makes(node, solid) / total]));
    const left = new Map(makers.map((node) => [node.id, makes(node, solid) - (outlets.get(node.id) ?? 0)]));
    const needs = new Map<string, number>();
    for (const { toNodeId, ratePerSec } of own) if (toNodeId !== 'SURPLUS_OUTPUT') needs.set(toNodeId, (needs.get(toNodeId) ?? 0) + ratePerSec);
    for (const [toNodeId, need] of needs) {
      let missing = need;
      for (const { id } of makers) {
        const ratePerSec = Math.min(missing, left.get(id)!);
        if (ratePerSec < flowTolerance) continue;
        rest.push({ fromNodeId: id, toNodeId, itemId: solid, ratePerSec, isFluid: false });
        left.set(id, left.get(id)! - ratePerSec);
        missing -= ratePerSec;
      }
    }
    for (const [id, ratePerSec] of outlets) rest.push({ fromNodeId: id, toNodeId: 'SURPLUS_OUTPUT', itemId: solid, ratePerSec, isFluid: false });
    edges = rest;
  }
  return { ...graph, edges };
}

/** How much more than the consumers take is planned of a solid that needs a way out. */
const spareShare = 0.02;

/** The model that makes some more of each of `solids` than `graph` does. */
function withSpareSolids(model: ProductionModel, { nodes }: ProductionGraphIR, solids: ReadonlySet<string>): ProductionModel {
  const made = (id: string) => nodes.reduce((sum, node) => sum + makes(node, id), 0);
  return { ...model, required: model.required.map((rate, index) => solids.has(model.items[index]!) ? rate + spareShare * made(model.items[index]!) : rate) };
}

/**
 * The plan of a model with a way out for each solid that needs one. A plan that gives some of them none is solved once more with a
 * little more of them. `solve` with `keepsSurplus` takes the plan with a solid surplus even where one without any is cheap.
 */
export function planWithOutlets(model: ProductionModel, solve: (model: ProductionModel, keepsSurplus: boolean) => ProductionGraphIR): ProductionGraphIR {
  const graph = solve(model, false);
  const shut = solidsWithoutOutlet(graph);
  if (!shut.size) return graph;
  const added = new Set([...shut].filter((id) => !graph.edges.some(({ toNodeId, itemId }) => toNodeId === 'SURPLUS_OUTPUT' && itemId === id)));
  return withCoproductOutlets(added.size ? solve(withSpareSolids(model, graph, added), true) : graph, added);
}
