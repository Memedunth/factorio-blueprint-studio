import type { EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, RecipePrototype, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity } from '../codec/blueprintCodec.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide, laneMoves, passesSplitter } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import { isMallChest } from './mallModel.js';
import type { MallItem } from './mallModel.js';

export interface MallRuleOptions {
  /** What the mall must keep in stock: every item in a chest with exactly this many free slots. */
  items: readonly MallItem[];
}

/** An arm with what stands at both its ends. */
interface Arm {
  arm: PlacedEntity;
  pickup: { tx: number; ty: number };
  drop: { tx: number; ty: number };
  from: PlacedEntity | undefined;
  to: PlacedEntity | undefined;
}

const tileKey = (tx: number, ty: number) => `${tx},${ty}`;
const place = ({ prototypeId, tx, ty }: PlacedEntity) => `${prototypeId} at (${tx}, ${ty})`;

/** Every arm of the blueprint. An arm faces the tile it takes from and drops on the opposite one. */
function armsOf(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): Arm[] {
  const occupied = new Map<string, PlacedEntity>();
  for (const entity of bp.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) occupied.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
  }
  return bp.entities.filter(({ prototypeId }) => isInserter(catalog.getEntity(prototypeId))).map((arm) => {
    const [dx, dy] = directionStep[arm.dir];
    const reach = inserterReach(arm.prototypeId);
    const pickup = { tx: arm.tx + reach * dx, ty: arm.ty + reach * dy };
    const drop = { tx: arm.tx - reach * dx, ty: arm.ty - reach * dy };
    return { arm, pickup, drop, from: occupied.get(tileKey(pickup.tx, pickup.ty)), to: occupied.get(tileKey(drop.tx, drop.ty)) };
  });
}

/** Materials on both lanes of every belt tile, followed from the input ports and from the machines that put their product on a belt. */
export function laneMaterials(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, arms: readonly Arm[] = armsOf(bp, catalog)): Map<LaneNode, [Set<string>, Set<string>]> {
  const { nodeAt, edges } = buildLaneNetwork(bp, catalog);
  const next = new Map<LaneNode, LaneEdge[]>();
  for (const edge of edges) next.set(edge.from, [...next.get(edge.from) ?? [], edge]);
  const contents = new Map<LaneNode, [Set<string>, Set<string>]>();
  const starts: Array<{ resourceId: string; queue: Array<[LaneNode, LaneIndex]> }> = [];
  for (const { tx, ty, resourceId, kind } of bp.ports ?? []) {
    const start = kind === 'item' ? nodeAt(tx, ty) : undefined;
    if (start) starts.push({ resourceId, queue: [[start, 0], [start, 1]] });
  }
  for (const { arm, drop, from } of arms) {
    const start = from?.recipeId === undefined ? undefined : nodeAt(drop.tx, drop.ty);
    const product = start && catalog.getRecipe(from!.recipeId!).results.find(({ isFluid }) => !isFluid);
    if (product) starts.push({ resourceId: product.itemId, queue: [[start, laneFromSide(arm.dir, start.dir)]] });
  }
  for (const { resourceId, queue } of starts) {
    for (const [node, lane] of queue) {
      let items = contents.get(node);
      if (!items) contents.set(node, items = [new Set(), new Set()]);
      if (items[lane].has(resourceId)) continue;
      items[lane].add(resourceId);
      for (const edge of next.get(node) ?? []) {
        if (!passesSplitter(edge, resourceId)) continue;
        for (const [out, into] of laneMoves(edge)) if (out === lane) queue.push([edge.to, into]);
      }
    }
  }
  return contents;
}

/**
 * What the general rules cannot see: they move items only along belts towards a planned rate, and a mall has neither a plan
 * nor an output belt. This rule reads the finished blueprint alone. It follows every material from its port along the lanes
 * and every arm from what it takes to what it fills, and proves that:
 *
 * - no lane carries two materials, and what a machine puts on a belt reaches a machine that takes it;
 * - every machine gets each ingredient from exactly one arm. An arm takes only what its machine still wants, so with a
 *   single arm for an ingredient none can stand there with a hand full of what another arm has already brought;
 * - every chest gets one product and has a limit, so a full chest stops only the arm in front of it, and the machine goes on
 *   for its neighbours;
 * - no arm takes from a chest: what is in it waits for the player, whatever the neighbours need;
 * - every fluid of a recipe comes through pipes from a port of that fluid;
 * - no machine waits, through its neighbours and the belts, for its own product.
 */
export class MallRule implements IValidationRule {
  readonly code = 'MALL';

  constructor(private readonly options: MallRuleOptions) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const report = (code: string, message: string, entity?: PlacedEntity) => issues.push({
      code, message, severity: 'error', blockId: bp.id, ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const prototypes = new Map(bp.entities.map((entity) => [entity.id, catalog.getEntity(entity.prototypeId)]));
    const prototypeOf = (entity: PlacedEntity): EntityPrototype => prototypes.get(entity.id)!;
    const arms = armsOf(bp, catalog);

    const { nodeAt, edges } = buildLaneNetwork(bp, catalog);
    const lanes = laneMaterials(bp, catalog, arms);
    const mixed = new Set<string>();
    for (const [node, contents] of lanes) {
      for (const items of contents) {
        const names = [...items].sort().join(', ');
        if (items.size < 2 || mixed.has(names)) continue;
        mixed.add(names);
        report('MALL_LANE_MIXED', `One lane of the ${place(node.entity)} carries ${names}`, node.entity);
      }
    }

    const machines = new Map<PlacedEntity, RecipePrototype>();
    for (const entity of bp.entities) {
      const prototype = prototypeOf(entity);
      if (!prototype.craftingSpeed) continue;
      const recipe = entity.recipeId === undefined ? undefined : catalog.getRecipe(entity.recipeId);
      const categories = recipe ? [recipe.category, ...recipe.additionalCategories ?? []] : [];
      if (!recipe || recipe.results.length !== 1 || !categories.some((category) => prototype.craftingCategories?.includes(category))) {
        report('MALL_MACHINE_UNABLE', `${place(entity)} cannot make ${entity.recipeId ?? 'anything: it has no recipe'}`, entity);
      } else machines.set(entity, recipe);
    }
    const productOf = (machine: PlacedEntity) => machines.get(machine)!.results[0]!.itemId;

    /** Ingredients each machine gets, with the arms that bring them, and the products each chest gets. */
    const brought = new Map([...machines.keys()].map((machine) => [machine, new Map<string, number>()]));
    const filled = new Map<PlacedEntity, Set<string>>();
    const makers = new Map<PlacedEntity, PlacedEntity[]>();
    const emptied = new Set<PlacedEntity>();
    /** Machines that put an item on the belts, and the machines that take it from there. */
    const onBelts = new Map<string, PlacedEntity[]>();
    for (const { drop, from } of arms) {
      if (from && machines.has(from) && nodeAt(drop.tx, drop.ty)) onBelts.set(productOf(from), [...onBelts.get(productOf(from)) ?? [], from]);
    }
    /** Belt tiles where a machine takes an item. */
    const takenAt = new Map<string, Set<LaneNode>>();
    for (const { arm, pickup, drop, from, to } of arms) {
      const { controlBehavior, inserterFilterItemId, moreInserterFilters } = arm as CodecPlacedEntity;
      if (prototypeOf(arm).energySourceType !== 'electric') report('MALL_ARM_UNPOWERED', `Nothing brings fuel to the ${place(arm)}`, arm);
      if (controlBehavior?.circuit_enabled || inserterFilterItemId !== undefined || moreInserterFilters?.length) {
        report('MALL_ARM_HELD', `A filter or a circuit condition can hold up the ${place(arm)}`, arm);
      }
      if (from && isMallChest(prototypeOf(from))) {
        report('MALL_CHEST_DRAINED', `${place(arm)} takes from the ${place(from)}, which is the player's`, arm);
        continue;
      }
      const node = nodeAt(pickup.tx, pickup.ty);
      const offers = node ? (lanes.get(node) ?? []).flatMap((items) => [...items]) : from && machines.has(from) ? [productOf(from)] : [];
      if (to && machines.has(to)) {
        const wanted = new Set(machines.get(to)!.ingredients.map(({ itemId }) => itemId));
        const carried = [...new Set(offers)].filter((itemId) => wanted.has(itemId));
        if (!carried.length) report('MALL_ARM_IDLE', `${place(arm)} finds nothing for the ${place(to)}`, arm);
        const got = brought.get(to)!;
        for (const itemId of carried) got.set(itemId, (got.get(itemId) ?? 0) + 1);
        if (carried.length && from && machines.has(from)) {
          emptied.add(from);
          makers.set(to, [...makers.get(to) ?? [], from]);
        } else {
          for (const itemId of carried) {
            if (node) takenAt.set(itemId, (takenAt.get(itemId) ?? new Set()).add(node));
            makers.set(to, [...makers.get(to) ?? [], ...onBelts.get(itemId) ?? []]);
          }
        }
      } else if (from && machines.has(from) && nodeAt(drop.tx, drop.ty)) {
        emptied.add(from);
      } else if (to && isMallChest(prototypeOf(to)) && from && machines.has(from)) {
        emptied.add(from);
        filled.set(to, new Set([...filled.get(to) ?? [], productOf(from)]));
      } else report('MALL_ARM_STRAY', `${place(arm)} moves nothing from a belt or machine into a machine, or from a machine into a chest or onto a belt`, arm);
    }
    const next = new Map<LaneNode, LaneNode[]>();
    for (const { from, to } of edges) next.set(from, [...next.get(from) ?? [], to]);
    for (const { drop, from } of arms) {
      const start = from && machines.has(from) ? nodeAt(drop.tx, drop.ty) : undefined;
      if (!start) continue;
      const wanted = takenAt.get(productOf(from!));
      const seen = new Set([start]);
      for (const node of seen) for (const to of next.get(node) ?? []) seen.add(to);
      if (![...seen].some((node) => wanted?.has(node))) report('MALL_PRODUCT_STRANDED', `No machine gets the ${productOf(from!)} that the ${place(from!)} puts on a belt`, from);
    }

    for (const [machine, recipe] of machines) {
      for (const { itemId, isFluid } of recipe.ingredients) {
        if (isFluid) continue;
        const count = brought.get(machine)!.get(itemId) ?? 0;
        if (!count) report('MALL_INGREDIENT_MISSING', `Nothing brings ${itemId} to the ${place(machine)} that makes ${productOf(machine)}`, machine);
        if (count > 1) report('MALL_INGREDIENT_TWICE', `${count} arms bring ${itemId} to the ${place(machine)}: one of them can block the others`, machine);
      }
      if (!emptied.has(machine)) report('MALL_OUTPUT_BLOCKED', `No arm takes ${productOf(machine)} out of the ${place(machine)}`, machine);
    }
    this.checkFluids(bp, catalog, report);
    for (const machine of machines.keys()) {
      const seen = new Set<PlacedEntity>();
      const queue = [...makers.get(machine) ?? []];
      for (const maker of queue) {
        if (seen.has(maker)) continue;
        seen.add(maker);
        queue.push(...makers.get(maker) ?? []);
      }
      if (seen.has(machine)) report('MALL_CHAIN_LOOP', `The ${place(machine)} waits for its own product`, machine);
    }

    this.checkChests(bp, prototypeOf, filled, report);
    return issues;
  }

  /** The general rules see pipes that touch nothing, but not a fluid that no port brings. */
  private checkFluids(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, report: (code: string, message: string, entity?: PlacedEntity) => void): void {
    const { machines, boundaryFlows } = buildFluidNetwork(bp, catalog);
    for (const { node, machine, itemId, role } of machines) {
      const reached = role === 'input' && traceFluid([node], ({ backward, forward }) => [...backward, ...forward]);
      if (reached && !boundaryFlows.some((flow) => flow.role === 'input' && flow.port.itemId === itemId && reached.has(flow.node))) {
        report('MALL_FLUID_MISSING', `No pipe brings ${itemId} to the ${place(machine)}`, machine);
      }
    }
  }

  private checkChests(
    bp: SpatialBlueprintIR, prototypeOf: (entity: PlacedEntity) => EntityPrototype, filled: ReadonlyMap<PlacedEntity, ReadonlySet<string>>,
    report: (code: string, message: string, entity?: PlacedEntity) => void
  ): void {
    const limits = new Map(this.options.items.map(({ itemId, stacks }) => [itemId, stacks]));
    const stocked = new Set<string>();
    for (const chest of bp.entities) {
      const { container } = prototypeOf(chest);
      if (!container) continue;
      const products = [...filled.get(chest) ?? []].sort();
      if (products.length !== 1) {
        if (products.length) report('MALL_CHEST_MIXED', `The ${place(chest)} gets ${products.join(', ')}`, chest);
        else report('MALL_CHEST_UNFED', `No arm fills the ${place(chest)}`, chest);
        continue;
      }
      const [itemId] = products as [string];
      const { bar } = chest as CodecPlacedEntity;
      if (bar === undefined || bar < 1 || bar > container.inventorySize || bar !== limits.get(itemId)) {
        report('MALL_CHEST_LIMIT', `The ${place(chest)} takes ${bar ?? 'unlimited'} stacks of ${itemId}, asked for ${limits.get(itemId) ?? 'none'}`, chest);
      }
      if (stocked.has(itemId)) report('MALL_CHEST_TWICE', `${itemId} has more than one chest`, chest);
      stocked.add(itemId);
    }
    for (const itemId of limits.keys()) if (!stocked.has(itemId)) report('MALL_ITEM_MISSING', `No chest keeps ${itemId}`);
  }
}

/**
 * Verdicts of the general rules that do not hold for a mall. They ask of every machine that it works without a pause: of its
 * arms, and of the lanes that feed it and take its product. A mall works until its chests are full, as fast as its arms and lanes allow:
 * `buildMall` counts that into the filling time. They also see a brought and a made material on two lanes of one belt as a
 * mix, where `MallRule` follows every lane.
 */
export const mallReplacedIssueCodes: readonly string[] = [
  'THROUGHPUT_INSERTER', 'THROUGHPUT_BELT', 'LANE_OVERLOAD', 'LANE_BUSY_DROP', 'LANE_STARVATION', 'BELT_FLOW_MIX'
];

/** The default rules, without the verdicts they cannot give about a mall, plus the mall rule. */
export function createMallValidation(options: MallRuleOptions): ValidationPipeline {
  const general = createStampValidation();
  return new ValidationPipeline([{
    code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog).filter(({ code }) => !mallReplacedIssueCodes.includes(code))
  }, new MallRule(options)]);
}
