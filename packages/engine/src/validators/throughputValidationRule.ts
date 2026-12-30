import type { CardinalDir, EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, PortSpec, RecipePrototype, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { buildBeltNetwork, flattenConveyorBranches, inserterEndpoints, tileKey, traceConveyorBranches, traceConveyors } from '../grid/beltNetwork.js';
import type { ConveyorBranch } from '../grid/beltNetwork.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { effectiveBeltTransferRate, effectiveMixBeltRate, effectiveMixDirectRate, mixedInserterEfficiency } from '../grid/inserterGeometry.js';
import type { InserterItemLoad } from '../grid/inserterGeometry.js';
import { productiveAmount, recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import { entityPrototype } from '../entityQuality.js';
import { computeBeltStackFactors } from '../grid/beltStacks.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { burnerFuel } from './burnerFuel.js';
import { isColdStartMachine } from '../stamps/spoilageSink.js';
import { CapacityNetwork } from './capacityNetwork.js';
import { validateFluidCapacity } from './fluidCapacity.js';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import type { ValidatorKernel } from './validatorKernel.js';
import {
  beaconCoverageMessage, beltOverloadMessage, beltPortMessage, inserterDropEmptyMessage, inserterThroughputMessage,
  localSupplyMessage, productionShortfallMessage
} from './validatorMessages.js';

const epsilon = 1e-7;
type Role = 'input' | 'output';
type Rates = Map<string, number>;
type Lane = 0 | 1 | 2; // The last bucket is flow whose lane is unrestricted.
type Report = (code: string, message: string, entity?: PlacedEntity) => void;

interface Machine {
  entity: PlacedEntity;
  category: EntityPrototype['category'];
  recipe: RecipePrototype;
  rates: Record<Role, Rates>;
  arms: Record<Role, Transfer[]>;
}

interface Transfer {
  entity: PlacedEntity;
  items: ReadonlySet<string>;
  capacity: number;
}

interface OutputRoute {
  arm: Transfer;
  path: PlacedEntity[];
}

interface LocalLink {
  from: number;
  to: number;
  capacity: number;
}

function validateLocalSupply(
  itemId: string,
  machines: ReadonlyMap<number, Machine>,
  links: LocalLink[],
  report: Report,
  plans: ReadonlyMap<string, NonNullable<SpatialBlueprintIR['production']>[number]>,
  totals: ReadonlyMap<string, Record<Role, Rates>>
) {
  const adjacent = new Map<number, LocalLink[]>();
  for (const link of links) for (const id of [link.from, link.to]) {
    const list = adjacent.get(id) ?? [];
    list.push(link);
    adjacent.set(id, list);
  }
  const scaleFor = (machine: Machine) => {
    const plan = plans.get(machine.recipe.id);
    const total = totals.get(machine.recipe.id)?.input.get(itemId) ?? 0;
    const planned = plan?.inputs.find((flow) => flow.itemId === itemId)?.ratePerSec;
    return planned !== undefined && total > epsilon ? Math.min(1, planned / total) : 1;
  };
  const visited = new Set<number>();
  for (const [id, consumer] of machines) {
    if (!consumer.rates.input.has(itemId) || visited.has(id)) continue;
    // Keep independent repeat cells in separate residual networks.
    const component = [id];
    const edges = new Set<LocalLink>();
    visited.add(id);
    for (const entityId of component) for (const edge of adjacent.get(entityId) ?? []) {
      edges.add(edge);
      const neighbour = edge.from === entityId ? edge.to : edge.from;
      if (visited.has(neighbour)) continue;
      visited.add(neighbour);
      component.push(neighbour);
    }
    const network = new CapacityNetwork();
    const nodes = new Map(component.map((entityId) => [entityId, network.addNode()]));
    let needed = 0;
    for (const [entityId, node] of nodes) {
      const machine = machines.get(entityId);
      if (!machine) continue;
      // A consumer takes its planned share, not its full speed: another ingredient or its own output may hold it back.
      const demand = (machine.rates.input.get(itemId) ?? 0) * scaleFor(machine);
      const supply = machine.rates.output.get(itemId) ?? 0;
      network.connect(CapacityNetwork.source, node, supply);
      network.connect(node, CapacityNetwork.sink, demand);
      needed += demand;
    }
    for (const { from, to, capacity } of edges) network.connect(nodes.get(from)!, nodes.get(to)!, capacity);
    const { total } = network.solve();
    if (total + epsilon < needed) report('THROUGHPUT_LOCAL_SUPPLY', localSupplyMessage(itemId, total, needed), consumer.entity);
  }
}

/**
 * Catalyst loops (`closeCatalystLoops`): an item that a machine's recipe both takes and makes may ride back, past
 * splitters by their filters, to the belts its machines pick it from. For one unloader: the belts each such item
 * reaches, and the items that reach a pickup of a machine that takes them. Empty for recipes that return nothing.
 */
function returnedFlows(bp: SpatialBlueprintIR, machines: ReadonlyMap<number, Machine>, network: ReturnType<typeof buildBeltNetwork>,
  entityProtos: ReadonlyMap<number, EntityPrototype>) {
  const { prototypes, tiles, conveyors, next } = network;
  let pickups: Map<number, Set<string>> | undefined;
  const pickupItems = () => {
    if (pickups) return pickups;
    pickups = new Map();
    for (const entity of bp.entities) {
      if ((entityProtos.get(entity.id) ?? prototypes.get(entity.prototypeId))?.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(entity, tiles);
      const consumer = drop && machines.get(drop.id);
      if (!pickup || !consumer || !conveyors.has(tileKey(pickup.tx, pickup.ty))) continue;
      const items = pickups.get(pickup.id) ?? new Set<string>();
      for (const itemId of consumer.rates.input.keys()) items.add(itemId);
      pickups.set(pickup.id, items);
    }
    return pickups;
  };
  return (producer: Machine, drop: PlacedEntity) => {
    const belts = new Map<PlacedEntity, Set<string>>();
    const fed = new Set<string>();
    const made = new Set(producer.recipe.results.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId));
    // Include burner fuel returned by the machine's own recipe (e.g. Gleba biochamber burning nutrients).
    const own = new Set([...producer.rates.input.keys()].filter((itemId) => made.has(itemId)));
    if (!own.size) return { belts, fed };
    const splitters = new Set<number>();
    const visit = (entry: PlacedEntity, carried: ReadonlySet<string>) => {
      let tail: PlacedEntity | undefined;
      for (let belt: PlacedEntity | undefined = entry; belt; belt = next.get(belt.id)) {
        const known = belts.get(belt);
        if (known && [...carried].every((itemId) => known.has(itemId))) return;
        belts.set(belt, new Set([...known ?? [], ...carried]));
        for (const itemId of pickupItems().get(belt.id) ?? []) if (carried.has(itemId)) fed.add(itemId);
        tail = belt;
      }
      if (!tail || tail.undergroundType === 'input') return;
      const [dx, dy] = directionStep[tail.dir];
      const ahead = tiles.get(tileKey(tail.tx + dx, tail.ty + dy));
      if (!ahead || prototypes.get(ahead.prototypeId)?.category !== 'splitter' || ahead.dir !== tail.dir || splitters.has(ahead.id)) return;
      splitters.add(ahead.id);
      const { width, height } = getEntityFootprint(prototypes.get(ahead.prototypeId)!, ahead.dir);
      const halves: Array<{ tx: number; ty: number }> = [];
      for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) halves.push({ tx: ahead.tx + px, ty: ahead.ty + py });
      halves.sort((a, b) => (-dy * a.tx + dx * a.ty) - (-dy * b.tx + dx * b.ty));
      const { splitterFilterItemId: filter, splitterOutputPriority: priority } = ahead;
      const priorityHalf = priority === 'left' ? 0 : priority === 'right' ? 1 : undefined;
      for (const [half, tile] of halves.entries()) {
        const branch = filter !== undefined && priorityHalf !== undefined
          ? new Set([...carried].filter((itemId) => (half === priorityHalf) === (itemId === filter))) : new Set(carried);
        const out = conveyors.get(tileKey(tile.tx + dx, tile.ty + dy));
        if (branch.size && out && out.dir !== oppositeDirection[ahead.dir] && !(out.undergroundType === 'output' && out.dir === ahead.dir)) visit(out, branch);
      }
    };
    visit(drop, own);
    return { belts, fed };
  };
}

function sumRate(rates: Rates, id: string, amount: number) {
  rates.set(id, (rates.get(id) ?? 0) + amount);
}

function laneFromSide(from: CardinalDir, along: CardinalDir): Lane {
  const [dx, dy] = directionStep[from];
  const [ax, ay] = directionStep[along];
  return dx * ay - dy * ax > 0 ? 0 : 1;
}

function measureMachines(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, report: Report,
  effectsAt: ReturnType<typeof spatialMachineEffects>) {
  const plans = new Map(bp.production?.map((node) => [node.recipeId, node]));
  const furnaceRecipe = bp.production?.find((node) => catalog.getEntity(node.machineId).category === 'furnace')?.recipeId;
  const labRecipe = bp.production?.find((node) => catalog.getEntity(node.machineId).category === 'lab')?.recipeId;
  const machines = new Map<number, Machine>();
  const totals = new Map<string, Record<Role, Rates>>();
  for (const entity of bp.entities) {
    if (entity.overflowRecycler || isColdStartMachine(entity, plans, catalog)) continue;
    const prototype = entityPrototype(catalog, entity);
    const recipeId = entity.recipeId
      ?? (prototype.category === 'furnace' ? furnaceRecipe : prototype.category === 'lab' ? labRecipe : undefined);
    if (!recipeId || !prototype.craftingSpeed) continue;
    const recipe = catalog.getRecipe(recipeId);
    const effects = effectsAt(entity, recipeId);
    const requiredBeacons = plans.get(recipeId)?.beaconCount;
    if (requiredBeacons !== undefined && effects.beaconCount !== requiredBeacons) {
      report('THROUGHPUT_BEACON_COVERAGE', beaconCoverageMessage(entity.id, effects.beaconCount, requiredBeacons), entity);
    }
    const crafts = effects.craftingSpeed / recipe.craftTimeSec;
    const productivity = recipeProductivity(recipe, effects);
    const drain = prototype.sciencePackDrainRate ?? 1;
    const rates = { input: new Map<string, number>(), output: new Map<string, number>() };
    for (const { itemId, amount } of recipe.ingredients) sumRate(rates.input, itemId, crafts * amount * drain);
    const fuel = burnerFuel(prototype, catalog, plans.get(recipeId), effects.consumption);
    if (fuel) sumRate(rates.input, fuel.itemId, fuel.perSecond);
    for (const result of recipe.results) sumRate(rates.output, result.itemId, crafts * productiveAmount(result, productivity));
    machines.set(entity.id, { entity, category: prototype.category, recipe, rates, arms: { input: [], output: [] } });
    const total = totals.get(recipeId) ?? { input: new Map(), output: new Map() };
    for (const role of ['input', 'output'] as const) {
      for (const [itemId, rate] of rates[role]) sumRate(total[role], itemId, rate);
    }
    totals.set(recipeId, total);
  }
  for (const node of plans.values()) {
    for (const { itemId, ratePerSec } of node.outputs) {
      const actual = totals.get(node.recipeId)?.output.get(itemId) ?? 0;
      if (actual + epsilon < ratePerSec) {
        report('THROUGHPUT_PRODUCTION', productionShortfallMessage(node.recipeId, actual, ratePerSec, itemId));
      }
    }
  }
  return { machines, plans, totals };
}

function checkInserters(
  machines: Iterable<Machine>,
  plans: ReadonlyMap<string, NonNullable<SpatialBlueprintIR['production']>[number]>,
  totals: ReadonlyMap<string, Record<Role, Rates>>,
  report: Report
) {
  for (const machine of machines) {
    const terminal = machine.category === 'lab' || machine.category === 'rocket-silo';
    for (const role of ['input', 'output'] as const) {
      if (role === 'output' && terminal) continue;
      const fluids = new Set((role === 'input' ? machine.recipe.ingredients : machine.recipe.results)
        .filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId));
      const demands = [...machine.rates[role]].filter(([itemId]) => !fluids.has(itemId));
      if (!demands.length) continue;
      const plan = plans.get(machine.recipe.id);
      const totalByItem = totals.get(machine.recipe.id)?.[role];
      const network = new CapacityNetwork();
      const arms = machine.arms[role].map(({ capacity, items }) => {
        const id = network.addNode();
        network.connect(id, CapacityNetwork.sink, capacity);
        return { id, items };
      });
      let needed = 0;
      for (const [itemId, rate] of demands) {
        const planned = (role === 'input' ? plan?.inputs : plan?.outputs)?.find((flow) => flow.itemId === itemId)?.ratePerSec;
        const total = totalByItem?.get(itemId) ?? 0;
        const scaled = planned !== undefined && total > epsilon ? rate * Math.min(1, planned / total) : rate;
        const id = network.addNode();
        network.connect(CapacityNetwork.source, id, scaled);
        for (const arm of arms) if (arm.items.has(itemId)) network.connect(id, arm.id, scaled);
        needed += scaled;
      }
      const { total } = network.solve();
      if (total + epsilon < needed) {
        report('THROUGHPUT_INSERTER', inserterThroughputMessage(machine.entity.id, role, total, needed), machine.entity);
      }
    }
  }
}

export class ThroughputValidationRule implements IValidationRule {
  readonly code = 'THROUGHPUT';

  /** `kernel` runs the rule on an optional backend (crates/validators/src/throughput.rs). */
  constructor(private readonly kernel?: ValidatorKernel) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    return this.kernel?.throughput(bp, catalog) ?? this.analyse(bp, catalog);
  }

  private analyse(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const report: Report = (code, message, entity) => issues.push({
      code, message, severity: 'error', blockId: bp.id,
      ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const rates = new Map<number, (role: Role, itemId: string) => number>();
    // Belt routing stays within each stamp, but beacons affect the whole placed factory.
    const worldEntities = new Map(bp.entities.map((entity) => [entity.id, entity]));
    const effectsAt = spatialMachineEffects(bp, catalog);
    for (const domain of validationDomains(bp)) {
      const { machines, plans, totals } = measureMachines(domain, catalog, report, (entity, recipeId) => effectsAt(worldEntities.get(entity.id)!, recipeId));
      this.validateBelts(domain, catalog, machines, report, plans, totals);
      for (const [id, machine] of machines) rates.set(id, (role, itemId) => {
        const rate = machine.rates[role].get(itemId) ?? 0;
        const plan = plans.get(machine.recipe.id);
        const total = totals.get(machine.recipe.id)?.[role].get(itemId) ?? 0;
        const planned = (role === 'input' ? plan?.inputs : plan?.outputs)?.find((flow) => flow.itemId === itemId)?.ratePerSec;
        return planned === undefined || total === 0 ? rate : rate * planned / total;
      });
    }
    validateFluidCapacity(bp, catalog, (entity, role, itemId) => rates.get(entity.id)?.(role, itemId) ?? 0, report);
    return issues;
  }

  private validateBelts(
    bp: SpatialBlueprintIR,
    catalog: IGameDataCatalog,
    machines: Map<number, Machine>,
    report: Report,
    plans: ReadonlyMap<string, NonNullable<SpatialBlueprintIR['production']>[number]>,
    totals: ReadonlyMap<string, Record<Role, Rates>>
  ): void {
    const network = buildBeltNetwork(bp, catalog);
    const { prototypes, tiles, conveyors, next, previous, atPort } = network;
    const stackFactors = computeBeltStackFactors(bp, catalog);
    const entityProtos = new Map(bp.entities.map((entity) => [entity.id, entityPrototype(catalog, entity)]));
    const minItemStack = (items: Iterable<string>): number | undefined => {
      if (!catalog.getStackSize) return undefined;
      let min: number | undefined;
      for (const itemId of items) {
        const size = catalog.getStackSize(itemId);
        if (size !== undefined && size > 0 && (min === undefined || size < min)) min = size;
      }
      return min;
    };
    const solidLoads = (machine: Machine, role: Role, filter?: ReadonlySet<string>): InserterItemLoad[] => {
      const fluids = new Set((role === 'input' ? machine.recipe.ingredients : machine.recipe.results)
        .filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId));
      const loads: InserterItemLoad[] = [];
      for (const [itemId, rate] of machine.rates[role]) {
        if (fluids.has(itemId) || (filter && !filter.has(itemId))) continue;
        const size = catalog.getStackSize?.(itemId);
        loads.push({ rate, ...(size !== undefined && { stackSize: size }) });
      }
      return loads;
    };
    const beltCap = (belt: PlacedEntity) => (prototypes.get(belt.prototypeId)!.beltCapacity ?? 0) * (stackFactors.get(belt.id) ?? 1);
    const paths = (start: PlacedEntity | undefined) => traceConveyors(start, next);
    const beltAtPort = (port: PortSpec) => {
      const belt = atPort(port);
      if (!belt && bp.production?.length && !port.isFluid && port.offsetTile !== undefined) {
        report('THROUGHPUT_BELT_PORT', beltPortMessage(port.id, port.itemId));
      }
      return belt;
    };
    const feeds = bp.inputs.flatMap((port) => {
      const tree = traceConveyorBranches(beltAtPort(port), network);
      if (!tree) return [];
      return [{ port, tree, belts: flattenConveyorBranches(tree).belts }];
    });
    const feedItems = new Map<number, Set<string>>();
    const outputPorts = new Map<number, PortSpec[]>();
    const outside = new Set([...bp.inputs, ...bp.outputs].map(({ itemId }) => itemId));
    const localItems = new Set(bp.production?.flatMap(({ inputs }) =>
      inputs.filter(({ itemId, isFluid }) => !isFluid && !outside.has(itemId)).map(({ itemId }) => itemId)));
    const localLinks = new Map([...localItems].map((itemId) => [itemId, new Map<string, LocalLink>()]));
    const localRoutes = new Map<Machine, OutputRoute[]>();
    const connect = (itemId: string, from: number, to: number, capacity: number, key: number | string) =>
      localLinks.get(itemId)?.set(`${from}:${to}:${key}`, { from, to, capacity });
    const hasSolidOutputPort = bp.outputs.some(({ isFluid, offsetTile }) => !isFluid && offsetTile !== undefined);
    for (const port of bp.outputs) {
      const end = beltAtPort(port);
      if (!end) continue;
      const ports = outputPorts.get(end.id) ?? [];
      ports.push(port);
      outputPorts.set(end.id, ports);
    }
    for (const { port, belts } of feeds) {
      for (const { id } of belts) {
        const items = feedItems.get(id) ?? new Set<string>();
        items.add(port.itemId);
        feedItems.set(id, items);
      }
    }
    const label = (belt: PlacedEntity, itemId: string) => {
      const feed = feedItems.get(belt.id) ?? new Set<string>();
      feed.add(itemId);
      feedItems.set(belt.id, feed);
    };
    // A product that the block also exports is not local, but machines along its belt still take it from there.
    const consumed = new Set([...machines.values()].flatMap((machine) => [...machine.rates.input.keys()]));
    const returned = returnedFlows(bp, machines, network, entityProtos);
    for (const entity of bp.entities) {
      const prototype = entityProtos.get(entity.id) ?? prototypes.get(entity.prototypeId)!;
      if (prototype.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(entity, tiles);
      const producer = pickup && machines.get(pickup.id);
      if (!producer || !drop || !conveyors.has(tileKey(drop.tx, drop.ty))) continue;
      const shared = [...producer.rates.output.keys()].filter((itemId) => !localItems.has(itemId) && consumed.has(itemId));
      const items = new Set([...producer.rates.output.keys()].filter((itemId) => localItems.has(itemId)));
      if (!items.size && !shared.length) continue;
      if (!items.size) {
        const seen = new Set<number>();
        for (let belt: PlacedEntity | undefined = drop; belt && !seen.has(belt.id); belt = next.get(belt.id)) {
          seen.add(belt.id);
          const known = feedItems.get(belt.id);
          if (known && shared.every((itemId) => known.has(itemId))) break;
          for (const itemId of shared) label(belt, itemId);
        }
        for (const [belt, carried] of returned(producer, drop).belts) for (const itemId of carried) label(belt, itemId);
        continue;
      }
      const path = paths(drop);
      for (const belt of path) for (const itemId of shared) label(belt, itemId);
      for (const [belt, carried] of returned(producer, drop).belts) for (const itemId of carried) label(belt, itemId);
      const capacity = effectiveMixBeltRate(prototype, catalog, solidLoads(producer, 'output'));
      const arm = { entity, items, capacity };
      const routes = localRoutes.get(producer) ?? [];
      routes.push({ arm, path });
      localRoutes.set(producer, routes);
      for (const itemId of items) {
        connect(itemId, producer.entity.id, drop.id, capacity, entity.id);
        for (const belt of path) {
          label(belt, itemId);
          const after = next.get(belt.id);
          if (after) connect(itemId, belt.id, after.id, beltCap(belt), 'belt');
        }
      }
    }

    const pickups = new Map<number, Machine[]>();
    const outputRoutes = new Map<PortSpec, Map<Machine, OutputRoute[]>>();
    // An overflow recycler destroys whatever its arm picks up: an item that reaches that belt has left the block, too.
    const disposals = new Set<number>();
    const overflowIds = new Set(bp.entities.filter(({ overflowRecycler }) => overflowRecycler).map(({ id }) => id));
    if (overflowIds.size) {
      for (const entity of bp.entities) {
        if ((entityProtos.get(entity.id) ?? prototypes.get(entity.prototypeId))?.category !== 'inserter') continue;
        const [pickup, drop] = inserterEndpoints(entity, tiles);
        if (pickup && drop && overflowIds.has(drop.id)) disposals.add(pickup.id);
      }
    }
    for (const entity of bp.entities) {
      const prototype = entityProtos.get(entity.id) ?? prototypes.get(entity.prototypeId)!;
      if (prototype.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(entity, tiles);
      // An arm that unloads a machine onto bare ground spills nothing, but the product never leaves.
      if (pickup && !drop && machines.has(pickup.id)) {
        report('INSERTER_DROP_EMPTY', inserterDropEmptyMessage(entity.id, machines.get(pickup.id)!.recipe.id), entity);
      }
      if (!pickup || !drop) continue;
      const producer = machines.get(pickup.id);
      const consumer = machines.get(drop.id);
      if (producer && consumer && producer !== consumer) {
        const items = new Set([...producer.rates.output.keys()].filter((itemId) => consumer.rates.input.has(itemId)));
        const capacity = prototype.directItemsPerSecond !== undefined
          ? effectiveMixDirectRate(prototype, catalog, solidLoads(producer, 'output', items))
          : 0;
        const transfer = { entity, items, capacity };
        producer.arms.output.push(transfer);
        consumer.arms.input.push(transfer);
        for (const itemId of items) connect(itemId, producer.entity.id, consumer.entity.id, transfer.capacity, entity.id);
      }
      if (consumer && conveyors.has(tileKey(pickup.tx, pickup.ty))) {
        const items = feedItems.get(pickup.id) ?? new Set(feeds.length ? [] : consumer.rates.input.keys());
        const capacity = effectiveBeltTransferRate(prototype, catalog, minItemStack(items))
          * (items.size > 1 ? mixedInserterEfficiency : 1);
        consumer.arms.input.push({ entity, items, capacity });
        for (const itemId of items) connect(itemId, pickup.id, consumer.entity.id, capacity, entity.id);
        const consumers = pickups.get(pickup.id) ?? [];
        consumers.push(consumer);
        pickups.set(pickup.id, consumers);
      }
      if (producer && conveyors.has(tileKey(drop.tx, drop.ty))) {
        const capacity = effectiveMixBeltRate(prototype, catalog, solidLoads(producer, 'output'));
        const reached = new Set<string>();
        const arm: Transfer = { entity, items: new Set(producer.rates.output.keys()), capacity };
        const isLocal = localRoutes.has(producer)
          && localRoutes.get(producer)!.some((route) => route.arm.entity.id === entity.id);
        const visitedSplitters = new Set<number>();
        const walkOutput = (entry: PlacedEntity, active: ReadonlySet<string>, prefix: PlacedEntity[]) => {
          const path = [...prefix];
          const seen = new Set(prefix.map((b) => b.id));
          for (let belt: PlacedEntity | undefined = entry; belt && !seen.has(belt.id); belt = next.get(belt.id)) {
            seen.add(belt.id);
            path.push(belt);
            if (disposals.has(belt.id)) for (const itemId of active) reached.add(itemId);
            for (const port of outputPorts.get(belt.id) ?? []) {
              if (!active.has(port.itemId)) continue;
              const routes = outputRoutes.get(port) ?? new Map<Machine, OutputRoute[]>();
              const branches = routes.get(producer) ?? [];
              branches.push({ arm, path: [...path] });
              routes.set(producer, branches);
              outputRoutes.set(port, routes);
              reached.add(port.itemId);
            }
          }
          const tail = path.at(-1);
          if (!tail || tail.undergroundType === 'input') return;
          const [dx, dy] = directionStep[tail.dir];
          const ahead = tiles.get(tileKey(tail.tx + dx, tail.ty + dy));
          if (!ahead || prototypes.get(ahead.prototypeId)?.category !== 'splitter' || ahead.dir !== tail.dir) return;
          if (visitedSplitters.has(ahead.id)) return;
          visitedSplitters.add(ahead.id);
          const { width, height } = getEntityFootprint(prototypes.get(ahead.prototypeId)!, ahead.dir);
          const [ax, ay] = directionStep[ahead.dir];
          const halves: Array<{ tx: number; ty: number }> = [];
          for (let py = 0; py < height; py++) {
            for (let px = 0; px < width; px++) halves.push({ tx: ahead.tx + px, ty: ahead.ty + py });
          }
          halves.sort((a, b) => (-ay * a.tx + ax * a.ty) - (-ay * b.tx + ax * b.ty));
          const { splitterFilterItemId: filter, splitterOutputPriority: priority } = ahead;
          const priorityHalf = priority === 'left' ? 0 : priority === 'right' ? 1 : undefined;
          for (const [halfIdx, hTile] of halves.entries()) {
            const branchItems = filter !== undefined && priorityHalf !== undefined
              ? new Set([...active].filter((id) => (halfIdx === priorityHalf ? id === filter : id !== filter)))
              : new Set(active);
            if (!branchItems.size) continue;
            const outBelt = conveyors.get(tileKey(hTile.tx + dx, hTile.ty + dy));
            if (outBelt && outBelt.dir !== oppositeDirection[ahead.dir]
              && !(outBelt.undergroundType === 'output' && outBelt.dir === ahead.dir)) {
              walkOutput(outBelt, branchItems, path);
            }
          }
        };
        walkOutput(drop, arm.items, []);
        if (hasSolidOutputPort && !isLocal) {
          // An item that rides back to its own machines' pickups instead of a port still leaves through this arm.
          for (const itemId of returned(producer, drop).fed) reached.add(itemId);
          arm.items = reached;
        }
        if (!hasSolidOutputPort || isLocal || reached.size > 0) producer.arms.output.push(arm);
      }
    }
    // Strictly local producers (all outputs internal, no external output routes) are paced by downstream demand.
    const exportedMachines = new Set<Machine>();
    for (const routes of outputRoutes.values()) for (const machine of routes.keys()) exportedMachines.add(machine);
    const localCapScales = new Map<number, number>();
    for (const [itemId, linkMap] of localLinks) {
      const adj = new Map<number, number[]>();
      for (const { from, to } of linkMap.values()) {
        adj.set(from, [...(adj.get(from) ?? []), to]);
        adj.set(to, [...(adj.get(to) ?? []), from]);
      }
      const seen = new Set<number>();
      for (const [id, m] of machines) {
        if (seen.has(id) || !m.rates.output.has(itemId) || !adj.has(id)) continue;
        const comp = [id];
        seen.add(id);
        for (const eid of comp) for (const nb of adj.get(eid) ?? []) {
          if (!seen.has(nb)) { seen.add(nb); comp.push(nb); }
        }
        let sup = 0;
        let dem = 0;
        for (const eid of comp) {
          const cm = machines.get(eid);
          if (!cm) continue;
          sup += cm.rates.output.get(itemId) ?? 0;
          dem += cm.rates.input.get(itemId) ?? 0;
        }
        if (sup > epsilon && dem > epsilon && dem + epsilon < sup) {
          const scale = dem / sup;
          for (const eid of comp) {
            const pm = machines.get(eid);
            if (!pm || !pm.rates.output.has(itemId) || exportedMachines.has(pm)) continue;
            if ([...pm.rates.output.keys()].every((k) => localItems.has(k))) {
              localCapScales.set(eid, Math.max(localCapScales.get(eid) ?? 0, scale));
            }
          }
        }
      }
    }
    const scaledMachines: Machine[] = [...machines.values()].map((machine) => {
      const scale = localCapScales.get(machine.entity.id);
      if (scale === undefined) return machine;
      const scaleMap = (src: Rates) => new Map([...src].map(([k, v]) => [k, v * scale]));
      return { ...machine, rates: { input: scaleMap(machine.rates.input), output: scaleMap(machine.rates.output) } };
    });
    checkInserters(scaledMachines, plans, totals, report);
    for (const [itemId, links] of localLinks) validateLocalSupply(itemId, machines, [...links.values()], report, plans, totals);

    const loads = new Map<number, [number, number, number]>();
    const charge = (belt: PlacedEntity, lane: Lane, rate: number) => {
      if (rate <= epsilon) return;
      const load = loads.get(belt.id) ?? [0, 0, 0];
      load[lane] += rate;
      loads.set(belt.id, load);
    };
    const nextLane = (belt: PlacedEntity, after: PlacedEntity, lane: Lane) =>
      belt.dir !== after.dir && (previous.get(after.id)?.length ?? 0) > 1 ? laneFromSide(belt.dir, after.dir) : lane;

    for (const [producer, routes] of localRoutes) {
      const totalCapacity = routes.reduce((sum, { arm }) => sum + arm.capacity, 0);
      const scale = localCapScales.get(producer.entity.id) ?? 1;
      const nominalRate = [...producer.rates.output].reduce((sum, [itemId, rate]) => sum + (localItems.has(itemId) ? rate * scale : 0), 0);
      if (!totalCapacity) continue;
      for (const { arm, path } of routes) {
        let lane = laneFromSide(arm.entity.dir, path[0]!.dir);
        for (const [index, belt] of path.entries()) {
          charge(belt, lane, nominalRate * arm.capacity / totalCapacity);
          const after = path[index + 1];
          if (after) lane = nextLane(belt, after, lane);
        }
      }
    }

    for (const { port, tree, belts } of feeds) {
      const byMachine = new Map<Machine, number[]>();
      for (const { id } of belts) {
        for (const machine of pickups.get(id) ?? []) {
          const positions = byMachine.get(machine) ?? [];
          positions.push(id);
          byMachine.set(machine, positions);
        }
      }
      const deposits = new Map<number, number>();
      let assigned = 0;
      for (const [machine, positions] of byMachine) {
        const rate = machine.rates.input.get(port.itemId) ?? 0;
        if (!rate) continue;
        assigned += rate;
        for (const id of positions) deposits.set(id, (deposits.get(id) ?? 0) + rate / positions.length);
      }
      const subtreeDemand = new Map<ConveyorBranch, number>();
      const measureDemand = (branch: ConveyorBranch): number => {
        let total = 0;
        for (const { id } of branch.path) total += deposits.get(id) ?? 0;
        for (const child of branch.children) total += measureDemand(child);
        subtreeDemand.set(branch, total);
        return total;
      };
      measureDemand(tree);
      const chargeBranch = (branch: ConveyorBranch, incomingRate: number, startLane: Lane) => {
        let remaining = incomingRate;
        let lane = startLane;
        for (const [index, belt] of branch.path.entries()) {
          charge(belt, lane, remaining);
          if (assigned) remaining -= port.ratePerSec * (deposits.get(belt.id) ?? 0) / assigned;
          const after = branch.path[index + 1];
          if (after) lane = nextLane(belt, after, lane);
        }
        if (!branch.children.length || remaining <= epsilon) return;
        const childTotal = branch.children.reduce((sum, child) => sum + (subtreeDemand.get(child) ?? 0), 0);
        for (const child of branch.children) {
          const share = childTotal > epsilon
            ? (subtreeDemand.get(child) ?? 0) / childTotal
            : 1 / branch.children.length;
          chargeBranch(child, remaining * share, lane);
        }
      };
      chargeBranch(tree, port.ratePerSec, 2);
    }

    for (const port of bp.outputs) {
      const end = atPort(port);
      if (!end) continue;
      const branches: Array<OutputRoute & { weight: number }> = [];
      let assigned = 0;
      for (const [machine, arms] of outputRoutes.get(port) ?? []) {
        const rate = machine.rates.output.get(port.itemId)!;
        assigned += rate;
        for (const branch of arms) branches.push({ ...branch, weight: rate / arms.length });
      }
      if (!assigned && !feedItems.get(end.id)?.has(port.itemId)) {
        const visited = new Set<number>();
        for (let belt: PlacedEntity | undefined = end; belt && !visited.has(belt.id);) {
          visited.add(belt.id);
          charge(belt, 2, port.ratePerSec);
          const upstream: PlacedEntity[] | undefined = previous.get(belt.id);
          belt = upstream?.length === 1 ? upstream[0] : undefined;
        }
      }
      for (const { arm, path, weight } of branches) {
        let lane = laneFromSide(arm.entity.dir, path[0]!.dir);
        for (const [index, belt] of path.entries()) {
          charge(belt, lane, port.ratePerSec * weight / assigned);
          const after = path[index + 1];
          if (after) lane = nextLane(belt, after, lane);
        }
      }
    }

    const overloaded = new Set<string>();
    for (const belt of conveyors.values()) {
      const limit = beltCap(belt);
      const load = loads.get(belt.id);
      if (!limit || !load) continue;
      const total = load[0] + load[1] + load[2];
      const lanePeak = Math.max(load[0], load[1]);
      if (total <= limit + epsilon && lanePeak <= limit / 2 + epsilon) continue;
      const overLane = lanePeak > limit / 2 + epsilon;
      const row = `${belt.dir}:${belt.dir === 'N' || belt.dir === 'S' ? belt.tx : belt.ty}:${limit}:${overLane}`;
      if (overloaded.has(row)) continue;
      overloaded.add(row);
      report('THROUGHPUT_BELT', beltOverloadMessage(overLane, overLane ? lanePeak : total, overLane ? limit / 2 : limit), belt);
    }

  }
}
