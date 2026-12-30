import type { IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { inserterReach } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { spatialMachineEffects } from '../productionEffects.js';
import { burnerFuel } from './burnerFuel.js';
import { LaneFlowValidationRule } from './laneFlowRule.js';

/**
 * How many times its take must pass an arm that the belt does not queue for. One measurement only
 * (`chemical-pack-red-compact` 36×36 in Factorio 2.1.25): a long-handed inserter caught 0.72 of 1.43 items/s passing it,
 * at a nominal 1.18 items/s. Needs calibration on the in-game bench before the rule is registered.
 */
export const passingConsumerShare = 3;

const epsilon = 1e-6;
type Rates = Map<string, number>;

const add = (rates: Rates, itemId: string, rate: number) => {
  if (rate > 0) rates.set(itemId, (rates.get(itemId) ?? 0) + rate);
};

interface PlannedMachine {
  recipeId: string;
  /** Solid inputs: the machine's share of its recipe's plan in its validation domain, by real speed. */
  inputs: Rates;
}

function plannedMachines(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): Map<number, PlannedMachine> {
  const effectsAt = spatialMachineEffects(bp, catalog);
  const world = new Map(bp.entities.map((entity) => [entity.id, entity]));
  const machines = new Map<number, PlannedMachine>();
  for (const domain of validationDomains(bp)) {
    const plans = new Map(domain.production?.map((node) => [node.recipeId, node]));
    const totals = new Map<string, Rates>();
    const local: Array<{ id: number; recipeId: string; rates: Rates }> = [];
    for (const placed of domain.entities) {
      const entity = world.get(placed.id) ?? placed;
      const prototype = catalog.getEntity(entity.prototypeId);
      if (!prototype.craftingSpeed) continue;
      // A furnace or a lab takes its recipe from what it is fed: the plan of its kind of machine.
      const inferred = !entity.recipeId && (prototype.category === 'furnace' || prototype.retainsProducts)
        ? domain.production?.find(({ machineId }) => catalog.getEntity(machineId).category === prototype.category)?.recipeId
        : undefined;
      const recipeId = entity.recipeId ?? inferred;
      if (!recipeId) continue;
      const recipe = catalog.getRecipe(recipeId);
      const effects = effectsAt(entity, recipeId);
      const crafts = effects.craftingSpeed / recipe.craftTimeSec;
      const rates: Rates = new Map();
      for (const { itemId, amount, isFluid } of recipe.ingredients) if (!isFluid) add(rates, itemId, crafts * amount);
      const fuel = burnerFuel(prototype, catalog, plans.get(recipeId), effects.consumption);
      if (fuel) add(rates, fuel.itemId, fuel.perSecond);
      const total = totals.get(recipeId) ?? new Map();
      for (const [itemId, rate] of rates) add(total, itemId, rate);
      totals.set(recipeId, total);
      local.push({ id: entity.id, recipeId, rates });
    }
    for (const { id, recipeId, rates } of local) {
      const plan = plans.get(recipeId);
      for (const [itemId, rate] of rates) {
        const target = plan?.inputs.find((flow) => flow.itemId === itemId)?.ratePerSec;
        const sum = totals.get(recipeId)!.get(itemId)!;
        if (target !== undefined && sum > 0) rates.set(itemId, rate * target / sum);
      }
      machines.set(id, { recipeId, inputs: rates });
    }
  }
  return machines;
}

/**
 * A consumer whose belt never queues in front of its arm. Downstream of the arm the same item is put on the belt by a
 * producer, or the belt carries it on to an output port, so the belt keeps moving: the arm only takes from what passes
 * it and catches a part of it. `LaneFlowValidationRule` and `SteadyStateOverdrawRule` let an arm take all that passes;
 * this rule warns where less than `share` times the arm's planned take passes it.
 *
 * Severity `warning`, and not in `createStampValidation`: the share comes from one in-game measurement.
 */
export class PassingConsumerRule implements IValidationRule {
  readonly code = 'PASSING_CONSUMER';

  constructor(private readonly share = passingConsumerShare) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const { nodes, edges, byTile, tileKey } = buildLaneNetwork(bp, catalog);
    if (!nodes.length) return [];
    const machines = plannedMachines(bp, catalog);
    if (!machines.size) return [];
    // Passing flows come from the TypeScript lane model of this very blueprint.
    new LaneFlowValidationRule().validate(bp, catalog);

    const tiles = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    // Lanes are followed on their own (`laneNetwork.ts`): a kept lane stays, side-loading puts both onto one lane.
    const outgoing = new Map<LaneNode, LaneEdge[]>();
    for (const edge of edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
    const state = (node: LaneNode, lane: LaneIndex) => node.index * 2 + lane;
    const after = (edge: LaneEdge, lane: LaneIndex): LaneIndex => edge.mapping === 'keep' ? lane : edge.mapping;
    /** Lanes of all nodes that `starts` reach downstream, `starts` included. */
    const reach = (starts: Iterable<[LaneNode, LaneIndex]>) => {
      const seen = new Set<number>();
      const stack = [...starts];
      while (stack.length) {
        const [node, lane] = stack.pop()!;
        if (seen.has(state(node, lane))) continue;
        seen.add(state(node, lane));
        for (const edge of outgoing.get(node) ?? []) stack.push([edge.to, after(edge, lane)]);
      }
      return seen;
    };
    // Where each item enters a lane (input ports on both lanes, producer arms on the far lane) and where something takes
    // it off without queueing (producer arms need room to put it on, output ports drain both lanes).
    const sources = new Map<string, Array<[LaneNode, LaneIndex]>>();
    const drains = new Map<string, Set<number>>();
    const addSource = (itemId: string, node: LaneNode, lane: LaneIndex) =>
      sources.set(itemId, [...(sources.get(itemId) ?? []), [node, lane]]);
    const addDrain = (itemId: string, node: LaneNode, lane: LaneIndex) => {
      const set = drains.get(itemId) ?? new Set<number>();
      set.add(state(node, lane));
      drains.set(itemId, set);
    };
    const portNode = (port: SpatialBlueprintIR['inputs'][number]) => {
      if (port.isFluid || port.offsetTile === undefined) return undefined;
      const [tx, ty] = port.side === 'left' ? [0, port.offsetTile] : port.side === 'right' ? [bp.width - 1, port.offsetTile]
        : port.side === 'top' ? [port.offsetTile, 0] : [port.offsetTile, bp.height - 1];
      return byTile.get(tileKey(tx, ty));
    };
    for (const port of bp.inputs) {
      const node = portNode(port);
      if (node) for (const lane of [0, 1] as const) addSource(port.itemId, node, lane);
    }
    for (const port of bp.outputs) {
      const node = portNode(port);
      if (node) for (const lane of [0, 1] as const) addDrain(port.itemId, node, lane);
    }
    const arms: Array<{ arm: PlacedEntity; node: LaneNode; tx: number; ty: number; consumer: number; inputs: Rates }> = [];
    for (const arm of [...bp.entities].sort((a, b) => a.id - b.id)) {
      if (catalog.getEntity(arm.prototypeId).beltItemsPerSecond === undefined) continue;
      const [pickup, drop] = inserterEndpoints(arm, tiles);
      if (!pickup || !drop) continue;
      const producer = machines.get(pickup.id);
      const consumer = machines.get(drop.id);
      const fromNode = byTile.get(tileKey(pickup.tx, pickup.ty));
      const toNode = byTile.get(tileKey(drop.tx, drop.ty));
      if (producer && toNode) {
        const lane = laneFromSide(arm.dir, toNode.dir);
        for (const { itemId, isFluid } of catalog.getRecipe(producer.recipeId).results) {
          if (isFluid) continue;
          addSource(itemId, toNode, lane);
          addDrain(itemId, toNode, lane);
        }
      }
      if (consumer && fromNode) {
        // The pickup tile itself: a splitter's two halves carry different flows.
        const [dx, dy] = directionStep[arm.dir];
        const reachTiles = inserterReach(arm.prototypeId);
        arms.push({ arm, node: fromNode, tx: arm.tx + dx * reachTiles, ty: arm.ty + dy * reachTiles, consumer: drop.id, inputs: consumer.inputs });
      }
    }
    const carried = new Map<string, Set<number>>();
    const carriedBy = (itemId: string) => {
      let set = carried.get(itemId);
      if (!set) carried.set(itemId, set = reach(sources.get(itemId) ?? []));
      return set;
    };
    /**
     * Whether no lane that brings `itemId` to `start` can queue there: each of them carries it on to a producer that puts
     * it on the same lane or to an output port.
     */
    const passes = new Map<string, boolean>();
    const unqueued = (start: LaneNode, itemId: string) => {
      const key = `${start.index}|${itemId}`;
      const known = passes.get(key);
      if (known !== undefined) return known;
      const sinks = drains.get(itemId);
      let result = false;
      for (const lane of [0, 1] as const) {
        if (!carriedBy(itemId).has(state(start, lane))) continue;
        const downstream = reach((outgoing.get(start) ?? []).map((edge) => [edge.to, after(edge, lane)] as [LaneNode, LaneIndex]));
        result = !!sinks && [...downstream].some((id) => sinks.has(id));
        if (!result) break;
      }
      passes.set(key, result);
      return result;
    };

    // Each consumer's planned take of an item is spread evenly over its arms at belts that carry the item.
    const flowAt = (tx: number, ty: number, itemId: string) => LaneFlowValidationRule.flowAt(bp, tx, ty, itemId)?.arrived ?? 0;
    const armCount = new Map<string, number>();
    for (const { tx, ty, consumer, inputs } of arms) {
      for (const itemId of inputs.keys()) {
        if (flowAt(tx, ty, itemId) <= epsilon) continue;
        armCount.set(`${consumer}|${itemId}`, (armCount.get(`${consumer}|${itemId}`) ?? 0) + 1);
      }
    }
    const issues: ValidationIssue[] = [];
    for (const { arm, node, tx, ty, consumer, inputs } of arms) {
      for (const [itemId, rate] of [...inputs].sort(([a], [b]) => a.localeCompare(b))) {
        const passing = flowAt(tx, ty, itemId);
        if (passing <= epsilon || !unqueued(node, itemId)) continue;
        const take = rate / armCount.get(`${consumer}|${itemId}`)!;
        if (passing + epsilon >= this.share * take) continue;
        issues.push({
          code: this.code, severity: 'warning', blockId: bp.id, entityIds: [arm.id, consumer], tile: { tx: arm.tx, ty: arm.ty },
          message: `Inserter #${arm.id} takes ${take.toFixed(3)} ${itemId}/s for machine #${consumer} from a belt that does not `
            + `queue for it: ${passing.toFixed(3)} items/s pass, ${this.share}× needed`
        });
      }
    }
    return issues;
  }
}
