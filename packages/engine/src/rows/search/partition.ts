import { nodeAtBeaconCount, nodeAtBeaconDensity } from '../../beacons/beaconDensity.js';
import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent, ProductionNode } from '@fbs/ir';
import { copyShares, linkSlots } from '../factory.js';
import type { PartitionWorkshop, PlannedLink, RowPartition } from '../replay.js';
import type { RowPrototypes } from '../model.js';

/**
 * Automatic partition of a production graph into workshops.
 *
 * Nodes joined by an intermediate fluid become one cluster: fluid does not travel between workshops, and oil processing
 * stays whole. The partition is defined by the set of *cut* items: the producer of a cut item (and of the final product)
 * is the root of a workshop, and the other suppliers are split between consumer workshops in proportion to consumption.
 * So a workshop never consumes an item it gives outside: everything it gives is made by its root, and everything it
 * consumes by suppliers upstream. A workshop larger than `maxSize` becomes several identical copies. The sets are
 * enumerated fully (there are few items); the cost is links between workshops, extra machines from rounding and too small
 * workshops. Enumeration order and ties are deterministic; there are no recipe or item IDs in the code.
 */

/** Workshop size limits: the placement search still composes this many machines in minutes. */
export interface PartitionLimits {
  minSize: number;
  maxSize: number;
  maxCopies: number;
  /** Track budget of a separate branch before branches merge into the common trunk. */
  maxTrunkTracks?: number;
  /** Allows splitting off a consumer with more than 4 ports if its inputs are paired on the workshop edge. */
  pairOutside?: boolean;
  /** `partitionOptions` looks at ten times more partitions: `accept` rejects almost all. */
  deep?: boolean;
  /**
   * Dedicated copies of one consumer's suppliers become one workshop with several outputs if together they fit `maxSize`.
   * Otherwise a single furnace for a fraction of an item/s has its own coal port where by plan a piece arrives once every
   * half hour.
   */
  joinSuppliers?: boolean;
  /** How many beacons a machine of beacon rows sees (`BeaconRowOptions.needs`); without the field, one beacon in the machine row. */
  beacons?: number;
}

/** A node at row density: one beacon per machine or `beacons` from beacon rows. */
const atRowDensity = (node: ProductionNode, intent: ProductionIntent, catalog: IGameDataCatalog, beacons?: number) =>
  beacons === undefined ? nodeAtBeaconDensity(node, 1, intent, catalog) : nodeAtBeaconCount(node, beacons, intent, catalog);

export const PARTITION_LIMITS: Readonly<PartitionLimits> = { minSize: 10, maxSize: 25, maxCopies: 6 };

/** Partition cost: a link between workshops is a trunk belt and two ports; an extra machine is tiles and factory level. */
const weights = { link: 3, waste: 2, small: 10, big: 1, workshop: 1, raw: 1 };

const epsilon = 1e-6;
const comfortable = 20;

interface Cluster {
  index: number;
  nodes: ProductionNode[];
  /** Machines at row density (one beacon), unrounded, by node. */
  exact: number[];
}

/** A link between workshops (`PlannedLink`) and the partition format the factory is assembled from are in the engine (`packages/engine/src/rows/replay.ts`). */
export interface AutoWorkshop extends PartitionWorkshop {
  /** Machines in one copy (estimate before the problem is built). */
  machines: number;
  root: string;
}

export interface Partition extends RowPartition {
  workshops: AutoWorkshop[];
  links: PlannedLink[];
  /** Cut items. */
  cut: string[];
  cost: number;
  /** Extra machines from the partition: sum of copies minus machines of the unsplit factory. */
  waste: number;
  /** How many sets were looked at and how many of them are admissible. */
  tried: number;
  valid: number;
}

/**
 * At the boundary of two workshops every belt crossing it needs a separate track. For every set of copies already placed
 * we minimise the largest such cross-section over all choices of the last copy. Port geometry is not taken into account
 * yet. Beyond a small problem the filter is skipped (lower bound 0), with no factorial enumeration.
 */
export function trunkLowerBound({ workshops, links }: RowPartition): number {
  const count = workshops.reduce((n, w) => n + w.copies, 0);
  if (!links.length || count > 16) return 0;
  let next = 0;
  const bits = new Map(workshops.map(w => [w.id, Array.from({ length: w.copies }, () => 1 << next++)]));
  const belts: number[] = [];
  for (const link of links) {
    const from = bits.get(link.from)!;
    const to = bits.get(link.to)!;
    // Port → producer copy and consumer copy, as in beltsOf (linkSlots). Splitters only add belts, so one belt
    // per port stays the lower bound; a merge of several producers takes one track per consumer copy.
    const producer = (port: number) => from[Math.floor(port * from.length / link.belts)]!;
    if (link.merge) {
      for (const { slot, from: sources } of linkSlots(link.belts, to.length, to.length) ?? []) {
        belts.push(sources.reduce((mask, { port }) => mask | producer(port), to[slot]!));
      }
      continue;
    }
    let port = 0;
    for (const [copy, ports] of copyShares(link.belts, to.length).entries()) {
      for (let index = 0; index < ports; index++) belts.push(producer(port++) | to[copy]!);
    }
  }
  const best = new Uint32Array(1 << count);
  for (let prefix = 1; prefix < best.length; prefix++) {
    let previous = belts.length;
    for (let rest = prefix; rest; rest &= rest - 1) {
      previous = Math.min(previous, best[prefix ^ (rest & -rest)]!);
    }
    let crossing = 0;
    for (const belt of belts) if ((belt & prefix) && (belt & ~prefix)) crossing++;
    best[prefix] = Math.max(previous, crossing);
  }
  return best[best.length - 1]!;
}

/** How many machines a share of the cluster nodes gives in one copy. */
const machinesOf = (cluster: Cluster, share: number, copies: number) =>
  cluster.exact.reduce((sum, exact) => sum + Math.max(1, Math.ceil(exact * share / copies - epsilon)), 0);

function clustersOf(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog, pairOutside = false, beacons?: number): { clusters: Cluster[]; clusterOf: Map<string, number> } {
  const nodes = graph.nodes;
  const root = nodes.map((_, index) => index);
  const find = (index: number): number => (root[index] === index ? index : (root[index] = find(root[index]!)));
  for (const [a, producer] of nodes.entries()) for (const output of producer.outputs) {
    if (!output.isFluid) continue;
    for (const [b, consumer] of nodes.entries()) {
      if (a !== b && consumer.inputs.some(({ itemId }) => itemId === output.itemId)) root[find(a)] = find(b);
    }
  }
  // A machine with more than 4 solid ports needs a paired belt (`pairNets`) to fit into 4 faces:
  // we keep in its cluster the two smallest suppliers that feed only it (except terminal retainsProducts).
  for (const [b, consumer] of nodes.entries()) {
    if (pairOutside || catalog.getEntity(consumer.machineId).retainsProducts) continue;
    const solidPins = consumer.inputs.filter(({ isFluid }) => !isFluid).length + consumer.outputs.filter(({ isFluid }) => !isFluid).length;
    if (solidPins <= 4) continue;
    const feeders = consumer.inputs
      .filter(({ isFluid }) => !isFluid)
      .map(({ itemId, ratePerSec }) => ({
        ratePerSec,
        a: nodes.findIndex((p, i) => i !== b && p.outputs.some((o) => o.itemId === itemId)),
        soleConsumer: nodes.filter((other) => other !== consumer && other.inputs.some((inp) => inp.itemId === itemId)).length === 0
      }))
      .filter((f) => f.a >= 0 && f.soleConsumer)
      .sort((x, y) => x.ratePerSec - y.ratePerSec || x.a - y.a);
    for (const { a } of feeders.slice(0, 2)) root[find(a)] = find(b);
  }
  const groups = new Map<number, number[]>();
  nodes.forEach((_, index) => groups.set(find(index), [...(groups.get(find(index)) ?? []), index]));
  const clusters: Cluster[] = [...groups.values()].map((members, index) => ({
    index,
    nodes: members.map((member) => nodes[member]!),
    exact: members.map((member) => {
      const node = nodes[member]!;
      const machine = catalog.getEntity(node.machineId);
      const scaled = machine.moduleSlots && node.beaconCount ? atRowDensity(node, intent, catalog, beacons) : node;
      return (scaled ?? node).exactMachineCount;
    })
  }));
  const clusterOf = new Map<string, number>();
  for (const cluster of clusters) for (const node of cluster.nodes) clusterOf.set(node.id, cluster.index);
  return { clusters, clusterOf };
}

/** A partition without the enumeration counters. */
type Candidate = Omit<Partition, 'tried' | 'valid'>;

/** All sets of cut items of a graph: how many items to choose from and the partitions of one set. */
interface PartitionSpace {
  /** Items that can be cut; a set bit is the item number. */
  size: number;
  forced: number;
  /** Yields every admissible partition of a set with its cost. `maxExtras`: for how many workshops an extra copy is tried together. */
  visit(mask: number, offer: (cost: number, build: () => Candidate) => void, maxExtras?: number): void;
  split(candidate: Candidate): Candidate;
}

/**
 * The best partition of a graph into workshops. Returns `undefined` if the factory fits one workshop. `accept` rejects a
 * partition whose workshops cannot be built (robot frame without a shared belt, more links than workshop machines); only
 * one cheaper than the best found is checked, so the best buildable partition stays the same.
 */
export function partitionGraph(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog, prototypes: Pick<RowPrototypes, 'bulkArm'>,
  limits: PartitionLimits = PARTITION_LIMITS, trace?: (line: string) => void, accept?: (candidate: Partition) => boolean): Partition | undefined {
  const space = partitionSpace(graph, intent, catalog, prototypes, limits, trace);
  if (space.size > 20) throw new Error(`Too many intermediate items to enumerate: ${space.size}`);
  const trackLimit = limits.maxTrunkTracks;
  let best: Candidate | undefined;
  let valid = 0;
  for (let mask = 0; mask < 1 << space.size; mask++) {
    space.visit(mask, (cost, build) => {
      valid++;
      if (best && cost >= best.cost - epsilon) return;
      const candidate = build();
      const selected = trackLimit === undefined ? candidate : space.split(candidate);
      if (trackLimit !== undefined && trunkLowerBound(selected) > trackLimit) return;
      if (accept && selected.workshops.length > 1 && !accept({ ...selected, tried: 0, valid: 0 })) return;
      best = selected;
    });
  }
  if (!best || best.workshops.length < 2) return undefined;
  const split = trackLimit === undefined ? space.split(best) : best;
  return { ...split, tried: 1 << space.size, valid };
}

/** The limited enumeration takes this many items into the bit set. */
const maxBits = 30;
/** How many sets the limited enumeration may look at while searching. */
const maxVisited = 1200;

/**
 * The few cheapest partitions without full enumeration of sets: descent by one item (add or remove a cut) from several
 * fixed starts. Up to 9 items the enumeration is full. Returns at most `count` different partitions by increasing cost;
 * order and limits are fixed, so the same graph gives the same list.
 */
export function partitionOptions(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog, prototypes: Pick<RowPrototypes, 'bulkArm'>,
  limits: PartitionLimits, count: number, accept: (candidate: RowPartition) => boolean): Partition[] {
  const space = partitionSpace(graph, intent, catalog, prototypes, limits);
  if (space.size > maxBits) return [];
  const full = 2 ** space.size - 1;
  const costs = new Map<number, number>();
  const pool: Array<{ cost: number; mask: number; build: () => Candidate }> = [];
  const costOf = (mask: number): number => {
    let cost = costs.get(mask);
    if (cost === undefined) {
      cost = Infinity;
      space.visit(mask, (value, build) => {
        if (value < cost!) cost = value;
        pool.push({ cost: value, mask, build });
      }, 4);
      costs.set(mask, cost);
    }
    return cost;
  };
  if (space.size <= 9) for (let mask = 0; mask <= full; mask++) costOf(mask);
  else {
    const starts = [full, space.forced, ...Array.from({ length: space.size }, (_, bit) => full & ~(1 << bit))];
    for (const start of starts) {
      let at = start | space.forced;
      let cost = costOf(at);
      for (let moved = true; moved && costs.size < maxVisited;) {
        moved = false;
        let next = at;
        for (let bit = 0; bit < space.size; bit++) {
          const other = at ^ (1 << bit);
          if (costOf(other) < cost - epsilon) [next, cost, moved] = [other, costOf(other), true];
        }
        // There is no way out of an inadmissible set without cheaper neighbours; from an admissible one it is a local minimum.
        at = next;
      }
    }
  }
  pool.sort((a, b) => a.cost - b.cost || a.mask - b.mask);
  const found: Partition[] = [];
  const seen = new Set<string>();
  for (const { build } of pool.slice(0, (limits.deep ? 400 : 40) * count)) {
    if (found.length >= count) break;
    const partition = space.split(build());
    if (partition.workshops.length < 2) continue;
    const key = JSON.stringify([partition.workshops.map(({ copies, shares }) => [copies, shares]), partition.links]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (accept(partition)) found.push({ ...partition, tried: costs.size, valid: pool.length });
  }
  return found;
}

function partitionSpace(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog, prototypes: Pick<RowPrototypes, 'bulkArm'>,
  limits: PartitionLimits, trace?: (line: string) => void): PartitionSpace {
  const { clusters } = clustersOf(graph, intent, catalog, limits.pairOutside, limits.beacons);
  // A link belt carries at most 90 % of a lane: producers on one side of a row drop onto one lane (model `fullLane`).
  const linkCap = 0.9 * catalog.getBeltThroughput(intent.options.beltTier) / 2;
  const finals = new Set(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId));
  const produced = (cluster: Cluster, item: string) => cluster.nodes.reduce((sum, { outputs }) =>
    sum + outputs.filter(({ itemId }) => itemId === item).reduce((rate, { ratePerSec }) => rate + ratePerSec, 0), 0);
  const consumed = (cluster: Cluster, item: string) => cluster.nodes.reduce((sum, { inputs }) =>
    sum + inputs.filter(({ itemId }) => itemId === item).reduce((rate, { ratePerSec }) => rate + ratePerSec, 0), 0);
  // Solid items between clusters: one producer, the consumers are other clusters.
  const items = [...new Set(clusters.flatMap(({ nodes }) => nodes.flatMap(({ outputs }) => outputs.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId))))].sort();
  const producerOf = new Map<string, Cluster>();
  const consumersOf = new Map<string, Cluster[]>();
  for (const item of items) {
    const makers = clusters.filter((cluster) => produced(cluster, item) > epsilon);
    if (makers.length !== 1) throw new Error(`Item ${item} has ${makers.length} producing clusters`);
    producerOf.set(item, makers[0]!);
    consumersOf.set(item, clusters.filter((cluster) => cluster !== makers[0] && consumed(cluster, item) > epsilon));
  }
  const outputsOf = (cluster: Cluster) => items.filter((item) => producerOf.get(item) === cluster && consumersOf.get(item)!.length);
  // Consumers before producers.
  const order: Cluster[] = [];
  const seen = new Set<Cluster>();
  const walk = (cluster: Cluster) => {
    if (seen.has(cluster)) return;
    seen.add(cluster);
    for (const item of outputsOf(cluster)) for (const consumer of consumersOf.get(item)!) walk(consumer);
    order.push(cluster);
  };
  for (const cluster of clusters) walk(cluster);
  // A direct insertion item (`buildRowProblem`: more per machine than one bulk inserter takes) does not ride a belt.
  const bulkRate = catalog.getEntity(prototypes.bulkArm).beltItemsPerSecond!;
  const direct = new Set(clusters.flatMap((cluster) => cluster.nodes.flatMap((node, index) => node.inputs.filter(({ itemId, isFluid, ratePerSec }) => {
    const maker = graph.nodes.find(({ outputs }) => outputs.some((output) => output.itemId === itemId));
    return !isFluid && maker?.outputs.length === 1 && maker.inputs.length === 1
      && ratePerSec / Math.max(1, Math.ceil(cluster.exact[index]! - epsilon)) > bulkRate;
  }).map(({ itemId }) => itemId))));
  const candidates = items.filter((item) => consumersOf.get(item)!.length && !finals.has(item) && !direct.has(item));
  // Terminal machines (`retainsProducts`) with more than 4 solid inputs (labs) need paired external inputs
  // (`pairExternalInputs`), so they always go as a separate workshop; for <=4 inputs (silo) this is not needed.
  const forcedCut = new Set(
    clusters
      .filter((cluster) => cluster.nodes.some((node) => catalog.getEntity(node.machineId).retainsProducts
        && node.inputs.filter(({ isFluid }) => !isFluid).length > 4))
      .flatMap((cluster) => cluster.nodes.flatMap((node) => node.inputs.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId)))
      .filter((item) => candidates.includes(item))
  );
  if (limits.pairOutside) {
    // We separate an assembly with five solid ports from wet producers.
    // Pairs at the assembly workshop input are chosen by pairExternalInputs.
    for (const node of graph.nodes) {
      if ([...node.inputs, ...node.outputs].filter(flow => !flow.isFluid).length <= 4) continue;
      for (const input of node.inputs) {
        if (candidates.includes(input.itemId) && producerOf.get(input.itemId)?.nodes.some(producer =>
          producer.inputs.some(flow => flow.isFluid))) forcedCut.add(input.itemId);
      }
    }
  }
  const rawItems = new Set(graph.rawInputs.map(({ itemId }) => itemId));
  const total = clusters.reduce((sum, cluster) => sum + machinesOf(cluster, 1, 1), 0);

  const visit: PartitionSpace['visit'] = (mask, offer, maxExtras = Infinity) => {
    const cut = new Set(candidates.filter((_, index) => (mask >> index) & 1));
    if ([...forcedCut].some((item) => !cut.has(item))) return;
    const roots = clusters.filter((cluster) => cluster.nodes.some(({ outputs }) => outputs.some(({ itemId }) => finals.has(itemId)))
      || outputsOf(cluster).some((item) => cut.has(item)));
    // The root gives outside everything other workshops consume: such an item must be cut.
    if (roots.some((cluster) => outputsOf(cluster).some((item) => !cut.has(item)))) return;
    const shares = new Map<Cluster, Map<Cluster, number>>(roots.map((cluster) => [cluster, new Map([[cluster, 1]])]));
    let broken = false;
    for (const cluster of order) {
      if (roots.includes(cluster)) continue;
      let agreed: Map<Cluster, number> | undefined;
      for (const item of outputsOf(cluster)) {
        const all = consumersOf.get(item)!.reduce((sum, consumer) => sum + consumed(consumer, item), 0);
        const part = new Map<Cluster, number>();
        for (const consumer of consumersOf.get(item)!) for (const [root, map] of shares) {
          const share = map.get(consumer);
          if (share) part.set(root, (part.get(root) ?? 0) + share * consumed(consumer, item) / all);
        }
        if (agreed && [...new Set([...agreed.keys(), ...part.keys()])].some((root) => Math.abs((agreed!.get(root) ?? 0) - (part.get(root) ?? 0)) > epsilon)) {
          broken = true;
        }
        agreed ??= part;
      }
      if (broken || !agreed) {
        broken = true;
        break;
      }
      for (const [root, share] of agreed) shares.get(root)!.set(cluster, share);
    }
    if (broken) return;
    const bases = roots.map((root) => {
      const members = [...shares.get(root)!];
      const count = (k: number) => members.reduce((sum, [cluster, share]) => sum + machinesOf(cluster, share, k), 0);
      let copies = 1;
      while (count(copies) > limits.maxSize && copies < limits.maxCopies) copies++;
      return { root, members, count, copies };
    });
    if (bases.some(({ count, copies }) => count(copies) > limits.maxSize)) return;
    // Copies: the fewest that fit the workshop, or one more (smaller copies mean lighter link belts).
    const extras = bases.filter(({ count, copies }) => copies > 1 || count(copies) > limits.maxSize / 2).length;
    // Many divisible workshops: instead of all combinations, no extra copy or one.
    const variants = extras <= maxExtras ? Array.from({ length: 1 << extras }, (_, index) => index) : [0, ...Array.from({ length: extras }, (_, index) => 1 << index)];
    for (const variant of variants) {
      let bit = 0;
      const workshops = bases.map(({ root, members, count, copies }) => {
        const more = copies > 1 || count(copies) > limits.maxSize / 2 ? (variant >> bit++) & 1 : 0;
        return { root, members, copies: copies + more, machines: count(copies + more) };
      });
      const workshopOf = new Map(workshops.map((workshop) => [workshop.root, workshop]));
      const links: Array<{ item: string; from: typeof workshops[number]; to: typeof workshops[number]; belts: number; rate: number; merge: boolean }> = [];
      let mismatch = false;
      const slotsOut = new Map<string, { workshop: typeof workshops[number]; item: string; slots: number }>();
      // Machines of a workshop copy that take (`inputs`) or give (`outputs`) an item.
      const machinesWith = ({ members, copies }: typeof workshops[number], item: string, side: 'inputs' | 'outputs') => members.reduce((sum, [cluster, share]) =>
        sum + cluster.nodes.reduce((count, node, index) => count + (node[side].some(({ itemId }) => itemId === item)
          ? Math.max(1, Math.ceil(cluster.exact[index]! * share / copies - epsilon)) : 0), 0), 0);
      for (const item of [...cut].sort()) {
        const from = workshopOf.get(producerOf.get(item)!)!;
        for (const to of workshops) {
          if (to === from) continue;
          const demand = to.members.reduce((sum, [cluster, share]) => sum + share * consumed(cluster, item), 0);
          if (demand < epsilon) continue;
          if (from.copies > 1 && to.copies > 1 && from.copies !== to.copies) mismatch = true;
          const pairs = from.copies === 1 ? to.copies : from.copies;
          const merge = from.copies > 1 && to.copies === 1 && demand <= linkCap + epsilon;
          const parallel = merge ? 1 : Math.ceil(demand / pairs / linkCap - epsilon);
          // Every link belt in a consumer copy is its own net with at least one consumer machine.
          if ((merge ? 1 : pairs * parallel / to.copies) > machinesWith(to, item, 'inputs')) mismatch = true;
          const key = `${workshops.indexOf(from)}:${item}`;
          slotsOut.set(key, { workshop: from, item, slots: (slotsOut.get(key)?.slots ?? 0) + pairs * parallel / from.copies });
          links.push({ item, from, to, belts: pairs * parallel, rate: demand / (pairs * parallel), merge });
        }
      }
      // Every link belt in a workshop copy is its own net with at least one producer machine (model `splitLinks`).
      for (const { workshop, item, slots } of slotsOut.values()) if (slots > machinesWith(workshop, item, 'outputs')) mismatch = true;
      if (mismatch) continue;
      const waste = workshops.reduce((sum, { copies, machines }) => sum + copies * machines, 0) - total;
      const small = workshops.reduce((sum, { machines }) => sum + Math.max(0, limits.minSize - machines), 0);
      // Placement search converges less often on workshops over `comfortable` machines (a 23-machine workshop did not compose).
      const big = workshops.reduce((sum, { machines }) => sum + Math.max(0, machines - comfortable), 0);
      const belts = links.reduce((sum, { belts }) => sum + belts, 0);
      const raw = workshops.reduce((sum, { members, copies }) => sum + copies * new Set(members.flatMap(([cluster]) => cluster.nodes.flatMap(({ inputs }) =>
        inputs.filter(({ itemId }) => rawItems.has(itemId)).map(({ itemId }) => itemId)))).size, 0);
      const cost = weights.raw * raw + weights.link * belts + weights.waste * waste + weights.small * small + weights.big * big + weights.workshop * workshops.length;
      if (trace) trace(`${cost} = raw ${raw} belts ${belts} waste ${waste} small ${small}; ${[...cut].sort().join(',') || '-'}: ${workshops.map(({ root, copies, machines }) => `${root.nodes[0]!.recipeId}x${copies}:${machines}`).join(' ')}`);
      const nameOf = (root: Cluster) => {
        const made = root.nodes.flatMap(({ outputs }) => outputs.filter(({ itemId }) => finals.has(itemId) || cut.has(itemId)).map(({ itemId }) => itemId));
        return [...new Set(made)].sort()[0]!;
      };
      offer(cost, () => ({
        cost, waste, cut: [...cut].sort(),
        workshops: workshops.map(({ root, members, copies, machines }) => ({
          id: nameOf(root), root: nameOf(root), copies, machines,
          shares: Object.fromEntries(members.flatMap(([cluster, share]) => cluster.nodes.map((node) => [node.recipeId, share / copies] as const))
            // Code unit order, not locale order: the same on any machine (the shares are only a lookup for the search).
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        })),
        links: links.map(({ item, from, to, belts, rate, merge }) => ({ itemId: item, from: nameOf(from.root), to: nameOf(to.root), belts, rate, ...(merge && { merge }) }))
      }));
    }
  };
  return {
    size: candidates.length,
    forced: candidates.reduce((mask, item, index) => (forcedCut.has(item) ? mask | (1 << index) : mask), 0),
    visit,
    split: (candidate) => splitMultiConsumerWorkshops(candidate, graph, intent, catalog, limits, linkCap, finals)
  };
}

/** Splits every single-export workshop with several consumers into dedicated copies (or folds the shares into small consumers). */
function splitMultiConsumerWorkshops(
  candidate: Omit<Partition, 'tried' | 'valid'>,
  graph: ProductionGraphIR,
  intent: ProductionIntent,
  catalog: IGameDataCatalog,
  limits: PartitionLimits,
  linkCap: number,
  finals: ReadonlySet<string>
): Omit<Partition, 'tried' | 'valid'> {
  const exactByRecipe = new Map<string, number>();
  const fluidRecipes = new Set<string>();
  const finalRecipes = new Set<string>();
  for (const node of graph.nodes) {
    const machine = catalog.getEntity(node.machineId);
    const scaled = machine.moduleSlots && node.beaconCount ? atRowDensity(node, intent, catalog, limits.beacons) : node;
    exactByRecipe.set(node.recipeId, (scaled ?? node).exactMachineCount);
    if (node.inputs.some((f) => f.isFluid) || node.outputs.some((f) => f.isFluid)) fluidRecipes.add(node.recipeId);
    if (node.outputs.some((o) => finals.has(o.itemId))) finalRecipes.add(node.recipeId);
  }
  const sortShares = (shares: Record<string, number>) => Object.fromEntries(
    Object.entries(shares).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  const machinesOfShares = (shares: Readonly<Record<string, number>>) => Object.entries(shares).reduce(
    (sum, [recipeId, share]) => sum + Math.max(1, Math.ceil((exactByRecipe.get(recipeId) ?? 1) * share - epsilon)), 0
  );
  const hasFluid = (shares: Readonly<Record<string, number>>) => Object.keys(shares).some((r) => fluidRecipes.has(r));
  const isFinal = (shares: Readonly<Record<string, number>>) => Object.keys(shares).some((r) => finalRecipes.has(r));
  const makersByItem = new Map<string, string[]>();
  for (const node of graph.nodes) for (const o of node.outputs) {
    if (!o.isFluid) makersByItem.set(o.itemId, [...new Set([...(makersByItem.get(o.itemId) ?? []), node.recipeId])]);
  }
  const outputMachinesOf = (shares: Readonly<Record<string, number>>, itemId: string) => (makersByItem.get(itemId) ?? [])
    .reduce((sum, r) => sum + (shares[r] !== undefined ? Math.max(1, Math.ceil((exactByRecipe.get(r) ?? 1) * shares[r]! - epsilon)) : 0), 0);

  let workshops = candidate.workshops.map((w) => ({ ...w, shares: { ...w.shares } }));
  let links = candidate.links.map((l) => ({ ...l }));

  const linkTotal = (l: PlannedLink) => l.belts * l.rate;
  const addLink = (from: string, to: string, itemId: string, totalRate: number) => {
    const existing = links.find((l) => l.from === from && l.to === to && l.itemId === itemId);
    const total = (existing ? linkTotal(existing) : 0) + totalRate;
    const fromCopies = workshops.find((w) => w.id === from)?.copies ?? 1;
    const toCopies = workshops.find((w) => w.id === to)?.copies ?? 1;
    const pairs = fromCopies === 1 ? toCopies : fromCopies;
    const merge = fromCopies > 1 && toCopies === 1 && total <= linkCap + epsilon;
    const parallel = merge ? 1 : Math.ceil(total / pairs / linkCap - epsilon);
    const belts = pairs * parallel;
    const rate = total / belts;
    if (existing) {
      existing.belts = belts;
      existing.rate = rate;
      if (merge) existing.merge = true;
      else delete existing.merge;
    } else {
      links.push({ itemId, from, to, belts, rate, ...(merge && { merge }) });
    }
  };

  const planFor = (P: typeof workshops[number], out: PlannedLink[]) => {
    const totalOut = out.reduce((sum, l) => sum + linkTotal(l), 0);
    return out.map((lk) => {
      const to = workshops.find((w) => w.id === lk.to)!;
      const frac = linkTotal(lk) / totalOut;
      const scaled = sortShares(Object.fromEntries(Object.entries(P.shares).map(([r, s]) => [r, s * frac])));
      const merged = sortShares({
        ...to.shares,
        ...Object.fromEntries(Object.entries(scaled).map(([r, s]) => [r, (to.shares[r] ?? 0) + s]))
      });
      const mergedMachines = machinesOfShares(merged);
      const canAbsorb = to.copies === 1 && !isFinal(to.shares) && !hasFluid(to.shares) && !hasFluid(scaled) && mergedMachines <= limits.maxSize;
      const ok = canAbsorb || outputMachinesOf(scaled, lk.itemId) >= lk.belts;
      return { lk, to, frac, scaled, merged, mergedMachines, canAbsorb, ok };
    });
  };

  for (;;) {
    const targets = workshops.filter((w) => {
      if (w.copies !== 1 || isFinal(w.shares)) return false;
      const out = links.filter((l) => l.from === w.id);
      return out.length > 1 && new Set(out.map((l) => l.itemId)).size === 1 && planFor(w, out).every((p) => p.ok);
    });
    if (!targets.length) break;
    const targetIds = new Set(targets.map((t) => t.id));
    targets.sort((a, b) => {
      const aFeeds = Number(links.some((l) => l.from === a.id && targetIds.has(l.to)));
      const bFeeds = Number(links.some((l) => l.from === b.id && targetIds.has(l.to)));
      return aFeeds - bFeeds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    const P = targets[0]!;
    const out = links.filter((l) => l.from === P.id);
    const inLinks = links.filter((l) => l.to === P.id);
    const entries = planFor(P, out);
    workshops = workshops.filter((w) => w.id !== P.id);
    links = links.filter((l) => l.from !== P.id && l.to !== P.id);

    for (const { lk, to, frac, scaled, merged, mergedMachines, canAbsorb } of entries) {
      if (canAbsorb) {
        to.shares = merged;
        to.machines = mergedMachines;
        for (const inLk of inLinks) addLink(inLk.from, to.id, inLk.itemId, linkTotal(inLk) * frac);
      } else {
        const subId = `${P.id}--${to.id}`;
        workshops.push({ id: subId, root: P.root, copies: 1, machines: machinesOfShares(scaled), shares: scaled });
        links.push({ itemId: lk.itemId, from: subId, to: to.id, belts: lk.belts, rate: lk.rate, ...(lk.merge && { merge: lk.merge }) });
        for (const inLk of inLinks) addLink(inLk.from, subId, inLk.itemId, linkTotal(inLk) * frac);
      }
    }
  }

  if (limits.joinSuppliers) {
    // Only final suppliers (without incoming links) of one consumer: merging adds no links between workshops.
    const dedicated = (w: typeof workshops[number]) => w.copies === 1 && !hasFluid(w.shares)
      && !links.some((l) => l.to === w.id) && links.filter((l) => l.from === w.id).length === 1;
    for (const to of workshops.map(({ id }) => id).sort()) {
      const suppliers = workshops.filter((w) => dedicated(w) && links.some((l) => l.from === w.id && l.to === to));
      const recipes = suppliers.flatMap(({ shares }) => Object.keys(shares));
      const machines = suppliers.reduce((sum, w) => sum + w.machines, 0);
      if (suppliers.length < 2 || machines > limits.maxSize || new Set(recipes).size !== recipes.length) continue;
      const id = `${suppliers.map(({ root }) => root).sort().join('-')}--${to}`;
      const shares = sortShares(Object.assign({}, ...suppliers.map((w) => w.shares)) as Record<string, number>);
      workshops = [...workshops.filter((w) => !suppliers.includes(w)), { id, root: suppliers[0]!.root, copies: 1, machines, shares }];
      links = links.map((l) => (suppliers.some((w) => w.id === l.from) ? { ...l, from: id } : l));
    }
  }

  return {
    ...candidate,
    cut: [...new Set(links.map((l) => l.itemId))].sort(),
    workshops,
    links
  };
}

/**
 * Merges partition workshops into one workshop `id`. Small smelting workshops of different consumers take a separate band
 * each in a column, while together they fit one machine row next to a beacon row. The workshops must be single-copy;
 * links between them become internal.
 */
export function mergeWorkshops({ workshops, links }: RowPartition, ids: readonly string[], id: string): RowPartition {
  const own = workshops.filter((workshop) => ids.includes(workshop.id));
  if (own.length !== ids.length || own.some(({ copies, graph }) => copies !== 1 || graph)) throw new Error(`Cannot merge workshops ${ids.join(', ')}`);
  const shares = new Map<string, number>();
  for (const workshop of own) for (const [recipe, share] of Object.entries(workshop.shares)) shares.set(recipe, (shares.get(recipe) ?? 0) + share);
  const renamed = (workshop: string) => (ids.includes(workshop) ? id : workshop);
  return {
    workshops: [
      ...workshops.filter((workshop) => !ids.includes(workshop.id)),
      { id, copies: 1, shares: Object.fromEntries([...shares].sort(([a], [b]) => (a < b ? -1 : 1))) }
    ],
    links: links.filter(({ from, to }) => !(ids.includes(from) && ids.includes(to))).map((link) => ({ ...link, from: renamed(link.from), to: renamed(link.to) }))
  };
}
