import type { EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, RecipePrototype, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity } from '../codec/blueprintCodec.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { robotNetworkGaps } from '../robots/robotFactory.js';
import { passiveProviderMode, requesterMode } from '../robots/robotModel.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import type { MallItem } from './mallModel.js';
import { requestSlots } from './robotMall.js';

export interface RobotMallRuleOptions {
  /** What the mall must keep in stock: every item in a chest with exactly this many free slots. */
  items: readonly MallItem[];
}

type Report = (code: string, message: string, entity?: PlacedEntity) => void;
interface MallMachineInPlace {
  entity: PlacedEntity;
  recipe: RecipePrototype;
  product: string;
}

const place = ({ prototypeId, tx, ty }: PlacedEntity) => `${prototypeId} at (${tx}, ${ty})`;
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => { map.set(key, [...map.get(key) ?? [], value]); };

/**
 * The general rules do not see what robots carry. This rule reads the finished blueprint alone and proves that:
 *
 * - every machine has one arm from a requester that asks for each of its solid ingredients, for one craft at least, for nothing
 *   else, and for no more than it has room for;
 * - every machine has one arm into one chest, and every chest gets one product;
 * - every item of the stock has one chest with the limit asked for, and any other chest is a provider of one stack whose product
 *   some requester wants;
 * - every fluid comes through pipes from a port of that fluid;
 * - no arm is left over, and with roboports in the blueprint every logistic chest lies in the area of one network.
 */
export class RobotMallRule implements IValidationRule {
  readonly code = 'ROBOT_MALL';

  constructor(private readonly options: RobotMallRuleOptions) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const report: Report = (code, message, entity) => issues.push({
      code, message, severity: 'error', blockId: bp.id, ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const prototypeOf = (entity: PlacedEntity): EntityPrototype => catalog.getEntity(entity.prototypeId);
    const modeOf = (entity: PlacedEntity) => prototypeOf(entity).container?.logisticMode;
    const occupied = new Map<string, PlacedEntity>();
    const machines = new Map<PlacedEntity, MallMachineInPlace>();
    for (const entity of bp.entities) {
      const prototype = prototypeOf(entity);
      const { width, height } = getEntityFootprint(prototype, entity.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) occupied.set(`${entity.tx + dx},${entity.ty + dy}`, entity);
      if (!prototype.craftingSpeed) continue;
      const recipe = entity.recipeId === undefined ? undefined : catalog.getRecipe(entity.recipeId);
      const categories = recipe ? [recipe.category, ...recipe.additionalCategories ?? []] : [];
      if (!recipe || recipe.results.length !== 1 || recipe.results[0]!.isFluid || !categories.some((category) => prototype.craftingCategories?.includes(category))) {
        report('MALL_MACHINE_UNABLE', `${place(entity)} cannot make ${entity.recipeId ?? 'anything: it has no recipe'}`, entity);
      } else machines.set(entity, { entity, recipe, product: recipe.results[0]!.itemId });
    }

    const feeders = new Map<PlacedEntity, PlacedEntity[]>();
    const takers = new Map<PlacedEntity, PlacedEntity[]>();
    const filled = new Map<PlacedEntity, string[]>();
    const emptied = new Map<PlacedEntity, PlacedEntity[]>();
    for (const arm of bp.entities.filter((entity) => isInserter(prototypeOf(entity)))) {
      // An arm faces the tile it takes from and drops on the opposite one.
      const [dx, dy] = directionStep[arm.dir];
      const reach = inserterReach(arm.prototypeId);
      const from = occupied.get(`${arm.tx + reach * dx},${arm.ty + reach * dy}`);
      const to = occupied.get(`${arm.tx - reach * dx},${arm.ty - reach * dy}`);
      if (from && to && machines.has(to) && modeOf(from) === requesterMode) {
        push(feeders, to, from);
        push(takers, from, to);
      } else if (from && to && machines.has(from) && prototypeOf(to).container && modeOf(to) !== requesterMode) {
        push(filled, to, machines.get(from)!.product);
        push(emptied, from, to);
      } else report('MALL_ARM_STRAY', `${place(arm)} moves nothing from a requester into a machine, or from a machine into a chest`, arm);
    }

    const requested = new Set<string>();
    for (const machine of machines.values()) {
      const from = feeders.get(machine.entity) ?? [];
      const solid = machine.recipe.ingredients.filter(({ isFluid }) => !isFluid);
      if (from.length > 1) report('MALL_INGREDIENT_TWICE', `${from.length} arms feed the ${place(machine.entity)}: one of them can block the others`, machine.entity);
      const asked = new Map(from.flatMap((chest) => this.requestsOf(chest)).map(({ itemId, count }) => [itemId, count]));
      for (const { itemId, amount } of solid) {
        if ((asked.get(itemId) ?? 0) < amount) {
          report('MALL_INGREDIENT_MISSING', `No requester has ${amount} ${itemId} for the ${place(machine.entity)} that makes ${machine.product}`, machine.entity);
        }
      }
      const to = emptied.get(machine.entity)?.length ?? 0;
      if (to !== 1) report('MALL_OUTPUT_BLOCKED', `${to || 'No'} arms take ${machine.product} out of the ${place(machine.entity)}, not one`, machine.entity);
    }

    const stocks = new Map<string, CodecPlacedEntity[]>();
    for (const chest of bp.entities as readonly CodecPlacedEntity[]) {
      const { container } = prototypeOf(chest);
      if (!container) continue;
      const requests = this.requestsOf(chest);
      if (modeOf(chest) !== requesterMode) {
        if (requests.length) report('MALL_REQUEST_FOREIGN', `Robots would bring ${requests.map(({ itemId }) => itemId).join(', ')} into the ${place(chest)}`, chest);
        const products = [...new Set(filled.get(chest) ?? [])];
        if (!products.length) report('MALL_CHEST_UNFED', `No arm fills the ${place(chest)}`, chest);
        else if (products.length > 1) report('MALL_CHEST_MIXED', `The ${place(chest)} gets ${products.join(', ')}`, chest);
        else push(stocks, products[0]!, chest);
        continue;
      }
      const users = (takers.get(chest) ?? []).map((machine) => machines.get(machine)!);
      if (!users.length) report('MALL_REQUEST_IDLE', `No arm takes from the ${place(chest)}`, chest);
      for (const { itemId } of requests) {
        requested.add(itemId);
        if (users.length && !users.some(({ recipe }) => recipe.ingredients.some((ingredient) => ingredient.itemId === itemId))) {
          report('MALL_REQUEST_FOREIGN', `The ${place(chest)} asks for ${itemId}, which its machine does not take`, chest);
        }
      }
      if (requestSlots(requests, catalog) > container.inventorySize) report('MALL_REQUEST_OVERFLOW', `The ${place(chest)} has no room for all it asks for`, chest);
    }
    this.checkChests(stocks, requested, prototypeOf, report);
    this.checkFluids(bp, catalog, report);
    this.checkNetwork(bp, prototypeOf, report);
    return issues;
  }

  private requestsOf(chest: PlacedEntity): Array<{ itemId: string; count: number }> {
    return ((chest as CodecPlacedEntity).requestFilters?.sections ?? []).flatMap(({ filters = [] }) => filters.map(({ name, count }) => ({ itemId: name, count })));
  }

  private checkChests(
    stocks: ReadonlyMap<string, readonly CodecPlacedEntity[]>, requested: ReadonlySet<string>, prototypeOf: (entity: PlacedEntity) => EntityPrototype, report: Report
  ): void {
    const limits = new Map(this.options.items.map(({ itemId, stacks }) => [itemId, stacks]));
    for (const itemId of limits.keys()) if (!stocks.has(itemId)) report('MALL_ITEM_MISSING', `No chest keeps ${itemId}`);
    for (const [itemId, chests] of stocks) {
      const limit = limits.get(itemId);
      const isProvider = (chest: PlacedEntity) => prototypeOf(chest).container!.logisticMode === passiveProviderMode;
      // Robots take from a provider, so of two equal chests the other one is the stock.
      const stock = limit === undefined ? undefined : [...chests].sort((a, b) => Number(isProvider(a)) - Number(isProvider(b)))
        .find((chest) => chest.bar === limit && limit >= 1 && limit <= prototypeOf(chest).container!.inventorySize);
      if (limit !== undefined && !stock) report('MALL_CHEST_LIMIT', `No chest of ${itemId} takes ${limit} stacks`, chests[0]);
      for (const chest of chests) {
        if (chest === stock || (limit !== undefined && !stock && chest === chests[0])) continue;
        if (!isProvider(chest) || chest.bar !== 1) report('MALL_CHEST_TWICE', `The ${place(chest)} with ${itemId} is neither the stock nor a provider of one stack`, chest);
        if (!requested.has(itemId)) report('MALL_PRODUCT_STRANDED', `No requester asks for ${itemId} of the ${place(chest)}`, chest);
      }
    }
  }

  /** The general rules see pipes that touch nothing, but not a fluid that no port brings. */
  private checkFluids(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, report: Report): void {
    const { machines, boundaryFlows } = buildFluidNetwork(bp, catalog);
    for (const { node, machine, itemId, role } of machines) {
      if (role !== 'input') continue;
      const reached = traceFluid([node], ({ backward, forward }) => [...backward, ...forward]);
      if (!boundaryFlows.some((flow) => flow.role === 'input' && flow.port.itemId === itemId && reached.has(flow.node))) {
        report('MALL_FLUID_MISSING', `No pipe brings ${itemId} to the ${place(machine)}`, machine);
      }
    }
  }

  private checkNetwork(bp: SpatialBlueprintIR, prototypeOf: (entity: PlacedEntity) => EntityPrototype, report: Report): void {
    const roboports = bp.entities.filter((entity) => prototypeOf(entity).roboport);
    if (!roboports.length) return;
    const center = (entity: PlacedEntity) => {
      const { width, height } = getEntityFootprint(prototypeOf(entity), entity.dir);
      return { x: entity.tx + width / 2, y: entity.ty + height / 2 };
    };
    const chests = bp.entities.filter((entity) => prototypeOf(entity).container?.logisticMode !== undefined);
    const radius = Math.min(...roboports.map((entity) => prototypeOf(entity).roboport!.logisticsRadius));
    const { uncovered, detached } = robotNetworkGaps(chests.map(center), roboports.map(center), radius);
    for (const index of uncovered) report('MALL_ROBOTS_COVERAGE', `The ${place(chests[index]!)} lies outside the logistic area`, chests[index]);
    for (const index of detached) report('MALL_ROBOTS_COVERAGE', `The ${place(roboports[index]!)} is not in the network of the others`, roboports[index]);
  }
}

/** The general rules ask of every arm that its machine works without a pause, and do not see what robots bring. */
export const robotMallReplacedIssueCodes: readonly string[] = ['THROUGHPUT_INSERTER'];

/** The default rules, without the verdict they cannot give about a mall, plus the rule of a mall on robots. */
export function createRobotMallValidation(options: RobotMallRuleOptions): ValidationPipeline {
  const general = createStampValidation();
  return new ValidationPipeline([{
    code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog).filter(({ code }) => !robotMallReplacedIssueCodes.includes(code))
  }, new RobotMallRule(options)]);
}
