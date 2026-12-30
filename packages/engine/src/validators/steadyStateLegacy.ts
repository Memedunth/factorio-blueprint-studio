import type { IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { asCompactBlueprint, validationDomains } from '../assemblers/compactBlueprint.js';
import { detectBeltRateLimits } from '../assemblers/mainBus/rateLimiter.js';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { productiveAmount, recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import { bufferStates, hasSpoilageBuffer } from './spoilageTransfers.js';
import { burnerFuel } from './burnerFuel.js';
import { isColdStartMachine } from '../stamps/spoilageSink.js';
import {
  legacySteadyStateSteps, legacyUnconvergedMessage, steadyOutputShortfallMessage, steadyRecipeShortfallMessage
} from './validatorMessages.js';

const eps = 1e-7;
/** Matches the in-game stand's 2.5% steady-state throughput tolerance. */
const shortfallTolerance = 0.025;
const innerSplitterSweeps = 4;

type Rates = Map<string, number>;
const add = (m: Rates, k: string, v: number) => {
  if (v > 0) m.set(k, (m.get(k) ?? 0) + v);
};
const laneLimit = (node: LaneNode) => (node.kind === 'splitter' ? node.capacity : node.capacity / 2);

interface MachineState {
  entity: PlacedEntity;
  recipeId: string;
  retains: boolean;
  inCap: Rates;
  outCap: Rates;
  fluidInCap: Rates;
  fluidOutCap: Rates;
  /** Output rate per second at 100% craft speed for the primary result (used for retaining recipes & sketches). */
  primaryOutputCap: number;
  inUtil: number;
  outUtil: number;
}

/** Interns strings as 0, 1, 2… in the order given. */
const indexOf = (ids: Iterable<string>) => new Map([...ids].map((id, index) => [id, index]));

/**
 * One `Map<item, rate>` per slot (a lane of a node or of an edge) in flat arrays: `rate[slot * items + item]`, 0 where
 * the map had no entry, and the items of the slot in the order they were first added. That order is the insertion order
 * of the map, so a walk over a slot adds the same numbers in the same order as the walk over the map did. An entry that
 * falls to 0 stays listed, as it stayed in the map; nothing is added to a slot after that.
 */
class SlotRates {
  readonly rate: Float64Array;
  readonly listed: Int32Array;
  readonly count: Int32Array;

  constructor(private readonly slots: number, private readonly items: number) {
    this.rate = new Float64Array(slots * items);
    this.listed = new Int32Array(slots * items);
    this.count = new Int32Array(slots);
  }

  add(slot: number, item: number, value: number): void {
    if (!(value > 0)) return;
    const base = slot * this.items;
    const prev = this.rate[base + item]!;
    if (prev === 0) this.listed[base + this.count[slot]!++] = item;
    this.rate[base + item] = prev + value;
  }

  total(slot: number): number {
    const base = slot * this.items;
    let sum = 0;
    for (let i = base, end = base + this.count[slot]!; i < end; i++) sum += this.rate[base + this.listed[i]!]!;
    return sum;
  }

  clearSlot(slot: number): void {
    const base = slot * this.items;
    for (let i = base, end = base + this.count[slot]!; i < end; i++) this.rate[base + this.listed[i]!] = 0;
    this.count[slot] = 0;
  }

  clear(): void {
    for (let slot = 0; slot < this.slots; slot++) if (this.count[slot]! > 0) this.clearSlot(slot);
  }

  /** Makes the slot a copy of the same slot of `other`, order included. */
  copySlot(slot: number, other: SlotRates): void {
    this.clearSlot(slot);
    const base = slot * this.items;
    const count = other.count[slot]!;
    for (let i = base; i < base + count; i++) {
      const item = other.listed[i]!;
      this.listed[i] = item;
      this.rate[base + item] = other.rate[base + item]!;
    }
    this.count[slot] = count;
  }
}

/**
 * The earlier steady-state iteration, kept so that every blueprint it judges keeps its verdict and its bytes.
 * `SteadyStateOverdrawRule` asks it first and falls back to `solveSteadyState` only where this iteration does not
 * converge (`converged === false`).
 *
 * Nodes, edges, machines and items are indices into flat arrays, and an inner sweep that would repeat the previous one
 * is skipped. Every number comes from the same floating-point operations in the same order as with maps (the walks keep
 * their insertion order), so the iteration count, the flag, the issues and `crates/validators/src/steady_state.rs` agree.
 * Do not change the tolerance, the step rule, the step limit or the order of an addition here.
 *
 * Coupled steady-state validator: unlike `LaneFlowValidationRule`, machines are NOT clamped to their planned rates
 * (`flow.input`/`flow.output`) or block `portCaps`. Instead, every machine runs up to its physical crafting speed
 * (`capacity`), bounded only by real ingredient supply, downstream backpressure, and circuit belt rate limiters
 * (`detectBeltRateLimits`).
 *
 * Catches shared-bus overdraw where an over-provisioned upstream consumer behind a priority splitter drains a
 * tight producer lane and starves downstream consumers or final targets.
 */
export class LegacySteadyStateOverdrawRule implements IValidationRule {
  readonly code = 'STEADY_STATE_SHORTFALL';

  /** Whether the last `validate` converged; `undefined` when it had nothing to solve. */
  converged: boolean | undefined;
  /** Outer steps of the last `validate`; `undefined` when it had nothing to solve. */
  iterations: number | undefined;

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    this.converged = undefined;
    this.iterations = undefined;
    const { nodes, edges, byTile, tileKey } = buildLaneNetwork(bp, catalog);
    if (!nodes.length || !nodes.some((n) => n.kind === 'splitter')) return [];

    const compact = asCompactBlueprint(bp);
    const domains = validationDomains(bp);
    const hasPlan = domains.some((d) => (d.production?.length ?? 0) > 0);
    if (!hasPlan) return [];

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
        const proto = catalog.getEntity(entity.prototypeId);
        const recipeId = entity.recipeId
          ?? (proto.category === 'furnace' ? furnaceRecipe : proto.category === 'lab' ? labRecipe : undefined);
        if (!recipeId || !proto.craftingSpeed) continue;
        const recipe = catalog.getRecipe(recipeId);
        const eff = effectsAt(entity, recipeId);
        const crafts = eff.craftingSpeed / recipe.craftTimeSec;
        const prod = recipeProductivity(recipe, eff);
        const inCap: Rates = new Map();
        const outCap: Rates = new Map();
        const fluidInCap: Rates = new Map();
        const fluidOutCap: Rates = new Map();
        for (const ing of recipe.ingredients) {
          if (ing.isFluid) add(fluidInCap, ing.itemId, crafts * ing.amount);
          else add(inCap, ing.itemId, crafts * ing.amount);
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
    if (distinctRecipes.size <= 1 && !hasSpoilageBuffer(bp, catalog)) return [];

    const tiles = new Map<string, PlacedEntity>();
    for (const e of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(e.tx + dx, e.ty + dy), e);
    }

    for (const state of bufferStates(bp, catalog, tiles)) {
      machines.set(state.entity.id, state);
      distinctRecipes.add(state.recipeId);
    }
    if (distinctRecipes.size <= 1) return [];

    const pickups = new Map<LaneNode, Array<{ consumer: MachineState; near: LaneIndex }>>();
    const dropLinks = new Map<LaneNode, Array<{ producer: MachineState; lane: LaneIndex; share: number }>>();
    const directSupply = new Map<number, Set<string>>();
    const directConsumers = new Map<number, Array<{ consumer: MachineState; share: number }>>();
    const directProducers = new Map<number, Array<{ producer: MachineState; share: number }>>();
    const unloaderTmp = new Map<number, Array<{ node?: LaneNode; consumer?: MachineState; lane: LaneIndex; cap: number }>>();

    for (const arm of [...bp.entities].sort((a, b) => a.id - b.id)) {
      const proto = catalog.getEntity(arm.prototypeId);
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
          cap: consumer ? (proto.directItemsPerSecond ?? 0) : (proto.beltItemsPerSecond ?? 0)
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
    const producerDrops = new Map<MachineState, Array<{ node: LaneNode; lane: LaneIndex; share: number }>>();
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
          (dropLinks.get(x.node) ?? dropLinks.set(x.node, []).get(x.node)!).push({ producer, lane: x.lane, share });
          (producerDrops.get(producer) ?? producerDrops.set(producer, []).get(producer)!).push({ node: x.node, lane: x.lane, share });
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
      const rate = compact ? Math.max(p.ratePerSec, n.capacity) : p.ratePerSec;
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
    // Topological order, the smallest index first; `ready` stays sorted (`kept` is in index order).
    const order: LaneNode[] = [];
    const ready = kept.filter((n) => indegree.get(n) === 0);
    for (let head = 0; head < ready.length; head++) {
      const n = ready[head]!;
      order.push(n);
      for (const e of outgoing.get(n) ?? []) {
        const left = indegree.get(e.to)! - 1;
        indegree.set(e.to, left);
        if (left !== 0) continue;
        let lo = head + 1;
        let hi = ready.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (ready[mid]!.index < e.to.index) lo = mid + 1;
          else hi = mid;
        }
        ready.splice(lo, 0, e.to);
      }
    }

    // The iteration on flat arrays: kept nodes, their edges, machines and solid items by index. Lane `l` of node `n` is
    // slot `2n + l`, the same for edges.
    const machineList = [...machines.values()];
    const machineAt = new Map(machineList.map((m, index) => [m, index]));
    // Items are numbered in string order, so sorting numbers sorts their names.
    const itemIndex = indexOf([...new Set([
      ...portInputs.map(({ itemId }) => itemId), ...bp.outputs.map(({ itemId }) => itemId),
      ...machineList.flatMap((m) => [...m.inCap.keys(), ...m.outCap.keys()])
    ])].sort());
    const itemIds = [...itemIndex.keys()];
    const width = itemIndex.size;
    const at = new Map(kept.map((n, index) => [n, index]));
    const edgeList = kept.flatMap((n) => outgoing.get(n) ?? []);
    const edgeAt = new Map(edgeList.map((e, index) => [e, index]));
    const edgesOf = (lists: Map<LaneNode, LaneEdge[]>) => kept.map((n) => (lists.get(n) ?? []).map((e) => edgeAt.get(e)!));
    const outEdges = edgesOf(outgoing);
    const inEdges = edgesOf(incomingEdges);
    const edgeTo = edgeList.map((e) => at.get(e.to)!);
    const toHalf = edgeList.map((e) => e.toHalf ?? 0);
    /** Lane index, or -1 for `keep`. */
    const mapping = edgeList.map((e) => (e.mapping === 'keep' ? -1 : e.mapping));
    const orderAt = order.map((n) => at.get(n)!);
    const limits = kept.map(laneLimit);
    const isSplitter = kept.map((n) => n.kind === 'splitter');
    const isBelt = kept.map((n) => n.kind === 'belt');
    const beltCaps = kept.map((n) => beltLimits.get(n.entity.id));
    const outItems = kept.map((n) => {
      const itemId = portOutputs.get(n);
      return itemId ? itemIndex.get(itemId)! : -1;
    });
    const half = (side: 'left' | 'right' | undefined) => (side === 'left' ? 0 : side === 'right' ? 1 : -1);
    const inputHalf = kept.map((n) => half(n.entity.splitterInputPriority));
    const splitters = kept.map((n, index) => {
      if (n.kind !== 'splitter') return undefined;
      const [left, right] = [0, 1].map((h) => outEdges[index]!.find((e) => edgeList[e]!.half === h) ?? -1) as [number, number];
      const filter = n.entity.splitterFilterItemId;
      return {
        left, right, prio: half(n.entity.splitterOutputPriority),
        /** `undefined` without a filter, -1 for an item that is nowhere in the blueprint. */
        filter: filter === undefined ? undefined : itemIndex.get(filter) ?? -1
      };
    });
    /** Edges whose pulls the next sweep reads: both branches of a splitter that splits by demand. */
    const readPulls = orderAt.flatMap((n) => {
      const s = splitters[n];
      return !s || s.left < 0 || s.right < 0 || (s.filter !== undefined && s.prio >= 0) ? [] : [s.left, s.right];
    });

    // Ingredients of machine `m`: `inFrom[m] ≤ j < inFrom[m + 1]`, in the order of `inCap`.
    const inFrom = new Int32Array(machineList.length + 1);
    for (const [m, { inCap }] of machineList.entries()) inFrom[m + 1] = inFrom[m]! + inCap.size;
    const ingredients = inFrom[machineList.length]!;
    const inItem = Int32Array.from(machineList.flatMap((m) => [...m.inCap.keys()].map((id) => itemIndex.get(id)!)));
    const inRate = Float64Array.from(machineList.flatMap((m) => [...m.inCap.values()]));
    const inDirect = Uint8Array.from(machineList.flatMap((m) => [...m.inCap.keys()].map((id) => Number(directSupply.get(m.entity.id)?.has(id) ?? false))));
    const inUtils = new Float64Array(ingredients).fill(1);
    const outputs = machineList.map((m) => [...m.outCap].map(([id, cap]) => ({ item: itemIndex.get(id)!, cap })));
    const inUtil = Float64Array.from(machineList, (m) => m.inUtil);
    const outUtil = Float64Array.from(machineList, (m) => m.outUtil);
    const nextIn = new Float64Array(machineList.length);
    const nextOut = new Float64Array(machineList.length);
    /** The throttle of machine `m` without ingredient `item`. */
    const limitWithout = (m: number, item: number) => {
      let lim = outUtil[m]!;
      for (let k = inFrom[m]!; k < inFrom[m + 1]!; k++) if (inItem[k] !== item) lim = Math.min(lim, inUtils[k]!);
      return lim;
    };

    const feeds = portInputs.map(({ node, itemId, rate }) => ({ slot: 2 * at.get(node)!, item: itemIndex.get(itemId)!, rate: rate / 2 }));
    const dropsAt = kept.map((n, index) => (dropLinks.get(n) ?? []).flatMap(({ producer, lane, share }) =>
      outputs[machineAt.get(producer)!]!.map(({ item, cap }) => ({ producer: machineAt.get(producer)!, slot: 2 * index + lane, item, cap, share }))));
    const pickupsAt = kept.map((n) => (pickups.get(n) ?? []).map(({ consumer, near }) => ({ consumer: machineAt.get(consumer)!, near })));
    const dropsOf = machineList.map((m) => (producerDrops.get(m) ?? []).map(({ node, lane, share }) => ({ base: (2 * at.get(node)! + lane) * width, share })));
    // Direct insertion: the supply of a consumer by item, `supply[supplyAt(consumer) + item]`.
    const supplied = new Map([...directProducers.keys()].map((id, index) => [machineAt.get(machines.get(id)!)!, index * width]));
    const supply = new Float64Array(directProducers.size * width);
    const supplyFlows = [...directProducers].flatMap(([id, list]) => list.flatMap(({ producer, share }) =>
      outputs[machineAt.get(producer)!]!.map(({ item, cap }) =>
        ({ to: supplied.get(machineAt.get(machines.get(id)!)!)! + item, producer: machineAt.get(producer)!, cap, share }))));
    const supplyOf = (m: number, item: number) => {
      const base = supplied.get(m);
      return base === undefined ? 0 : supply[base + item]!;
    };
    const consumersOf = machineList.map((m) => (directConsumers.get(m.entity.id) ?? []).map(({ consumer, share }) => ({ consumer: machineAt.get(consumer)!, share })));

    // Fluids: what the output ports take and what the producers can make is the same in every step.
    const fluidIndex = indexOf(new Set([
      ...bp.outputs.filter((p) => p.isFluid).map(({ itemId }) => itemId),
      ...machineList.flatMap((m) => [...m.fluidInCap.keys(), ...m.fluidOutCap.keys()])
    ]));
    const fluidExport = new Float64Array(fluidIndex.size);
    const fluidDemand = new Float64Array(fluidIndex.size);
    const fluidProdCap = new Float64Array(fluidIndex.size);
    for (const p of bp.outputs) if (p.isFluid && p.ratePerSec > 0) fluidExport[fluidIndex.get(p.itemId)!]! += p.ratePerSec;
    for (const m of machineList) for (const [f, cap] of m.fluidOutCap) fluidProdCap[fluidIndex.get(f)!]! += cap;
    const fluidUses = machineList.flatMap((m, index) => [...m.fluidInCap].map(([f, cap]) => ({ machine: index, fluid: fluidIndex.get(f)!, cap })));
    const fluidOnly = machineList.map((m) => (!m.retains && m.outCap.size === 0 && m.fluidOutCap.size > 0
      ? [...m.fluidOutCap.keys()].map((f) => fluidIndex.get(f)!) : undefined));

    const nodeSlots = 2 * kept.length;
    const edgeSlots = 2 * edgeList.length;
    const lanes = new SlotRates(nodeSlots, width);
    /** What arrived before a lane or limiter clipped it; meaningful where `clipped` is set. */
    const offered = new SlotRates(nodeSlots, width);
    const clipped = new Uint8Array(kept.length);
    const arrivals = new SlotRates(nodeSlots, width);
    const taken = new SlotRates(nodeSlots, width);
    const used = new SlotRates(nodeSlots, width);
    const sent = new SlotRates(edgeSlots, width);
    let pulls = new SlotRates(edgeSlots, width);
    let usedOnEdge = new SlotRates(edgeSlots, width);
    const demand = new Float64Array(ingredients);
    const remaining = new Float64Array(ingredients);
    const got = new Float64Array(ingredients);
    const mostFeeds = inEdges.reduce((most, list) => Math.max(most, list.length), 0);
    const brought0 = new Float64Array(mostFeeds);
    const brought1 = new Float64Array(mostFeeds);
    const keys: number[] = [];

    const emit = (edge: number, lane: number, item: number, rate: number) => {
      if (!(rate > 0)) return;
      const map = mapping[edge]!;
      lanes.add(2 * edgeTo[edge]! + (map < 0 ? lane : map), item, rate);
      sent.add(2 * edge + lane, item, rate);
    };

    /** Supply runs down the belts in topological order: arrivals, what the arms take and what each edge is offered. */
    const sweepDown = () => {
      lanes.clear();
      sent.clear();
      taken.clear();
      clipped.fill(0);
      got.fill(0);
      remaining.set(demand);
      for (const { slot, item, rate } of feeds) {
        lanes.add(slot, item, rate);
        lanes.add(slot + 1, item, rate);
      }
      for (const node of orderAt) {
        const slot = 2 * node;
        for (const { producer, slot: to, item, cap, share } of dropsAt[node]!) lanes.add(to, item, cap * inUtil[producer]! * share);
        const limit = limits[node]!;
        const beltCap = beltCaps[node];
        const total0 = lanes.total(slot);
        const total1 = lanes.total(slot + 1);
        const factor0 = limit > 0 ? Math.min(1, limit / Math.max(total0, eps)) : 1;
        const factor1 = limit > 0 ? Math.min(1, limit / Math.max(total1, eps)) : 1;
        const preTotal = total0 + total1;
        const rateFactor = beltCap !== undefined && preTotal > beltCap + eps ? beltCap / preTotal : 1;
        if (factor0 < 1 || factor1 < 1 || rateFactor < 1) {
          clipped[node] = 1;
          for (let lane = 0; lane < 2; lane++) {
            offered.copySlot(slot + lane, lanes);
            const scale = (lane === 0 ? factor0 : factor1) * rateFactor;
            if (!(scale < 1)) continue;
            const base = (slot + lane) * width;
            for (let i = base; i < base + lanes.count[slot + lane]!; i++) lanes.rate[base + lanes.listed[i]!]! *= scale;
          }
        }
        arrivals.copySlot(slot, lanes);
        arrivals.copySlot(slot + 1, lanes);
        for (const { consumer, near } of pickupsAt[node]!) {
          for (let j = inFrom[consumer]!; j < inFrom[consumer + 1]!; j++) {
            if (inDirect[j]) continue;
            const item = inItem[j]!;
            let left = remaining[j]!;
            for (let side = 0; side < 2; side++) {
              if (left <= eps) break;
              const lane = side === 0 ? near : 1 - near;
              const from = (slot + lane) * width + item;
              const avail = lanes.rate[from]!;
              if (avail <= eps) continue;
              const amt = Math.min(left, avail);
              lanes.rate[from] = avail - amt;
              taken.add(slot + lane, item, amt);
              got[j]! += amt;
              left -= amt;
            }
            remaining[j] = left;
          }
        }
        const splitter = splitters[node];
        if (!splitter) {
          for (const edge of outEdges[node]!) {
            for (let lane = 0; lane < 2; lane++) {
              const base = (slot + lane) * width;
              for (let i = base, end = base + lanes.count[slot + lane]!; i < end; i++) emit(edge, lane, lanes.listed[i]!, lanes.rate[base + lanes.listed[i]!]!);
            }
          }
          continue;
        }
        const { left, right, prio, filter } = splitter;
        for (let lane = 0; lane < 2; lane++) {
          const base = (slot + lane) * width;
          keys.length = 0;
          for (let i = base, end = base + lanes.count[slot + lane]!; i < end; i++) keys.push(lanes.listed[i]!);
          if (keys.length > 1) keys.sort((a, b) => a - b);
          for (const item of keys) {
            const total = lanes.rate[base + item]!;
            if (total <= eps) continue;
            let toLeft = 0;
            let toRight = 0;
            if (left < 0 || right < 0) {
              toLeft = total;
              toRight = total;
            } else if (filter !== undefined && prio >= 0) {
              if ((item === filter ? prio : 1 - prio) === 0) toLeft = total;
              else toRight = total;
            } else {
              const pullLeft = pulls.rate[(2 * left + lane) * width + item]!;
              const pullRight = pulls.rate[(2 * right + lane) * width + item]!;
              toLeft = prio === 0 ? total : prio === 1 ? Math.max(0, total - pullRight) : Math.max(total / 2, total - pullRight);
              toRight = prio === 1 ? total : prio === 0 ? Math.max(0, total - pullLeft) : Math.max(total / 2, total - pullLeft);
            }
            if (left >= 0) emit(left, lane, item, toLeft);
            if (right >= 0) emit(right, lane, item, toRight);
          }
        }
      }
    };

    /** Demand runs back up: what each lane passes on is drawn from its feeds. */
    const sweepUp = () => {
      usedOnEdge.clear();
      for (let i = orderAt.length - 1; i >= 0; i--) {
        const node = orderAt[i]!;
        const slot = 2 * node;
        const outItem = outItems[node]!;
        for (let lane = 0; lane < 2; lane++) {
          used.copySlot(slot + lane, taken);
          const exported = (slot + lane) * width + outItem;
          if (outItem >= 0) used.add(slot + lane, outItem, arrivals.rate[exported]! - taken.rate[exported]!);
        }
        for (const edge of outEdges[node]!) {
          for (let lane = 0; lane < 2; lane++) {
            const base = (2 * edge + lane) * width;
            for (let j = base, end = base + usedOnEdge.count[2 * edge + lane]!; j < end; j++) {
              used.add(slot + lane, usedOnEdge.listed[j]!, usedOnEdge.rate[base + usedOnEdge.listed[j]!]!);
            }
          }
        }
        const edges = inEdges[node]!;
        if (!edges.length) continue;
        for (let lane = 0; lane < 2; lane++) {
          const base = (slot + lane) * width;
          for (let j = base, end = base + used.count[slot + lane]!; j < end; j++) {
            const item = used.listed[j]!;
            const arrived = arrivals.rate[base + item]!;
            if (arrived <= eps) continue;
            const draw = Math.min(used.rate[base + item]!, arrived);
            const brought = Math.max(arrived, clipped[node] ? offered.rate[base + item]! : 0);
            // What each feed brought to this lane from its own two lanes.
            for (let f = 0; f < edges.length; f++) {
              const map = mapping[edges[f]!]!;
              const from = 2 * edges[f]! * width + item;
              brought0[f] = map < 0 ? (lane === 0 ? sent.rate[from]! : 0) : map === lane ? sent.rate[from]! : 0;
              brought1[f] = map < 0 ? (lane === 1 ? sent.rate[from + width]! : 0) : map === lane ? sent.rate[from + width]! : 0;
            }
            if (isSplitter[node]) {
              let offer0 = 0;
              let offer1 = 0;
              for (let f = 0; f < edges.length; f++) {
                if (toHalf[edges[f]!] === 0) offer0 += brought0[f]! + brought1[f]!;
                else offer1 += brought0[f]! + brought1[f]!;
              }
              const fromE = offer0 + offer1;
              if (fromE <= 0) continue;
              const dem = Math.min(fromE, draw * fromE / brought);
              const first = inputHalf[node]!;
              let take0: number;
              let take1: number;
              if (first === 0) {
                take0 = Math.min(dem, offer0);
                take1 = Math.min(offer1, dem - take0);
              } else if (first === 1) {
                take1 = Math.min(dem, offer1);
                take0 = Math.min(offer0, dem - take1);
              } else if (offer0 < dem / 2) {
                take0 = offer0;
                take1 = Math.min(offer1, dem - offer0);
              } else if (offer1 < dem / 2) {
                take1 = offer1;
                take0 = Math.min(offer0, dem - offer1);
              } else {
                take0 = take1 = dem / 2;
              }
              for (let f = 0; f < edges.length; f++) {
                const edge = edges[f]!;
                const offer = toHalf[edge] === 0 ? offer0 : offer1;
                const take = toHalf[edge] === 0 ? take0 : take1;
                if (!(offer > 0)) continue;
                if (brought0[f]! > 0) usedOnEdge.add(2 * edge, item, take * brought0[f]! / offer);
                if (brought1[f]! > 0) usedOnEdge.add(2 * edge + 1, item, take * brought1[f]! / offer);
              }
            } else {
              let straight = 0;
              let side = 0;
              for (let f = 0; f < edges.length; f++) {
                if (mapping[edges[f]!]! < 0) straight += brought0[f]! + brought1[f]!;
                else side += brought0[f]! + brought1[f]!;
              }
              if (straight + side <= 0) continue;
              const pulled = draw * (straight + side) / brought;
              const fromS = isBelt[node] && side > eps ? Math.min(straight, pulled) : pulled * straight / (straight + side);
              for (let f = 0; f < edges.length; f++) {
                const edge = edges[f]!;
                const share = mapping[edge]! < 0 ? (straight > 0 ? fromS / straight : 0) : (side > 0 ? (pulled - fromS) / side : 0);
                if (brought0[f]! > 0) usedOnEdge.add(2 * edge, item, brought0[f]! * share);
                if (brought1[f]! > 0) usedOnEdge.add(2 * edge + 1, item, brought1[f]! * share);
              }
            }
          }
        }
      }
    };

    /** Whether the last sweep left every pull that a splitter reads as it was: the next sweep would repeat it exactly. */
    const pullsUnchanged = () => {
      for (const edge of readPulls) {
        for (let k = 2 * edge * width, end = k + 2 * width; k < end; k++) if (pulls.rate[k] !== usedOnEdge.rate[k]) return false;
      }
      return true;
    };

    let converged = false;
    let lastDelta = 0;
    let iterations = 0;

    for (let outer = 0; outer < legacySteadyStateSteps; outer++) {
      iterations = outer + 1;
      let maxMachDelta = 0;
      for (let m = 0; m < machineList.length; m++) {
        for (let j = inFrom[m]!; j < inFrom[m + 1]!; j++) if (!inDirect[j]) demand[j] = inRate[j]! * limitWithout(m, inItem[j]!);
      }

      for (let inner = 0; inner < innerSplitterSweeps; inner++) {
        sweepDown();
        sweepUp();
        const repeats = pullsUnchanged();
        [pulls, usedOnEdge] = [usedOnEdge, pulls];
        if (repeats) break;
      }

      // Fluid backpressure: fluid-only producers (e.g. sulfuric-acid, lubricant) cannot consume solid inputs faster
      // than downstream machines consume their fluid outputs (or fluid output ports export them).
      fluidDemand.set(fluidExport);
      for (const { machine, fluid, cap } of fluidUses) {
        const rate = cap * Math.min(inUtil[machine]!, outUtil[machine]!);
        if (rate > 0) fluidDemand[fluid]! += rate;
      }

      // Precompute direct-insertion total supply per (consumer, item) using pre-update producer inUtil so
      // 3:2 / N:M direct-insertion cells conserve mass in both forward supply and backward backpressure.
      supply.fill(0);
      for (const { to, producer, cap, share } of supplyFlows) {
        const rate = cap * inUtil[producer]! * share;
        if (rate > 0) supply[to]! += rate;
      }

      // `inUtils` changes in place as the machines go by, `inUtil` and `outUtil` only after the last one.
      for (let m = 0; m < machineList.length; m++) {
        let newInMin = 1;
        for (let j = inFrom[m]!; j < inFrom[m + 1]!; j++) {
          const cap = inRate[j]!;
          let target = 1;
          if (inDirect[j]) {
            target = Math.min(1, supplyOf(m, inItem[j]!) / cap);
          } else {
            const dem = cap * limitWithout(m, inItem[j]!);
            if (dem > eps && got[j]! < dem - 1e-5) target = Math.min(1, got[j]! / cap);
          }
          const prev = inUtils[j]!;
          const next = 0.65 * prev + 0.35 * target;
          maxMachDelta = Math.max(maxMachDelta, Math.abs(next - prev));
          inUtils[j] = next;
          newInMin = Math.min(newInMin, next);
        }
        let newOut = 1;
        const fluids = fluidOnly[m];
        if (fluids) {
          let maxFluidRatio = 0;
          for (const f of fluids) {
            const totalCap = fluidProdCap[f]!;
            if (totalCap > eps) maxFluidRatio = Math.max(maxFluidRatio, Math.min(1, fluidDemand[f]! / totalCap));
          }
          newOut = Math.min(newOut, maxFluidRatio);
        } else if (dropsOf[m]!.length || consumersOf[m]!.length) {
          for (const { item, cap } of outputs[m]!) {
            let dropped = 0;
            let usedAmt = 0;
            for (const { base, share } of dropsOf[m]!) {
              const amt = cap * inUtil[m]! * share;
              dropped += amt;
              const arr = arrivals.rate[base + item]!;
              if (arr > eps) usedAmt += amt * Math.min(1, used.rate[base + item]! / arr);
            }
            for (const { consumer, share } of consumersOf[m]!) {
              const amt = cap * inUtil[m]! * share;
              dropped += amt;
              const cNeed = (machineList[consumer]!.inCap.get(itemIds[item]!) ?? 0) * limitWithout(consumer, item);
              const totalSup = supplyOf(consumer, item);
              if (totalSup > eps) usedAmt += amt * Math.min(1, cNeed / totalSup);
            }
            if (dropped > eps && usedAmt < dropped - 1e-5) newOut = Math.min(newOut, Math.min(1, usedAmt / cap));
          }
        }
        const next = 0.65 * outUtil[m]! + 0.35 * newOut;
        maxMachDelta = Math.max(maxMachDelta, Math.abs(next - outUtil[m]!));
        nextIn[m] = newInMin;
        nextOut[m] = next;
      }
      inUtil.set(nextIn);
      outUtil.set(nextOut);
      lastDelta = maxMachDelta;
      if (maxMachDelta < 1e-4 && outer > 10) {
        converged = true;
        break;
      }
    }
    for (const [index, m] of machineList.entries()) {
      m.inUtil = inUtil[index]!;
      m.outUtil = outUtil[index]!;
    }

    this.converged = converged;
    this.iterations = iterations;
    const issues: ValidationIssue[] = [];
    if (!converged) {
      // The verdict below is read from the last iteration all the same; the warning says it may be a step of an
      // oscillation rather than a steady state.
      issues.push({
        code: 'STEADY_STATE_UNCONVERGED', severity: 'warning', blockId: bp.id,
        message: legacyUnconvergedMessage(lastDelta)
      });
    }
    // 1. Check declared solid output ports.
    const plannedOut: Rates = new Map();
    const actualOut: Rates = new Map();
    for (const p of bp.outputs) {
      const node = p.isFluid ? undefined : portNode(p);
      if (!node) continue;
      add(plannedOut, p.itemId, p.ratePerSec);
      const right = 2 * at.get(node)! * width + itemIndex.get(p.itemId)!;
      const left = right + width;
      add(actualOut, p.itemId, Math.min(arrivals.rate[right]! + arrivals.rate[left]!, used.rate[right]! + used.rate[left]!));
    }
    for (const [itemId, plan] of [...plannedOut].sort(([a], [b]) => a.localeCompare(b))) {
      const actual = actualOut.get(itemId) ?? 0;
      if (actual + 1e-5 < plan * (1 - shortfallTolerance)) {
        const port = bp.outputs.find((p) => !p.isFluid && p.itemId === itemId)!;
        const node = portNode(port);
        issues.push({
          code: this.code,
          severity: 'error',
          message: steadyOutputShortfallMessage(itemId, actual, plan),
          blockId: bp.id,
          ...(node && { entityIds: [node.entity.id], tile: { tx: node.entity.tx, ty: node.entity.ty } })
        });
      }
    }

    // 2. Check terminal retaining recipes (labs, rocket silos) — and consumer recipes in output-less sketches. A blueprint
    // whose only output is one fluid is judged by the recipes that make it: two feeders of one item (ice for
    // `thruster-fuel` from both oxide crushing recipes) may share its demand. With several fluids every recipe counts: the
    // same idle feeder let `thruster-fuel` with `thruster-oxidizer` through, and the platform stand gave 8.4 of 60 fuel/s.
    const fluidOutputs = new Set(bp.outputs.filter((p) => p.isFluid).map(({ itemId }) => itemId));
    const actualByRecipe = new Map<string, { rate: number; retains: boolean; makesOutput: boolean; sample: PlacedEntity }>();
    for (const m of machines.values()) {
      const cur = actualByRecipe.get(m.recipeId) ?? {
        rate: 0, retains: m.retains, makesOutput: fluidOutputs.size !== 1 || [...m.fluidOutCap.keys()].some((id) => fluidOutputs.has(id)), sample: m.entity
      };
      cur.rate += m.primaryOutputCap * Math.min(m.inUtil, m.outUtil);
      actualByRecipe.set(m.recipeId, cur);
    }
    const checkAllRecipes = plannedOut.size === 0 && ![...actualByRecipe.values()].some((r) => r.retains);
    for (const [recipeId, plan] of [...plannedByRecipe].sort(([a], [b]) => a.localeCompare(b))) {
      const stat = actualByRecipe.get(recipeId);
      if (!stat) continue;
      if (!stat.retains && !(checkAllRecipes && stat.makesOutput)) continue;
      if (stat.rate + 1e-5 < plan * (1 - shortfallTolerance)) {
        issues.push({
          code: this.code,
          severity: 'error',
          message: steadyRecipeShortfallMessage(recipeId, stat.rate, plan),
          blockId: bp.id,
          entityIds: [stat.sample.id],
          tile: { tx: stat.sample.tx, ty: stat.sample.ty }
        });
      }
    }
    return issues;
  }
}
