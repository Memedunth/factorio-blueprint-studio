import type { EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, ProductionNode, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity } from '../codec/blueprintCodec.js';
import { ejectionTile, ejectsProducts } from '../grid/ejection.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { productiveAmount, recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import { robotNetworkGaps } from './robotFactory.js';
import {
  armRate, fleetNeed, providerModes, requesterMode, robotBonuses, robotEpsilon, robotRates, selectLogisticRobot
} from './robotModel.js';
import type { Delivery, Point } from './robotModel.js';

export interface RobotFactoryRuleOptions {
  /** Passive providers that get a raw item from outside the blueprint, by tile. */
  intake: ReadonlyArray<{ tx: number; ty: number; itemId: string }>;
  /** Robots the player puts into the network. */
  robotCount: number;
  researchedTechnologies?: readonly string[];
  robotId?: string;
}

/** Planned rates differ by sums of fractions. */
const tolerance = 1e-6;

/** What robots and arms carry: fluids come and go by pipe, which the general rules check. */
const solid = <Flow extends { isFluid: boolean }>(flows: readonly Flow[]): Flow[] => flows.filter(({ isFluid }) => !isFluid);
const tileKey = (tx: number, ty: number) => `${tx},${ty}`;
const centerOf = (entity: PlacedEntity, prototype: EntityPrototype): Point => {
  const { width, height } = getEntityFootprint(prototype, entity.dir);
  return { x: entity.tx + width / 2, y: entity.ty + height / 2 };
};

function groupBy<Value, Key>(values: readonly Value[], keyOf: (value: Value) => Key): Map<Key, Value[]> {
  const groups = new Map<Key, Value[]>();
  for (const value of values) {
    const own = groups.get(keyOf(value));
    if (own) own.push(value);
    else groups.set(keyOf(value), [value]);
  }
  return groups;
}

/** A planned machine of the blueprint: its node, the arms that feed and empty it, the chests at their other ends. */
interface Machine {
  entity: PlacedEntity;
  node: ProductionNode;
  inputArms: Array<{ arm: PlacedEntity; chest: PlacedEntity }>;
  outputArms: Array<{ arm: PlacedEntity; chest: PlacedEntity }>;
  /** Only a machine that ejects its products: what stands on the tile it drops them on. */
  ejects?: { onto: PlacedEntity | undefined; provider: boolean };
}

/**
 * What the general rules cannot see: they move items only along belts, so to them an arm between a chest and a machine
 * moves nothing, and they take every furnace for the plan's first furnace recipe. This rule follows each arm from a
 * requester into a machine and from the machine into a provider (a machine that ejects its products must face one: into
 * another machine they are lost to its recipe), then checks that every machine gets each planned
 * input through a request and arms fast enough, gives its products to a provider, and makes its share of the plan; that
 * every requested item has a provider or an intake chest and every product of the plan a requester that takes it out;
 * that robots reach every logistic chest in one network; and that the fleet and the chargers cover the flights.
 */
export class RobotFactoryRule implements IValidationRule {
  readonly code = 'ROBOT_FACTORY';

  constructor(private readonly options: RobotFactoryRuleOptions) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const report = (code: string, message: string, entity?: PlacedEntity) => issues.push({
      code, message, severity: 'error', blockId: bp.id, ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const prototypes = new Map(bp.entities.map((entity) => [entity.id, catalog.getEntity(entity.prototypeId)]));
    const prototypeOf = (entity: PlacedEntity) => prototypes.get(entity.id)!;
    const occupied = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const { width, height } = getEntityFootprint(prototypeOf(entity), entity.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) occupied.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    const modeOf = (entity: PlacedEntity | undefined) => (entity ? prototypeOf(entity).container?.logisticMode : undefined);
    const isRequester = (entity: PlacedEntity | undefined) => modeOf(entity) === requesterMode;
    const isProvider = (entity: PlacedEntity | undefined) => providerModes.has(modeOf(entity) ?? '');
    const requests = (entity: PlacedEntity) => {
      const found = new Map<string, number>();
      for (const section of (entity as CodecPlacedEntity).requestFilters?.sections ?? []) {
        for (const { name, count } of section.filters ?? []) found.set(name, (found.get(name) ?? 0) + count);
      }
      return found;
    };

    // Arms: the tile they take from lies in the direction they face, the tile they drop on opposite to it.
    const arms = bp.entities.flatMap((arm) => {
      if (!isInserter(prototypeOf(arm))) return [];
      const [dx, dy] = directionStep[arm.dir];
      const reach = inserterReach(arm.prototypeId);
      return [{
        arm, from: occupied.get(tileKey(arm.tx + reach * dx, arm.ty + reach * dy)), to: occupied.get(tileKey(arm.tx - reach * dx, arm.ty - reach * dy))
      }];
    });
    const armsInto = groupBy(arms, ({ to }) => to);
    const armsOutOf = groupBy(arms, ({ from }) => from);

    const production = bp.production ?? [];
    if (!production.length) {
      report('ROBOTS_PLAN_MISSING', 'The blueprint carries no production plan to check the robots against');
      return issues;
    }
    const effectsAt = spatialMachineEffects(bp, catalog);
    const machines: Machine[] = [];
    for (const entity of bp.entities) {
      const prototype = prototypeOf(entity);
      if (!prototype.craftingSpeed || isInserter(prototype)) continue;
      const inputArms = (armsInto.get(entity) ?? []).filter(({ from }) => isRequester(from)).map(({ arm, from }) => ({ arm, chest: from! }));
      const outputArms = (armsOutOf.get(entity) ?? []).filter(({ to }) => isProvider(to)).map(({ arm, to }) => ({ arm, chest: to! }));
      const requested = new Set(inputArms.flatMap(({ chest }) => [...requests(chest).keys()]));
      // Furnaces keep no recipe: their node is the one of this machine whose ingredients the requesters bring.
      const node = entity.recipeId
        ? production.find(({ recipeId, machineId }) => recipeId === entity.recipeId && machineId === entity.prototypeId)
          ?? production.find(({ recipeId }) => recipeId === entity.recipeId)
        : production.find(({ machineId, recipeId }) => machineId === entity.prototypeId
          && solid(catalog.getRecipe(recipeId).ingredients).every(({ itemId }) => requested.has(itemId)));
      if (!node) {
        report('ROBOTS_MACHINE_UNPLANNED', `${entity.prototypeId} at (${entity.tx}, ${entity.ty}) makes nothing the plan asks for`, entity);
        continue;
      }
      const drop = ejectsProducts(node, catalog) ? ejectionTile(prototype, entity) : undefined;
      const onto = drop && occupied.get(tileKey(drop.tx, drop.ty));
      machines.push({ entity, node, inputArms, outputArms, ...(drop && { ejects: { onto, provider: isProvider(onto) } }) });
    }
    const byNode = groupBy(machines, ({ node }) => node);

    for (const node of production) {
      const placed = byNode.get(node) ?? [];
      const recipe = catalog.getRecipe(node.recipeId);
      for (const { itemId, ratePerSec } of node.outputs) {
        const result = recipe.results.find((candidate) => candidate.itemId === itemId);
        const capacity = result ? placed.reduce((sum, { entity }) => {
          // The node's recipe: a furnace keeps none, and research productivity belongs to the recipe.
          const effects = effectsAt(entity, recipe.id);
          return sum + effects.craftingSpeed / recipe.craftTimeSec * productiveAmount(result, recipeProductivity(recipe, effects));
        }, 0) : 0;
        if (capacity + tolerance < ratePerSec) {
          report('ROBOTS_PRODUCTION_SHORTFALL', `${node.recipeId}: ${placed.length} machines make ${capacity.toFixed(3)} of ${ratePerSec.toFixed(3)} ${itemId}/s`);
        }
      }
    }

    /** Items per second each requester must receive, and what each provider holds with the rate it gets it. */
    const demand = new Map<PlacedEntity, Map<string, number>>();
    const supply = new Map<PlacedEntity, Map<string, number>>();
    const add = (map: Map<PlacedEntity, Map<string, number>>, chest: PlacedEntity, itemId: string, rate: number) => {
      const items = map.get(chest) ?? new Map<string, number>();
      items.set(itemId, (items.get(itemId) ?? 0) + rate);
      map.set(chest, items);
    };
    for (const machine of machines) {
      const { entity, node, inputArms, outputArms, ejects } = machine;
      const share = 1 / byNode.get(node)!.length;
      const inputs = solid(node.inputs);
      // A rocket stays in its silo.
      const outputs = prototypeOf(entity).retainsProducts ? [] : solid(node.outputs);
      const inRate = inputs.reduce((sum, { ratePerSec }) => sum + ratePerSec * share, 0);
      const outRate = outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec * share, 0);
      if (inputs.length && !inputArms.length) report('ROBOTS_MACHINE_UNFED', `${entity.prototypeId} has no arm from a requester`, entity);
      if (ejects && !ejects.provider) {
        const { onto } = ejects;
        report('ROBOTS_OUTPUT_BLOCKED', `${entity.prototypeId} ejects its products onto ${onto ? `${onto.prototypeId} at (${onto.tx}, ${onto.ty})` : 'the ground'}, not into a provider`, entity);
      }
      if (!ejects && outputs.length && !outputArms.length) report('ROBOTS_OUTPUT_BLOCKED', `${entity.prototypeId} has no arm into a provider`, entity);
      // A provider limited to no slot (`bar` of 0) takes nothing: the arm holds the product and the machine stops.
      const providers = [...new Set([...outputArms.map(({ chest }) => chest), ...(ejects?.provider ? [ejects.onto!] : [])])];
      for (const chest of providers) {
        const { bar } = chest as CodecPlacedEntity;
        if (bar !== undefined && bar < 1) {
          report('ROBOTS_OUTPUT_BLOCKED', `${chest.prototypeId} at (${chest.tx}, ${chest.ty}) that ${entity.prototypeId} fills has no unblocked slot`, chest);
        }
      }
      const inCapacity = inputArms.reduce((sum, { arm }) => sum + armRate(prototypeOf(arm), inputs.length), 0);
      const outCapacity = outputArms.reduce((sum, { arm }) => sum + armRate(prototypeOf(arm), outputs.length), 0);
      if (inputArms.length && inCapacity + tolerance < inRate) {
        report('ROBOTS_ARM_SHORTFALL', `Arms into ${entity.prototypeId} move ${inCapacity.toFixed(3)} of ${inRate.toFixed(3)} items/s`, entity);
      }
      if (!ejects && outputArms.length && outCapacity + tolerance < outRate) {
        report('ROBOTS_ARM_SHORTFALL', `Arms out of ${entity.prototypeId} move ${outCapacity.toFixed(3)} of ${outRate.toFixed(3)} items/s`, entity);
      }
      // Each planned input comes through a request of one of the requesters the machine's arms take from; their arms
      // share it evenly.
      for (const { itemId, ratePerSec } of inputs) {
        const chests = inputArms.map(({ chest }) => chest).filter((chest, index, all) => all.indexOf(chest) === index && (requests(chest).get(itemId) ?? 0) > 0);
        if (!chests.length) {
          if (inputArms.length) report('ROBOTS_REQUEST_MISSING', `No requester feeding ${entity.prototypeId} asks for ${itemId}`, entity);
          continue;
        }
        for (const chest of chests) add(demand, chest, itemId, ratePerSec * share / chests.length);
      }
      for (const { itemId, ratePerSec } of outputs) {
        for (const chest of providers) add(supply, chest, itemId, ratePerSec * share / providers.length);
      }
    }
    for (const { tx, ty, itemId } of this.options.intake) {
      const chest = occupied.get(tileKey(tx, ty));
      if (!isProvider(chest)) {
        report('ROBOTS_INTAKE_MISSING', `No provider at (${tx}, ${ty}) takes in ${itemId}`);
        continue;
      }
      add(supply, chest!, itemId, 1);
    }

    // Products: what the plan makes and does not use leaves through requesters that feed no machine.
    const fed = new Set(machines.flatMap(({ inputArms }) => inputArms.map(({ chest }) => chest)));
    const exported = new Map<string, number>();
    for (const node of production) {
      if (!catalog.getEntity(node.machineId).retainsProducts) for (const { itemId, ratePerSec } of solid(node.outputs)) exported.set(itemId, (exported.get(itemId) ?? 0) + ratePerSec);
      for (const { itemId, ratePerSec } of solid(node.inputs)) exported.set(itemId, (exported.get(itemId) ?? 0) - ratePerSec);
    }
    const outtake = bp.entities.filter((entity) => isRequester(entity) && !fed.has(entity));
    for (const [itemId, rate] of exported) {
      if (rate <= tolerance) continue;
      const takers = outtake.filter((chest) => (requests(chest).get(itemId) ?? 0) > 0);
      if (!takers.length) {
        report('ROBOTS_PRODUCT_STRANDED', `No requester takes ${itemId} out of the factory: its machines stop once the providers are full`);
        continue;
      }
      for (const chest of takers) add(demand, chest, itemId, rate / takers.length);
    }

    // Deliveries from the providers of each item, in proportion to what each of them gets.
    const weights = new Map<string, Array<{ chest: PlacedEntity; weight: number }>>();
    for (const [chest, items] of supply) {
      for (const [itemId, weight] of items) (weights.get(itemId) ?? weights.set(itemId, []).get(itemId)!).push({ chest, weight });
    }
    const sources = new Map([...weights].map(([itemId, from]) => {
      const total = from.reduce((sum, { weight }) => sum + weight, 0);
      return [itemId, from.map(({ chest, weight }) => ({ ...centerOf(chest, prototypeOf(chest)), share: weight / total }))] as const;
    }));
    const deliveries: Delivery[] = [];
    for (const [chest, items] of demand) {
      for (const [itemId, ratePerSecond] of items) {
        const from = sources.get(itemId);
        if (!from) {
          report('ROBOTS_SUPPLY_MISSING', `Nothing provides ${itemId} for the requester at (${chest.tx}, ${chest.ty})`, chest);
          continue;
        }
        deliveries.push({ itemId, ratePerSecond, to: centerOf(chest, prototypeOf(chest)), from });
      }
    }

    const roboports = bp.entities.filter((entity) => prototypeOf(entity).roboport);
    const chests = bp.entities.filter((entity) => modeOf(entity));
    const [first] = roboports;
    if (!first) {
      if (chests.length) report('ROBOTS_COVERAGE', 'The blueprint has logistic chests but no roboport');
      return issues;
    }
    const profile = prototypeOf(first).roboport!;
    const centers = roboports.map((entity) => centerOf(entity, prototypeOf(entity)));
    const gaps = robotNetworkGaps(chests.map((chest) => centerOf(chest, prototypeOf(chest))), centers, profile.logisticsRadius);
    for (const index of gaps.uncovered) report('ROBOTS_COVERAGE', `${chests[index]!.prototypeId} lies outside every roboport's logistic area`, chests[index]);
    for (const index of gaps.detached) report('ROBOTS_NETWORK_SPLIT', `${roboports[index]!.prototypeId} does not join the network of the others`, roboports[index]);

    const rates = robotRates(selectLogisticRobot(catalog, this.options.robotId), robotBonuses(catalog, this.options.researchedTechnologies));
    const fleet = fleetNeed(deliveries, centers, rates, profile);
    if (this.options.robotCount + robotEpsilon < fleet.robots) {
      report('ROBOTS_FLEET_SHORTFALL', `${this.options.robotCount} robots for flights that keep ${fleet.robots} busy`);
    }
    if (roboports.length < fleet.roboports) {
      report('ROBOTS_CHARGING_SHORTFALL', `${roboports.length} roboports charge ${(roboports.length * profile.chargingStations * profile.chargingKW / 1000).toFixed(1)} MW, the fleet spends ${(fleet.chargingKW / 1000).toFixed(1)} MW`);
    }
    return issues;
  }
}

/**
 * Codes of the default rules that the robot rule replaces: `ThroughputValidationRule` moves items only along belts, so
 * an arm from a chest carries 0 items per second for it, and it reads every furnace as the plan's first furnace recipe.
 * `RobotFactoryRule` computes the same balances from the chests (`ROBOTS_ARM_SHORTFALL`, `ROBOTS_SUPPLY_MISSING`,
 * `ROBOTS_PRODUCTION_SHORTFALL`).
 */
export const robotReplacedIssueCodes: readonly string[] = ['THROUGHPUT_INSERTER', 'THROUGHPUT_LOCAL_SUPPLY', 'THROUGHPUT_PRODUCTION'];

/** The default rules, without the balances they cannot see in a robot factory, plus the robot rule. */
export function createRobotFactoryValidation(options: RobotFactoryRuleOptions): ValidationPipeline {
  const general = createStampValidation();
  return new ValidationPipeline([{
    code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog).filter(({ code }) => !robotReplacedIssueCodes.includes(code))
  }, new RobotFactoryRule(options)]);
}
