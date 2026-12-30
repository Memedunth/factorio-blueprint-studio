import type { BlockPort, IGameDataCatalog, IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { asCompactBlueprint } from '../assemblers/compactBlueprint.js';
import { detectBeltRateLimits } from '../assemblers/mainBus/rateLimiter.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { hasSpoilageBuffer } from './spoilageTransfers.js';
import { solveSteadyState, steadyStateOf, steadyStateShortfalls } from './steadyStateRule.js';
import type { MachineState, SteadyStateSolution } from './steadyStateRule.js';
import type { ValidatorKernel } from './validatorKernel.js';
import { warmupSlowMessage } from './validatorMessages.js';

/**
 * Items one lane of a belt tile holds when packed: a constant of belt geometry, not a speed (8 per tile, as
 * `beltItemsPerTile` of the catalog generator). Underground hidden tiles hold the same.
 */
const itemsPerLaneTile = 4;
/**
 * Game seconds: half the stand's 2 h warmup. On `utility-science-pack` 1/s the model gave 10 251 s for the
 * processing-unit split (a surplus of 0.013/s; the game: 0.012/s and 2-6 h to plan); a sulfur split the stand passes
 * within its warmup (`chemical-science-pack` 82×73) gives 2 717 s.
 */
export const defaultWarmupLimitSec = 3600;
/**
 * A transient deficit counts when it takes at least this share of what its consumers get in the steady state.
 * Tighter than the stand's 2.5 %: the stand measured −2.8 % at the output for a modelled 4.8 % on one of three rows.
 */
const deficitShare = 0.01;
const eps = 1e-7;

/** One reason the factory starts below plan, with the time it lasts. */
export interface WarmupFinding {
  /** `split`: a splitter without output priority; `priority`: a branch of a priority splitter; `overdraw`: a producer. */
  kind: 'split' | 'priority' | 'overdraw';
  /** A split in front of a block (both branches end at input ports of one block for one item), judged by plan. */
  inFront?: boolean;
  itemId: string;
  /** Game seconds until the buffer that ends it is packed. */
  seconds: number;
  /** Items/s that go into that buffer instead of to consumers. */
  excess: number;
  /** `excess` as a share of what the starved consumers get in the steady state. */
  share: number;
  /** Items the buffer holds. */
  capacity: number;
  entity: { id: number; tx: number; ty: number };
  /** The branch of a split that fills. */
  half?: 0 | 1;
  /** Items/s the plan sends down that branch (a split in front of a block). */
  planned?: number;
}

/**
 * Time to reach plan. `SteadyStateOverdrawRule` checks the state a factory settles in, not how long it takes to get
 * there; in the game a valid factory can run below plan for hours while belts fill. The rule reads the steady state
 * (`steadyStateOf`, shared with that rule) and checks the two mechanisms measured on the stand
 * (`utility-science-pack` 1/s):
 *
 * - **Splitter.** While both branches are empty, a splitter sends a branch all of a lane (output priority) or half of
 *   it (no priority). A branch that gets more than its steady flow fills up: every packed lane below it must be full
 *   before the splitter overflows to the other branch, which is short by that excess until then.
 * - **Overdraw.** A producer held back by backpressure in the steady state runs at the rate its inputs allow until
 *   its packed output lanes are full, and meanwhile draws that much more of each input. Where the producers upstream
 *   of it have no headroom and no input port feeds it, the extra is taken from its competitors.
 *
 * The time of each is the packed capacity over the excess. Only the split without output priority is checked against
 * the stand, so only it is an error (`WARMUP_SLOW`), when its deficit is at least `deficitShare` of what the starved
 * branch gets and it lasts longer than `limitSec`. Priority branches and overdraw are reported by `warmupFindings` for
 * diagnostics only: on blueprints that reach plan on the stand within its warmup (the 60 SPM and labs + silo buses,
 * `processing-unit` 2/s yellow) they give hours, so their model is not calibrated. Fluids, machine buffers, travel time
 * and the order in which buffers fill are not modelled.
 */
export class WarmupTimeRule implements IValidationRule {
  readonly code = 'WARMUP_SLOW';

  /** `kernel` runs the rule on an optional backend (crates/validators/src/warmup.rs). */
  constructor(private readonly limitSec = defaultWarmupLimitSec, private readonly kernel?: ValidatorKernel) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    return (hasSpoilageBuffer(bp, catalog) ? undefined : this.kernel?.warmup(bp, catalog, this.limitSec)) ?? this.analyse(bp, catalog);
  }

  private analyse(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    // Only the split in front of a block is checked against the stand; most blueprints have none, and then the
    // steady state is not solved at all.
    return slowSplits(bp, catalog, this.limitSec)
      .map(({ itemId, seconds, excess, share, capacity, entity }) => ({
        code: this.code,
        severity: 'error',
        blockId: bp.id,
        message: warmupSlowMessage(entity.tx, entity.ty, excess, itemId, share, capacity, seconds, this.limitSec),
        entityIds: [entity.id],
        tile: { tx: entity.tx, ty: entity.ty }
      }));
  }
}

/** The splits in front of blocks that starve one branch for longer than `limitSec` while the other fills. */
export function slowSplits(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, limitSec = defaultWarmupLimitSec): WarmupFinding[] {
  if (!hasSplitInFrontOfBlock(bp, catalog)) return [];
  return warmupFindings(bp, catalog, { quick: true })
    .filter(({ kind, inFront, seconds, share }) => kind === 'split' && inFront && seconds > limitSec && share >= deficitShare);
}

/**
 * Every transient deficit of a blueprint, slowest first; empty when there is no steady state to start from. `quick`
 * (what the rule uses): splits in front of blocks only, which need no steady state — their supply and intake come from
 * the plan and the machines, the belts they fill from one pass at planned rates (no iteration).
 */
export function warmupFindings(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, { quick = false } = {}): WarmupFinding[] {
  const steady = quick ? solveSteadyState(bp, catalog, { maxIterations: 0 }) : steadyStateOf(bp, catalog);
  if (!steady || (!quick && steadyStateShortfalls(bp, steady).length)) return [];
  const packed = packedLanes(steady);
  const tiles = chainTiles(steady);
  const capacityBelow = (starts: readonly LaneNode[], itemId: string) => {
    let total = 0;
    const seen = new Set<LaneNode>();
    const stack = [...starts];
    while (stack.length) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      for (const lane of [0, 1] as const) {
        if (packed.get(node)?.[lane].has(itemId)) total += itemsPerLaneTile * (tiles.get(node) ?? 1);
      }
      for (const edge of steady.outgoing.get(node) ?? []) stack.push(edge.to);
    }
    return total;
  };
  const findings: WarmupFinding[] = [];
  const limited = detectBeltRateLimits(bp.entities, bp.wires);
  /** Lanes that carry the item from `start` down to the first rate limiter (inclusive): what a branch fills. */
  const carryingBelow = (start: LaneNode, itemId: string) => {
    let total = 0;
    const seen = new Set<LaneNode>();
    const stack = [start];
    while (stack.length) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      const arrival = steady.arrivals.get(node);
      for (const lane of [0, 1] as const) if ((arrival?.[lane].get(itemId) ?? 0) > eps) total += itemsPerLaneTile * (tiles.get(node) ?? 1);
      if (limited.has(node.entity.id)) continue;
      for (const edge of steady.outgoing.get(node) ?? []) stack.push(edge.to);
    }
    return total;
  };
  /**
   * What the consumers of an item below `start` can take at full speed, down to the first rate limiter (which passes
   * at most its own rate): the branch of a split fills when half the supply is more than this.
   */
  const intakeBelow = (start: LaneNode, itemId: string) => {
    let total = 0;
    const seen = new Set<LaneNode>();
    const consumers = new Set<MachineState>();
    const stack = [start];
    while (stack.length) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      for (const { consumer } of steady.pickups.get(node) ?? []) {
        if (consumer.inCap.has(itemId) && !consumers.has(consumer)) {
          consumers.add(consumer);
          total += consumer.inCap.get(itemId)!;
        }
      }
      const rate = limited.get(node.entity.id);
      if (rate !== undefined) {
        total += rate;
        continue;
      }
      for (const edge of steady.outgoing.get(node) ?? []) stack.push(edge.to);
    }
    return total;
  };
  const blockPorts = blockInputPorts(bp);
  const rawOut = new Map<LaneNode, LaneEdge[]>();
  for (const edge of steady.network.edges) (rawOut.get(edge.from) ?? rawOut.set(edge.from, []).get(edge.from)!).push(edge);

  for (const node of steady.order) {
    if (node.kind !== 'splitter' || node.entity.splitterFilterItemId !== undefined) continue;
    const branches = [0, 1].map((half) => (steady.outgoing.get(node) ?? []).find((edge) => edge.half === half));
    if (!branches[0] || !branches[1]) continue;
    // Branches that meet again (balancers, lane merges) share their buffers: only a split into two separate ends fills.
    const below = branches.map((edge) => downstream(steady, edge!.to));
    if ([...below[0]!].some((n) => below[1]!.has(n))) continue;
    const priority = node.entity.splitterOutputPriority === 'left' ? 0 : node.entity.splitterOutputPriority === 'right' ? 1 : undefined;
    // A split in front of a block (both branches end at input ports of one block for one item): the supply is the
    // ports' planned total (the modelled upstream can run above plan), a branch takes at most what its machines can at
    // full speed, and the other branch needs its ports' plan. Any other split: the steady flows.
    const ends = priority === undefined ? [0, 1].map((half) => {
      const first = rawOut.get(node)?.find((edge) => edge.half === half);
      return first ? portsReached(rawOut, first.to, blockPorts) : undefined;
    }) : [undefined, undefined];
    const planned = ends[0] && ends[1] && sameBlockItem([...ends[0], ...ends[1]])
      ? ends.map((end) => [...end!].reduce((sum, { port }) => sum + port.ratePerSecond, 0)) : undefined;
    for (const itemId of planned ? [ends[0]![0]!.port.resourceId] : itemsOn(steady.arrivals.get(node))) {
      const flow = planned ?? branches.map((edge) => itemFlow(steady.usedOnEdge.get(edge!), itemId));
      const total = planned ? planned[0]! + planned[1]! : itemFlow(steady.arrivals.get(node), itemId);
      if (quick && !planned) continue;
      for (const half of [0, 1] as const) {
        const offer = priority === undefined ? total / 2 : priority === half ? total : 0;
        const excess = offer - (planned ? intakeBelow(branches[half]!.to, itemId) : flow[half]!);
        const other = flow[1 - half]!;
        if (excess <= eps || other <= eps) continue;
        const capacity = planned ? carryingBelow(branches[half]!.to, itemId) : capacityBelow([branches[half]!.to], itemId);
        if (capacity <= 0) continue;
        findings.push({ kind: priority === undefined ? 'split' : 'priority', inFront: !!planned, itemId, seconds: capacity / excess,
          excess, share: excess / other, capacity, entity: node.entity, half,
          ...(planned && { planned: planned[half]! }) });
      }
    }
  }

  if (quick) return findings.sort((a, b) => b.seconds - a.seconds || a.entity.id - b.entity.id || a.itemId.localeCompare(b.itemId));
  const fromPorts = itemsFromPorts(steady);
  for (const machine of steady.machines.values()) {
    if (machine.retains || !machine.outCap.size) continue;
    const rate = steady.rates.get(machine) ?? 0;
    const extra = machine.inUtil - rate;
    if (extra <= eps) continue;
    const drops = steady.drops.get(machine) ?? [];
    let seconds = Infinity;
    let capacity = 0;
    for (const [itemId, cap] of machine.outCap) {
      const room = capacityBelow(drops.map(({ node }) => node), itemId);
      if (room <= 0) continue;
      const time = room / (extra * cap);
      if (time < seconds) [seconds, capacity] = [time, room];
    }
    if (seconds === Infinity) continue;
    for (const [itemId, cap] of machine.inCap) {
      const pickups = pickupNodes(steady, machine, itemId);
      if (!pickups.length || pickups.some((node) => fromPorts.get(node)?.has(itemId))) continue;
      const taken = extra * cap - steady.headroom(machine, itemId);
      if (taken <= eps) continue;
      const others = Math.max(eps, pickups.reduce((sum, node) => sum + itemFlow(steady.arrivals.get(node), itemId), 0) - rate * cap);
      findings.push({ kind: 'overdraw', itemId, seconds, excess: taken, share: taken / others, capacity, entity: machine.entity });
    }
  }
  return findings.sort((a, b) => b.seconds - a.seconds || a.entity.id - b.entity.id || a.itemId.localeCompare(b.itemId));
}

function downstream(steady: SteadyStateSolution, start: LaneNode): Set<LaneNode> {
  const seen = new Set<LaneNode>();
  const stack = [start];
  while (stack.length) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const edge of steady.outgoing.get(node) ?? []) stack.push(edge.to);
  }
  return seen;
}

/** Whether a splitter without priority or filter splits one item between input ports of one block. */
function hasSplitInFrontOfBlock(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
  const ports = blockInputPorts(bp);
  if (!ports.size) return false;
  const { nodes, edges } = buildLaneNetwork(bp, catalog);
  const rawOut = new Map<LaneNode, LaneEdge[]>();
  for (const edge of edges) (rawOut.get(edge.from) ?? rawOut.set(edge.from, []).get(edge.from)!).push(edge);
  return nodes.some((node) => {
    if (node.kind !== 'splitter' || node.entity.splitterOutputPriority || node.entity.splitterFilterItemId) return false;
    const ends = [0, 1].map((half) => {
      const first = rawOut.get(node)?.find((edge) => edge.half === half);
      return first ? portsReached(rawOut, first.to, ports) : undefined;
    });
    return !!ends[0] && !!ends[1] && sameBlockItem([...ends[0], ...ends[1]]);
  });
}

/** Item input ports of the blocks of a composed factory by tile (the port tile and the one outside it). */
function blockInputPorts(bp: SpatialBlueprintIR): Map<string, { blockId: string; port: BlockPort }> {
  const ports = new Map<string, { blockId: string; port: BlockPort }>();
  for (const block of asCompactBlueprint(bp)?.composition.blocks ?? []) {
    for (const port of block.ports) {
      if (port.kind !== 'item' || port.direction !== 'in') continue;
      const [dx, dy] = directionStep[port.side];
      ports.set(`${port.tx},${port.ty}`, { blockId: block.id, port });
      ports.set(`${port.tx + dx},${port.ty + dy}`, { blockId: block.id, port });
    }
  }
  return ports;
}

/** The block ports a branch ends at (through splitters without priority or filter), or `undefined` if it goes elsewhere. */
function portsReached(rawOut: ReadonlyMap<LaneNode, readonly LaneEdge[]>, start: LaneNode,
  ports: ReadonlyMap<string, { blockId: string; port: BlockPort }>) {
  if (!ports.size) return undefined;
  const found = new Map<string, { blockId: string; port: BlockPort }>();
  const seen = new Set<LaneNode>();
  const stack = [start];
  while (stack.length) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    const hit = ports.get(`${node.entity.tx},${node.entity.ty}`);
    if (hit) {
      found.set(hit.port.id, hit);
      continue;
    }
    if (node.kind === 'splitter' && (node.entity.splitterOutputPriority || node.entity.splitterFilterItemId)) return undefined;
    const next = rawOut.get(node) ?? [];
    if (!next.length) return undefined;
    for (const edge of next) stack.push(edge.to);
  }
  return found.size ? [...found.values()] : undefined;
}

const sameBlockItem = (ends: ReadonlyArray<{ blockId: string; port: BlockPort }>) =>
  new Set(ends.map(({ blockId }) => blockId)).size === 1 && new Set(ends.map(({ port }) => port.resourceId)).size === 1;

type LaneRates = readonly [ReadonlyMap<string, number>, ReadonlyMap<string, number>];

const itemFlow = (lanes: LaneRates | undefined, itemId: string) => (lanes?.[0].get(itemId) ?? 0) + (lanes?.[1].get(itemId) ?? 0);

function itemsOn(lanes: LaneRates | undefined): string[] {
  const items = new Set<string>();
  for (const lane of lanes ?? []) for (const [itemId, rate] of lane) if (rate > eps) items.add(itemId);
  return [...items].sort();
}

/** Lanes whose items stop in the steady state (more arrives than moves on): the belts that have to fill. */
function packedLanes(steady: SteadyStateSolution): Map<LaneNode, [Set<string>, Set<string>]> {
  const result = new Map<LaneNode, [Set<string>, Set<string>]>();
  for (const node of steady.order) {
    const arrival = steady.arrivals.get(node);
    const used = steady.used.get(node);
    if (!arrival) continue;
    for (const lane of [0, 1] as LaneIndex[]) {
      for (const [itemId, rate] of arrival[lane]) {
        if (rate - (used?.[lane].get(itemId) ?? 0) <= eps) continue;
        const sets = result.get(node) ?? result.set(node, [new Set(), new Set()]).get(node)!;
        sets[lane].add(itemId);
      }
    }
  }
  return result;
}

function pickupNodes(steady: SteadyStateSolution, machine: MachineState, itemId: string): LaneNode[] {
  return steady.order.filter((node) => steady.pickups.get(node)?.some(({ consumer }) => consumer === machine)
    && itemFlow(steady.arrivals.get(node), itemId) > eps);
}

/** Items an input port can bring to each node. */
function itemsFromPorts(steady: SteadyStateSolution): Map<LaneNode, Set<string>> {
  const result = new Map<LaneNode, Set<string>>();
  for (const node of steady.order) {
    const here = result.get(node) ?? result.set(node, new Set()).get(node)!;
    if (steady.portInputs.has(node)) for (const itemId of itemsOn(steady.arrivals.get(node))) here.add(itemId);
    for (const edge of steady.outgoing.get(node) ?? []) {
      const next = result.get(edge.to) ?? result.set(edge.to, new Set()).get(edge.to)!;
      for (const itemId of here) next.add(itemId);
    }
  }
  return result;
}

/**
 * Belt tiles each kept node of the contracted graph stands for: itself and the straight run behind it back to the
 * previous kept node (items stopping at a node queue backwards), underground hidden tiles included.
 */
function chainTiles(steady: SteadyStateSolution): Map<LaneNode, number> {
  const kept = new Set(steady.order);
  const rawOut = new Map<LaneNode, LaneEdge[]>();
  for (const edge of steady.network.edges) (rawOut.get(edge.from) ?? rawOut.set(edge.from, []).get(edge.from)!).push(edge);
  const span = (from: LaneNode, to: LaneNode) => from.kind === 'underground-input' && to.kind === 'underground-output'
    ? Math.abs(to.entity.tx - from.entity.tx) + Math.abs(to.entity.ty - from.entity.ty) : 1;
  const tiles = new Map<LaneNode, number>(steady.order.map((node) => [node, 1]));
  for (const node of steady.order) {
    for (const first of rawOut.get(node) ?? []) {
      let prev = node;
      let cur = first.to;
      let run = 0;
      while (!kept.has(cur)) {
        run += span(prev, cur);
        const next = rawOut.get(cur) ?? [];
        if (next.length !== 1) break;
        prev = cur;
        cur = next[0]!.to;
      }
      if (!kept.has(cur)) continue;
      tiles.set(cur, (tiles.get(cur) ?? 1) + run + span(prev, cur) - 1);
    }
  }
  return tiles;
}
