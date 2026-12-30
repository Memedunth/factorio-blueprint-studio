import type { IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { asCompactBlueprint, validationDomains } from '../assemblers/compactBlueprint.js';
import { detectBeltRateLimits } from '../assemblers/mainBus/rateLimiter.js';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { busyLaneArmShare, busyLaneSwingRate } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { entityPrototype } from '../entityQuality.js';
import { productiveAmount, recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import { bufferStates, hasSpoilageBuffer } from './spoilageTransfers.js';
import { burnerFuel } from './burnerFuel.js';
import { isColdStartMachine } from '../stamps/spoilageSink.js';
import { LegacySteadyStateOverdrawRule } from './steadyStateLegacy.js';
import type { ValidatorKernel } from './validatorKernel.js';
import {
  fallbackShortfallMessage, fallbackSteadyStateSteps, fallbackUnconvergedMessage, steadyOutputShortfallMessage,
  steadyRecipeShortfallMessage
} from './validatorMessages.js';

const eps = 1e-7;
/** Matches the in-game stand's 2.5% steady-state throughput tolerance. */
const shortfallTolerance = 0.025;
/** Outer steps: one backpressure (throttle) update each, after supply has settled. */
const maxOuterIterations = 300;
/** There, a shortfall is an error only beyond twice the stand's tolerance (the reworked model is a little pessimistic). */
const fallbackTolerance = 2 * shortfallTolerance;
/** Supply sweeps per outer step: enough for supply to run down a production chain within one step. */
const maxSupplySweeps = 8;
const supplyTolerance = 1e-5;
/**
 * Converged when no machine's throttle target differs from its throttle by more than this: a utilization error of
 * 0.2 % moves no verdict against the 2.5 % tolerance, and machines that share a consumer drift slowly along the split
 * between them, which no output depends on.
 */
const throttleTolerance = 2e-3;
/**
 * Also converged when the verdict no longer moves: every planned output port and terminal recipe varies by less than
 * this share over the last `stableWindow` steps (a few throttles of machines with spare capacity can keep wandering
 * without changing what the factory delivers).
 */
const verdictTolerance = 5e-3;
const stableWindow = 6;
/** The detailed state drifts slower: its verdict has to stand still for longer. */
const detailedWindow = 40;
const maxThrottleStep = 0.5;
/**
 * A step halves when its direction flips and grows by this factor while it keeps one: slow enough that a cycle still
 * shrinks the step (half a period of 8 steps in one direction: 1.05⁸ / 2 < 1, seen on `processing-unit` 2/s red where
 * electronic circuits, cable and advanced circuits compete), fast enough to cross a slow drift.
 */
const stepGrowth = 1.05;
const minThrottleStep = 1 / 64;
/** Share of a producer's output left untaken below which it counts as free (`target` ramps to 1 over it). */
const freeRamp = 0.005;
/** An arm whose lane is blocked keeps trying with this share of its machine's output. */
const idleArmShare = 0.002;

export type Lanes = [Map<string, number>, Map<string, number>];
type Rates = Map<string, number>;
const emptyLanes = (): Lanes => [new Map(), new Map()];
const add = (m: Rates, k: string, v: number) => {
  if (v > 0) m.set(k, (m.get(k) ?? 0) + v);
};
const laneTotal = (m: Rates) => {
  let sum = 0;
  for (const v of m.values()) sum += v;
  return sum;
};
const laneLimit = (node: LaneNode) => (node.kind === 'splitter' ? node.capacity : node.capacity / 2);

export interface MachineState {
  entity: PlacedEntity;
  recipeId: string;
  retains: boolean;
  inCap: Rates;
  outCap: Rates;
  fluidInCap: Rates;
  fluidOutCap: Rates;
  /** Output rate per second at 100% craft speed for the primary result (used for retaining recipes & sketches). */
  primaryOutputCap: number;
  inUtils: Map<string, number>;
  inUtil: number;
  outUtil: number;
}

const effective = (m: MachineState) => Math.min(m.inUtil, m.outUtil);
const laneTotalOf = (lanes: Lanes, itemId: string) => (lanes[0].get(itemId) ?? 0) + (lanes[1].get(itemId) ?? 0);

/** Key of one lane of a lane node in `SteadyStateOptions.filling`. */
export const fillingKey = (node: LaneNode, lane: LaneIndex) => 2 * node.index + lane;

/** One arm that puts a producer's output onto a belt lane; `cap` — items per second it can move. */
interface DropLink {
  producer: MachineState;
  node: LaneNode;
  lane: LaneIndex;
  share: number;
  cap: number;
  bulk: boolean;
}

/** Options of `solveSteadyState`. */
export interface SteadyStateOptions {
  /**
   * Lanes still filling (transient), keyed `fillingKey(node, lane)` (`LaneNode.index` is the same for every solve of one
   * blueprint): everything that arrives on such a lane counts as taken, so upstream splitters and producers see a sink
   * that takes all. Default: none (the steady state).
   */
  filling?: ReadonlySet<number>;
  /** Outer steps at most (default `maxOuterIterations`): for checking that a verdict does not depend on it. */
  maxIterations?: number;
  /** Share of its capacity that a lane carries past arms with several items in hand (default 1): see `bulkLaneShare`. */
  bulkLaneShare?: number;
  /**
   * Smaller details of the game that the validator rule leaves out (`strainsLanes`): a blocked lane holds back the arms at its end
   * first, since what already moves passes before their drops; a machine with several arms uses the belts that serve
   * it; input ports are full belts, and a blueprint without splitters is solved too.
   */
  detailed?: boolean;
}

/** Result of `solveSteadyState`: final flows of the contracted lane graph and machine utilizations. */
export interface SteadyStateSolution {
  converged: boolean;
  iterations: number;
  /** Largest throttle residual at the last outer step. */
  residual: number;
  network: ReturnType<typeof buildLaneNetwork>;
  machines: ReadonlyMap<number, MachineState>;
  /** Actual rate of each machine, a share of its crafting speed: its throttle or the share it got of its scarcest input. */
  rates: ReadonlyMap<MachineState, number>;
  plannedByRecipe: ReadonlyMap<string, number>;
  /** Contracted graph: kept nodes in topological order and their edges. */
  order: readonly LaneNode[];
  outgoing: ReadonlyMap<LaneNode, readonly LaneEdge[]>;
  incoming: ReadonlyMap<LaneNode, readonly LaneEdge[]>;
  /** Per lane, after lane and limiter clipping. */
  arrivals: ReadonlyMap<LaneNode, Lanes>;
  /** Per lane: taken by inserters, sent on and exported. */
  used: ReadonlyMap<LaneNode, Lanes>;
  consumed: ReadonlyMap<LaneNode, Lanes>;
  usedOnEdge: ReadonlyMap<LaneEdge, Lanes>;
  portNode: (p: SpatialBlueprintIR['inputs'][number]) => LaneNode | undefined;
  portOutputs: ReadonlyMap<LaneNode, string>;
  portInputs: ReadonlySet<LaneNode>;
  /** Where each producer drops onto belts, with its share of the output. */
  drops: ReadonlyMap<MachineState, ReadonlyArray<{ node: LaneNode; lane: LaneIndex; share: number; bulk: boolean }>>;
  /** Consumers picking up at each node. */
  pickups: ReadonlyMap<LaneNode, ReadonlyArray<{ consumer: MachineState; near: LaneIndex }>>;
  /** Throttle headroom of the producers upstream of a consumer's pickups of an item (items/s). */
  headroom: (m: MachineState, itemId: string) => number;
}

const solved = new WeakMap<SpatialBlueprintIR, { catalog: IGameDataCatalog; entities: number; wires: number; solution: SteadyStateSolution | undefined }>();

/**
 * `solveSteadyState` without options, solved once per blueprint object (the steady-state and warmup rules of one
 * pipeline run share it). A blueprint whose entities or wires changed since is solved again.
 */
export function steadyStateOf(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): SteadyStateSolution | undefined {
  const entities = bp.entities.length;
  const wires = bp.wires?.length ?? 0;
  const hit = solved.get(bp);
  if (hit && hit.catalog === catalog && hit.entities === entities && hit.wires === wires) return hit.solution;
  const solution = solveSteadyState(bp, catalog);
  solved.set(bp, { catalog, entities, wires, solution });
  return solution;
}

/**
 * Steady state of the coupled lanes and machines: machines are not clamped to their planned rates but run up to their
 * physical crafting speed, bounded by real ingredient supply, downstream backpressure and circuit belt rate limiters
 * (`detectBeltRateLimits`). `undefined` when the blueprint has nothing to solve (no splitter, no production plan or a
 * single recipe).
 */
export function solveSteadyState(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, options: SteadyStateOptions = {}): SteadyStateSolution | undefined {
    const network = buildLaneNetwork(bp, catalog);
    const { nodes, edges, byTile, tileKey } = network;
    if (!nodes.length || (!options.detailed && !nodes.some((n) => n.kind === 'splitter'))) return undefined;

    const compact = asCompactBlueprint(bp);
    const domains = validationDomains(bp);
    const hasPlan = domains.some((d) => (d.production?.length ?? 0) > 0);
    if (!hasPlan) return undefined;

    const effectsAt = spatialMachineEffects(bp, catalog);
    const world = new Map(bp.entities.map((e) => [e.id, e]));
    const machines = new Map<number, MachineState>();
    const plannedByRecipe = new Map<string, number>();

    for (const domain of domains) {
      const plans = new Map(domain.production?.map((n) => [n.recipeId, n]));
      const furnaceRecipe = domain.production?.find((n) => catalog.getEntity(n.machineId).category === 'furnace')?.recipeId;
      const labRecipe = domain.production?.find((n) => catalog.getEntity(n.machineId).category === 'lab')?.recipeId;
      const domainTotals = new Map<string, number>();
      const local: Array<{ recipeId: string; state: MachineState; crafts: number }> = [];

      for (const placed of domain.entities) {
        const entity = world.get(placed.id) ?? placed;
        if (entity.overflowRecycler || isColdStartMachine(entity, plans, catalog)) continue;
        const proto = entityPrototype(catalog, entity);
        const recipeId = entity.recipeId
          ?? (proto.category === 'furnace' ? furnaceRecipe : proto.category === 'lab' ? labRecipe : undefined);
        if (!recipeId || !proto.craftingSpeed) continue;
        const recipe = catalog.getRecipe(recipeId);
        const eff = effectsAt(entity, recipeId);
        const crafts = eff.craftingSpeed / recipe.craftTimeSec;
        const prod = recipeProductivity(recipe, eff);
        const drain = proto.sciencePackDrainRate ?? 1;
        const inCap: Rates = new Map();
        const outCap: Rates = new Map();
        const fluidInCap: Rates = new Map();
        const fluidOutCap: Rates = new Map();
        for (const ing of recipe.ingredients) {
          if (ing.isFluid) add(fluidInCap, ing.itemId, crafts * ing.amount * drain);
          else add(inCap, ing.itemId, crafts * ing.amount * drain);
        }
        const fuel = burnerFuel(proto, catalog, plans.get(recipeId), eff.consumption);
        if (fuel) add(inCap, fuel.itemId, fuel.perSecond);
        const retains = proto.category === 'lab' || proto.category === 'rocket-silo';
        if (!retains) {
          for (const res of recipe.results) {
            if (res.isFluid) add(fluidOutCap, res.itemId, crafts * productiveAmount(res, prod));
            else add(outCap, res.itemId, crafts * productiveAmount(res, prod));
          }
        }
        const primaryRes = recipe.results[0];
        const primaryOutputCap = primaryRes ? crafts * productiveAmount(primaryRes, prod) : crafts;
        const state: MachineState = {
          entity,
          recipeId,
          retains,
          inCap,
          outCap,
          fluidInCap,
          fluidOutCap,
          primaryOutputCap,
          inUtils: new Map([...inCap.keys()].map((k) => [k, 1])),
          inUtil: 1,
          outUtil: 1
        };
        domainTotals.set(recipeId, (domainTotals.get(recipeId) ?? 0) + primaryOutputCap);
        local.push({ recipeId, state, crafts });
      }

      for (const [recipeId, plan] of plans) {
        const primaryOut = plan.outputs[0]?.ratePerSec;
        if (primaryOut !== undefined && primaryOut > 0) {
          plannedByRecipe.set(recipeId, (plannedByRecipe.get(recipeId) ?? 0) + primaryOut);
        }
      }
      for (const { recipeId, state } of local) {
        const plan = plans.get(recipeId);
        const target = plan?.outputs[0]?.ratePerSec;
        const totalCap = domainTotals.get(recipeId) ?? 0;
        // Start from planned utilization so capped factories begin in balance while uncapped sinks expand to 1.0.
        if (target !== undefined && totalCap > eps) state.outUtil = Math.min(1, target / totalCap);
        machines.set(state.entity.id, state);
      }
    }
    const distinctRecipes = new Set([...machines.values()].map((m) => m.recipeId));
    if (distinctRecipes.size <= 1 && !hasSpoilageBuffer(bp, catalog)) return undefined;

    const tiles = new Map<string, PlacedEntity>();
    for (const e of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(e.tx + dx, e.ty + dy), e);
    }

    for (const state of bufferStates(bp, catalog, tiles)) {
      machines.set(state.entity.id, state);
      distinctRecipes.add(state.recipeId);
    }
    if (distinctRecipes.size <= 1) return undefined;

    const pickups = new Map<LaneNode, Array<{ consumer: MachineState; near: LaneIndex }>>();
    const dropLinks = new Map<LaneNode, Array<DropLink>>();
    const directSupply = new Map<number, Set<string>>();
    const directConsumers = new Map<number, Array<{ consumer: MachineState; share: number }>>();
    const directProducers = new Map<number, Array<{ producer: MachineState; share: number }>>();
    const unloaderTmp = new Map<number, Array<{ node?: LaneNode; consumer?: MachineState; lane: LaneIndex; cap: number; bulk: boolean }>>();

    for (const arm of [...bp.entities].sort((a, b) => a.id - b.id)) {
      const proto = entityPrototype(catalog, arm);
      if (proto.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(arm, tiles);
      if (!pickup || !drop) continue;
      const producer = machines.get(pickup.id);
      const consumer = machines.get(drop.id);
      if (producer && consumer) {
        const set = directSupply.get(consumer.entity.id) ?? new Set();
        for (const it of producer.outCap.keys()) set.add(it);
        directSupply.set(consumer.entity.id, set);
      }
      if (producer) {
        const node = consumer ? undefined : byTile.get(tileKey(drop.tx, drop.ty));
        (unloaderTmp.get(producer.entity.id) ?? unloaderTmp.set(producer.entity.id, []).get(producer.entity.id)!).push({
          ...(node && { node }),
          ...(consumer && { consumer }),
          lane: node ? laneFromSide(arm.dir, node.dir) : 0,
          cap: consumer ? (proto.directItemsPerSecond ?? 0) : (proto.beltItemsPerSecond ?? 0),
          bulk: busyLaneArmShare * (proto.directItemsPerSecond ?? 0) > 2 * busyLaneSwingRate
        });
      }
      if (consumer) {
        const node = byTile.get(tileKey(pickup.tx, pickup.ty));
        if (node && node.kind !== 'splitter') {
          const list = pickups.get(node) ?? [];
          if (!list.some((entry) => entry.consumer === consumer)) list.push({ consumer, near: laneFromSide(arm.dir, node.dir) });
          pickups.set(node, list);
        }
      }
    }
    const producerDrops = new Map<MachineState, DropLink[]>();
    for (const [pid, list] of unloaderTmp) {
      const producer = machines.get(pid)!;
      const totalCap = list.reduce((s, x) => s + x.cap, 0);
      if (!totalCap) continue;
      for (const x of list) {
        const share = x.cap / totalCap;
        if (x.consumer) {
          (directConsumers.get(pid) ?? directConsumers.set(pid, []).get(pid)!).push({ consumer: x.consumer, share });
          (directProducers.get(x.consumer.entity.id) ?? directProducers.set(x.consumer.entity.id, []).get(x.consumer.entity.id)!).push({ producer, share });
        } else if (x.node && x.node.kind !== 'splitter') {
          const link: DropLink = { producer, node: x.node, lane: x.lane, share, cap: x.cap, bulk: x.bulk };
          (dropLinks.get(x.node) ?? dropLinks.set(x.node, []).get(x.node)!).push(link);
          (producerDrops.get(producer) ?? producerDrops.set(producer, []).get(producer)!).push(link);
        }
      }
    }

    const portNode = (p: SpatialBlueprintIR['inputs'][number]) => {
      if (p.isFluid || p.offsetTile === undefined) return undefined;
      const [tx, ty] = p.side === 'left' ? [0, p.offsetTile] : p.side === 'right' ? [bp.width - 1, p.offsetTile]
        : p.side === 'top' ? [p.offsetTile, 0] : [p.offsetTile, bp.height - 1];
      return byTile.get(tileKey(tx, ty));
    };
    const portInputSet = new Set<LaneNode>();
    const portInputs: Array<{ node: LaneNode; itemId: string; rate: number }> = [];
    for (const p of bp.inputs) {
      const n = portNode(p);
      if (!n) continue;
      // Composed factories connect raw input ports to full belts (matching Factorio infinity chests);
      // single-domain sketches declare explicit input rates.
      const rate = compact || options.detailed ? Math.max(p.ratePerSec, n.capacity) : p.ratePerSec;
      portInputs.push({ node: n, itemId: p.itemId, rate });
      portInputSet.add(n);
    }
    const portOutputs = new Map<LaneNode, string>();
    for (const p of bp.outputs) {
      const n = portNode(p);
      if (n) portOutputs.set(n, p.itemId);
    }
    const beltLimits = detectBeltRateLimits(bp.entities, bp.wires);

    // Contract straight degree-1 pass-through belt runs so a 50k-entity megabase shrinks to ~1.5k active nodes.
    const rawOut = new Map<LaneNode, LaneEdge[]>();
    const rawIn = new Map<LaneNode, LaneEdge[]>();
    for (const e of edges) {
      (rawOut.get(e.from) ?? rawOut.set(e.from, []).get(e.from)!).push(e);
      (rawIn.get(e.to) ?? rawIn.set(e.to, []).get(e.to)!).push(e);
    }
    const keepNode = (n: LaneNode) => {
      if (n.kind === 'splitter' || pickups.has(n) || dropLinks.has(n) || portInputSet.has(n) || portOutputs.has(n) || beltLimits.has(n.entity.id)) return true;
      const ins = rawIn.get(n) ?? [];
      const outs = rawOut.get(n) ?? [];
      return ins.length !== 1 || outs.length !== 1 || ins[0]!.mapping !== 'keep' || outs[0]!.mapping !== 'keep' || n.capacity < ins[0]!.from.capacity;
    };
    const kept = nodes.filter(keepNode);
    const keptSet = new Set(kept);
    const outgoing = new Map<LaneNode, LaneEdge[]>();
    const incomingEdges = new Map<LaneNode, LaneEdge[]>();
    const indegree = new Map<LaneNode, number>(kept.map((n) => [n, 0]));
    for (const n of kept) {
      for (const e of rawOut.get(n) ?? []) {
        let cur = e.to;
        let lastEdge = e;
        while (!keptSet.has(cur)) {
          const nexts = rawOut.get(cur) ?? [];
          if (nexts.length !== 1) break;
          lastEdge = nexts[0]!;
          cur = lastEdge.to;
        }
        if (!keptSet.has(cur)) continue;
        const ce: LaneEdge = {
          from: n, to: cur, half: e.half, toHalf: lastEdge.toHalf, mapping: lastEdge.mapping, unmodeled: e.unmodeled || lastEdge.unmodeled
        };
        (outgoing.get(n) ?? outgoing.set(n, []).get(n)!).push(ce);
        (incomingEdges.get(cur) ?? incomingEdges.set(cur, []).get(cur)!).push(ce);
        indegree.set(cur, indegree.get(cur)! + 1);
      }
    }
    const order: LaneNode[] = [];
    const ready = kept.filter((n) => indegree.get(n) === 0);
    while (ready.length) {
      ready.sort((a, b) => a.index - b.index);
      const n = ready.shift()!;
      order.push(n);
      for (const e of outgoing.get(n) ?? []) {
        const left = indegree.get(e.to)! - 1;
        indegree.set(e.to, left);
        if (left === 0) ready.push(e.to);
      }
    }

    const filling = options.filling;
    // Items that can reach each node (from producers' drops and input ports, splitter filters ignored): a consumer's
    // unmet demand for an item is attached to its last pickup on a belt that can carry it.
    const carries = new Map<LaneNode, Set<string>>();
    for (const node of order) {
      const here = carries.get(node) ?? carries.set(node, new Set()).get(node)!;
      for (const dl of dropLinks.get(node) ?? []) for (const it of dl.producer.outCap.keys()) here.add(it);
      for (const s of portInputs) if (s.node === node) here.add(s.itemId);
      for (const e of outgoing.get(node) ?? []) {
        const next = carries.get(e.to) ?? carries.set(e.to, new Set()).get(e.to)!;
        for (const it of here) next.add(it);
      }
    }
    let pulls = new Map<LaneEdge, Lanes>();

    /** Order in which a machine with arms on several belts relies on them: the belt fewest machines share comes last in it. */
    const position = new Map<LaneNode, number>();
    if (options.detailed) {
      const belts = new Map<LaneNode, { nodes: LaneNode[]; machines: Set<MachineState> }>();
      for (const start of order) {
        if (belts.has(start)) continue;
        const belt = { nodes: [start], machines: new Set<MachineState>() };
        belts.set(start, belt);
        for (const node of belt.nodes) {
          for (const { consumer } of pickups.get(node) ?? []) belt.machines.add(consumer);
          for (const next of [...(outgoing.get(node) ?? []).map(({ to }) => to), ...(incomingEdges.get(node) ?? []).map(({ from }) => from)]) {
            if (belts.has(next)) continue;
            belts.set(next, belt);
            belt.nodes.push(next);
          }
        }
      }
      [...order.keys()].sort((a, b) => belts.get(order[b]!)!.machines.size - belts.get(order[a]!)!.machines.size || a - b)
        .forEach((index, rank) => position.set(order[index]!, rank));
    }
    const offers = new Map<MachineState, Map<string, Map<LaneNode, number>>>();
    for (const [node, list] of pickups) for (const { consumer } of list) for (const it of consumer.inCap.keys()) {
      const byItem = offers.get(consumer) ?? offers.set(consumer, new Map()).get(consumer)!;
      (byItem.get(it) ?? byItem.set(it, new Map()).get(it)!).set(node, 0);
    }
    /** What the pickups a machine relies on more offered in the sweeps before; records `there` as the offer of this one. */
    const laterSupply = (consumer: MachineState, it: string, node: LaneNode, there: number) => {
      const own = offers.get(consumer)?.get(it);
      if (!own || own.size < 2) return 0;
      own.set(node, (own.get(node)! + there) / 2);
      let sum = 0;
      for (const [other, offer] of own) if (position.get(other)! > position.get(node)!) sum += offer;
      return sum;
    };
    /** One forward (supply) and backward (use) pass over the contracted graph at the current utilizations. */
    const sweep = () => {
        const incoming = new Map<LaneNode, Lanes>();
        const lanesOf = (n: LaneNode) => {
          let l = incoming.get(n);
          if (!l) incoming.set(n, l = emptyLanes());
          return l;
        };
        for (const s of portInputs) {
          add(lanesOf(s.node)[0], s.itemId, s.rate / 2);
          add(lanesOf(s.node)[1], s.itemId, s.rate / 2);
        }
        const arrivals = new Map<LaneNode, Lanes>();
        const offered = new Map<LaneNode, Lanes>();
        const consumed = new Map<LaneNode, Lanes>();
        const sent = new Map<LaneEdge, Lanes>();
        const machTaken = new Map<MachineState, Rates>();
        /** Largest amount left on the lanes after each consumer took at one of its pickups: what it could take more. */
        const machSpare = new Map<MachineState, Rates>();
        const lastPickup = new Map<MachineState, Map<string, LaneNode>>();
        const remDemand = new Map<MachineState, Rates>();
        const demanded = new Map<MachineState, Rates>();
        const wished = new Map<LaneNode, Rates>();

        for (const m of machines.values()) {
          const d: Rates = new Map();
          const ds = directSupply.get(m.entity.id);
          for (const [it, cap] of m.inCap) {
            if (ds?.has(it)) continue;
            let lim = m.outUtil;
            for (const [k, u] of m.inUtils) if (k !== it) lim = Math.min(lim, u);
            d.set(it, cap * lim);
          }
          remDemand.set(m, d);
          if (options.detailed) demanded.set(m, new Map(d));
        }

        for (const node of order) {
          const lanes = lanesOf(node);
          for (const dl of dropLinks.get(node) ?? []) {
            for (const [it, cap] of dl.producer.outCap) add(lanes[dl.lane], it, cap * effective(dl.producer) * dl.share);
          }
          const half = laneLimit(node);
          const drops = options.bulkLaneShare === undefined ? undefined : dropLinks.get(node);
          const factors = half > 0 ? lanes.map((l, lane) => {
            const filled = drops?.some((link) => link.bulk && link.lane === lane) ? half * options.bulkLaneShare! : half;
            return Math.min(1, filled / Math.max(laneTotal(l), eps));
          }) : [1, 1];
          const beltCap = beltLimits.get(node.entity.id);
          const preTotal = laneTotal(lanes[0]) + laneTotal(lanes[1]);
          const rateFactor = beltCap !== undefined && preTotal > beltCap + eps ? beltCap / preTotal : 1;
          if (factors[0]! < 1 || factors[1]! < 1 || rateFactor < 1) {
            offered.set(node, [new Map(lanes[0]), new Map(lanes[1])]);
            for (const idx of [0, 1] as const) {
              const scale = factors[idx]! * rateFactor;
              if (scale < 1) for (const [it, r] of lanes[idx]) lanes[idx].set(it, r * scale);
            }
          }
          arrivals.set(node, [new Map(lanes[0]), new Map(lanes[1])]);
          const taken = emptyLanes();
          for (const { consumer, near } of pickups.get(node) ?? []) {
            const needs = remDemand.get(consumer)!;
            for (const [it, need] of needs) {
              const there = (lanes[0].get(it) ?? 0) + (lanes[1].get(it) ?? 0);
              // A machine with arms on several belts takes from each, so the first belt serves what the others cannot.
              const elsewhere = options.detailed ? laterSupply(consumer, it, node, there) : 0;
              let left = Math.max(0, need - elsewhere);
              const kept = need - left;
              for (const idx of [near, (1 - near) as LaneIndex]) {
                if (left <= eps) break;
                const avail = lanes[idx].get(it) ?? 0;
                if (avail <= eps) continue;
                const amt = Math.min(left, avail);
                lanes[idx].set(it, avail - amt);
                add(taken[idx], it, amt);
                add(machTaken.get(consumer) ?? machTaken.set(consumer, new Map()).get(consumer)!, it, amt);
                left -= amt;
              }
              // Producers behind a later belt hear of the whole need, or they would stay idle while an earlier one serves it.
              const wish = (demanded.get(consumer)?.get(it) ?? 0) - elsewhere - (need - kept - left);
              if (options.detailed && offers.get(consumer)!.get(it)!.size > 1 && wish > eps) {
                add(wished.get(node) ?? wished.set(node, new Map()).get(node)!, it, wish);
              }
              left += kept;
              needs.set(it, left);
              const spare = machSpare.get(consumer) ?? machSpare.set(consumer, new Map()).get(consumer)!;
              spare.set(it, Math.max(spare.get(it) ?? 0, there - (need - left)));
              if (carries.get(node)?.has(it)) (lastPickup.get(consumer) ?? lastPickup.set(consumer, new Map()).get(consumer)!).set(it, node);
            }
          }
          consumed.set(node, taken);
          const links = outgoing.get(node) ?? [];
          const emit = (link: LaneEdge, lane: LaneIndex, it: string, rate: number) => {
            if (rate <= 0) return;
            add(lanesOf(link.to)[link.mapping === 'keep' ? lane : link.mapping]!, it, rate);
            add((sent.get(link) ?? sent.set(link, emptyLanes()).get(link)!)[lane], it, rate);
          };
          if (node.kind === 'splitter') {
            const branches = [0, 1].map((h) => links.find((l) => l.half === h));
            const live = branches.filter((l): l is LaneEdge => !!l);
            const { splitterOutputPriority: prio, splitterFilterItemId: filt } = node.entity;
            const pHalf = prio === 'left' ? 0 : prio === 'right' ? 1 : undefined;
            for (const lane of [0, 1] as const) {
              for (const it of [...lanes[lane].keys()].sort()) {
                const total = lanes[lane].get(it) ?? 0;
                if (total <= eps) continue;
                const offer = [0, 0];
                const pull = branches.map((l) => (l ? (pulls.get(l)?.[lane].get(it) ?? 0) : 0));
                if (live.length === 1) offer[branches.indexOf(live[0]!)] = total;
                else if (filt !== undefined && pHalf !== undefined) offer[it === filt ? pHalf : 1 - pHalf] = total;
                else if (pHalf !== undefined) { offer[pHalf] = total; offer[1 - pHalf] = Math.max(0, total - pull[pHalf]!); }
                else { offer[0] = Math.max(total / 2, total - pull[1]!); offer[1] = Math.max(total / 2, total - pull[0]!); }
                for (const [h, link] of branches.entries()) if (link && offer[h]! > 0) emit(link, lane, it, offer[h]!);
              }
            }
          } else {
            for (const link of links) for (const idx of [0, 1] as const) for (const [it, r] of lanes[idx]) emit(link, idx, it, r);
          }
        }

        // Unmet demand of each consumer, at its last pickup of the item, runs back up the lanes: what producers
        // upstream could still deliver there (continuous backpressure target, no jump at the balance point).
        const unmetSeed = new Map<LaneNode, Rates>(wished);
        for (const [consumer, needs] of remDemand) {
          for (const [it, left] of needs) {
            const at = lastPickup.get(consumer)?.get(it);
            if (at && left > eps && !(options.detailed && offers.get(consumer)!.get(it)!.size > 1)) add(unmetSeed.get(at) ?? unmetSeed.set(at, new Map()).get(at)!, it, left);
          }
        }
        const unmetAt = new Map<LaneNode, Rates>();
        const used = new Map<LaneNode, Lanes>();
        const usedOnEdge = new Map<LaneEdge, Lanes>();
        const pullEdge = (link: LaneEdge, lane: LaneIndex, it: string, rate: number) => {
          if (!(rate > 0)) return;
          add((usedOnEdge.get(link) ?? usedOnEdge.set(link, emptyLanes()).get(link)!)[lane], it, rate);
        };
        for (let i = order.length - 1; i >= 0; i--) {
          const node = order[i]!;
          const taken = consumed.get(node)!;
          const total: Lanes = [new Map(taken[0]), new Map(taken[1])];
          const outItem = portOutputs.get(node);
          const arrival = arrivals.get(node)!;
          if (outItem) {
            for (const lane of [0, 1] as const) add(total[lane], outItem, (arrival[lane].get(outItem) ?? 0) - (taken[lane].get(outItem) ?? 0));
          }
          for (const link of outgoing.get(node) ?? []) {
            const eu = usedOnEdge.get(link);
            if (eu) for (const lane of [0, 1] as const) for (const [it, r] of eu[lane]) add(total[lane], it, r);
          }
          // Demand from further on passes through this node only up to its spare throughput (belt or rate limiter).
          const through = laneTotal(arrival[0]) + laneTotal(arrival[1]);
          const limit = beltLimits.get(node.entity.id);
          // A splitter carries two belts.
          const room = Math.max(0, Math.min(node.kind === 'splitter' ? 2 * node.capacity : node.capacity, limit ?? Infinity) - through);
          const want: Rates = new Map(unmetSeed.get(node));
          const further: Rates = new Map();
          for (const link of outgoing.get(node) ?? []) for (const [it, r] of unmetAt.get(link.to) ?? []) add(further, it, r);
          if (outItem) add(further, outItem, room);
          for (const [it, r] of further) add(want, it, Math.min(r, room));
          for (const lane of [0, 1] as const) {
            if (!filling?.has(fillingKey(node, lane))) continue;
            // A lane that is still filling takes everything that arrives, and has room for more.
            total[lane] = new Map(arrival[lane]);
            for (const it of arrival[lane].keys()) add(want, it, room);
          }
          unmetAt.set(node, want);
          used.set(node, total);
          const feeds = incomingEdges.get(node);
          if (!feeds) continue;
          const before = offered.get(node);
          for (const lane of [0, 1] as const) {
            for (const [it, rate] of total[lane]) {
              const arrived = arrival[lane].get(it) ?? 0;
              if (arrived <= eps) continue;
              const draw = Math.min(rate, arrived);
              const brought = Math.max(arrived, before?.[lane].get(it) ?? 0);
              const contrib = (l: LaneEdge): [number, number] => {
                const f = sent.get(l);
                if (!f) return [0, 0];
                if (l.mapping === 'keep') return lane === 0 ? [f[0].get(it) ?? 0, 0] : [0, f[1].get(it) ?? 0];
                return l.mapping === lane ? [f[0].get(it) ?? 0, f[1].get(it) ?? 0] : [0, 0];
              };
              if (node.kind === 'splitter') {
                const offer = [0, 0];
                const br = feeds.map(contrib);
                for (const [idx, l] of feeds.entries()) offer[l.toHalf ?? 0]! += br[idx]![0] + br[idx]![1];
                const fromE = offer[0]! + offer[1]!;
                if (fromE <= 0) continue;
                const dem = Math.min(fromE, draw * fromE / brought);
                const first = node.entity.splitterInputPriority === 'left' ? 0 : node.entity.splitterInputPriority === 'right' ? 1 : undefined;
                const tk = [0, 0];
                if (first !== undefined) {
                  tk[first] = Math.min(dem, offer[first]!);
                  tk[1 - first] = Math.min(offer[1 - first]!, dem - tk[first]!);
                } else if (offer[0]! < dem / 2) {
                  tk[0] = offer[0]!;
                  tk[1] = Math.min(offer[1]!, dem - offer[0]!);
                } else if (offer[1]! < dem / 2) {
                  tk[1] = offer[1]!;
                  tk[0] = Math.min(offer[0]!, dem - offer[1]!);
                } else {
                  tk[0] = tk[1] = dem / 2;
                }
                for (const [idx, l] of feeds.entries()) {
                  const h = l.toHalf ?? 0;
                  if (!(offer[h]! > 0)) continue;
                  for (const s of [0, 1] as const) if (br[idx]![s] > 0) pullEdge(l, s, it, tk[h]! * br[idx]![s] / offer[h]!);
                }
              } else {
                const br = feeds.map(contrib);
                let straight = 0;
                let side = 0;
                for (const [idx, l] of feeds.entries()) {
                  const f = br[idx]![0] + br[idx]![1];
                  if (l.mapping === 'keep') straight += f;
                  else side += f;
                }
                if (straight + side <= 0) continue;
                const pulled = options.detailed ? Math.min(straight + side, draw) : draw * (straight + side) / brought;
                const fromS = node.kind === 'belt' && side > eps ? Math.min(straight, pulled) : pulled * straight / (straight + side);
                for (const [idx, l] of feeds.entries()) {
                  const sh = l.mapping === 'keep' ? (straight > 0 ? fromS / straight : 0) : (side > 0 ? (pulled - fromS) / side : 0);
                  for (const s of [0, 1] as const) if (br[idx]![s] > 0) pullEdge(l, s, it, br[idx]![s] * sh);
                }
              }
            }
          }
        }
        pulls = usedOnEdge;
        return { arrivals, offered, used, consumed, usedOnEdge, machTaken, machSpare, unmetAt };
    };

    /** Items per second that arms put onto one lane of a node at the producers' effective rates. */
    const dropsAt = (node: LaneNode, lane: LaneIndex, it: string) => (dropLinks.get(node) ?? []).reduce((sum, link) =>
      sum + (link.lane === lane ? (link.producer.outCap.get(it) ?? 0) * effective(link.producer) * link.share : 0), 0);

    /** Share of what one arm drops that its lane takes: what passes the arm goes first. */
    const takenShare = ({ node, lane }: DropLink, it: string) => {
      const arrived = last.arrivals.get(node)?.[lane].get(it) ?? 0;
      const own = dropsAt(node, lane, it);
      if (arrived <= eps || own <= eps) return 1;
      const passing = Math.max(0, (last.offered.get(node)?.[lane].get(it) ?? arrived) - own);
      return Math.max(0, Math.min(1, ((last.used.get(node)?.[lane].get(it) ?? 0) - passing) / own));
    };
    /** A machine with several output arms gives more to those whose lanes take it, as far as each arm can carry. */
    const shiftDrops = () => {
      for (const [producer, links] of producerDrops) {
        if (links.length < 2) continue;
        const total = laneTotal(producer.outCap) * effective(producer);
        const whole = links.reduce((sum, { share }) => sum + share, 0);
        if (total <= eps) continue;
        const [it] = producer.outCap.keys();
        const wanted = links.map((link) => Math.min(link.cap / total, link.share * takenShare(link, it!) + idleArmShare));
        const sum = wanted.reduce((a, b) => a + b, 0);
        links.forEach((link, index) => {
          link.share += maxThrottleStep * (wanted[index]! * whole / sum - link.share);
        });
      }
    };

    /** Direct-insertion supply per (consumer, item) at the producers' effective rates. */
    const directSupplyByConsumer = () => {
      const result = new Map<number, Rates>();
      for (const [cid, prods] of directProducers) {
        const sup: Rates = new Map();
        for (const { producer, share } of prods) for (const [it, cap] of producer.outCap) add(sup, it, cap * effective(producer) * share);
        result.set(cid, sup);
      }
      return result;
    };

    // A throttled producer holds a full belt: its consumers downstream can take more at once (the throttle exists only
    // for want of demand). So each consumer's supply counts the throttle headroom of the producers whose drops reach
    // one of its pickups of that item, and of its direct-insertion producers.
    const upstream = new Map<MachineState, Map<string, Map<MachineState, number>>>();
    for (const [producer, drops] of producerDrops) {
      const reach = new Map<LaneNode, number>();
      for (const { node, share } of drops) {
        const stack = [node];
        const seen = new Set<LaneNode>();
        while (stack.length) {
          const n = stack.pop()!;
          if (seen.has(n)) continue;
          seen.add(n);
          reach.set(n, options.detailed ? 1 : Math.min(1, (reach.get(n) ?? 0) + share));
          for (const e of outgoing.get(n) ?? []) stack.push(e.to);
        }
      }
      for (const [n, share] of [...reach].sort(([a], [b]) => a.index - b.index)) {
        for (const { consumer } of pickups.get(n) ?? []) {
          for (const it of producer.outCap.keys()) {
            if (!consumer.inCap.has(it)) continue;
            const byItem = upstream.get(consumer) ?? upstream.set(consumer, new Map()).get(consumer)!;
            const byProducer = byItem.get(it) ?? byItem.set(it, new Map()).get(it)!;
            byProducer.set(producer, Math.max(byProducer.get(producer) ?? 0, share));
          }
        }
      }
    }
    const headroom = (m: MachineState, it: string) => {
      let sum = 0;
      for (const [producer, share] of upstream.get(m)?.get(it) ?? []) sum += (producer.outCap.get(it) ?? 0) * Math.max(0, producer.inUtil - producer.outUtil) * share;
      return sum;
    };
    const directPotential = (m: MachineState, it: string) => {
      let sum = 0;
      for (const { producer, share } of directProducers.get(m.entity.id) ?? []) sum += (producer.outCap.get(it) ?? 0) * producer.inUtil * share;
      return sum;
    };

    // The coupled iteration used to update every machine once per step from flows of the step before, so
    // a backpressure loop through k machines lagged k steps and could cycle for ever (the shared-bus overdraw loop
    // steel → frames → packs → LDS backpressure → steel lags ~5). Now supply settles within each step (sweeps with
    // immediate input updates), and only the backpressure throttle lags one step, with a step that halves whenever
    // its direction flips. Deterministic: fixed sweep order and arithmetic.
    let last = sweep();
    /** What the verdict reads: delivered planned outputs, then terminal (retaining) recipes by id. */
    /** The planned value of each entry of `verdictOf`: its changes are measured against plan, so a value near 0 settles. */
    const verdictScale: number[] = [];
    const verdictOf = () => {
      const values: number[] = [];
      const scale: number[] = [];
      for (const p of bp.outputs) {
        const node = p.isFluid ? undefined : portNode(p);
        if (!node) continue;
        scale.push(p.ratePerSec);
        const arrival = last.arrivals.get(node);
        const use = last.used.get(node);
        values.push(arrival && use ? Math.min(laneTotalOf(arrival, p.itemId), laneTotalOf(use, p.itemId)) : 0);
      }
      const byRecipe = new Map<string, number>();
      for (const m of machines.values()) {
        if (!m.retains) continue;
        let rate = m.outUtil;
        for (const [it, cap] of m.inCap) rate = Math.min(rate, (last.machTaken.get(m)?.get(it) ?? 0) / cap);
        byRecipe.set(m.recipeId, (byRecipe.get(m.recipeId) ?? 0) + m.primaryOutputCap * rate);
      }
      for (const recipeId of [...byRecipe.keys()].sort()) {
        values.push(byRecipe.get(recipeId)!);
        scale.push(plannedByRecipe.get(recipeId) ?? 0);
      }
      if (!verdictScale.length) verdictScale.push(...scale);
      return values;
    };
    const history: number[][] = [];
    const window = options.detailed ? detailedWindow : stableWindow;
    const steps = new Map<MachineState, { size: number; sign: number }>();
    const supplySteps = new Map<string, { size: number; sign: number }>();
    let converged = false;
    let residual = Infinity;
    let iterations = 0;
    for (let outer = 0; outer < (options.maxIterations ?? maxOuterIterations); outer++) {
      iterations = outer + 1;
      for (let inner = 0; inner < maxSupplySweeps; inner++) {
        let delta = 0;
        for (const m of machines.values()) {
          const ds = directSupply.get(m.entity.id);
          let low = 1;
          for (const [it, cap] of m.inCap) {
            const supply = ds?.has(it) ? directPotential(m, it)
              : (last.machTaken.get(m)?.get(it) ?? 0) + (last.machSpare.get(m)?.get(it) ?? 0) + headroom(m, it);
            const prev = m.inUtils.get(it) ?? 1;
            const diff = Math.min(1, supply / cap) - prev;
            // Consumers that compete for one lane can flip between two states; a step that halves on every flip of
            // direction settles them (full steps otherwise, so a production chain still settles in one sweep each).
            const key = `${m.entity.id}\u0000${it}`;
            const step = supplySteps.get(key) ?? supplySteps.set(key, { size: 1, sign: 0 }).get(key)!;
            const sign = Math.sign(diff);
            if (sign !== 0 && step.sign !== 0 && sign !== step.sign) step.size = Math.max(minThrottleStep, step.size / 2);
            else if (sign !== 0 && sign === step.sign) step.size = Math.min(1, step.size * stepGrowth);
            if (sign !== 0) step.sign = sign;
            const next = prev + step.size * diff;
            delta = Math.max(delta, Math.abs(next - prev));
            m.inUtils.set(it, next);
            low = Math.min(low, next);
          }
          m.inUtil = low;
        }
        last = sweep();
        if (delta < supplyTolerance) break;
      }

      // Fluid backpressure: fluid-only producers (e.g. sulfuric-acid, lubricant) cannot consume solid inputs faster
      // than downstream machines consume their fluid outputs (or fluid output ports export them).
      const fluidDemand: Rates = new Map();
      const fluidProdCap: Rates = new Map();
      for (const p of bp.outputs) if (p.isFluid) add(fluidDemand, p.itemId, p.ratePerSec);
      for (const m of machines.values()) {
        const effUtil = Math.min(m.inUtil, m.outUtil);
        for (const [f, cap] of m.fluidInCap) add(fluidDemand, f, cap * effUtil);
        for (const [f, cap] of m.fluidOutCap) add(fluidProdCap, f, cap);
      }

      const directSupByConsumer = directSupplyByConsumer();

      // Backpressure: each producer is throttled to what is taken of its output plus what consumers downstream still
      // lack (continuous in both), output by output.
      let worst = 0;
      const targets = new Map<MachineState, number>();
      for (const m of machines.values()) {
        let target = 1;
        if (!m.retains && m.outCap.size > 0) {
          const dcs = directConsumers.get(m.entity.id);
          const myDrops = producerDrops.get(m);
          if (myDrops?.length || dcs?.length) {
            for (const [it, cap] of m.outCap) {
              let absorbable = 0;
              let output = 0;
              let taken = 0;
              const seen = new Set<LaneNode>();
              for (const dl of myDrops ?? []) {
                const amt = cap * effective(m) * dl.share;
                const arr = last.arrivals.get(dl.node)?.[dl.lane].get(it) ?? 0;
                const u = last.used.get(dl.node)?.[dl.lane].get(it) ?? 0;
                const use = amt * (options.detailed ? takenShare(dl, it) : arr > eps ? Math.min(1, u / arr) : 1);
                absorbable += use;
                output += amt;
                taken += use;
                if (!seen.has(dl.node)) {
                  seen.add(dl.node);
                  absorbable += last.unmetAt.get(dl.node)?.get(it) ?? 0;
                }
              }
              for (const dc of dcs ?? []) {
                const amt = cap * effective(m) * dc.share;
                const c = dc.consumer;
                let lim = c.outUtil;
                for (const [k, u] of c.inUtils) if (k !== it) lim = Math.min(lim, u);
                const cNeed = (c.inCap.get(it) ?? 0) * lim;
                const totalSup = directSupByConsumer.get(c.entity.id)?.get(it) ?? 0;
                const use = totalSup > eps ? amt * cNeed / totalSup : cNeed * dc.share;
                absorbable += use;
                output += amt;
                taken += Math.min(amt, use);
              }
              // A producer whose whole output is taken is not held back at all, even with no unmet demand in sight (its
              // surplus may push a lower-priority input out of a merge and so feed consumers elsewhere): full speed.
              // The ramp over the last `freeRamp` of blocked share keeps the target continuous at the balance point.
              const blocked = output > eps ? Math.max(0, 1 - taken / output) : 0;
              const free = Math.max(0, Math.min(1, 1 - blocked / freeRamp));
              const held = Math.min(1, absorbable / cap);
              target = Math.min(target, held + free * (1 - held));
            }
          }
        } else if (!m.retains && m.outCap.size === 0 && m.fluidOutCap.size > 0) {
          let maxFluidRatio = 0;
          for (const [f] of m.fluidOutCap) {
            const totalCap = fluidProdCap.get(f) ?? 0;
            if (totalCap > eps) maxFluidRatio = Math.max(maxFluidRatio, Math.min(1, (fluidDemand.get(f) ?? 0) / totalCap));
          }
          target = Math.min(target, maxFluidRatio);
        }
        targets.set(m, Math.max(0, Math.min(1, target)));
      }
      for (const [m, target] of targets) {
        const diff = target - m.outUtil;
        worst = Math.max(worst, Math.abs(diff));
        const step = steps.get(m) ?? steps.set(m, { size: maxThrottleStep, sign: 0 }).get(m)!;
        const sign = Math.sign(diff);
        if (sign !== 0 && step.sign !== 0 && sign !== step.sign) step.size = Math.max(minThrottleStep, step.size / 2);
        else if (sign !== 0 && sign === step.sign) step.size = Math.min(maxThrottleStep, step.size * stepGrowth);
        if (sign !== 0) step.sign = sign;
        m.outUtil += step.size * diff;
      }
      if (options.detailed) shiftDrops();
      residual = worst;
      history.push(verdictOf());
      if (history.length > window) history.shift();
      if (worst < throttleTolerance || (history.length === window && history[0]!.length > 0
        && history[0]!.every((_, i) => {
          const values = history.map((entry) => entry[i]!);
          const high = Math.max(...values);
          return high - Math.min(...values) <= verdictTolerance * Math.max(high, verdictScale[i] ?? 0, eps);
        }))) {
        converged = true;
        break;
      }
    }
    // Final flows at the final utilizations.
    last = sweep();
    const finalDirect = directSupplyByConsumer();
    const rates = new Map<MachineState, number>();
    for (const m of machines.values()) {
      let rate = m.outUtil;
      const ds = directSupply.get(m.entity.id);
      for (const [it, cap] of m.inCap) {
        const got = ds?.has(it) ? (finalDirect.get(m.entity.id)?.get(it) ?? 0) : (last.machTaken.get(m)?.get(it) ?? 0);
        rate = Math.min(rate, got / cap);
      }
      rates.set(m, Math.max(0, rate));
    }
    return {
      converged, iterations, residual, network, machines, rates, plannedByRecipe, order, outgoing, incoming: incomingEdges,
      arrivals: last.arrivals, used: last.used, consumed: last.consumed, usedOnEdge: last.usedOnEdge, portNode, portOutputs,
      portInputs: portInputSet, drops: producerDrops, pickups, headroom
    };
}

/** A planned output port or terminal recipe below plan in a solved state. */
export interface SteadyStateShortfall {
  kind: 'output' | 'recipe';
  /** Item of the output port or recipe. */
  id: string;
  actual: number;
  plan: number;
  entity?: PlacedEntity;
}

/**
 * Planned solid output ports, terminal retaining recipes (labs, rocket silos) and, in output-less sketches, every
 * recipe (with one fluid as the only output — every recipe that makes it) of a solved state that fall short of plan by more than `tolerance`. Machine rates are the actual flows:
 * a machine runs at its throttle or at the share it got of its scarcest input.
 */
export function steadyStateShortfalls(bp: SpatialBlueprintIR, solution: SteadyStateSolution,
  tolerance = shortfallTolerance): SteadyStateShortfall[] {
  const result: SteadyStateShortfall[] = [];
  const plannedOut: Rates = new Map();
  const actualOut: Rates = new Map();
  for (const p of bp.outputs) {
    const node = p.isFluid ? undefined : solution.portNode(p);
    if (!node) continue;
    add(plannedOut, p.itemId, p.ratePerSec);
    const arr = solution.arrivals.get(node);
    const u = solution.used.get(node);
    if (!arr || !u) continue;
    add(actualOut, p.itemId, Math.min(laneTotalOf(arr, p.itemId), laneTotalOf(u, p.itemId)));
  }
  for (const [itemId, plan] of [...plannedOut].sort(([a], [b]) => a.localeCompare(b))) {
    const actual = actualOut.get(itemId) ?? 0;
    if (actual + 1e-5 < plan * (1 - tolerance)) {
      const port = bp.outputs.find((p) => !p.isFluid && p.itemId === itemId)!;
      const node = solution.portNode(port);
      result.push({ kind: 'output', id: itemId, actual, plan, ...(node && { entity: node.entity }) });
    }
  }
  const fluidOutputs = new Set(bp.outputs.filter((p) => p.isFluid).map(({ itemId }) => itemId));
  const actualByRecipe = new Map<string, { rate: number; retains: boolean; makesOutput: boolean; sample: PlacedEntity }>();
  for (const m of solution.machines.values()) {
    const cur = actualByRecipe.get(m.recipeId) ?? {
      rate: 0, retains: m.retains, makesOutput: fluidOutputs.size !== 1 || [...m.fluidOutCap.keys()].some((id) => fluidOutputs.has(id)), sample: m.entity
    };
    cur.rate += m.primaryOutputCap * (solution.rates.get(m) ?? 0);
    actualByRecipe.set(m.recipeId, cur);
  }
  const checkAllRecipes = plannedOut.size === 0 && ![...actualByRecipe.values()].some((r) => r.retains);
  for (const [recipeId, plan] of [...solution.plannedByRecipe].sort(([a], [b]) => a.localeCompare(b))) {
    const stat = actualByRecipe.get(recipeId);
    if (!stat || (!stat.retains && !(checkAllRecipes && stat.makesOutput))) continue;
    if (stat.rate + 1e-5 < plan * (1 - tolerance)) result.push({ kind: 'recipe', id: recipeId, actual: stat.rate, plan, entity: stat.sample });
  }
  return result;
}

/**
 * How much of a lane inserters with several items in hand fill when they put one after another: the last one finds no
 * gap for a full handful. Measured in Factorio 2.1.28 on red `car` 1/s: the fourth furnace of the row stood with a full
 * output, while a 15/s lane carried 14.35/s.
 */
const bulkLaneShare = 0.957;

/** Solution accuracy: it stops when the output oscillates within `verdictTolerance`. */
const strainTolerance = 2 * verdictTolerance;

/**
 * Whether the factory will fall short in the game although the rules accept it. Two cases measured in Factorio 2.1.28 on
 * improver blueprints: the upstream machines of a belt run at full speed and leave the last one without raw material,
 * while its neighbors stand with a full output (red `cargo-wagon` 0.6/s: 81.7 %, the model 80.9 %; red `car` 1.5/s:
 * 85.1 %, the model 84.8 %); the factory holds only on lanes filled to the brim (red `car` 1/s: 89.7 %). This is not a
 * check error: the model may also reject a working blueprint with a margin of up to 2 %, so the answer only keeps the
 * previous blueprint.
 */
export function strainsLanes(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
  const solution = solveSteadyState(bp, catalog, { detailed: true });
  if (!solution) return false;
  if (!solution.converged) {
    // The model reduces fluids only by the overall balance, so without a steady answer it knows nothing about such a factory.
    const wet = [...solution.machines.values()].some(({ fluidInCap, fluidOutCap }) => fluidInCap.size + fluidOutCap.size > 0);
    return !wet && steadyStateShortfalls(bp, solution, fallbackTolerance).length > 0;
  }
  if (steadyStateShortfalls(bp, solution).length) return true;
  // A shortfall even without the fill correction is the inaccuracy of the model itself.
  if (steadyStateShortfalls(bp, solution, strainTolerance).length) return false;
  // Freer lanes will not feel the correction: the second solution would be the same.
  const brimming = [...solution.drops.values()].some((links) => links.some(({ node, lane, bulk }) =>
    bulk && laneTotal(solution.arrivals.get(node)?.[lane] ?? new Map()) > laneLimit(node) * bulkLaneShare));
  if (!brimming) return false;
  const filled = solveSteadyState(bp, catalog, { detailed: true, bulkLaneShare });
  return !!filled?.converged && steadyStateShortfalls(bp, filled, strainTolerance).length > 0;
}

/** Refusal code: by the steady-state model the factory falls short (`strainsLanes`). */
export const STRAINED_LANES = 'STRAINED_LANES';

/** `strainsLanes` as a rule for the improver search: there a workshop or factory that falls short is not a find. Not part of the usual set. */
export class StrainedLanesRule implements IValidationRule {
  readonly code = STRAINED_LANES;

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    return strainsLanes(bp, catalog)
      ? [{ code: this.code, severity: 'error', message: 'Belts leave machines at their ends short of input in the game', blockId: bp.id }] : [];
  }
}

/**
 * Coupled steady-state validator: unlike `LaneFlowValidationRule`, machines are NOT clamped to their planned rates
 * (`flow.input`/`flow.output`) or block `portCaps`. Instead, every machine runs up to its physical crafting speed
 * (`capacity`), bounded only by real ingredient supply, downstream backpressure, and circuit belt rate limiters
 * (`detectBeltRateLimits`).
 *
 * Catches shared-bus overdraw where an over-provisioned upstream consumer behind a priority splitter drains a
 * tight producer lane and starves downstream consumers or final targets.
 */
export class SteadyStateOverdrawRule implements IValidationRule {
  readonly code = 'STEADY_STATE_SHORTFALL';

  /** `kernel` runs the rule on an optional backend. */
  constructor(private readonly kernel?: ValidatorKernel) {}

  /**
   * Verdict policy:
   * - where the legacy iteration converges, its verdict (the same blueprints, the same bytes);
   * - where it does not and its last step finds no shortfall, its issues (the warning only);
   * - where it does not and its last step finds a shortfall, the reworked iteration (`solveSteadyState`, at most
   *   `fallbackSteadyStateSteps` steps; it costs validation time, so it runs only here) decides: no issue if it converges with
   *   no shortfall (the `utility-science-pack` bus, 1.110 of 1.000/s on the stand), an error only
   *   for a gross shortfall, beyond `fallbackTolerance` (the 60 SPM bus without its limiters: two packs at 0/s, as the
   *   stand showed); a smaller one, or no convergence, only the warning `STEADY_STATE_UNCONVERGED`. The
   *   reworked model is pessimistic by a percent or two there: `research5-blue-main-bus` 4.864 of 5/s, the stand 4.946.
   */
  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const kernelIssues = !hasSpoilageBuffer(bp, catalog) && this.kernel?.steadyState(bp, catalog);
    if (kernelIssues) return kernelIssues;
    const legacy = new LegacySteadyStateOverdrawRule();
    const legacyIssues = legacy.validate(bp, catalog);
    if (legacy.converged !== false || !legacyIssues.some(({ severity }) => severity === 'error')) return legacyIssues;
    const solution = solveSteadyState(bp, catalog, { maxIterations: fallbackSteadyStateSteps });
    if (!solution) return [];
    const shortfalls = solution.converged ? steadyStateShortfalls(bp, solution) : [];
    if (solution.converged && !shortfalls.length) return [];
    const issues: ValidationIssue[] = [{
      code: 'STEADY_STATE_UNCONVERGED', severity: 'warning', blockId: bp.id,
      message: solution.converged ? fallbackShortfallMessage(shortfalls) : fallbackUnconvergedMessage
    }];
    for (const { kind, id, actual, plan, entity } of steadyStateShortfalls(bp, solution, fallbackTolerance)) {
      if (!solution.converged) break;
      issues.push({
        code: this.code,
        severity: 'error',
        message: (kind === 'output' ? steadyOutputShortfallMessage : steadyRecipeShortfallMessage)(id, actual, plan),
        blockId: bp.id,
        ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
      });
    }
    return issues;
  }
}
