import type { BlockLink, BlockPort, CardinalDir, FactoryPlanIR, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { laneFromSide } from '../grid/laneNetwork.js';
import type { LaneIndex } from '../grid/laneNetwork.js';
import { LaneFlowValidationRule } from '../validators/laneFlowRule.js';
import { portNearLane } from '../grid/portLanes.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { CompactCorridor, Mouth, NetRequest } from './compactCorridor.js';
import type { CompactRouter } from './compactRouter.js';
import type { Floorplan, Point } from './compactFloorplan.js';
import { CompactRoutingError, directions, distance, move } from './compactSearch.js';
import { fillerBlocks, isCoproductOutlet } from './coproductOutletLinks.js';
import { chainConsumers, placeTap, trunkShare } from './compactTrunks.js';
import type { Tap, TrunkConsumer, TrunkPlan } from './compactTrunks.js';
import { SLOW_SHARED_LANE_RATE } from './mainBus/laneAllocation.js';

const epsilon = 1e-7;
const external = new Set(['RAW_INPUT', 'FINAL_OUTPUT', 'SURPLUS_OUTPUT']);
const key = (block: string, resource: string, direction: BlockPort['direction']) => `${block}:${resource}:${direction}`;

interface Endpoint {
  port: BlockPort;
  blockId: string;
  remaining: number;
  first?: Mouth;
  connections: BeltLane[];
  /** Consumers of a shared raw-input trunk, in tap order. */
  chain?: Endpoint[];
  /** The chain runs to several ports of one consumer block: its taps split without output priority. */
  blockSplit?: boolean;
  /** The stamp of an internal port and the port's tile inside it. */
  home?: { spatial: SpatialBlueprintIR; local: Point };
}
interface BeltLane {
  /** Already placed by a raw-input trunk. */
  routed?: boolean;
  from: Endpoint;
  to: Endpoint;
  resource: string;
  rate: number;
  source?: Mouth;
  target?: Mouth;
}
export interface CompactFlows {
  belts: BeltLane[];
  fluids: Map<string, Set<Endpoint>>;
  ports: BlockPort[];
  trunks: TrunkPlan[];
}
export interface RouteAudit {
  source: BlockPort;
  target: BlockPort;
  rate: number;
}

const movement = ({ side, direction }: BlockPort) => direction === 'out' ? side : oppositeDirection[side];
const pointMouth = (port: BlockPort): Mouth => ({ tx: port.tx, ty: port.ty, direction: movement(port) });
const adjacent = (port: BlockPort) => move(port, port.side);

function buildFlows(layout: Floorplan, plan: FactoryPlanIR, capacity: number, trunks: boolean, matchGeometry: boolean,
  consolidate: boolean): {
  endpoints: Endpoint[]; belts: BeltLane[]; fluids: CompactFlows['fluids'];
} {
  const { links } = plan;
  const pools = new Map<string, Endpoint[]>();
  const endpoints: Endpoint[] = [];
  const belts: BeltLane[] = [];
  const fluids: CompactFlows['fluids'] = new Map();
  function add(blockId: string, port: BlockPort) {
    const id = key(blockId, port.resourceId, port.direction);
    const pool = pools.get(id) ?? [];
    const endpoint: Endpoint = { port, blockId, remaining: port.ratePerSecond, connections: [] };
    pool.push(endpoint);
    pools.set(id, pool);
    endpoints.push(endpoint);
    return endpoint;
  }
  for (const { spec, spatial, tx, ty } of layout.blocks) {
    for (const port of spatial.ports ?? []) {
      add(spec.id, { ...port, id: `${spec.id}/${port.id}`, tx: tx + port.tx, ty: ty + port.ty })
        .home = { spatial, local: { tx: port.tx, ty: port.ty } };
    }
  }
  const ends = ({ fromBlockId, toBlockId }: BlockLink) => [[fromBlockId, 'out'], [toBlockId, 'in']] as const;
  const outside = (link: BlockLink) => ends(link).find(([id]) => external.has(id));
  const externalPort = (blockId: string, dir: BlockPort['direction'], link: BlockLink, ratePerSecond: number) => {
    const id = key(blockId, link.itemId, dir);
    return add(blockId, {
      id: `${id}:${(pools.get(id)?.length ?? 0) + 1}`, kind: link.isFluid ? 'fluid' : 'item', resourceId: link.itemId,
      tx: 0, ty: 0, side: 'N', direction: dir, capacity: link.isFluid ? Infinity : capacity, ratePerSecond
    });
  };
  const shares = new Map<string, Array<TrunkConsumer<Endpoint>>>();
  const connect = (from: Endpoint, to: Endpoint, resource: string, rate: number) => {
    const lane = { from, to, resource, rate };
    from.connections.push(lane);
    to.connections.push(lane);
    belts.push(lane);
    from.remaining -= rate;
    to.remaining -= rate;
  };
  // Each belt of a by-product keeps its part of the outlet; the consumers share the rest.
  const reserved = new Map<Endpoint, number>();
  for (const link of links.filter((link) => isCoproductOutlet(plan, link))) {
    const ports = pools.get(key(link.fromBlockId, link.itemId, 'out')) ?? [];
    const total = ports.reduce((sum, { port }) => sum + port.ratePerSecond, 0);
    if (ports.length > 1) for (const endpoint of ports) reserved.set(endpoint, link.ratePerSec * endpoint.port.ratePerSecond / total);
  }
  for (const [endpoint, rate] of reserved) endpoint.remaining -= rate;
  for (const link of links.filter((link) => !outside(link))) {
    const [sources, targets] = ends(link).map(([id, dir]) => pools.get(key(id, link.itemId, dir)) ?? []);
    if (!sources?.length || !targets?.length) throw unavailable(`Missing physical ports for ${link.itemId}`);
    if (link.isFluid) {
      const group = fluids.get(link.itemId) ?? new Set();
      for (const port of [...sources, ...targets]) group.add(port);
      fluids.set(link.itemId, group);
      continue;
    }
    // A pair that completes the consumer (or the remaining demand) avoids sliver lanes left behind by near-equal ports.
    const covers = ({ from, to }: { from: Endpoint; to: Endpoint }) => from.remaining + epsilon >= Math.min(to.remaining, demandLeft);
    let demandLeft = link.ratePerSec;
    for (let demand = link.ratePerSec; demand > epsilon; demandLeft = demand) {
      const ranked = sources.filter(({ remaining }) => remaining > epsilon).flatMap((from) => targets
        .filter(({ remaining }) => remaining > epsilon).map((to) => ({ from, to })))
        .sort((a, b) => Number(covers(b)) - Number(covers(a))
          || Math.abs(a.from.remaining - a.to.remaining) - Math.abs(b.from.remaining - b.to.remaining)
          || Math.min(b.from.remaining, b.to.remaining) - Math.min(a.from.remaining, a.to.remaining)
          || (matchGeometry ? distance(a.from.port, a.to.port) - distance(b.from.port, b.to.port) : 0));
      const match = ranked[0];
      if (!match) throw unavailable(`The physical belt lanes cannot carry the planned ${link.itemId} flow`);
      const { from, to } = match;
      const rate = Math.min(demand, from.remaining, to.remaining);
      connect(from, to, link.itemId, rate);
      demand -= rate;
    }
  }
  for (const [endpoint, rate] of reserved) endpoint.remaining += rate;
  const specs = new Map(layout.blocks.map(({ spec }) => [spec.id, spec]));
  const rawInputStats = new Map<string, { rate: number; blocks: Set<string> }>();
  for (const link of links.filter(outside)) {
    const [externalId] = outside(link)!;
    if (externalId !== 'RAW_INPUT' || link.isFluid) continue;
    const [consumerId] = ends(link).find(([endId]) => endId !== externalId)!;
    const stats = rawInputStats.get(link.itemId) ?? { rate: 0, blocks: new Set<string>() };
    stats.rate += link.ratePerSec;
    stats.blocks.add(consumerId);
    rawInputStats.set(link.itemId, stats);
  }
  const splitSlowRaw = (itemId: string) => {
    const stats = rawInputStats.get(itemId);
    return !!stats && stats.blocks.size > 1 && stats.rate < SLOW_SHARED_LANE_RATE;
  };
  const fillers = fillerBlocks(plan);
  for (const link of links.filter(outside)) {
    const [externalId, externalRole] = outside(link)!;
    const [id, role] = ends(link).find(([id]) => id !== externalId)!;
    const internal = pools.get(key(id, link.itemId, role)) ?? [];
    if (!internal.length) {
      if (externalId === 'FINAL_OUTPUT' && role === 'out' && specs.get(id)?.outputs.length === 0) continue;
      throw unavailable(`Missing physical ports for ${link.itemId}`);
    }
    const pool = key(externalId, link.itemId, externalRole);
    if (link.isFluid) {
      const endpoint = pools.get(pool)?.[0] ?? externalPort(externalId, externalRole, link, 0);
      endpoint.port.ratePerSecond += link.ratePerSec;
      const group = fluids.get(link.itemId) ?? new Set();
      for (const port of [...internal, endpoint]) group.add(port);
      fluids.set(link.itemId, group);
      continue;
    }
    let remaining = link.ratePerSec;
    for (const local of internal) {
      const rate = Math.min(local.remaining, remaining);
      if (rate <= epsilon) continue;
      const isAlone = externalId === 'RAW_INPUT' && (fillers.has(local.blockId) || splitSlowRaw(link.itemId));
      if (trunks && !consolidate && externalId === 'RAW_INPUT' && !isAlone && rate <= capacity * trunkShare + epsilon) {
        // Low-rate raw consumers are chained onto shared trunks once every link has been apportioned.
        const group = shares.get(link.itemId) ?? [];
        group.push({ endpoint: local, port: local.port, rate });
        shares.set(link.itemId, group);
        local.remaining -= rate;
        remaining -= rate;
        continue;
      }
      // A workshop takes one input per resource (more belts only past one belt's capacity) and splits it inside.
      const shared = externalId === 'RAW_INPUT' && !isAlone ? pools.get(pool)?.find((candidate) =>
        !candidate.connections.some(({ to }) => fillers.has(to.blockId)) && candidate.port.ratePerSecond + rate <= capacity + epsilon && (consolidate || candidate.connections.length === 1
        && candidate.connections[0]!.to.blockId !== local.blockId)) : undefined;
      const endpoint = shared ?? externalPort(externalId, externalRole, link, 0);
      endpoint.port.ratePerSecond += rate;
      endpoint.remaining += rate;
      if (externalRole === 'out') connect(endpoint, local, link.itemId, rate);
      else connect(local, endpoint, link.itemId, rate);
      remaining -= rate;
    }
    if (remaining > epsilon) throw unavailable(`No exterior lanes for ${link.itemId}`);
  }
  for (const [resource, consumers] of [...shares].sort((a, b) => a[0].localeCompare(b[0]))) {
    const link = { itemId: resource, isFluid: false } as BlockLink;
    for (const chain of chainConsumers(consumers, capacity, layout)) {
      const trunk = externalPort('RAW_INPUT', 'out', link, 0);
      trunk.chain = chain.map(({ endpoint }) => endpoint);
      for (const { endpoint, rate } of chain) {
        trunk.port.ratePerSecond += rate;
        trunk.remaining += rate;
        endpoint.remaining += rate;
        connect(trunk, endpoint, resource, rate);
      }
    }
  }
  const fluidEndpoints = new Set([...fluids.values()].flatMap((group) => [...group]));
  for (const endpoint of endpoints) {
    const { port, remaining } = endpoint;
    if (port.ratePerSecond > port.capacity + epsilon
      || (port.kind === 'item' ? remaining > epsilon : !fluidEndpoints.has(endpoint))) {
      throw unavailable(`No complete flow allocation for port ${port.id}`);
    }
  }
  return { endpoints, belts, fluids };
}

function unavailable(message: string, ...at: ReadonlyArray<{ tx: number; ty: number }>): CompactRoutingError {
  const error = new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', message);
  error.points = at.map(({ tx, ty }) => ({ tx, ty }));
  return error;
}

function perimeter(corridor: CompactCorridor): Array<Point & { side: CardinalDir }> {
  const { width, height } = corridor.layout;
  const cells: Array<Point & { side: CardinalDir }> = [];
  for (let tx = 1; tx < width - 1; tx++) cells.push({ tx, ty: 0, side: 'N' }, { tx, ty: height - 1, side: 'S' });
  for (let ty = 1; ty < height - 1; ty++) cells.push({ tx: 0, ty, side: 'W' }, { tx: width - 1, ty, side: 'E' });
  return cells;
}

/** The connection that takes a producer's leftover: an external outlet (surplus first), else the last non-priority consumer. */
function sourceTail(endpoint: Endpoint, priorityConsumers?: ReadonlySet<string>): BeltLane {
  const { connections } = endpoint;
  return connections.find(({ to }) => to.blockId === 'SURPLUS_OUTPUT')
    ?? connections.find(({ to }) => to.blockId === 'FINAL_OUTPUT')
    ?? (priorityConsumers
      ? [...connections].reverse().find(({ to }) => !priorityConsumers.has(`${to.blockId}:${endpoint.port.resourceId}`))
      : undefined)
    ?? connections.at(-1)!;
}

/**
 * The producer makes this item together with another solid somebody needs: `advanced-oxide-asteroid-crushing` gives
 * calcite and ice. Where such a by-product meets the item's main source, it has to enter first, as players do with a
 * priority splitter. Otherwise the main source fills the belt, the by-product backs up, its machine stops and takes the
 * other product with it: `space-science-pack` 1/s stood still for good in Factorio 2.1.28, all crushers on
 * `full_output`, for want of calcite. Items the recipe takes back (catalysts) do not count.
 */
function isByproduct({ from }: BeltLane): boolean {
  const itemId = from.port.resourceId;
  return !!from.home?.spatial.production?.some(({ inputs, outputs }) => {
    const solids = outputs.filter((output) => !output.isFluid && !inputs.some((input) => input.itemId === output.itemId));
    return solids.length > 1 && solids.some((output) => output.itemId === itemId);
  });
}

/** A source still feeding other consumers after this one: the consumer may only top up from it. */
function isDonor(lane: BeltLane, consumer: Endpoint, priorityConsumers?: ReadonlySet<string>): boolean {
  const { from } = lane;
  if (from.chain) return from.chain.at(-1) !== consumer;
  return from.connections.length > 1 && sourceTail(from, priorityConsumers) !== lane;
}

/**
 * Splitter staircase of a port with several connections; connection `i` uses branch `i`, the last one the stem end.
 * Every stage gives priority to its branch, except the stage of `yieldIndex`, which gives it to the stem: the yielding
 * connection (a producer's leftover outlet or a consumer's shared donor) then only sees what all others leave, so
 * every other connection gets exactly what it pulls (Factorio 2.0 splitter priorities, no 50/50 starvation).
 */
function prepareJunction(corridor: CompactCorridor, endpoint: Endpoint, splitter: string, belt: string, flip: boolean,
  yieldIndex = -1, port = endpoint.port, connections: readonly BeltLane[] = endpoint.connections): Mouth[] {
  if (connections.length === 1) return [pointMouth(port)];
  const normal = external.has(endpoint.blockId) ? oppositeDirection[port.side] : port.side;
  const source = connections[0]!.from === endpoint;
  const index = directions.indexOf(normal);
  const turns = [directions[(index + 1) % 4]!, directions[(index + 3) % 4]!];
  if (flip) turns.reverse();
  const prototype = corridor.catalog.getEntity(splitter);
  for (const outward of [normal, ...turns]) for (const depth of [1, 2, 3]) for (const bend of turns) {
    const dir = source ? outward : oppositeDirection[outward];
    const along = directions.indexOf(dir);
    const left = directions[(along + 3) % 4]!;
    const right = directions[(along + 1) % 4]!;
    const side = bend === turns[0] ? left : right;
    const size = getEntityFootprint(prototype, dir);
    const turned = outward !== normal;
    const elbow = move(port, normal, turned ? depth : 0);
    const start = turned ? 1 : depth;
    const stages = connections.slice(1).map((_, index) => {
      const stem = move(elbow, outward, start + 2 * index);
      const branch = move(stem, side);
      const at = { tx: Math.min(stem.tx, branch.tx), ty: Math.min(stem.ty, branch.ty) };
      return { stem, branch, at };
    });
    const tail = stages.at(-1)!.stem;
    const mouths = [...stages.map(({ branch }) => branch), tail].map((point) => ({ ...point, direction: dir }));
    const slots = mouths.map((mouth) => move(mouth, outward));
    const stemBelts = Array.from({ length: depth - Number(!turned) }, (_, index) => ({
      ...move(port, normal, index + 1),
      dir: index + 1 === depth && source ? outward : movement(port)
    }));
    stemBelts.push(...stages.slice(0, -1).map(({ stem }) => ({ ...move(stem, outward), dir })));
    // A branch mouth is a distinct, directly aligned splitter input or output lane.
    const all = [...slots, ...stemBelts, ...stages.flatMap(({ stem, branch }) => [stem, branch])];
    if (new Set(all.map(corridor.key)).size !== all.length
      || all.some((point) => !corridor.inside(point, 1) || !corridor.claimable(point, endpoint))) continue;
    if (size.width * size.height !== 2) continue;
    const opening = move(port, normal);
    if (all.some((point) => corridor.key(point) !== corridor.key(opening) && corridor.hasBlockBeltOpening(point))) continue;
    for (const point of slots) corridor.reserve(point, endpoint);
    for (const point of stemBelts) corridor.putBelt({ ...point, prototypeId: belt }, port.resourceId);
    for (const [index, { at }] of stages.entries()) {
      const branchFirst = index !== yieldIndex;
      const priority = (side === left) === branchFirst ? 'left' : 'right';
      corridor.putBelt({ ...at, prototypeId: splitter, dir,
        ...(source ? { splitterOutputPriority: priority } : { splitterInputPriority: priority }) }, port.resourceId);
    }
    return mouths;
  }
  throw unavailable(`No room for a ${port.resourceId} splitter at ${port.id}`, port);
}

/** A consumer port that takes more than one lane carries and merges several connections. */
const isWideMerge = ({ port, blockId, connections }: Endpoint, capacity: number) => !external.has(blockId)
  && port.kind === 'item' && port.direction === 'in' && connections.length > 1 && port.ratePerSecond > capacity / 2 + epsilon;

type WideMerge =
  | { kind: 'tee'; groups: [BeltLane[], BeltLane[]] }
  | { kind: 'balancer'; main: BeltLane; rest: BeltLane[] }
  | { kind: 'straight'; main: BeltLane; lane: LaneIndex; rest: BeltLane[] };

const outputLaneCache = new WeakMap<SpatialBlueprintIR, Map<string, [number, number]>>();

/**
 * Stationary right and left lane of a producer port that feeds this one connection only, from the
 * stamp's own lane analysis; `undefined` for shared, external or unknown ports.
 */
function soleSourceLanes({ from }: BeltLane, catalog: IGameDataCatalog): [number, number] | undefined {
  if (!from.home || from.connections.length !== 1 || external.has(from.blockId)) return undefined;
  let lanes = outputLaneCache.get(from.home.spatial);
  if (!lanes) outputLaneCache.set(from.home.spatial, lanes = new LaneFlowValidationRule().outputLanes(from.home.spatial, catalog));
  return lanes.get(from.port.id.slice(from.blockId.length + 1));
}

/**
 * Lane-safe entry of a wide merge. Factorio splits and blocks belt lanes independently and a consumer's
 * arms empty their near lane first, so the leftovers that reach a merge can all sit on one lane, and a splitter merge
 * would put more on that lane than it carries.
 * - `balancer`: one connection brings more than a lane. It and the rest (less than a lane together) enter the two
 *   inputs of a splitter whose outputs side-load onto opposite lanes of the port's entry belt.
 * - `tee`: the connections form two groups that side-load onto opposite lanes, so no lane gets more than its group.
 *   The near lane takes the drained (non-donor) connections: their supply is exactly their share, so the arms cannot
 *   overdraw it, and they take only the rest from the donors on the far lane. When either side exceeds a lane, the
 *   near-lane group is filled to exactly one lane instead, drained connections first, and the connection that
 *   straddles the limit is split into two belts.
 */
function planWideMerge(endpoint: Endpoint, capacity: number, belts: BeltLane[], balance: boolean,
  catalog?: IGameDataCatalog, priorityConsumers?: ReadonlySet<string>): WideMerge {
  const half = capacity / 2;
  const ordered = [...endpoint.connections].sort((a, b) => Number(isDonor(a, endpoint, priorityConsumers)) - Number(isDonor(b, endpoint, priorityConsumers)));
  const sum = (lanes: readonly BeltLane[]) => lanes.reduce((total, { rate }) => total + rate, 0);
  const drained = ordered.filter((lane) => !isDonor(lane, endpoint, priorityConsumers));
  const donors = ordered.filter((lane) => isDonor(lane, endpoint, priorityConsumers));
  // Drained connections on the near lane and donors on the far one: nothing to split when each side fits a lane.
  if (drained.length && donors.length && sum(drained) <= half + epsilon && sum(donors) <= half + epsilon) {
    return { kind: 'tee', groups: [drained, donors] };
  }
  // Drained connections alone cannot be overdrawn on either lane: any two groups that fit a lane each will do.
  if (!donors.length) {
    const groups: [BeltLane[], BeltLane[]] = [[], []];
    for (const lane of [...drained].sort((a, b) => b.rate - a.rate)) groups[sum(groups[0]) <= sum(groups[1]) ? 0 : 1].push(lane);
    if (groups.every((group) => group.length && sum(group) <= half + epsilon)) return { kind: 'tee', groups };
  }
  const main = ordered.find(({ rate }) => rate > half + epsilon);
  // Straight entry: when a shared donor is among the rest, the connection that brings more than a lane keeps
  // its lanes and runs straight into the port; the rest side-loads onto its far lane. The consumer's arms drain the near lane first, so whatever the far
  // lane carries is taken only as the near lane falls short: the rest gets exactly its share and cannot overdraw a
  // shared producer, as long as the main's far lane and the rest fit one lane.
  const lanes = main && catalog && main.rate <= capacity + epsilon ? soleSourceLanes(main, catalog) : undefined;
  if (main && lanes && lanes[0] + lanes[1] > epsilon) {
    const scaled = lanes.map((lane) => main.rate * lane / (lanes[0] + lanes[1]));
    const near = endpoint.home && portNearLane(endpoint.home.spatial, endpoint.home.local, catalog!);
    const far: LaneIndex = near === undefined ? (scaled[0]! <= scaled[1]! ? 0 : 1) : near === 0 ? 1 : 0;
    const rest = ordered.filter((lane) => lane !== main);
    // Only a shared donor can overdraw through a balancer; merges of drained connections keep the balancer.
    if (rest.some((lane) => isDonor(lane, endpoint, priorityConsumers)) && scaled.every((lane) => lane <= half + epsilon)
      && scaled[far]! + sum(rest) <= half + epsilon) {
      return { kind: 'straight', main, lane: far, rest };
    }
  }
  if (main && balance) return { kind: 'balancer', main, rest: ordered.filter((lane) => lane !== main) };
  const near: BeltLane[] = [];
  const far: BeltLane[] = [];
  let room = half;
  for (const lane of ordered) {
    if (room <= epsilon) far.push(lane);
    else if (lane.rate <= room + epsilon) {
      near.push(lane);
      room -= lane.rate;
    } else {
      const rest: BeltLane = { from: lane.from, to: lane.to, resource: lane.resource, rate: lane.rate - room };
      lane.rate = room;
      room = 0;
      for (const list of [belts, lane.from.connections, endpoint.connections]) list.splice(list.indexOf(lane) + 1, 0, rest);
      near.push(lane);
      far.push(rest);
    }
  }
  return { kind: 'tee', groups: [near, far] };
}

/**
 * Builds the entry of a wide merge on the port's stem.
 * - `tee`: the stem ends in a T; the near-lane group arrives from the side that loads the near lane, the other group
 *   from the opposite side.
 * - `balancer`: a splitter behind the T; its half behind the stem bends to the far side, the other runs straight, and
 *   both side-load onto the T.
 * A group of several connections ends in its own staircase.
 */
function prepareWideMerge(corridor: CompactCorridor, endpoint: Endpoint, plan: WideMerge, splitter: string, belt: string,
  flip: boolean, priorityConsumers?: ReadonlySet<string>): boolean {
  const { port, home } = endpoint;
  const outward = port.side;
  const inward = oppositeDirection[outward];
  const index = directions.indexOf(outward);
  const sides = [directions[(index + 1) % 4]!, directions[(index + 3) % 4]!];
  if (flip) sides.reverse();
  const nearLane = home && portNearLane(home.spatial, home.local, corridor.catalog);
  // A belt that arrives from `side` moves towards the opposite side and loads the lane on its own side of the stem.
  if (plan.kind === 'tee' && nearLane !== undefined && laneFromSide(oppositeDirection[sides[0]!], inward) !== nearLane) sides.reverse();
  const opening = corridor.key(move(port, outward));
  type Part = Point & { dir: CardinalDir };
  // Every tile is free for this port; no belt placed earlier feeds the entry and the entry feeds none.
  const usable = (parts: readonly Part[], slots: readonly Point[]) => {
    const tiles = [...parts, ...slots];
    return new Set(tiles.map(corridor.key)).size === tiles.length
      && tiles.every((point) => corridor.inside(point, 1) && corridor.claimable(point, endpoint)
        && (corridor.key(point) === opening || !corridor.hasBlockBeltOpening(point)))
      && parts.every((part) => !corridor.fedByBelt(part) && !corridor.hasBelt(move(part, part.dir)));
  };
  const land = (group: readonly BeltLane[], entry: BlockPort) => {
    const yieldIndex = group.reduce((found, lane, at) => isDonor(lane, endpoint, priorityConsumers) ? at : found, -1);
    const mouths = prepareJunction(corridor, endpoint, splitter, belt, flip, yieldIndex, entry, group);
    for (const [at, lane] of group.entries()) lane.target = mouths[at]!;
  };
  const variants = plan.kind === 'tee' ? [sides] : [sides, [...sides].reverse()];
  for (let depth = 1; depth <= 8; depth++) for (const [side, across] of variants as CardinalDir[][]) {
    const stem = Array.from({ length: depth }, (_, step) => ({ ...move(port, outward, step + 1), dir: inward }));
    const tee = stem.at(-1)!;
    const behind = move(tee, outward);
    const mark = corridor.mark();
    try {
      if (plan.kind === 'straight') {
        // The rest arrives from the side whose belt loads the main's far lane; the main enters from behind.
        if (laneFromSide(oppositeDirection[side!], inward) !== plan.lane) continue;
        const slots = [behind, ...(plan.rest.length ? [move(tee, side!)] : [])];
        if (!usable(stem, slots)) continue;
        for (const { dir, ...point } of stem) corridor.putBelt({ ...point, prototypeId: belt, dir }, port.resourceId);
        for (const point of slots) corridor.reserve(point, endpoint);
        land([plan.main], { ...port, tx: tee.tx, ty: tee.ty, side: outward });
        if (plan.rest.length) land(plan.rest, { ...port, tx: tee.tx, ty: tee.ty, side: side! });
        return true;
      }
      if (plan.kind === 'tee') {
        const slots = [move(tee, side!), move(tee, across!)];
        if (!usable(stem, slots) || corridor.hasBelt(behind)) continue;
        for (const { dir, ...point } of stem) corridor.putBelt({ ...point, prototypeId: belt, dir }, port.resourceId);
        for (const point of slots) corridor.reserve(point, endpoint);
        land(plan.groups[0], { ...port, tx: tee.tx, ty: tee.ty, side: side! });
        land(plan.groups[1], { ...port, tx: tee.tx, ty: tee.ty, side: across! });
        return true;
      }
      const lead = move(behind, side!);
      const halves = [move(behind, outward), move(lead, outward)];
      const parts: Part[] = [
        ...stem, { ...move(tee, side!), dir: across! }, { ...move(tee, across!), dir: side! },
        { ...lead, dir: inward }, { ...behind, dir: across! }, { ...move(behind, across!), dir: inward },
        ...halves.map((point) => ({ ...point, dir: inward }))
      ];
      const slots = halves.map((point) => move(point, outward));
      if (!usable(parts, plan.rest.length ? slots : [])) continue;
      // The splitter takes the drained input first, as a plain merge would.
      const along = directions.indexOf(inward);
      const left = directions[(along + 3) % 4]!;
      const drained = [[plan.main], plan.rest].map((group) => group.length > 0 && group.every((lane) => !isDonor(lane, endpoint, priorityConsumers)));
      for (const mainHalf of [0, 1]) {
        if (!plan.rest.length && !usable(parts, [slots[mainHalf]!])) continue;
        const first = drained[0] !== drained[1] ? (drained[0] ? mainHalf : 1 - mainHalf) : undefined;
        const priority = first === undefined ? undefined : (first === 1) === (side === left) ? 'left' : 'right';
        for (const { dir, ...point } of parts.slice(0, -2)) corridor.putBelt({ ...point, prototypeId: belt, dir }, port.resourceId);
        corridor.putBelt({ tx: Math.min(halves[0]!.tx, halves[1]!.tx), ty: Math.min(halves[0]!.ty, halves[1]!.ty),
          prototypeId: splitter, dir: inward, ...(priority && { splitterInputPriority: priority }) }, port.resourceId);
        for (const point of plan.rest.length ? slots : [slots[mainHalf]!]) corridor.reserve(point, endpoint);
        land([plan.main], { ...port, tx: halves[mainHalf]!.tx, ty: halves[mainHalf]!.ty });
        if (plan.rest.length) land(plan.rest, { ...port, tx: halves[1 - mainHalf]!.tx, ty: halves[1 - mainHalf]!.ty });
        return true;
      }
    } catch (error) {
      if (!(error instanceof CompactRoutingError)) throw error;
      corridor.rewind(mark);
    }
  }
  return false;
}

/**
 * A block output that feeds several single-lane consumers becomes one trunk with splitter taps instead of a fan of
 * parallel lanes. Consumers are visited by nearest neighbour from the producer; the summed rate never exceeds one belt.
 */
/**
 * A producer whose whole output of an item goes to several ports of one consumer block reaches that block
 * by one belt that splits in front of its ports. A split at the producer would fill the first branch to the brim
 * before the next one gets anything, which over a long route and a small surplus takes hours; next to the block the
 * branches are a few tiles long. The rows of one block share the belt by back pressure, so the taps carry no output
 * priority.
 */
function splitAtBlock(endpoint: Endpoint, capacity: number): void {
  const { port, connections } = endpoint;
  if (port.kind !== 'item' || port.direction !== 'out' || connections.length < 2) return;
  const block = connections[0]!.to.blockId;
  if (external.has(block) || connections.some(({ from, to }) => from !== endpoint || to.blockId !== block || to.connections.length !== 1)) return;
  if (connections.reduce((sum, { rate }) => sum + rate, 0) > capacity + epsilon) return;
  if (!endpoint.chain) chainProducer(endpoint, capacity);
  endpoint.blockSplit = !!endpoint.chain;
}

function chainProducer(endpoint: Endpoint, capacity: number, priorityConsumers?: ReadonlySet<string>): void {
  const { port, connections } = endpoint;
  if (port.kind !== 'item' || port.direction !== 'out' || connections.length < 2) return;
  if (connections.some(({ from, to }) => from !== endpoint || external.has(to.blockId) || to.connections.length !== 1)) return;
  if (connections.reduce((sum, { rate }) => sum + rate, 0) > capacity + epsilon) return;
  const isPriority = (item: Endpoint) => !!priorityConsumers?.has(`${item.blockId}:${port.resourceId}`);
  const pending = connections.map(({ to }) => to);
  const chain: Endpoint[] = [];
  let from: Point = port;
  while (pending.length) {
    const priorityPending = pending.filter(isPriority);
    const pool = priorityPending.length ? priorityPending : pending;
    const next = pool.reduce((best, item) => distance(item.port, from) < distance(best.port, from) ? item : best);
    pending.splice(pending.indexOf(next), 1);
    chain.push(next);
    from = next.port;
  }
  endpoint.chain = chain;
}

/** Preferred side of a boundary port, or any of several sides (a replication module keeps its ports off two sides). */
export type PortSides = CardinalDir | readonly CardinalDir[];

export function prepareFlows(
  corridor: CompactCorridor, plan: FactoryPlanIR, capacity: number, belt: string, splitter: string, flip: boolean,
  trunked = true, matchGeometry = false, consolidate = false, splitAtBlocks = false,
  portSides?: ReadonlyMap<string, PortSides>, priorityConsumers?: ReadonlySet<string>
): CompactFlows {
  const { endpoints, belts, fluids } = buildFlows(corridor.layout, plan, capacity, trunked, matchGeometry, consolidate);
  const internal = endpoints.filter(({ blockId }) => !external.has(blockId));
  for (const endpoint of internal) {
    const { port } = endpoint;
    endpoint.first = pointMouth(port);
    if (!corridor.reserve(adjacent(port), endpoint)) throw unavailable(`Blocked port ${port.id}`, port);
  }
  const edge = perimeter(corridor);
  for (const endpoint of endpoints.filter(({ blockId }) => external.has(blockId))) {
    const { port } = endpoint;
    const peers = port.kind === 'fluid' ? [...fluids.get(port.resourceId)!].filter(({ blockId }) => !external.has(blockId))
      : endpoint.chain ? endpoint.chain.slice(0, 1) : endpoint.connections.map(({ from, to }) => from === endpoint ? to : from);
    // A workshop's boundary port prefers the side that faces its partners on the top level.
    // Keyed by the outside end of the link: `RAW_INPUT:<item>` for inputs, `FINAL_OUTPUT:<item>` for outputs.
    const preferred = portSides?.get(`${endpoint.blockId}:${port.resourceId}`);
    const allowed = typeof preferred === 'string' ? [preferred] : preferred;
    const away = corridor.layout.width + corridor.layout.height;
    const fits = (cell: Point & { side: CardinalDir }) => {
      const inside = move(cell, oppositeDirection[cell.side]);
      return corridor.free(cell) && corridor.free(inside)
        && (port.kind === 'item' || corridor.fluidFits(cell, port.resourceId, directions)
          && corridor.fluidFits(inside, port.resourceId, directions));
    };
    // The cheapest cell that fits; of equal ones, the first in the order of the perimeter.
    let choice: (Point & { side: CardinalDir }) | undefined;
    let cheapest = Infinity;
    for (const cell of edge) {
      let cost = 0;
      for (const { port: end } of peers) cost += distance(cell, end) + (end.side === cell.side ? 0 : 2);
      if (allowed && !allowed.includes(cell.side)) cost += away * Math.max(1, peers.length);
      if (cost >= cheapest || !fits(cell)) continue;
      choice = cell;
      cheapest = cost;
    }
    if (!choice) throw unavailable(`No exterior access for ${port.resourceId}`);
    const { tx, ty, side } = choice;
    // The logical source/sink roles at the edge invert when viewed from inside the routing channel.
    endpoint.port = { ...port, tx, ty, side, direction: port.direction === 'out' ? 'in' : 'out' };
    endpoint.first = pointMouth(endpoint.port);
    const inside = move(choice, oppositeDirection[side]);
    corridor.reserve(inside, endpoint);
    if (port.kind === 'item') corridor.putBelt({ tx, ty, prototypeId: belt, dir: endpoint.first.direction }, port.resourceId);
    else corridor.putPipe(choice, port.resourceId);
  }
  const wide = new Map(internal.filter((endpoint) => isWideMerge(endpoint, capacity))
    .map((endpoint) => [endpoint, planWideMerge(endpoint, capacity, belts, !flip, corridor.catalog, priorityConsumers)] as const));
  if (trunked) for (const endpoint of internal) chainProducer(endpoint, capacity, priorityConsumers);
  if (splitAtBlocks) for (const endpoint of internal) splitAtBlock(endpoint, capacity);
  const trunks: TrunkPlan[] = [];
  for (const endpoint of endpoints.filter(({ chain }) => chain)) {
    const chain = endpoint.chain!;
    const mark = corridor.mark();
    const taps: Tap[] = [];
    for (const consumer of chain.slice(0, -1)) {
      const tap = placeTap(corridor, consumer.port, consumer, endpoint, consumer.port.resourceId, splitter, belt, flip,
        !endpoint.blockSplit);
      if (tap) taps.push(tap);
      else if (endpoint.blockSplit) break;
      else throw unavailable(`No room for a ${consumer.port.resourceId} trunk tap at ${consumer.port.id}`, consumer.port);
    }
    if (taps.length < chain.length - 1) {
      // No room in front of the block: the producer splits as before.
      corridor.rewind(mark);
      delete endpoint.chain;
      delete endpoint.blockSplit;
      continue;
    }
    const last = chain.at(-1)!;
    trunks.push({ owner: endpoint, resource: endpoint.port.resourceId, source: endpoint.first!, taps,
      last: { owner: last, mouth: last.first! } });
    for (const lane of endpoint.connections) lane.routed = true;
  }
  const items = endpoints.filter(({ port, connections, chain }) => port.kind === 'item' && connections.length && !chain);
  for (const endpoint of items) {
    const rank = (lane: BeltLane) => lane.to.blockId === 'SURPLUS_OUTPUT' ? 2
      : priorityConsumers?.has(`${lane.to.blockId}:${endpoint.port.resourceId}`) ? 0 : 1;
    endpoint.connections.sort((a, b) => (a.from === endpoint ? rank(a) - rank(b)
      : Number(a.to.blockId === 'SURPLUS_OUTPUT') - Number(b.to.blockId === 'SURPLUS_OUTPUT') || Number(isByproduct(b)) - Number(isByproduct(a))));
  }
  // Plain junctions first: the T of a wide merge can sit further out on its stem when a neighbour needs the room.
  for (const endpoint of [...items.filter((item) => !wide.has(item)), ...items.filter((item) => wide.has(item))]) {
    const groups = wide.get(endpoint);
    if (groups) {
      if (!prepareWideMerge(corridor, endpoint, groups, splitter, belt, flip, priorityConsumers)) {
        throw unavailable(`No room for a ${endpoint.port.resourceId} lane merge at ${endpoint.port.id}`, endpoint.port);
      }
      continue;
    }
    const yieldIndex = endpoint.connections[0]!.from === endpoint
      ? endpoint.connections.indexOf(sourceTail(endpoint, priorityConsumers))
      : endpoint.connections.reduce((found, lane, index) => isDonor(lane, endpoint, priorityConsumers) ? index : found, -1);
    const mouths = prepareJunction(corridor, endpoint, splitter, belt, flip, yieldIndex);
    for (const [index, lane] of endpoint.connections.entries()) {
      if (lane.from === endpoint) lane.source = mouths[index]!;
      else lane.target = mouths[index]!;
    }
  }
  return { belts, fluids, trunks, ports: endpoints.filter(({ blockId }) => external.has(blockId)).map(({ port }) => port) };
}

export function beltRequests(flows: CompactFlows, shortestFirst: boolean, corridor?: CompactCorridor): NetRequest[] {
  const length = (lane: BeltLane) => lane.routed ? 0 : distance(lane.source!, lane.target!);
  const group = (lane: BeltLane) => `${lane.from.blockId}>${lane.to.blockId}:${lane.resource}`;
  const span = new Map<string, number>();
  for (const lane of flows.belts) span.set(group(lane), Math.max(span.get(group(lane)) ?? 0, length(lane)));
  const rank = (lane: BeltLane) => shortestFirst ? span.get(group(lane))! : -span.get(group(lane))!;
  const order = new Map(flows.belts.map((lane, index) => [lane, index]));
  // Lanes of one bundle stay consecutive so followers can hug the leader's path.
  const pending = flows.belts.filter(({ routed }) => !routed);
  const mouths = pending.flatMap(({ source, target }) => [source!, target!]);
  const density = (mouth: Mouth) => mouths.filter((other) => other.direction === mouth.direction
    && distance(mouth, other) <= 3).length;
  const burden = new Map<string, number>();
  if (corridor) for (const lane of pending) {
    const strength = Math.max(density(lane.source!), density(lane.target!));
    burden.set(group(lane), Math.max(burden.get(group(lane)) ?? 0, strength));
  }
  const belts = pending.sort((a, b) => (burden.get(group(b)) ?? 0) - (burden.get(group(a)) ?? 0)
    || rank(a) - rank(b) || group(a).localeCompare(group(b))
    || (shortestFirst ? length(a) - length(b) : length(b) - length(a)) || order.get(a)! - order.get(b)!);
  return belts.map((lane) => {
    const { source, target, from, to, resource } = lane;
    const request: NetRequest = { order: order.get(lane)!, kind: 'item', resource, sources: [source!], targets: [target!],
      owners: [from, to], group: group(lane), ripable: true };
    if (corridor) {
      const protect = (mouth: Mouth, dir: CardinalDir, endpoint: Endpoint) => {
        const exterior = external.has(endpoint.blockId);
        const neighbors = density(mouth);
        if (exterior || neighbors > 1) {
          // Give neighboring lanes different landing depths without occupying a whole channel.
          const reach = 1 + (mouth.tx + mouth.ty) % 2;
          corridor.reserveEscape(mouth, dir, exterior ? 2 : reach, request);
        }
      };
      protect(source!, source!.direction, from);
      protect(target!, oppositeDirection[target!.direction], to);
    }
    return request;
  });
}

export function routeBelts(router: CompactRouter, flows: CompactFlows, requests: readonly NetRequest[]): RouteAudit[] {
  for (const request of requests) {
    const { from, to } = flows.belts[request.order]!;
    if (!router.place(request)) throw unavailable(`Cannot route ${request.resource} from ${from.port.id} to ${to.port.id}`, from.port, to.port);
  }
  return flows.belts.map(({ from, to, rate }) => ({ source: from.port, target: to.port, rate }));
}

export function reserveFluidEscapes(corridor: CompactCorridor, flows: CompactFlows): void {
  for (const group of flows.fluids.values()) for (const { port, blockId } of group) {
    if (!external.has(blockId)) continue;
    corridor.reserveEscape(pointMouth(port), oppositeDirection[port.side], 2, group);
  }
}

export function routeFluids(corridor: CompactCorridor, router: CompactRouter, flows: CompactFlows, reverse: boolean,
  protectEscapes = false): void {
  const groups = [...flows.fluids].sort((a, b) => b[1].size - a[1].size);
  if (reverse) groups.reverse();
  for (const [resource, group] of groups) {
    for (const endpoint of group) {
      const { port } = endpoint;
      const point = move(port, external.has(endpoint.blockId) ? oppositeDirection[port.side] : port.side);
      if (!corridor.fluidFits(point, resource, directions)) throw unavailable(`Cannot isolate the ${resource} mouth at ${port.id}`, port);
      corridor.putPipe(point, resource);
      endpoint.first = { ...point, direction: port.side };
    }
  }
  for (const [resource, group] of groups) {
    const owner = protectEscapes ? group : undefined;
    const endpoints = [...group];
    const starts: Point[] = [endpoints.shift()!.first!];
    while (endpoints.length) {
      const sources = starts.flatMap((point) => directions.filter((direction) => corridor.free(move(point, direction), owner))
        .map((direction) => ({ ...point, direction })));
      const nearest = (end: Endpoint) => Math.min(...starts.map((start) => distance(start, end.first!)));
      endpoints.sort((a, b) => nearest(a) - nearest(b));
      const chosen = endpoints.find((end) => {
        if (nearest(end) === 1) return true;
        const targets = directions.filter((direction) => corridor.free(move(end.first!, oppositeDirection[direction]), owner))
          .map((direction) => ({ ...end.first!, direction }));
        return router.place({ order: 0, kind: 'fluid', resource, sources, targets, owners: [], ripable: false,
          ...(owner && { escapeOwner: owner }) });
      });
      if (!chosen) throw unavailable(`Cannot join all ${resource} pipes`);
      endpoints.splice(endpoints.indexOf(chosen), 1);
      const deferred = new Set(endpoints.map(({ first }) => corridor.key(first!)));
      starts.splice(0, starts.length, ...corridor.surfacePipes(resource).filter((point) =>
        !deferred.has(corridor.key(point)) && (point.tx > 0 && point.ty > 0
          && point.tx < corridor.layout.width - 1 && point.ty < corridor.layout.height - 1)));
    }
    if (owner) corridor.releaseEscape(owner);
  }
}
