import type { IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { hasSpoilageBuffer, bufferTransfers } from './spoilageTransfers.js';
import { busyLaneShare, effectiveMixBeltRate, effectiveMixBusyLaneRate, effectiveMixDirectRate } from '../grid/inserterGeometry.js';
import type { InserterItemLoad } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import { burnerFuel } from './burnerFuel.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { entityPrototype } from '../entityQuality.js';
import { productiveAmount, recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import { asCompactBlueprint, validationDomains } from '../assemblers/compactBlueprint.js';
import { detectBeltRateLimits } from '../assemblers/mainBus/rateLimiter.js';
import { isColdStartMachine } from '../stamps/spoilageSink.js';
import type { TileFlow, TileFlowQuery, ValidatorKernel } from './validatorKernel.js';
import {
  laneBusyDropMessage, laneCycleMessage, laneMixMessage, laneOutputShortfallMessage, laneOverloadMessage,
  laneStarvationMessage, laneUnmodeledMessage, laneWrongOutputMessage
} from './validatorMessages.js';

const epsilon = 1e-6;
/** Bound and tolerance of the offer/pull fixed point over splitters. */
const maxIterations = 32;
const convergence = 1e-7;
/**
 * Share of a machine's demand that lane limits may leave unmet. The lane model is exact only to a fraction of a percent:
 * real producers do not put their planned share on each lane to the hundredth, and Factorio balances a belt that runs at
 * its lane limits by backpressure. A starving machine misses far more (measured in Factorio 2.1.25).
 */
const laneLimitTolerance = 0.01;
/** Share of a belt's flow below which a pulse rate limiter's cut counts as rounding of its rate. */
const gateRounding = 0.001;
type Lanes = [Map<string, number>, Map<string, number>];
type Rates = Map<string, number>;
/** Per-lane flow of each edge, indexed by the lane of its source node. */
type EdgeLanes = Map<LaneEdge, Lanes>;
const emptyLanes = (): Lanes => [new Map(), new Map()];

/**
 * The last stationary state that any `LaneFlowValidationRule` computed for a blueprint, so a composer that has just
 * validated its candidate can read flows without simulating it again (`LaneFlowValidationRule.flowAt`).
 */
const lastStates = new WeakMap<SpatialBlueprintIR, TileFlowQuery>();

interface MachineFlows {
  entity: PlacedEntity;
  input: Rates;
  output: Rates;
  /** Inputs and outputs at the machine's full crafting speed: the planned share plus its headroom. */
  capacity: Rates;
  outputCapacity: Rates;
  domain: number;
  /** Machines of one recipe in one validation domain share their planned rate. */
  group: string;
}

const add = (rates: Rates, itemId: string, rate: number) => {
  if (rate > 0) rates.set(itemId, (rates.get(itemId) ?? 0) + rate);
};
const sumLanes = (lanes: Lanes): Rates => {
  const total: Rates = new Map(lanes[0]);
  for (const [itemId, rate] of lanes[1]) total.set(itemId, (total.get(itemId) ?? 0) + rate);
  return total;
};
const laneTotal = (lane: Rates) => [...lane.values()].reduce((sum, rate) => sum + rate, 0);
/** Items per second one lane of a node carries: a belt lane, or the same lane of both belts that a splitter joins. */
const laneLimit = (node: LaneNode) => node.kind === 'splitter' ? node.capacity : node.capacity / 2;

/** Largest per-lane, per-item change of an edge pull between two sweeps. */
function maxDelta(edges: readonly LaneEdge[], before: ReadonlyMap<LaneEdge, Lanes>, after: ReadonlyMap<LaneEdge, Lanes>): number {
  let delta = 0;
  for (const edge of edges) {
    const pair = [before.get(edge), after.get(edge)];
    if (pair[0] === pair[1]) continue;
    for (const lane of [0, 1] as const) {
      const a = pair[0]?.[lane];
      const b = pair[1]?.[lane];
      if (b) for (const [itemId, rate] of b) delta = Math.max(delta, Math.abs(rate - (a?.get(itemId) ?? 0)));
      if (a) for (const [itemId, rate] of a) if (!b?.has(itemId)) delta = Math.max(delta, rate);
    }
  }
  return delta;
}

/**
 * What `link` brought onto `lane` of its target, split by the lane of its source: a kept lane comes from the same
 * lane, while side-loading puts both source lanes onto one target lane.
 */
function contribution(link: LaneEdge, lane: LaneIndex, sent: ReadonlyMap<LaneEdge, Lanes>, itemId: string): [number, number] {
  const flow = sent.get(link);
  if (!flow) return [0, 0];
  if (link.mapping === 'keep') return lane === 0 ? [flow[0].get(itemId) ?? 0, 0] : [0, flow[1].get(itemId) ?? 0];
  return link.mapping === lane ? [flow[0].get(itemId) ?? 0, flow[1].get(itemId) ?? 0] : [0, 0];
}

/**
 * Draws `draw` items/s of one item from one lane of the input halves of a splitter: the priority half first, otherwise
 * an even split in which a half that offers less than its share hands the rest to the other half. Factorio applies
 * input priority to each lane on its own.
 */
function drawSplitterInputs(node: LaneNode, feeds: readonly LaneEdge[], sent: ReadonlyMap<LaneEdge, Lanes>, lane: LaneIndex,
  itemId: string, draw: number, arrived: number, pullEdge: (link: LaneEdge, lane: LaneIndex, itemId: string, rate: number) => void) {
  const offer = [0, 0];
  const brought = new Map(feeds.map((link) => [link, contribution(link, lane, sent, itemId)] as const));
  for (const link of feeds) offer[link.toHalf ?? 0]! += brought.get(link)![0] + brought.get(link)![1];
  const fromEdges = offer[0]! + offer[1]!;
  if (fromEdges <= 0) return;
  // Ports and arms that load a splitter directly share the draw in proportion to what they bring.
  const demand = Math.min(fromEdges, draw * fromEdges / arrived);
  const { splitterInputPriority } = node.entity;
  const first = splitterInputPriority === 'left' ? 0 : splitterInputPriority === 'right' ? 1 : undefined;
  const take = [0, 0];
  if (first !== undefined) {
    take[first] = Math.min(demand, offer[first]!);
    take[1 - first] = Math.min(offer[1 - first]!, demand - take[first]!);
  } else if (offer[0]! < demand / 2) {
    take[0] = offer[0]!;
    take[1] = Math.min(offer[1]!, demand - offer[0]!);
  } else if (offer[1]! < demand / 2) {
    take[1] = offer[1]!;
    take[0] = Math.min(offer[0]!, demand - offer[1]!);
  } else {
    take[0] = take[1] = demand / 2;
  }
  for (const link of feeds) {
    const half = link.toHalf ?? 0;
    if (!(offer[half]! > 0)) continue;
    for (const source of [0, 1] as const) {
      const flow = brought.get(link)![source];
      if (flow > 0) pullEdge(link, source, itemId, take[half]! * flow / offer[half]!);
    }
  }
}

/** Planned per-machine rates, spread over the machines of each recipe in proportion to their real speed. */
function machineFlows(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): { flows: Map<number, MachineFlows>; hasPlan: boolean } {
  const effectsAt = spatialMachineEffects(bp, catalog);
  const world = new Map(bp.entities.map((entity) => [entity.id, entity]));
  const flows = new Map<number, MachineFlows>();
  let hasPlan = false;
  for (const [domainIndex, domain] of validationDomains(bp).entries()) {
    if (domain.production?.length) hasPlan = true;
    const plans = new Map(domain.production?.map((node) => [node.recipeId, node]));
    const furnaceRecipe = domain.production?.find((node) => catalog.getEntity(node.machineId).category === 'furnace')?.recipeId;
    const labRecipe = domain.production?.find((node) => catalog.getEntity(node.machineId).category === 'lab')?.recipeId;
    const totals = new Map<string, { input: Rates; output: Rates }>();
    const local: Array<{ recipeId: string; flow: MachineFlows }> = [];
    for (const placed of domain.entities) {
      const entity = world.get(placed.id) ?? placed;
      if (entity.overflowRecycler || isColdStartMachine(entity, plans, catalog)) continue;
      const prototype = entityPrototype(catalog, entity);
      const recipeId = entity.recipeId
        ?? (prototype.category === 'furnace' ? furnaceRecipe : prototype.category === 'lab' ? labRecipe : undefined);
      if (!recipeId || !prototype.craftingSpeed) continue;
      const recipe = catalog.getRecipe(recipeId);
      const effects = effectsAt(entity, recipeId);
      const crafts = effects.craftingSpeed / recipe.craftTimeSec;
      const productivity = recipeProductivity(recipe, effects);
      const drain = prototype.sciencePackDrainRate ?? 1;
      const flow: MachineFlows = { entity, input: new Map(), output: new Map(), capacity: new Map(), outputCapacity: new Map(),
        domain: domainIndex, group: `${domainIndex}:${recipeId}` };
      for (const { itemId, amount, isFluid } of recipe.ingredients) if (!isFluid) add(flow.input, itemId, crafts * amount * drain);
      const fuel = burnerFuel(prototype, catalog, plans.get(recipeId), effects.consumption);
      if (fuel) add(flow.input, fuel.itemId, fuel.perSecond);
      for (const [itemId, rate] of flow.input) flow.capacity.set(itemId, rate);
      if (prototype.category !== 'lab' && prototype.category !== 'rocket-silo') {
        for (const result of recipe.results) if (!result.isFluid) add(flow.output, result.itemId, crafts * productiveAmount(result, productivity));
      }
      for (const [itemId, rate] of flow.output) flow.outputCapacity.set(itemId, rate);
      const total = totals.get(recipeId) ?? { input: new Map(), output: new Map() };
      for (const role of ['input', 'output'] as const) for (const [itemId, rate] of flow[role]) add(total[role], itemId, rate);
      totals.set(recipeId, total);
      local.push({ recipeId, flow });
    }
    for (const { recipeId, flow } of local) {
      const plan = plans.get(recipeId);
      const total = totals.get(recipeId)!;
      for (const role of ['input', 'output'] as const) {
        const planned = role === 'input' ? plan?.inputs : plan?.outputs;
        for (const [itemId, rate] of flow[role]) {
          const target = planned?.find((entry) => entry.itemId === itemId)?.ratePerSec;
          const sum = total[role].get(itemId)!;
          if (target !== undefined && sum > 0) flow[role].set(itemId, rate * target / sum);
        }
      }
      flows.set(flow.entity.id, flow);
    }
  }
  return { flows, hasPlan };
}

/**
 * Simulates the left and right lane of every belt in topological order. Ports feed both lanes,
 * inserters unload onto the far lane, side-loading fills the near lane, and splitters keep lanes
 * while sending a branch's unused share to the other branch, as backpressure does in the game.
 */
export class LaneFlowValidationRule implements IValidationRule {
  readonly code = 'LANE_FLOW';

  /** `kernel` runs `validate` on an optional backend; the other methods stay on TypeScript. */
  constructor(private readonly kernel?: ValidatorKernel) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    // The kernel input has no chest contents or inserter filters. Use the same TS model for both backends here.
    const run = !hasSpoilageBuffer(bp, catalog) && this.kernel?.laneFlow(bp, catalog);
    if (run) {
      lastStates.set(bp, run.flowAt);
      return run.issues;
    }
    return this.analyse(bp, catalog).issues;
  }

  /**
   * Flow of `itemId` at belt tile `(tx, ty)` in the stationary state (lane limits included) of the last lane analysis of
   * this very blueprint object: `undefined` when it was not analysed or the tile holds no belt.
   */
  static flowAt(bp: SpatialBlueprintIR, tx: number, ty: number, itemId: string): TileFlow | undefined {
    return lastStates.get(bp)?.(tx, ty, itemId);
  }

  /** Items per second on the right and left lane of each solid output port, without lane limits. */
  outputLanes(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): Map<string, [number, number]> {
    return this.analyse(bp, catalog).outputLanes;
  }

  /**
   * `outputLanes` as a lookup by port ID, `[0, 0]` for a port without an entry; on the backend of the rule, if it has
   * one, which gives the same numbers (`tools/validator-parity`), so the answer does not depend on it.
   */
  portLanes(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): (portId: string) => [number, number] {
    const lanes = (hasSpoilageBuffer(bp, catalog) ? undefined : this.kernel?.outputLanes(bp, catalog)) ?? this.outputLanes(bp, catalog);
    return (portId) => lanes.get(portId) ?? [0, 0];
  }

  /**
   * Items per second that the right and left lane of each belt tile carry in the stationary state, lane limits
   * included, keyed by `tx,ty`. For layout tests and diagnostics next to `renderGridToAscii`.
   */
  laneLoads(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): Map<string, [number, number]> {
    return this.analyse(bp, catalog).laneLoads;
  }

  private analyse(bp: SpatialBlueprintIR, catalog: IGameDataCatalog) {
    const issues: ValidationIssue[] = [];
    const outputLanes = new Map<string, [number, number]>();
    const laneLoads = new Map<string, [number, number]>();
    const reported = new Set<string>();
    const report = (code: string, severity: ValidationIssue['severity'], message: string, entity: PlacedEntity, dedupe: string) => {
      if (reported.has(dedupe)) return;
      reported.add(dedupe);
      issues.push({ code, severity, message, blockId: bp.id, entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } });
    };
    const { nodes, edges, byTile, tileKey } = buildLaneNetwork(bp, catalog);
    // Pulse rate limiters gate their belt's total flow; they bind in the limited run like lane limits.
    const gates = detectBeltRateLimits(bp.entities, bp.wires);
    if (!nodes.length) return { issues, outputLanes, laneLoads };
    const { flows: machines, hasPlan: craftingPlan } = machineFlows(bp, catalog);
    const buffer = hasSpoilageBuffer(bp, catalog);
    const hasPlan = craftingPlan || !!buffer;

    const tiles = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    for (const { entity, input, output, domain, group } of bufferTransfers(bp, catalog, tiles, issues)) {
      machines.set(entity.id, { entity, input, output, capacity: input, outputCapacity: output, domain, group });
    }
    const drops = new Map<LaneNode, Array<{ lane: LaneIndex; itemId: string; rate: number; arm: PlacedEntity }>>();
    // Arms that take from a belt empty its near lane first and reach for the far lane only when the near one runs dry.
    const pickups = new Map<LaneNode, Array<{ consumer: MachineFlows; near: LaneIndex }>>();
    const directSupply = new Map<number, Set<string>>();
    const beltDemand = new Map<MachineFlows, Rates>();
    const loadsOf = (rates: Rates, filter?: ReadonlySet<string>): InserterItemLoad[] => {
      const loads: InserterItemLoad[] = [];
      for (const [itemId, rate] of rates) {
        if (filter && !filter.has(itemId)) continue;
        const size = catalog.getStackSize?.(itemId);
        loads.push({ rate, ...(size !== undefined && { stackSize: size }) });
      }
      return loads;
    };
    const unloaders = new Map<number, Array<{ arm: PlacedEntity; node?: LaneNode; capacity: number }>>();
    for (const arm of [...bp.entities].sort((a, b) => a.id - b.id)) {
      const prototype = entityPrototype(catalog, arm);
      if (prototype.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(arm, tiles);
      if (!pickup || !drop) continue;
      const producer = machines.get(pickup.id);
      const consumer = machines.get(drop.id);
      const outLoads = producer ? loadsOf(producer.output) : [];
      const beltCapacity = producer
        ? effectiveMixBeltRate(prototype, catalog, outLoads)
        : (prototype.beltItemsPerSecond ?? 0);
      if (producer && consumer) {
        const items = directSupply.get(consumer.entity.id) ?? new Set();
        for (const itemId of producer.output.keys()) items.add(itemId);
        directSupply.set(consumer.entity.id, items);
      }
      if (producer) {
        const node = consumer ? undefined : nodeAtEntity(drop);
        const list = unloaders.get(producer.entity.id) ?? [];
        const directLoads = consumer
          ? loadsOf(producer.output, new Set([...producer.output.keys()].filter((itemId) => consumer.input.has(itemId))))
          : [];
        const capacity = consumer
          ? (prototype.directItemsPerSecond !== undefined ? effectiveMixDirectRate(prototype, catalog, directLoads) : 0)
          : beltCapacity;
        list.push({ arm, ...(node && { node }), capacity });
        unloaders.set(producer.entity.id, list);
      }
      if (consumer) {
        const node = nodeAtEntity(pickup);
        if (node && node.kind !== 'splitter') {
          const list = pickups.get(node) ?? [];
          if (!list.some((entry) => entry.consumer === consumer)) list.push({ consumer, near: laneFromSide(arm.dir, node.dir) });
          pickups.set(node, list);
          if (!beltDemand.has(consumer)) beltDemand.set(consumer, new Map(consumer.input));
        }
      }
    }
    function nodeAtEntity(entity: PlacedEntity) {
      return byTile.get(tileKey(entity.tx, entity.ty));
    }
    // Direct insertion supplies are outside the belt model.
    for (const [consumer, demand] of beltDemand) {
      for (const itemId of directSupply.get(consumer.entity.id) ?? []) demand.delete(itemId);
    }
    for (const [producerId, arms] of unloaders) {
      const producer = machines.get(producerId)!;
      const capacity = arms.reduce((sum, arm) => sum + arm.capacity, 0);
      if (!capacity) continue;
      for (const { arm, node, capacity: share } of arms) {
        if (!node || node.kind === 'splitter') continue;
        const list = drops.get(node) ?? [];
        for (const [itemId, rate] of producer.output) {
          list.push({ lane: laneFromSide(arm.dir, node.dir), itemId, rate: rate * share / capacity, arm });
        }
        drops.set(node, list);
      }
    }

    const outgoing = new Map<LaneNode, LaneEdge[]>();
    const indegree = new Map<LaneNode, number>(nodes.map((node) => [node, 0]));
    for (const edge of edges) {
      const list = outgoing.get(edge.from) ?? [];
      list.push(edge);
      outgoing.set(edge.from, list);
      indegree.set(edge.to, indegree.get(edge.to)! + 1);
      if (edge.unmodeled) report('LANE_UNMODELED_SIDELOAD', 'warning',
        laneUnmodeledMessage, edge.to.entity, `unmodeled:${edge.to.entity.id}`);
    }
    const incomingEdges = new Map<LaneNode, LaneEdge[]>();
    for (const edge of edges) {
      const list = incomingEdges.get(edge.to) ?? [];
      list.push(edge);
      incomingEdges.set(edge.to, list);
    }
    const order: LaneNode[] = [];
    const ready: LaneNode[] = [];
    const pushReady = (node: LaneNode) => {
      let i = ready.length;
      ready.push(node);
      while (i > 0) {
        const parentIdx = (i - 1) >> 1;
        const parentNode = ready[parentIdx]!;
        if (parentNode.index <= node.index) break;
        ready[i] = parentNode;
        ready[parentIdx] = node;
        i = parentIdx;
      }
    };
    const popReady = (): LaneNode => {
      const top = ready[0]!;
      const last = ready.pop()!;
      if (ready.length > 0) {
        ready[0] = last;
        let i = 0;
        const len = ready.length;
        while (true) {
          const left = 2 * i + 1;
          const right = left + 1;
          let smallest = i;
          if (left < len && ready[left]!.index < ready[smallest]!.index) smallest = left;
          if (right < len && ready[right]!.index < ready[smallest]!.index) smallest = right;
          if (smallest === i) break;
          const tmp = ready[i]!;
          ready[i] = ready[smallest]!;
          ready[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };
    for (const node of nodes) if (indegree.get(node) === 0) pushReady(node);
    while (ready.length) {
      const node = popReady();
      order.push(node);
      for (const { to } of outgoing.get(node) ?? []) {
        const left = indegree.get(to)! - 1;
        indegree.set(to, left);
        if (left === 0) pushReady(to);
      }
    }
    if (order.length < nodes.length) {
      const looped = nodes.find((node) => indegree.get(node)! > 0)!;
      report('LANE_CYCLE', 'warning', laneCycleMessage, looped.entity, 'cycle');
    }

    const portItems = new Map<LaneNode, string>();
    for (const port of bp.outputs) {
      const node = portNode(port);
      if (node) portItems.set(node, port.itemId);
    }
    // A composed block draws at most its planned rate through each input port: its stamp sizes every port for the
    // machines behind it, even where the per-recipe plan spread over all machines would make them ask for more.
    const compact = asCompactBlueprint(bp);
    const portCaps = new Map<LaneNode, Rates>();
    for (const block of compact?.composition.blocks ?? []) {
      for (const port of block.ports) {
        if (port.kind !== 'item' || port.direction !== 'in') continue;
        const node = byTile.get(tileKey(port.tx, port.ty));
        if (!node) continue;
        const caps = portCaps.get(node) ?? new Map();
        add(caps, port.resourceId, port.ratePerSecond);
        portCaps.set(node, caps);
      }
    }
    // The machines behind a capped port take their share near lane first, so the cap trims their far lane first and the
    // rest of the far lane backs up to the port. The near lane is read off the arms along the belt run behind the port.
    const capLane = new Map<LaneNode, LaneIndex>();
    for (const [node, caps] of portCaps) {
      const near = [0, 0];
      const seen = new Set<LaneNode>();
      for (let current: LaneNode | undefined = node; current && !seen.has(current) && current.kind !== 'splitter';) {
        seen.add(current);
        for (const { consumer, near: lane } of pickups.get(current) ?? []) {
          for (const itemId of caps.keys()) near[lane]! += beltDemand.get(consumer)?.get(itemId) ?? 0;
        }
        const links: LaneEdge[] = outgoing.get(current) ?? [];
        current = links.length === 1 && links[0]!.mapping === 'keep' ? links[0]!.to : undefined;
      }
      if (Math.abs(near[0]! - near[1]!) > epsilon) capLane.set(node, near[0]! > near[1]! ? 0 : 1);
    }

    /**
     * One forward (`offer`) and one backward (`pull`) sweep, lane by lane. The forward sweep pushes every source
     * downstream: machines take what they need on the way, near lane first, and splitters split each lane of each item
     * by the previous sweep's `pull` of that lane on their branches. The backward sweep keeps only flow that a machine
     * or an output port takes, as backpressure does, and splitters draw each lane from their input halves by input
     * priority. Factorio moves and blocks the two lanes independently, so a branch that empties one lane leaves the
     * trunk with the other one. With `limit`, a lane carries at most its capacity: the excess backs up, so its
     * upstream edges see a smaller pull and splitters send more to their other branch in the next sweep.
     */
    const sweep = (limit: boolean, pulls: ReadonlyMap<LaneEdge, Lanes>, { itemId: item, order, consumers, sources }: Network) => {
      const incoming = new Map<LaneNode, Lanes>();
      const lanesOf = (node: LaneNode) => {
        let lanes = incoming.get(node);
        if (!lanes) incoming.set(node, lanes = emptyLanes());
        return lanes;
      };
      // External belts arrive balanced across both lanes.
      for (const { node, itemId, rate } of sources) for (const lane of lanesOf(node)) add(lane, itemId, rate / 2);
      const arrivals = new Map<LaneNode, Lanes>();
      const offered = new Map<LaneNode, Lanes>();
      const consumed = new Map<LaneNode, Lanes>();
      const sent: EdgeLanes = new Map();
      const remaining = new Map<MachineFlows, Rates>(consumers.map((consumer) => [consumer, new Map([[item, beltDemand.get(consumer)!.get(item)!]])]));
      for (const node of order) {
        const lanes = lanesOf(node);
        for (const { lane, itemId, rate } of drops.get(node) ?? []) if (itemId === item) add(lanes[lane], itemId, rate);
        const half = laneLimit(node);
        const factors = limit && half > 0 ? lanes.map((lane) => Math.min(1, half / Math.max(laneTotal(lane), epsilon))) : undefined;
        const limited = factors?.some((factor) => factor < 1);
        const caps = portCaps.get(node);
        const gate = limit && node.kind === 'belt' ? gates.get(node.entity.id) : undefined;
        const carried = laneTotal(lanes[0]) + laneTotal(lanes[1]);
        // A cut within the limiter's rate rounding (`gateRounding`) is not a limit.
        const gated = gate !== undefined && carried - gate > Math.max(epsilon, carried * gateRounding);
        // Upstream edges share a node's draw in proportion to what they brought, before lane limits and caps.
        if (limited || caps || gated) offered.set(node, [new Map(lanes[0]), new Map(lanes[1])]);
        if (limited) for (const [index, lane] of lanes.entries()) for (const [itemId, rate] of lane) lane.set(itemId, rate * factors![index]!);
        if (gated) {
          const total = laneTotal(lanes[0]) + laneTotal(lanes[1]);
          if (total > gate + epsilon) for (const lane of lanes) for (const [itemId, rate] of lane) lane.set(itemId, rate * gate / total);
        }
        const first = capLane.get(node);
        for (const [itemId, cap] of caps ?? []) {
          const total = (lanes[0].get(itemId) ?? 0) + (lanes[1].get(itemId) ?? 0);
          if (total <= cap) continue;
          if (first === undefined) {
            for (const lane of lanes) lane.set(itemId, (lane.get(itemId) ?? 0) * cap / total);
            continue;
          }
          const kept = Math.min(cap, lanes[first].get(itemId) ?? 0);
          lanes[first].set(itemId, kept);
          lanes[1 - first]!.set(itemId, cap - kept);
        }
        arrivals.set(node, [new Map(lanes[0]), new Map(lanes[1])]);
        const taken = emptyLanes();
        for (const { consumer, near } of pickups.get(node) ?? []) {
          // A machine that does not need this network's item takes nothing from it.
          const needs = remaining.get(consumer);
          if (!needs) continue;
          for (const [itemId, need] of needs) {
            let left = need;
            for (const index of [near, (1 - near) as LaneIndex]) {
              if (left <= epsilon) break;
              const available = lanes[index].get(itemId) ?? 0;
              if (available <= epsilon) continue;
              const amount = Math.min(left, available);
              lanes[index].set(itemId, available - amount);
              add(taken[index], itemId, amount);
              left -= amount;
            }
            needs.set(itemId, left);
          }
        }
        consumed.set(node, taken);
        const links = outgoing.get(node) ?? [];
        const emit = (link: LaneEdge, lane: LaneIndex, itemId: string, rate: number) => {
          if (rate <= 0) return;
          add(lanesOf(link.to)[link.mapping === 'keep' ? lane : link.mapping]!, itemId, rate);
          let flow = sent.get(link);
          if (!flow) sent.set(link, flow = emptyLanes());
          add(flow[lane], itemId, rate);
        };
        if (node.kind === 'splitter') splitFlows(node, lanes, links, pulls, emit);
        else for (const link of links) {
          for (const [index, lane] of lanes.entries()) for (const [itemId, rate] of lane) emit(link, index as LaneIndex, itemId, rate);
        }
      }

      const used = new Map<LaneNode, Lanes>();
      const usedOnEdge: EdgeLanes = new Map();
      const pullEdge = (link: LaneEdge, lane: LaneIndex, itemId: string, rate: number) => {
        if (!(rate > 0)) return;
        let edgeUse = usedOnEdge.get(link);
        if (!edgeUse) usedOnEdge.set(link, edgeUse = emptyLanes());
        add(edgeUse[lane], itemId, rate);
      };
      for (let position = order.length - 1; position >= 0; position--) {
        const node = order[position]!;
        const taken = consumed.get(node)!;
        const total: Lanes = [new Map(taken[0]), new Map(taken[1])];
        const portItem = portItems.get(node);
        const arrival = arrivals.get(node)!;
        // An output port takes whatever is left on either lane.
        if (portItem) for (const lane of [0, 1] as const) {
          add(total[lane], portItem, (arrival[lane].get(portItem) ?? 0) - (taken[lane].get(portItem) ?? 0));
        }
        for (const link of outgoing.get(node) ?? []) {
          const edgeUse = usedOnEdge.get(link);
          if (edgeUse) for (const lane of [0, 1] as const) for (const [itemId, rate] of edgeUse[lane]) add(total[lane], itemId, rate);
        }
        used.set(node, total);
        const feeds = incomingEdges.get(node);
        if (!feeds) continue;
        const before = offered.get(node);
        for (const lane of [0, 1] as const) {
          for (const [itemId, rate] of total[lane]) {
            const arrived = arrival[lane].get(itemId) ?? 0;
            if (arrived <= epsilon) continue;
            const draw = Math.min(rate, arrived);
            const brought = Math.max(arrived, before?.[lane].get(itemId) ?? 0);
            if (node.kind === 'splitter') {
              drawSplitterInputs(node, feeds, sent, lane, itemId, draw, brought, pullEdge);
              continue;
            }
            const flows = feeds.map((link) => contribution(link, lane, sent, itemId));
            let straight = 0;
            let side = 0;
            for (const [index, link] of feeds.entries()) {
              const flow = flows[index]![0] + flows[index]![1];
              if (link.mapping === 'keep') straight += flow;
              else side += flow;
            }
            if (straight + side <= 0) continue;
            // Items arriving from behind keep moving and side-loaded items only fill the gaps between them (Factorio gives
            // the straight lane priority over side-loading), so a belt draws its straight feed first.
            const pulled = draw * (straight + side) / brought;
            const fromStraight = node.kind === 'belt' && side > epsilon ? Math.min(straight, pulled) : pulled * straight / (straight + side);
            const share = (link: LaneEdge) => link.mapping === 'keep'
              ? (straight > 0 ? fromStraight / straight : 0)
              : (side > 0 ? (pulled - fromStraight) / side : 0);
            for (const [index, link] of feeds.entries()) {
              const flow = flows[index]!;
              for (const source of [0, 1] as const) if (flow[source]) pullEdge(link, source, itemId, flow[source] * share(link));
            }
          }
        }
      }
      return { remaining, arrivals, used, usedOnEdge, consumed };
    };

    /**
     * The plan fixes every machine's rates and lanes do not mix items, so the flows of one item never meet another's:
     * each item is simulated on the belts its sources reach, split into the parts that share no belt and no consumer,
     * and each part iterates its own splitter fixed point. A megabase then does not re-sweep every belt until its busiest
     * bus settles.
     */
    interface Network {
      itemId: string;
      order: LaneNode[];
      edges: LaneEdge[];
      consumers: MachineFlows[];
      sources: Array<{ node: LaneNode; itemId: string; rate: number }>;
      splitters: boolean;
    }
    const position = new Map(order.map((node, index) => [node, index]));
    const sourcesOf = new Map<string, Array<{ node: LaneNode; rate: number }>>();
    const addSource = (itemId: string, node: LaneNode, rate: number) => {
      const list = sourcesOf.get(itemId) ?? [];
      list.push({ node, rate });
      sourcesOf.set(itemId, list);
    };
    for (const [node, list] of drops) for (const { itemId } of list) addSource(itemId, node, 0);
    for (const port of bp.inputs) {
      const node = port.isFluid ? undefined : portNode(port);
      if (node) addSource(port.itemId, node, port.ratePerSec);
    }
    const networks: Network[] = [];
    for (const [itemId, sources] of [...sourcesOf].sort(([a], [b]) => a.localeCompare(b))) {
      const reach = new Set<LaneNode>();
      for (const stack = sources.map(({ node }) => node); stack.length;) {
        const node = stack.pop()!;
        if (reach.has(node) || !position.has(node)) continue;
        reach.add(node);
        for (const { to } of outgoing.get(node) ?? []) stack.push(to);
      }
      const parent = new Map<LaneNode, LaneNode>([...reach].map((node) => [node, node]));
      const root = (node: LaneNode): LaneNode => {
        while (parent.get(node) !== node) {
          const up = parent.get(parent.get(node)!)!;
          parent.set(node, up);
          node = up;
        }
        return node;
      };
      const join = (a: LaneNode, b: LaneNode) => {
        const [x, y] = [root(a), root(b)];
        if (x !== y) parent.set(position.get(x)! < position.get(y)! ? y : x, position.get(x)! < position.get(y)! ? x : y);
      };
      for (const node of reach) for (const { to } of outgoing.get(node) ?? []) if (reach.has(to)) join(node, to);
      // A machine that takes the item from two parts couples them.
      const pickupNode = new Map<MachineFlows, LaneNode>();
      for (const node of reach) {
        for (const { consumer } of pickups.get(node) ?? []) {
          if (!beltDemand.get(consumer)!.has(itemId)) continue;
          const other = pickupNode.get(consumer);
          if (other) join(other, node);
          else pickupNode.set(consumer, node);
        }
      }
      const parts = new Map<LaneNode, Network>();
      for (const node of [...reach].sort((a, b) => position.get(a)! - position.get(b)!)) {
        const id = root(node);
        let part = parts.get(id);
        if (!part) parts.set(id, part = { itemId, order: [], edges: [], consumers: [], sources: [], splitters: false });
        part.order.push(node);
        if (node.kind === 'splitter') part.splitters = true;
        for (const edge of outgoing.get(node) ?? []) if (reach.has(edge.to)) part.edges.push(edge);
      }
      for (const [consumer, node] of pickupNode) parts.get(root(node))!.consumers.push(consumer);
      for (const { node, rate } of sources) if (rate > 0 && reach.has(node)) parts.get(root(node))!.sources.push({ node, itemId, rate });
      networks.push(...parts.values());
    }

    /** Iterates sweeps to the stationary point of splitter backpressure; without splitters one sweep is exact. */
    const simulate = (limit = false) => {
      const arrivals = new Map<LaneNode, Lanes>(order.map((node) => [node, emptyLanes()]));
      const used = new Map<LaneNode, Lanes>(order.map((node) => [node, emptyLanes()]));
      const consumed = new Map<LaneNode, Lanes>(order.map((node) => [node, emptyLanes()]));
      const remaining = new Map([...beltDemand].map(([consumer, demand]) => [consumer, new Map(demand)]));
      const merge = (into: Map<LaneNode, Lanes>, from: ReadonlyMap<LaneNode, Lanes>, network: Network) => {
        for (const node of network.order) {
          const lanes = from.get(node);
          if (lanes) for (const lane of [0, 1] as const) for (const [itemId, rate] of lanes[lane]) add(into.get(node)![lane], itemId, rate);
        }
      };
      for (const network of networks) {
        let pulls: ReadonlyMap<LaneEdge, Lanes> = new Map();
        let run = sweep(limit, pulls, network);
        for (let iteration = 1; network.splitters && iteration < maxIterations; iteration++) {
          const converged = maxDelta(network.edges, pulls, run.usedOnEdge) < convergence;
          pulls = run.usedOnEdge;
          if (converged) break;
          run = sweep(limit, pulls, network);
        }
        merge(arrivals, run.arrivals, network);
        merge(used, run.used, network);
        merge(consumed, run.consumed, network);
        for (const [consumer, needs] of run.remaining) remaining.get(consumer)!.set(network.itemId, needs.get(network.itemId)!);
      }
      const loads = new Map<LaneNode, Lanes>();
      for (const node of order) {
        const arrival = arrivals.get(node)!;
        const total = used.get(node)!;
        // A lane carries what is taken from it downstream; the rest backs up and stops.
        loads.set(node, arrival.map((lane, index) => new Map([...lane].flatMap(([itemId, rate]) => {
          const share = rate > epsilon ? Math.min(1, (total[index]!.get(itemId) ?? 0) / rate) : 0;
          return rate * share > epsilon ? [[itemId, rate * share] as const] : [];
        }))) as Lanes);
      }
      return { remaining, loads, arrivals, used: new Map([...used].map(([node, lanes]) => [node, sumLanes(lanes)])), consumed };
    };

    const baselineRun = simulate();
    // A mixed-item lane is valid only when no consumer or port draws from it before a downstream filter splitter
    // separates the carried items cleanly onto single-item branches.
    const separatesBeforeUse = (start: LaneNode, carried: readonly string[], seen = new Set<LaneNode>()): boolean => {
      if (carried.length <= 1) return true;
      if (seen.has(start)) return false;
      if ((pickups.get(start)?.length ?? 0) > 0 || portItems.has(start)) return false;
      const links = outgoing.get(start) ?? [];
      if (links.length === 0) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(start);
      if (start.kind === 'splitter' && start.entity.splitterFilterItemId && start.entity.splitterOutputPriority) {
        const prioHalf = start.entity.splitterOutputPriority === 'left' ? 0 : 1;
        const matched = carried.filter((id) => id === start.entity.splitterFilterItemId);
        const rest = carried.filter((id) => id !== start.entity.splitterFilterItemId);
        if (matched.length > 0) {
          const link = links.find((l) => l.half === prioHalf);
          if (!link || !separatesBeforeUse(link.to, matched, nextSeen)) return false;
        }
        if (rest.length > 0) {
          const link = links.find((l) => l.half === 1 - prioHalf);
          if (!link || !separatesBeforeUse(link.to, rest, nextSeen)) return false;
        }
        return true;
      }
      return links.every((link) => separatesBeforeUse(link.to, carried, nextSeen));
    };
    // A lane over its limit without lane limits is an overload only if backpressure cannot reroute the excess: the
    // limited run then starves a machine or an output. Reported where the unlimited run would put the excess.
    const overloads: Array<Parameters<typeof report>> = [];
    const overloadAt = issues.length;
    for (const node of order) {
      const half = laneLimit(node);
      const lanes = baselineRun.loads.get(node)!;
      for (const [index, lane] of lanes.entries()) {
        const items = [...lane.keys()].sort();
        if (items.length > 1 && !separatesBeforeUse(node, items)) {
          report('LANE_MIX', 'error', laneMixMessage(index, items),
            node.entity, `mix:${items.join('+')}:${rowKey(node)}`);
        }
        const total = laneTotal(lane);
        if (half <= 0 || total <= half + epsilon) continue;
        overloads.push(['LANE_OVERLOAD', 'error',
          laneOverloadMessage(index, total, items, half),
          node.entity, `overload:${rowKey(node)}:${index}`]);
      }
    }
    // An arm cannot keep its rate on a lane that is already busy when it reaches the arm.
    for (const node of order) {
      const list = drops.get(node);
      const half = laneLimit(node);
      if (!list || half <= 0) continue;
      const lanes = baselineRun.loads.get(node)!;
      for (const lane of [0, 1] as const) {
        const here = list.filter((drop) => drop.lane === lane);
        const upstream = laneTotal(lanes[lane]) - here.reduce((sum, { rate }) => sum + rate, 0);
        if (upstream <= busyLaneShare * half + epsilon) continue;
        const byArm = new Map<PlacedEntity, number>();
        for (const { arm, rate } of here) byArm.set(arm, (byArm.get(arm) ?? 0) + rate);
        for (const [arm, rate] of byArm) {
          const dropLoads: InserterItemLoad[] = list.filter((drop) => drop.arm === arm).map(({ itemId, rate: dropRate }) => {
            const size = catalog.getStackSize?.(itemId);
            return { rate: dropRate, ...(size !== undefined && { stackSize: size }) };
          });
          const limit = effectiveMixBusyLaneRate(entityPrototype(catalog, arm), catalog, dropLoads);
          if (rate > limit + epsilon) report('LANE_BUSY_DROP', 'error',
            laneBusyDropMessage(arm.id, rate, upstream, half, limit), arm, `busy:${arm.id}`);
        }
      }
    }
    // A limiter that holds back part of its belt's flow also needs the limited run. Pulse limiters round their rate
    // (`60 · A / S`), so a cut below 0,1 % of the flow is rounding, not a limit.
    const gateBinds = nodes.some((node) => {
      const gate = node.kind === 'belt' ? gates.get(node.entity.id) : undefined;
      const lanes = gate === undefined ? undefined : baselineRun.loads.get(node);
      if (!lanes) return false;
      const flow = laneTotal(lanes[0]) + laneTotal(lanes[1]);
      return flow - gate! > Math.max(epsilon, flow * gateRounding);
    });
    const finalRun = overloads.length || gateBinds ? simulate(true) : baselineRun;
    // Output ports carry only their declared item, and together they deliver the planned rate.
    const delivered: Rates = new Map();
    const planned: Rates = new Map();
    for (const port of bp.outputs) {
      const node = port.isFluid ? undefined : portNode(port);
      if (!node) continue;
      add(planned, port.itemId, port.ratePerSec);
      const arrival = baselineRun.arrivals.get(node);
      if (!arrival) continue;
      outputLanes.set(port.id, [arrival[0].get(port.itemId) ?? 0, arrival[1].get(port.itemId) ?? 0]);
      // Lane limits can only lower what reaches the port.
      const limited = finalRun.arrivals.get(node)!;
      for (const [index, lane] of arrival.entries()) {
        for (const [itemId, rate] of [...lane].sort(([a], [b]) => a.localeCompare(b))) {
          if (itemId === port.itemId) add(delivered, itemId, Math.min(rate, limited[index as LaneIndex].get(itemId) ?? 0));
          else if (rate > epsilon) report('LANE_WRONG_OUTPUT_RESOURCE', 'error',
            laneWrongOutputMessage(port.id, port.itemId, rate, itemId, index), node.entity, `wrong:${port.id}:${itemId}`);
        }
      }
    }
    for (const [itemId, rate] of [...planned].sort(([a], [b]) => a.localeCompare(b))) {
      const actual = delivered.get(itemId) ?? 0;
      if (actual + epsilon + rate * 1e-6 < rate) {
        const port = bp.outputs.find((candidate) => candidate.itemId === itemId && !candidate.isFluid)!;
        const node = portNode(port);
        if (node) report('LANE_OUTPUT_SHORTFALL', 'error',
          laneOutputShortfallMessage(actual, rate, itemId), node.entity, `short:${itemId}`);
      }
    }

    // A planned factory (or an item whose sources cover its sinks) must feed every machine in the stationary state.
    // Synthetic sketches without a plan only report the shortfall that the lane limits add.
    const supplied: Rates = new Map();
    const required: Rates = new Map();
    for (const port of bp.inputs) if (!port.isFluid) add(supplied, port.itemId, port.ratePerSec);
    for (const list of drops.values()) for (const { itemId, rate } of list) add(supplied, itemId, rate);
    for (const demand of beltDemand.values()) for (const [itemId, rate] of demand) add(required, itemId, rate);
    for (const port of bp.outputs) if (!port.isFluid) add(required, port.itemId, port.ratePerSec);
    const strict = (itemId: string) => hasPlan
      || (supplied.get(itemId) ?? 0) + epsilon + (required.get(itemId) ?? 0) * 1e-6 >= (required.get(itemId) ?? 0);
    const { remaining } = finalRun;
    const tolerance = finalRun === baselineRun ? 1e-6 : laneLimitTolerance;
    const baseline = new Map([...baselineRun.remaining].map(([consumer, needs]) => [consumer.entity.id, needs]));
    const starve = (consumer: MachineFlows, itemId: string, need: number, unconstrained: number) => {
      const demand = beltDemand.get(consumer)!.get(itemId)!;
      report('LANE_STARVATION', 'error',
        laneStarvationMessage(consumer.entity.id, demand - need, demand - unconstrained, itemId),
        consumer.entity, `starve:${consumer.entity.id}:${itemId}`);
    };
    // Machines of one recipe in one block share its planned rate: a machine left short (say, in a partial last row)
    // is covered when its peers have speed headroom and unused, backed-up supply of the item at their pickups.
    const shortGroups = new Map<string, { itemId: string; deficit: number; planned: number; machines: MachineFlows[] }>();
    for (const [consumer, needs] of remaining) {
      for (const [itemId, need] of needs) {
        const demand = beltDemand.get(consumer)!.get(itemId)!;
        if (!strict(itemId)) {
          const unconstrained = baseline.get(consumer.entity.id)?.get(itemId) ?? 0;
          if (need - unconstrained > epsilon + demand * tolerance) starve(consumer, itemId, need, unconstrained);
          continue;
        }
        if (need <= epsilon + demand * Math.max(1e-5, tolerance)) continue;
        const key = `${consumer.group}|${itemId}`;
        const entry = shortGroups.get(key) ?? { itemId, deficit: 0, planned: 0, machines: [] };
        entry.deficit += need;
        entry.machines.push(consumer);
        shortGroups.set(key, entry);
      }
    }
    if (shortGroups.size) {
      const { arrivals, used } = finalRun;
      // Validation domain (block) of every lane node; corridor and bus belts belong to none.
      const domainOf = (entity: PlacedEntity) => {
        if (!compact) return 0;
        const index = compact.composition.blocks.findIndex(({ firstEntityId, entityCount }) =>
          entity.id >= firstEntityId && entity.id < firstEntityId + entityCount);
        return index;
      };
      // Supply that ports and producers inside a block put on its belts but nothing pulls (backed up in place).
      const sources = new Map<LaneNode, Rates>();
      for (const [node, list] of drops) for (const { itemId, rate } of list) {
        const rates = sources.get(node) ?? new Map();
        add(rates, itemId, rate);
        sources.set(node, rates);
      }
      for (const port of bp.inputs) {
        const node = port.isFluid ? undefined : portNode(port);
        if (!node) continue;
        const rates = sources.get(node) ?? new Map();
        add(rates, port.itemId, port.ratePerSec);
        sources.set(node, rates);
      }
      const spare = new Map<string, number>();
      // A block's input ports carry its planned share in; what its machines leave there is block-local spare.
      for (const [domain, block] of (compact?.composition.blocks ?? []).entries()) {
        for (const port of block.ports) {
          if (port.kind !== 'item' || port.direction !== 'in') continue;
          const node = byTile.get(tileKey(port.tx, port.ty));
          const arrival = node && arrivals.get(node);
          if (!arrival) continue;
          const arrived = (arrival[0].get(port.resourceId) ?? 0) + (arrival[1].get(port.resourceId) ?? 0);
          const draw = Math.min(arrived, used.get(node)?.get(port.resourceId) ?? 0);
          const key = `${domain}|${port.resourceId}`;
          spare.set(key, (spare.get(key) ?? 0) + Math.max(0, Math.min(arrived, port.ratePerSecond) - draw));
        }
      }
      for (const [node, rates] of sources) {
        const domain = domainOf(node.entity);
        if (domain < 0) continue;
        const arrival = arrivals.get(node);
        if (!arrival) continue;
        for (const [itemId, rate] of rates) {
          const arrived = (arrival[0].get(itemId) ?? 0) + (arrival[1].get(itemId) ?? 0);
          if (arrived <= epsilon) continue;
          const draw = Math.min(arrived, used.get(node)?.get(itemId) ?? 0);
          const key = `${domain}|${itemId}`;
          spare.set(key, (spare.get(key) ?? 0) + rate * Math.max(0, 1 - draw / arrived));
        }
      }
      const unusedAt = (node: LaneNode, itemId: string) => {
        const arrival = arrivals.get(node);
        if (!arrival) return 0;
        return Math.max(0, (arrival[0].get(itemId) ?? 0) + (arrival[1].get(itemId) ?? 0) - (used.get(node)?.get(itemId) ?? 0));
      };
      const pickupNodes = new Map<MachineFlows, LaneNode[]>();
      for (const [node, consumers] of pickups) {
        for (const { consumer } of consumers) {
          const list = pickupNodes.get(consumer) ?? [];
          list.push(node);
          pickupNodes.set(consumer, list);
        }
      }
      const peers = new Map<string, MachineFlows[]>();
      for (const consumer of beltDemand.keys()) {
        const list = peers.get(consumer.group) ?? [];
        list.push(consumer);
        peers.set(consumer.group, list);
      }
      const producerRoom = new Map<string, number>();
      for (const machine of [...machines.values()].sort((a, b) => a.entity.id - b.entity.id)) {
        if (!unloaders.has(machine.entity.id)) continue;
        for (const [itemId, rate] of machine.outputCapacity) {
          const key = `${machine.domain}|${itemId}`;
          producerRoom.set(key, (producerRoom.get(key) ?? 0) + Math.max(0, rate - (machine.output.get(itemId) ?? 0)));
        }
      }
      for (const [key, entry] of [...shortGroups].sort(([a], [b]) => a.localeCompare(b))) {
        const { itemId } = entry;
        const group = key.slice(0, key.lastIndexOf('|'));
        // Peers with speed headroom take extra where supply passes them unused...
        let headroom = 0;
        for (const peer of peers.get(group)!) {
          const planned = beltDemand.get(peer)!.get(itemId) ?? 0;
          entry.planned += planned;
          const room = Math.max(0, (peer.capacity.get(itemId) ?? 0) - planned);
          if (room <= epsilon) continue;
          const backedUp = Math.max(0, ...(pickupNodes.get(peer) ?? []).map((node) => unusedAt(node, itemId)));
          headroom += Math.min(room, backedUp);
        }
        // ...and producers in the block with headroom make up for the share that backs up elsewhere in it.
        const domainKey = `${entry.machines[0]!.domain}|${itemId}`;
        headroom += producerRoom.get(domainKey) ?? 0;
        const cover = Math.min(headroom, spare.get(domainKey) ?? 0);
        spare.set(domainKey, (spare.get(domainKey) ?? 0) - cover);
        if (entry.deficit - cover <= epsilon + entry.planned * 1e-5) continue;
        for (const consumer of entry.machines) starve(consumer, itemId, remaining.get(consumer)!.get(itemId)!, 0);
      }
    }
    if (overloads.length && issues.some(({ code }) => code === 'LANE_STARVATION' || code === 'LANE_OUTPUT_SHORTFALL')) {
      const tail = issues.splice(overloadAt);
      for (const args of overloads) report(...args);
      issues.push(...tail);
    }
    for (const [node, lanes] of finalRun.loads) {
      for (const tile of node.halves) laneLoads.set(tileKey(tile.tx, tile.ty), [laneTotal(lanes[0]), laneTotal(lanes[1])]);
    }
    lastStates.set(bp, (tx, ty, itemId) => {
      const node = byTile.get(tileKey(tx, ty));
      const arrival = node && finalRun.arrivals.get(node);
      if (!arrival) return undefined;
      return { arrived: (arrival[0].get(itemId) ?? 0) + (arrival[1].get(itemId) ?? 0), used: finalRun.used.get(node)?.get(itemId) ?? 0 };
    });
    return { issues, outputLanes, laneLoads };

    function portNode(port: SpatialBlueprintIR['inputs'][number]) {
      const offset = port.offsetTile;
      if (port.isFluid || offset === undefined) return undefined;
      const [tx, ty] = port.side === 'left' ? [0, offset] : port.side === 'right' ? [bp.width - 1, offset]
        : port.side === 'top' ? [offset, 0] : [offset, bp.height - 1];
      return byTile.get(tileKey(tx, ty));
    }

    function rowKey(node: LaneNode) {
      return `${node.dir}:${node.dir === 'N' || node.dir === 'S' ? node.entity.tx : node.entity.ty}`;
    }

    function splitFlows(node: LaneNode, lanes: Lanes, links: LaneEdge[], pulls: ReadonlyMap<LaneEdge, Lanes>,
      emit: (link: LaneEdge, lane: LaneIndex, itemId: string, rate: number) => void) {
      const branches = [0, 1].map((half) => links.find((link) => link.half === half));
      const live = branches.filter((link): link is LaneEdge => !!link);
      if (!live.length) return;
      const { splitterOutputPriority: priority, splitterFilterItemId: filter } = node.entity;
      const priorityHalf = priority === 'left' ? 0 : priority === 'right' ? 1 : undefined;
      // Each lane is split on its own: a branch that stops taking one lane overflows only that lane.
      for (const lane of [0, 1] as const) {
        for (const itemId of [...lanes[lane].keys()].sort()) {
          const total = lanes[lane].get(itemId) ?? 0;
          if (total <= epsilon) continue;
          // `offer` of each branch: what it can carry given the other branch's pull of this lane in the previous sweep.
          const offer = [0, 0];
          const pull = branches.map((link) => link ? pulls.get(link)?.[lane].get(itemId) ?? 0 : 0);
          if (live.length === 1) {
            offer[branches.indexOf(live[0]!)] = total;
          } else if (filter !== undefined && priorityHalf !== undefined) {
            offer[itemId === filter ? priorityHalf : 1 - priorityHalf] = total;
          } else if (priorityHalf !== undefined) {
            offer[priorityHalf] = total;
            offer[1 - priorityHalf] = Math.max(0, total - pull[priorityHalf]!);
          } else {
            // An even split, unless one branch takes less: its unused share overflows into the other.
            offer[0] = Math.max(total / 2, total - pull[1]!);
            offer[1] = Math.max(total / 2, total - pull[0]!);
          }
          for (const [half, link] of branches.entries()) if (link && offer[half]! > 0) emit(link, lane, itemId, offer[half]!);
        }
      }
    }
  }
}
