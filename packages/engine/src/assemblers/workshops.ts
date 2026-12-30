import type { BlockLink, BlockSpec, FactoryPlanIR } from '@fbs/ir';
import { externalBlocks } from './compactClusters.js';
import type { BuiltBlock } from './compactFloorplan.js';

/**
 * Limits of the workshop grouping. A unit opens into its root block and child subtrees when it has more
 * than `expandBlocks` blocks or more than `maxBookTiles` stamp tiles; two units merge only while the result keeps
 * at most `maxBlocks` blocks and `maxBookTiles` tiles; the top level holds at most `maxUnits` workshops.
 */
export interface WorkshopLimits {
  maxBlocks: number;
  maxBookTiles: number;
  maxUnits: number;
  expandBlocks: number;
}

/**
 * 4 000 stamp tiles: the flat compact composer keeps a ×1,5–2,1 composition multiplier up to about 4 000 tiles of
 * stamps (2 PU/s red, 11 blocks, 4 069 tiles) and drops to ×3 at 8 832 tiles (2 PU/s yellow). 8 blocks: the largest
 * product subtree of the research plans (utility science). 12 units: the flat composer's proven block count.
 */
export const defaultWorkshopLimits: WorkshopLimits = { maxBlocks: 8, maxBookTiles: 4_000, maxUnits: 12, expandBlocks: 12 };

export interface WorkshopGroup {
  /** `workshop:<root block>` for a multi-block workshop, otherwise the block id itself. */
  id: string;
  /** `product`: one consumer outside (a product subtree); `hub`: several consumers (plates, circuits, oil). */
  kind: 'product' | 'hub';
  /** Member block ids in plan order. */
  blockIds: string[];
}

const sink = '#SINK';

function isFluidSpec({ inputs, outputs }: BlockSpec): boolean {
  const ports = [...inputs, ...outputs];
  const fluids = ports.filter(({ isFluid }) => isFluid).length;
  return fluids > 0 && fluids >= ports.length - fluids;
}

/**
 * Groups blocks into workshops by product subtree, without changing the plan.
 *
 * 1. Post-dominator tree of the block graph towards the factory outputs: the subtree of a block is every block whose
 *    paths to the outputs all pass through it (its product subtree).
 * 2. Units start as the subtrees under the outputs; a unit that is too large opens into its root block and the child
 *    subtrees (one level of workshops, so a single block larger than the limit stays a one-block workshop).
 * 3. A unit whose root feeds two or more other units is a hub (shared intermediates). Hubs merge with hubs, the
 *    strongest connection first (one per link plus the belt share of its rate, two per pipe); a petrochemical unit
 *    merges only across a pipe. Then, while there are more units than the top level takes, any connected pair merges.
 *
 * `apart` lists the blocks of workshops that failed to compose: a unit lying inside one of them opens up, and two
 * units that both reach into the same one never merge again (the fallback rung of the ladder).
 *
 * Returns `undefined` when the block graph is cyclic or the top level would still exceed `maxUnits`.
 */
export function groupWorkshops(
  built: readonly BuiltBlock[], plan: FactoryPlanIR, beltCapacity: number, limits: WorkshopLimits = defaultWorkshopLimits,
  apart: ReadonlyArray<readonly string[]> = []
): WorkshopGroup[] | undefined {
  const failed = apart.map((blocks) => new Set(blocks));
  const inside = (blocks: readonly string[]) => failed.some((set) => blocks.every((id) => set.has(id)));
  const ids = plan.blocks.map(({ id }) => id);
  const known = new Set(ids);
  const area = new Map(built.map(({ spec, spatial }) => [spec.id, spatial.width * spatial.height]));
  const specs = new Map(plan.blocks.map((spec) => [spec.id, spec]));
  const areaOf = (blocks: readonly string[]) => blocks.reduce((sum, id) => sum + (area.get(id) ?? 0), 0);
  const order = new Map(ids.map((id, index) => [id, index]));
  const byPlan = (a: string, b: string) => order.get(a)! - order.get(b)!;

  const successors = new Map(ids.map((id) => [id, new Set<string>()]));
  for (const { fromBlockId, toBlockId } of plan.links) {
    if (!known.has(fromBlockId) || fromBlockId === toBlockId) continue;
    successors.get(fromBlockId)!.add(known.has(toBlockId) ? toBlockId : sink);
  }
  const indegree = new Map(ids.map((id) => [id, 0]));
  for (const targets of successors.values()) for (const id of targets) if (id !== sink) indegree.set(id, indegree.get(id)! + 1);
  const queue = ids.filter((id) => indegree.get(id) === 0).sort();
  const topo: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    topo.push(id);
    for (const next of [...successors.get(id)!].sort()) {
      if (next === sink) continue;
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (topo.length !== ids.length) return undefined;

  const ipdom = new Map<string, string>();
  const depth = new Map<string, number>([[sink, 0]]);
  const meet = (a: string, b: string) => {
    while (a !== b) {
      if (depth.get(a)! >= depth.get(b)!) a = ipdom.get(a)!;
      else b = ipdom.get(b)!;
    }
    return a;
  };
  for (const id of [...topo].reverse()) {
    const targets = [...successors.get(id)!].sort();
    const parent = targets.length ? targets.reduce(meet) : sink;
    ipdom.set(id, parent);
    depth.set(id, depth.get(parent)! + 1);
  }
  const children = new Map<string, string[]>();
  for (const id of ids) {
    const parent = ipdom.get(id)!;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  const subtree = (root: string): string[] => [root, ...(children.get(root) ?? []).flatMap(subtree)];

  interface Unit { id: string; blocks: string[]; hub: boolean; fluid: boolean }
  let roots = (children.get(sink) ?? []).map((root) => ({ root, blocks: subtree(root) }));
  for (let opened = true; opened;) {
    opened = false;
    roots = roots.flatMap((unit) => {
      if (unit.blocks.length <= 1 || (unit.blocks.length <= limits.expandBlocks && areaOf(unit.blocks) <= limits.maxBookTiles
        && !inside(unit.blocks))) return [unit];
      opened = true;
      return [{ root: unit.root, blocks: [unit.root] }, ...(children.get(unit.root) ?? []).map((root) => ({ root, blocks: subtree(root) }))];
    });
  }
  const rootUnit = new Map<string, string>();
  for (const { root, blocks } of roots) for (const id of blocks) rootUnit.set(id, root);
  let units: Unit[] = roots.map(({ root, blocks }) => {
    const consumers = new Set(plan.links.filter(({ fromBlockId, toBlockId }) => fromBlockId === root && known.has(toBlockId))
      .map(({ toBlockId }) => rootUnit.get(toBlockId)!).filter((id) => id !== root));
    return { id: root, blocks: [...blocks].sort(byPlan), hub: consumers.size >= 2, fluid: blocks.some((id) => isFluidSpec(specs.get(id)!)) };
  }).sort((a, b) => a.id.localeCompare(b.id));

  interface Edge { a: Unit; b: Unit; weight: number; fluid: boolean }
  const edges = (): Edge[] => {
    const owner = new Map<string, Unit>();
    for (const unit of units) for (const id of unit.blocks) owner.set(id, unit);
    const found = new Map<string, Edge>();
    for (const link of plan.links) {
      if (externalBlocks.has(link.fromBlockId) || externalBlocks.has(link.toBlockId)) continue;
      const from = owner.get(link.fromBlockId)!;
      const to = owner.get(link.toBlockId)!;
      if (from === to) continue;
      const [a, b] = from.id < to.id ? [from, to] : [to, from];
      const key = `${a.id}\u0000${b.id}`;
      const edge = found.get(key) ?? { a, b, weight: 0, fluid: false };
      edge.weight += link.isFluid ? 2 : 1 + link.ratePerSec / beltCapacity;
      edge.fluid ||= link.isFluid;
      found.set(key, edge);
    }
    return [...found.values()].sort((x, y) => y.weight - x.weight || x.a.id.localeCompare(y.a.id) || x.b.id.localeCompare(y.b.id));
  };
  const fits = ({ a, b }: Edge) => a.blocks.length + b.blocks.length <= limits.maxBlocks
    && areaOf(a.blocks) + areaOf(b.blocks) <= limits.maxBookTiles;
  const kept = ({ a, b }: Edge) => !failed.some((set) => a.blocks.some((id) => set.has(id)) && b.blocks.some((id) => set.has(id)));
  const compatible = (edge: Edge) => (edge.fluid || (!edge.a.fluid && !edge.b.fluid)) && kept(edge);
  const merge = ({ a, b }: Edge) => {
    units = units.filter((unit) => unit !== a && unit !== b);
    units.push({ id: a.id < b.id ? a.id : b.id, blocks: [...a.blocks, ...b.blocks].sort(byPlan), hub: a.hub || b.hub, fluid: a.fluid || b.fluid });
    units.sort((x, y) => x.id.localeCompare(y.id));
  };
  for (let edge = edges().find((e) => e.a.hub && e.b.hub && compatible(e) && fits(e)); edge;
    edge = edges().find((e) => e.a.hub && e.b.hub && compatible(e) && fits(e))) merge(edge);
  while (units.length > limits.maxUnits) {
    const edge = edges().find((e) => compatible(e) && fits(e));
    if (!edge) return undefined;
    merge(edge);
  }
  return units.map(({ id, blocks, hub }) => ({
    id: blocks.length > 1 ? `workshop:${id}` : id, kind: hub ? 'hub' as const : 'product' as const, blockIds: blocks
  }));
}

/**
 * Plan of the top level: workshops stand in for their blocks, links between blocks of one workshop disappear and the
 * remaining links are summed per workshop pair, item and fluid flag.
 */
export function workshopTopPlan(groups: readonly WorkshopGroup[], specs: ReadonlyMap<string, BlockSpec>, plan: FactoryPlanIR): FactoryPlanIR {
  const owner = new Map<string, string>();
  for (const { id, blockIds } of groups) for (const blockId of blockIds) owner.set(blockId, id);
  const links = new Map<string, BlockLink>();
  for (const link of plan.links) {
    const fromBlockId = owner.get(link.fromBlockId) ?? link.fromBlockId;
    const toBlockId = owner.get(link.toBlockId) ?? link.toBlockId;
    if (fromBlockId === toBlockId) continue;
    const key = [fromBlockId, toBlockId, link.itemId, link.isFluid].join('\u0000');
    const previous = links.get(key);
    links.set(key, previous
      ? { ...previous, ratePerSec: previous.ratePerSec + link.ratePerSec, laneCount: previous.laneCount + link.laneCount }
      : { ...link, fromBlockId, toBlockId });
  }
  return { blocks: groups.map(({ id }) => specs.get(id)!), links: [...links.values()] };
}
