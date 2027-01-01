import type { EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, RecipePrototype, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity } from '../codec/blueprintCodec.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneMoves, passesSplitter } from '../grid/laneNetwork.js';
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
  from: PlacedEntity | undefined;
  to: PlacedEntity | undefined;
}

const tileKey = (tx: number, ty: number) => `${tx},${ty}`;
const place = ({ prototypeId, tx, ty }: PlacedEntity) => `${prototypeId} at (${tx}, ${ty})`;

/** Materials on both lanes of every belt tile, followed from the input ports. */
export function laneMaterials(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): Map<LaneNode, [Set<string>, Set<string>]> {
  const { nodeAt, edges } = buildLaneNetwork(bp, catalog);
  const next = new Map<LaneNode, LaneEdge[]>();
  for (const edge of edges) next.set(edge.from, [...next.get(edge.from) ?? [], edge]);
  const contents = new Map<LaneNode, [Set<string>, Set<string>]>();
  for (const { tx, ty, resourceId, kind } of bp.ports ?? []) {
    const start = kind === 'item' ? nodeAt(tx, ty) : undefined;
    if (!start) continue;
    const queue: Array<[LaneNode, LaneIndex]> = [[start, 0], [start, 1]];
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
 * - no lane carries two materials, and no arm puts anything on a belt;
 * - every machine gets each ingredient from exactly one arm. An arm takes only what its machine still wants, so with a
 *   single arm for an ingredient none can stand there with a hand full of what another arm has already brought;
 * - every chest gets one product and has a limit, so a full chest stops only the arm in front of it, and the machine goes on
 *   for its neighbours;
 * - no arm takes from a chest: what is in it waits for the player, whatever the neighbours need;
 * - no machine waits, through its neighbours, for its own product.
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
    const occupied = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const { width, height } = getEntityFootprint(prototypeOf(entity), entity.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) occupied.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    // An arm faces the tile it takes from and drops on the opposite one.
    const arms = bp.entities.filter((entity) => isInserter(prototypeOf(entity))).map((arm): Arm & { pickup: { tx: number; ty: number } } => {
      const [dx, dy] = directionStep[arm.dir];
      const reach = inserterReach(arm.prototypeId);
      const pickup = { tx: arm.tx + reach * dx, ty: arm.ty + reach * dy };
      return { arm, pickup, from: occupied.get(tileKey(pickup.tx, pickup.ty)), to: occupied.get(tileKey(arm.tx - reach * dx, arm.ty - reach * dy)) };
    });

    const { nodeAt } = buildLaneNetwork(bp, catalog);
    const lanes = laneMaterials(bp, catalog);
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
    for (const { arm, pickup, from, to } of arms) {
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
        }
      } else if (to && isMallChest(prototypeOf(to)) && from && machines.has(from)) {
        emptied.add(from);
        filled.set(to, new Set([...filled.get(to) ?? [], productOf(from)]));
      } else report('MALL_ARM_STRAY', `${place(arm)} moves nothing from a belt or machine into a machine, or from a machine into a chest`, arm);
    }

    for (const [machine, recipe] of machines) {
      for (const { itemId } of recipe.ingredients) {
        const count = brought.get(machine)!.get(itemId) ?? 0;
        if (!count) report('MALL_INGREDIENT_MISSING', `Nothing brings ${itemId} to the ${place(machine)} that makes ${productOf(machine)}`, machine);
        if (count > 1) report('MALL_INGREDIENT_TWICE', `${count} arms bring ${itemId} to the ${place(machine)}: one of them can block the others`, machine);
      }
      if (!emptied.has(machine)) report('MALL_OUTPUT_BLOCKED', `No arm takes ${productOf(machine)} out of the ${place(machine)}`, machine);
    }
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
 * Verdicts of the general rules that do not hold for a mall. They ask of every arm that its machine works without a pause, and
 * see no way out of a machine but a belt. A mall works until its chests are full, as fast as its arms allow: `buildMall`
 * counts that into the filling time, and `MallRule` follows the arms into machines and chests.
 */
export const mallReplacedIssueCodes: readonly string[] = ['THROUGHPUT_INSERTER'];

/** The default rules, without the verdicts they cannot give about a mall, plus the mall rule. */
export function createMallValidation(options: MallRuleOptions): ValidationPipeline {
  const general = createStampValidation();
  return new ValidationPipeline([{
    code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog).filter(({ code }) => !mallReplacedIssueCodes.includes(code))
  }, new MallRule(options)]);
}
