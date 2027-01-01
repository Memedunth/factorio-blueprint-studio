import type { EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ProductionGraphIR, ProductionNode, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity, LogisticRequestFiltersDTO, WiredBlueprint } from '../codec/blueprintCodec.js';
import { ejectionTile, ejectsProducts } from '../grid/ejection.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { polePowers } from '../mining/miningModel.js';
import { flowLines, productWords } from '../naming/playerNames.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { meetsSurfaceConditions } from '../surfaces/surfaceScope.js';
import { maxCopperWiresPerPole } from '../validators/powerCoverageRule.js';
import {
  armRate, chestArms, fleetNeed, inLogisticArea, passiveProviderMode, requestCount, requesterMode, robotBonuses,
  robotEpsilon, robotPoleCandidates, robotRates, RobotRequestError, roboportsJoin, selectLogisticChest, selectLogisticRobot,
  selectRoboport
} from './robotModel.js';
import type { Delivery, FleetNeed, LogisticChest, Point, Roboport, RobotRates } from './robotModel.js';
import { lanesKey, lanesOn, layPipeRow, machinePins, pipeParts, type FluidPin } from './fluidLanes.js';

export interface RobotFactoryRequest {
  /** Technologies the player has researched: robot speed and cargo bonuses come from their effects in the catalog. */
  researchedTechnologies?: readonly string[];
  robotId?: string;
  roboportId?: string;
  requesterId?: string;
  providerId?: string;
  /** Defaults to the slowest arm of reach one that keeps up with each machine. */
  inserterId?: string;
  /** Defaults to the one-tile pole that needs the fewest poles. */
  poleId?: string;
}

/** A chest on the west or east edge where items enter or leave the factory. */
export interface RobotFactoryChest {
  tx: number;
  ty: number;
  itemId: string;
  ratePerSecond: number;
}

export interface RobotFactoryMachines {
  nodeId: string;
  recipeId: string;
  machineId: string;
  /** Machines placed; more than the plan's when one arm cannot keep a machine of the plan going. */
  count: number;
  /** None for a machine that takes only fluids. */
  inputArmId?: string;
  /** None for a machine that ejects its products into the provider by itself, or keeps them. */
  outputArmId?: string;
}

/** End of a pipe on the west edge that the player connects. */
export interface RobotFactoryPipe {
  tx: number;
  ty: number;
  itemId: string;
  ratePerSecond: number;
  /** `out`: fluid that a recipe gives back and that has to be taken away. */
  direction: 'in' | 'out';
}

export interface RobotFactory {
  blueprint: WiredBlueprint & { ports: [] };
  robotId: string;
  roboportId: string;
  requesterId: string;
  providerId: string;
  poleId: string;
  machines: RobotFactoryMachines[];
  roboportCount: number;
  /** Robots the player puts into the roboports; the blueprint does not carry them. */
  robotCount: number;
  fleet: FleetNeed & RobotRates;
  /** Passive providers on the west edge: raw items go in here. */
  intake: RobotFactoryChest[];
  /** Requesters on the east edge: the factory's products come out here. */
  outtake: Array<RobotFactoryChest & { request: number }>;
  /** Rows of pipe for the machines that need a fluid, from the top down. */
  pipes: RobotFactoryPipe[];
  /** Peak electric power: machines, arms, and roboports idle plus their chargers at the fleet's charging power. */
  powerKW: { machines: number; inserters: number; roboports: number };
  /** Warnings about what is assumed and not modelled; the description repeats them. */
  issues: ValidationIssue[];
}

/** Machines of one plan node and the arms that serve each of them. */
interface MachinePlan {
  node: ProductionNode;
  machine: EntityPrototype;
  dir: PlacedEntity['dir'];
  /** Footprint in the direction the machine stands. */
  size: { width: number; height: number };
  count: number;
  /** None: the machine takes only fluids. */
  inputArm?: EntityPrototype;
  /** None: the machine ejects its products by itself, straight into its provider, or keeps them. */
  outputArm?: EntityPrototype;
  ejects: boolean;
  pins: readonly FluidPin[];
}

/** Tile of a unit, from its top left corner. */
interface UnitTile {
  dx: number;
  dy: number;
}

/**
 * Two machines of one recipe around a column of chests, or one machine on the column's west side. The column holds the
 * requester (row 0), the passive provider (row 1) and the pole (row 2); arms beside the chests feed and empty each machine.
 * A machine that ejects its products stands alone and faces its provider, with the arm that feeds it on the next tile;
 * east of them are the pole and the requester. No other machine can stand where it drops.
 */
interface Unit {
  plan: MachinePlan;
  machines: 1 | 2;
  width: number;
  height: number;
  requester: UnitTile;
  provider: UnitTile;
  pole: UnitTile;
}

interface Shelf {
  units: Array<{ unit: Unit; dx: number }>;
  width: number;
  height: number;
  /** Fluid boxes of its machines that decide its rows of pipe; empty without any. */
  pins: readonly FluidPin[];
}

interface Deck {
  above: Shelf[];
  below: Shelf[];
}

interface PlacedUnit extends Unit {
  tx: number;
  ty: number;
}

/** One row of pipe: from the west edge past the fluid boxes `at`. */
interface PipeRow {
  ty: number;
  pin: FluidPin;
  at: Array<{ tx: number; /** Row of the pipe right at the machine. */ ty: number }>;
  ratePerSecond: number;
}

interface Geometry {
  width: number;
  height: number;
  /** Edge columns of the intake and outtake chests. */
  intakeColumns: number;
  outtakeColumns: number;
  units: PlacedUnit[];
  pipeRows: PipeRow[];
  roboports: Array<{ tx: number; ty: number }>;
  /** Bands of roboports, one per deck. */
  bands: number;
  intake: RobotFactoryChest[];
  outtake: RobotFactoryChest[];
}

/** Request of one unit's requester for one item. */
interface UnitRequest {
  itemId: string;
  ratePerSecond: number;
  perCraft: number;
}

/** Columns of chests on both edges together. */
const MOST_EDGE_COLUMNS = 8;

const center = (tx: number, ty: number, width = 1, height = 1): Point => ({ x: tx + width / 2, y: ty + height / 2 });
// Not `hypot`: the specification lets engines approximate it, while `Math.sqrt` is correctly rounded and the sum of
// squares of half-integer offsets is exact, so every engine gets the same robot and roboport counts.
const distance = (a: Point, b: Point) => {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
};

/**
 * A factory fed by logistic robots: every machine takes its ingredients (and fuel) from a requester and gives its
 * products to a passive provider, raw items arrive in passive providers on the west edge and products leave through
 * requesters on the east edge. Fluids come by pipe from the west edge (`fluidLanes.ts`). Machines stand in shelves of units, roboports with their poles in bands between the
 * shelves; every chest lies in a roboport's logistic area, and there are as many roboports as the fleet's charging needs.
 */
export function buildRobotFactory(graph: ProductionGraphIR, request: RobotFactoryRequest, catalog: IGameDataCatalog): RobotFactory {
  const robot = selectLogisticRobot(catalog, request.robotId);
  const roboport = selectRoboport(catalog, request.roboportId);
  checkSurface(roboport, catalog);
  const requester = selectLogisticChest(catalog, requesterMode, request.requesterId);
  const provider = selectLogisticChest(catalog, passiveProviderMode, request.providerId);
  const rates = robotRates(robot, robotBonuses(catalog, request.researchedTechnologies));
  const arms = chestArms(catalog, request.inserterId);
  const flows = planFlows(graph, catalog);
  const plans = orderNodes(graph).map((node) => planMachines(node, arms, catalog));
  // A player feeds an intake chest from a belt, and empties an outtake chest onto one, with one arm each.
  const beltArmRate = Math.max(...arms.map(({ beltItemsPerSecond }) => beltItemsPerSecond ?? 0));
  if (!(beltArmRate > 0)) throw new RobotRequestError('ROBOTS_INSERTER_UNSUITABLE', 'No arm of the catalog moves items from a belt');
  const split = (items: ReadonlyArray<{ itemId: string; ratePerSecond: number }>) => items.flatMap(({ itemId, ratePerSecond }) => {
    const count = Math.max(1, Math.ceil(ratePerSecond / beltArmRate - robotEpsilon));
    return Array.from({ length: count }, () => ({ itemId, ratePerSecond: ratePerSecond / count }));
  });
  const intakeItems = split(flows.raw);
  const outtakeItems = split(flows.out);

  const units = plans.flatMap((plan): Unit[] => {
    const { width, height } = plan.size;
    if (plan.ejects) {
      const drop = ejectionTile(plan.machine, { tx: 0, ty: 0, dir: plan.dir });
      const provider = { dx: drop.tx, dy: drop.ty };
      // The arm takes the other of the first two rows: chests stand there in every unit.
      const armRow = provider.dy === 0 ? 1 : 0;
      const alone: Unit = {
        plan, machines: 1, width: width + 2, height, provider, requester: { dx: width + 1, dy: armRow }, pole: { dx: width + 1, dy: provider.dy }
      };
      return Array.from({ length: plan.count }, () => alone);
    }
    const chests = { requester: { dx: width + 1, dy: 0 }, provider: { dx: width + 1, dy: 1 }, pole: { dx: width + 1, dy: 2 } };
    const unitHeight = Math.max(height, 3);
    // Two rows of pipe on one side need a free column between machines for the ends of their undergrounds.
    const gap = Math.max(lanesOn(plan.pins, 'top'), lanesOn(plan.pins, 'bottom')) > 1 ? 1 : 0;
    const pair: Unit = { plan, machines: 2, width: 2 * width + 3 + gap, height: unitHeight, ...chests };
    const single: Unit = { plan, machines: 1, width: width + 2 + gap, height: unitHeight, ...chests };
    return [...Array.from({ length: Math.floor(plan.count / 2) }, () => pair), ...(plan.count % 2 ? [single] : [])];
  });
  const roboportSize = getEntityFootprint(roboport, 'N');
  const radius = roboport.roboport.logisticsRadius;
  const shelfWidths = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
  const narrowest = Math.max(roboportSize.width + 1, ...units.map(({ width }) => width));
  const widest = Math.max(narrowest, units.reduce((sum, { width }) => sum + width, 0));
  const lay = (innerWidth: number, roboports: number, largest = Infinity) => arrange(units, (catalog.fluidSegmentLimit ?? Infinity) - MOST_EDGE_COLUMNS, innerWidth, roboports, roboportSize, radius, intakeItems, outtakeItems, largest);
  const need = (geometry: Geometry) => fleetNeed(deliveries(geometry, catalog), roboportCenters(geometry, roboportSize), rates, roboport.roboport);
  /** Smallest rectangle first, then the squarer one, then the narrower one. */
  const better = (a: Geometry, b: Geometry | undefined) => !b || a.width * a.height < b.width * b.height
    || (a.width * a.height === b.width * b.height && Math.abs(a.width - a.height) < Math.abs(b.width - b.height));
  /** The `count` best shelf widths for a number of roboports; a factory is at least one shelf and one band high. */
  const bestWidths = (roboports: number, count: number): Array<{ innerWidth: number; geometry: Geometry }> => {
    const ranked: Array<{ innerWidth: number; geometry: Geometry }> = [];
    const lowest = Math.min(...units.map(({ height }) => height)) + roboportSize.height;
    for (const innerWidth of shelfWidths(narrowest, widest)) {
      const top = ranked[0]?.geometry;
      if (top && (innerWidth + 2) * lowest > top.width * top.height) break;
      const last = ranked[count - 1]?.geometry;
      const geometry = lay(innerWidth, roboports, last && last.width * last.height);
      if (!geometry) continue;
      ranked.push({ innerWidth, geometry });
      ranked.sort((a, b) => (better(a.geometry, b.geometry) ? -1 : better(b.geometry, a.geometry) ? 1 : a.innerWidth - b.innerWidth));
      ranked.length = Math.min(ranked.length, count);
    }
    return ranked;
  };
  /**
   * One shelf width with more roboports until their chargers keep up with the fleet. More roboports shorten flights, so
   * the fleet may then need fewer: the count steps back while the chargers of fewer roboports still keep up.
   */
  const size = (innerWidth: number, start: number): { geometry: Geometry; fleet: FleetNeed } | undefined => {
    let geometry = lay(innerWidth, start);
    if (!geometry) return undefined;
    let fleet = need(geometry);
    for (let wanted = start; fleet.roboports > geometry.roboports.length;) {
      wanted = Math.max(wanted + 1, fleet.roboports);
      geometry = lay(innerWidth, wanted);
      if (!geometry) return undefined;
      fleet = need(geometry);
    }
    for (;;) {
      const fewer = lay(innerWidth, geometry.roboports.length - 1);
      if (!fewer || fewer.roboports.length >= geometry.roboports.length) break;
      const fewerFleet = need(fewer);
      if (fewerFleet.roboports > fewer.roboports.length) break;
      geometry = fewer;
      fleet = fewerFleet;
    }
    return { geometry, fleet };
  };
  // The roboports the smallest layout's fleet needs pick the width; the few best widths are then sized exactly.
  const [first] = bestWidths(0, 1);
  if (!first) throw new RobotRequestError('ROBOTS_LAYOUT', 'No shelf width puts every chest into a roboport area');
  // One less: fewer roboports are often enough once a width shortens the flights, and `size` adds those that are missing.
  const estimate = Math.max(1, need(first.geometry).roboports - 1);
  let best: { geometry: Geometry; fleet: FleetNeed } | undefined;
  for (const { innerWidth } of bestWidths(estimate, 3)) {
    const candidate = size(innerWidth, estimate);
    if (candidate && better(candidate.geometry, best?.geometry)) best = candidate;
  }
  if (!best) throw new RobotRequestError('ROBOTS_LAYOUT', `${estimate} roboports do not fit the factory`);
  const { geometry, fleet } = best;

  const failures: string[] = [];
  const layouts = robotPoleCandidates(catalog, request.poleId).flatMap((pole) => {
    const layout = layFactory(geometry, { requester, provider, roboport, pole }, rates, catalog);
    if (typeof layout !== 'string') return [layout];
    failures.push(`${pole.id}: ${layout}`);
    return [];
  });
  const [layout] = layouts.sort((a, b) => a.poleCount - b.poleCount || (a.pole.id < b.pole.id ? -1 : 1));
  if (!layout) throw new RobotRequestError('ROBOTS_POLE_UNSUITABLE', failures.join('; '));

  const id = 'robot-factory';
  const robotCount = fleet.robots;
  const machineKW = plans.reduce((sum, { machine, count }) => sum + count * (machine.electricPowerKW ?? 0), 0);
  const inserterKW = plans.reduce((sum, { inputArm, outputArm, count }) =>
    sum + count * ((inputArm?.electricPowerKW ?? 0) + (outputArm?.electricPowerKW ?? 0)), 0);
  const roboportKW = geometry.roboports.length * (roboport.electricPowerKW ?? 0) + fleet.chargingKW;
  const raw = flows.raw.map(({ itemId, ratePerSecond }) => `${itemId} ${round(ratePerSecond)}/s`).join(', ');
  const out = [...flows.out.map(({ itemId, ratePerSecond }) => `${itemId} ${round(ratePerSecond)}/s`), ...flows.kept.map(({ itemId, ratePerSecond }) => `${itemId} ${round(ratePerSecond)}/s inside`)].join(', ');
  const pipes = geometry.pipeRows.map(({ ty, pin, ratePerSecond }): RobotFactoryPipe => (
    { tx: 0, ty, itemId: pin.itemId, ratePerSecond, direction: pin.role === 'input' ? 'in' : 'out' }));
  const pipeList = (direction: RobotFactoryPipe['direction']) => pipes.filter((pipe) => pipe.direction === direction)
    .map(({ itemId, ratePerSecond, ty }) => `${itemId} ${round(ratePerSecond)}/s in row ${ty + 1}`).join(', ');
  const issues: ValidationIssue[] = [{
    code: 'ROBOTS_FLEET', severity: 'warning', blockId: id,
    message: `Put ${robotCount} × ${robot.id} into the roboports: the blueprint does not carry robots`
  }, ...(raw ? [{
    code: 'ROBOTS_INTAKE', severity: 'warning' as const, blockId: id,
    message: `The ${provider.id} chests on the west edge must get ${raw}; each takes one arm from a belt`
  }] : []), {
    code: 'ROBOTS_NETWORK', severity: 'warning', blockId: id,
    message: `The roboports join any roboport whose logistic area touches theirs: other chests of that network change where robots fly`
  }, ...(pipes.length ? [{
    code: 'ROBOTS_PIPES', severity: 'warning' as const, blockId: id,
    message: `Robots carry no fluid: connect pipes on the west edge with ${pipeList('in')}${pipeList('out') && `, and take away ${pipeList('out')}`}`
  }] : [])];
  const machines = plans.map(({ node, machine, count, inputArm, outputArm }): RobotFactoryMachines => ({
    nodeId: node.id, recipeId: node.recipeId, machineId: machine.id, count, ...(inputArm && { inputArmId: inputArm.id }), ...(outputArm && { outputArmId: outputArm.id })
  }));
  const named = (list: PlanFlows['raw']) => list.map(({ itemId, ratePerSecond }) => ({ itemId, ratePerSec: ratePerSecond }));
  const pipedFlows = (direction: RobotFactoryPipe['direction']) => named(pipes.filter((pipe) => pipe.direction === direction));
  const label = `${productWords(named([...flows.out, ...flows.kept]))} by robots`;
  return {
    blueprint: {
      id, label, width: geometry.width, height: geometry.height, entities: layout.entities, ports: [],
      inputs: pipePorts(pipes, 'in'), outputs: pipePorts(pipes, 'out'),
      powerConnections: layout.powerConnections,
      production: plans.map(({ node, count }) => ({ ...node, ceilMachineCount: count })),
      description: [
        ...flowLines({ bring: [...named(flows.raw), ...pipedFlows('in')], get: named(flows.out), surplus: pipedFlows('out') }),
        `${machines.map(({ machineId, count, recipeId }) => `${count} × ${machineId} (${recipeId})`).join(', ')}.`,
        `${geometry.roboports.length} × ${roboport.id}, ${robotCount} × ${robot.id} at ${round(rates.tilesPerSecond)} tiles/s and ${rates.payload} per trip.`,
        `In on the west edge: ${raw || 'only fluids'}. Out on the east edge: ${out}.`,
        `Peak power ${round((machineKW + inserterKW + roboportKW) / 1000)} MW.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n')
    },
    robotId: robot.id, roboportId: roboport.id, requesterId: requester.id, providerId: provider.id, poleId: layout.pole.id,
    machines, roboportCount: geometry.roboports.length, robotCount, fleet: { ...fleet, ...rates },
    intake: geometry.intake,
    outtake: geometry.outtake.map((chest) => ({ ...chest, request: layout.outtakeRequests.get(`${chest.tx},${chest.ty}`)! })),
    pipes,
    powerKW: { machines: machineKW, inserters: inserterKW, roboports: roboportKW },
    issues
  };
}

const round = (value: number) => Number(value.toFixed(3));

/** The ends of the pipes as ports, so the rules follow each fluid from the edge to its machines. */
const pipePorts = (pipes: readonly RobotFactoryPipe[], direction: RobotFactoryPipe['direction']): PortSpec[] => pipes.flatMap((pipe) => (pipe.direction === direction
  ? [{ id: `pipe-${direction}-${pipe.ty}`, itemId: pipe.itemId, ratePerSec: pipe.ratePerSecond, isFluid: true, side: 'left' as const, offsetTile: pipe.ty, laneCount: 1 }] : []));

/** Robots drain faster where the surface says so (`robot-energy-usage`, five times on Aquilo): the fleet is not sized for that. */
const robotDrainProperty = 'robot-energy-usage';

/** Refuses a surface the factory cannot stand on: `catalog` carries it when the plan was made for one. */
function checkSurface(roboport: EntityPrototype, catalog: IGameDataCatalog): void {
  const surface = surfaceScopeOf(catalog)?.surface;
  if (!surface) return;
  const refuse = (reason: string) => new RobotRequestError('ROBOTS_SURFACE_UNSUPPORTED', `No robot factory on ${surface.id}: ${reason}`);
  if (!meetsSurfaceConditions(surface.properties, roboport.surfaceConditions)) throw refuse(`${roboport.id} is not allowed there`);
  if (surface.requiresHeating) throw refuse('its buildings freeze, and this factory lays no heat pipes');
  if ((surface.properties[robotDrainProperty] ?? 1) !== 1) throw refuse(`robots use ${surface.properties[robotDrainProperty]} times the energy there`);
}

/** Raw items and products of the plan; it fails on what a robot factory of this stage cannot build. */
interface PlanFlows {
  raw: Array<{ itemId: string; ratePerSecond: number }>;
  out: Array<{ itemId: string; ratePerSecond: number }>;
  /** Products that stay in their machine (a rocket in its silo). */
  kept: Array<{ itemId: string; ratePerSecond: number }>;
}

function planFlows(graph: ProductionGraphIR, catalog: IGameDataCatalog): PlanFlows {
  if (!graph.nodes.length) throw new RobotRequestError('ROBOTS_EMPTY_PLAN', 'The plan has no machines');
  // Requester chests hold stock for minutes: what spoils would rot in them and jam the arms with spoilage.
  const spoiling = [...graph.nodes.flatMap(({ inputs, outputs }) => [...inputs, ...outputs]), ...graph.rawInputs]
    .find(({ itemId }) => catalog.getSpoilage?.(itemId));
  if (spoiling) throw new RobotRequestError('ROBOTS_SPOILAGE_UNSUPPORTED', `${spoiling.itemId} spoils in the logistic chests`);
  const consumed = new Set<string>();
  const retained = new Set<string>();
  for (const node of graph.nodes) {
    if (!node.machineId) throw new RobotRequestError('ROBOTS_MACHINE_UNSUPPORTED', `${node.recipeId} is gathered, not made in a machine`);
    const machine = catalog.getEntity(node.machineId);
    if (!node.outputs.some(({ isFluid }) => !isFluid)) {
      throw new RobotRequestError('ROBOTS_FLUID_UNSUPPORTED', `${node.recipeId} makes only fluid: robots carry only items`);
    }
    if (machine.retainsProducts) for (const { itemId } of node.outputs) retained.add(itemId);
    if (node.beaconCount) throw new RobotRequestError('ROBOTS_BEACONS_UNSUPPORTED', `${node.recipeId} needs beacons, which this factory does not place`);
    const { width, height } = getEntityFootprint(machine, 'N');
    if (height < 2 || width < 1) throw new RobotRequestError('ROBOTS_MACHINE_UNSUPPORTED', `${machine.id} is too low for an input and an output arm`);
    for (const { itemId } of node.inputs) consumed.add(itemId);
  }
  const keptInput = [...retained].find((itemId) => consumed.has(itemId));
  if (keptInput !== undefined) throw new RobotRequestError('ROBOTS_MACHINE_UNSUPPORTED', `${keptInput} stays in the machine that makes it, another one needs it`);
  const sum = (items: Map<string, number>, itemId: string, rate: number) => items.set(itemId, (items.get(itemId) ?? 0) + rate);
  const out = new Map<string, number>();
  const kept = new Map<string, number>();
  for (const { toNodeId, itemId, ratePerSec, isFluid } of graph.edges) {
    // Fluid leaves by the pipe of its machine.
    if (isFluid || (toNodeId !== 'FINAL_OUTPUT' && toNodeId !== 'SURPLUS_OUTPUT')) continue;
    if (consumed.has(itemId)) {
      throw new RobotRequestError('ROBOTS_FINAL_CONSUMED', `${itemId} is both a product and an ingredient: the outtake would starve the machines that use it`);
    }
    sum(retained.has(itemId) ? kept : out, itemId, ratePerSec);
  }
  if (!out.size && !kept.size) throw new RobotRequestError('ROBOTS_EMPTY_PLAN', 'The plan has no product');
  const raw = new Map<string, number>();
  for (const { itemId, ratePerSec, isFluid } of graph.rawInputs) if (!isFluid) sum(raw, itemId, ratePerSec);
  const list = (items: Map<string, number>) => [...items].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond }));
  return { raw: list(raw), out: list(out), kept: list(kept) };
}

/** Plan nodes from the raw items to the products: a node comes after every node it takes items from; ties keep plan order. */
function orderNodes(graph: ProductionGraphIR): ProductionNode[] {
  const depth = new Map<string, number>();
  const producers = new Map<string, string[]>();
  for (const { fromNodeId, toNodeId } of graph.edges) {
    if (fromNodeId === 'RAW_INPUT') continue;
    producers.set(toNodeId, [...(producers.get(toNodeId) ?? []), fromNodeId]);
  }
  const visit = (id: string, path: Set<string>): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (path.has(id)) return 0;
    path.add(id);
    const value = Math.max(0, ...(producers.get(id) ?? []).map((from) => visit(from, path) + 1));
    path.delete(id);
    depth.set(id, value);
    return value;
  };
  const order = graph.nodes.map((node, index) => ({ node, index, depth: visit(node.id, new Set()) }));
  return order.sort((a, b) => a.depth - b.depth || a.index - b.index).map(({ node }) => node);
}

/**
 * The plan's machine count, or more when no arm keeps a planned machine going: then every machine runs slower. Each
 * machine takes the slowest arm that keeps up with its inputs and the slowest that keeps up with its outputs. A machine
 * that ejects its products needs no arm for them: into a chest it ran at full speed (`recycler-probe-2.1.25.json`).
 */
function planMachines(node: ProductionNode, arms: readonly EntityPrototype[], catalog: IGameDataCatalog): MachinePlan {
  const machine = catalog.getEntity(node.machineId);
  const ejects = ejectsProducts(node, catalog);
  const fluid = machinePins(machine, catalog.getRecipe(node.recipeId));
  if (ejects && fluid) throw new RobotRequestError('ROBOTS_FLUID_UNSUPPORTED', `${machine.id} ejects its products beside its pipes`);
  const dir = ejects ? 'E' : fluid?.dir ?? 'N';
  const pins = fluid?.pins ?? [];
  const inputs = solid(node.inputs);
  const outputs = machine.retainsProducts ? [] : solid(node.outputs);
  const size = getEntityFootprint(machine, dir);
  const totalIn = inputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
  const totalOut = outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
  const fastest = arms.at(-1)!;
  const limit = Math.max(node.ceilMachineCount,
    inputs.length ? Math.ceil(totalIn / armRate(fastest, inputs.length) - robotEpsilon) : 0,
    ejects || !outputs.length ? 0 : Math.ceil(totalOut / armRate(fastest, outputs.length) - robotEpsilon));
  for (let count = Math.max(1, node.ceilMachineCount); count <= limit; count++) {
    const inputArm = inputs.length ? arms.find((arm) => armRate(arm, inputs.length) + robotEpsilon >= totalIn / count) : undefined;
    if (inputs.length && !inputArm) continue;
    const base = { node, machine, dir, size, count, ejects, pins, ...(inputArm && { inputArm }) };
    if (ejects || !outputs.length) return base;
    const outputArm = arms.find((arm) => armRate(arm, outputs.length) + robotEpsilon >= totalOut / count);
    if (outputArm) return { ...base, outputArm };
  }
  throw new RobotRequestError('ROBOTS_INSERTER_UNSUITABLE', `No arm keeps ${machine.id} on ${node.recipeId} going`);
}

/** What robots carry. */
const solid = <Flow extends { isFluid: boolean }>(flows: readonly Flow[]): Flow[] => flows.filter(({ isFluid }) => !isFluid);

/**
 * Shelves with pipes: machines with the same fluids stand side by side from the west, so few rows of pipe serve them all, and the
 * machines without any fill the rest of these shelves and then their own. The shelves keep the order of the units.
 */
function packPipedShelves(units: readonly Unit[], innerWidth: number, longestPipe: number): Shelf[] {
  const shelves: Array<Shelf & { first: number; key: string }> = [];
  const put = (index: number) => {
    const unit = units[index]!;
    const { pins } = unit.plan;
    const key = pins.length ? `${unit.height} ${lanesKey(pins)}` : '';
    let shelf = shelves.find((candidate) => (!key || candidate.key === key) && candidate.width + unit.width <= (key ? Math.min(innerWidth, longestPipe) : innerWidth));
    if (!shelf) shelves.push(shelf = { units: [], width: 0, height: 0, pins, first: index, key });
    shelf.units.push({ unit, dx: shelf.width });
    shelf.width += unit.width;
    shelf.height = Math.max(shelf.height, unit.height);
  };
  const order = units.map((_, index) => index);
  order.filter((index) => units[index]!.plan.pins.length).forEach(put);
  order.filter((index) => !units[index]!.plan.pins.length).forEach(put);
  return shelves.sort((a, b) => a.first - b.first).map(({ units: own, width, height, pins }) => {
    const below = lanesOn(pins, 'bottom');
    // One free row keeps the pipes below a shelf off those above the next one.
    return { units: own, width, height: lanesOn(pins, 'top') + height + (below && below + 1), pins };
  });
}

/** Units in order, row by row: a shelf takes units while they fit its width. */
function packShelves(units: readonly Unit[], innerWidth: number, longestPipe: number): Shelf[] {
  if (units.some(({ plan }) => plan.pins.length)) return packPipedShelves(units, innerWidth, longestPipe);
  const shelves: Shelf[] = [];
  let shelf: Shelf | undefined;
  for (const unit of units) {
    if (!shelf || shelf.width + unit.width > innerWidth) {
      shelf = { units: [], width: 0, height: 0, pins: [] };
      shelves.push(shelf);
    }
    shelf.units.push({ unit, dx: shelf.width });
    shelf.width += unit.width;
    shelf.height = Math.max(shelf.height, unit.height);
  }
  return shelves;
}

/**
 * Shelves grouped around bands of roboports: each deck takes as many shelves above and below its band as the logistic
 * radius reaches from the band's middle (chests stand in the two top rows of a shelf), split as evenly as it allows.
 */
function planDecks(shelves: readonly Shelf[], bandHeight: number, radius: number): Deck[] | undefined {
  const decks: Deck[] = [];
  for (let index = 0; index < shelves.length;) {
    const rest = shelves.slice(index);
    // Shelves above: the deck's top chest row is within reach of the band's middle.
    let aboveMax = 0;
    for (let height = 0; aboveMax < rest.length; aboveMax++) {
      if (height + rest[aboveMax]!.height + bandHeight / 2 - 0.5 > radius + robotEpsilon) break;
      height += rest[aboveMax]!.height;
    }
    // Shelves below: the second row of the lowest shelf is within reach.
    let belowMax = 0;
    for (let height = 0; belowMax < rest.length; belowMax++) {
      if (bandHeight / 2 + height + lanesOn(rest[belowMax]!.pins, 'top') + 1.5 > radius + robotEpsilon) break;
      height += rest[belowMax]!.height;
    }
    const total = Math.min(rest.length, aboveMax + belowMax);
    if (total === 0) return undefined;
    let above = Math.min(aboveMax, Math.ceil(total / 2));
    if (total - above > belowMax) above = total - belowMax;
    decks.push({ above: rest.slice(0, above), below: rest.slice(above, total) });
    index += total;
  }
  return decks;
}

/** Left edges of `count` roboports spread evenly over `[from, from + span)`, each followed by a pole column. */
function spreadRoboports(count: number, from: number, span: number, roboportWidth: number): number[] | undefined {
  const slot = roboportWidth + 1;
  if (count * slot > span) return undefined;
  const positions: number[] = [];
  for (let index = 0; index < count; index++) {
    const ideal = from + Math.floor((index + 0.5) * span / count - slot / 2);
    const previous = positions.at(-1);
    const left = Math.max(ideal, previous === undefined ? from : previous + slot);
    positions.push(Math.min(left, from + span - (count - index) * slot));
  }
  return positions;
}

/**
 * Places shelves, bands and edge chests for one shelf width. Each band gets the fewest roboports whose areas reach both
 * edges, or its share of `wanted` if that is more, in as many rows as they need; every chest must lie in a roboport's area
 * and every roboport must join one network. Nothing for a layout of more than `largest` tiles: more columns for the edge chests only widen it. Edge chests take the rows nearest to a band first.
 */
function arrange(
  units: readonly Unit[], longestPipe: number, innerWidth: number, wanted: number, roboportSize: { width: number; height: number }, radius: number,
  intakeItems: ReadonlyArray<{ itemId: string; ratePerSecond: number }>, outtakeItems: ReadonlyArray<{ itemId: string; ratePerSecond: number }>, largest: number
): Geometry | undefined {
  const capacity = Math.floor(innerWidth / (roboportSize.width + 1));
  if (capacity < 1) return undefined;
  const shelves = packShelves(units, innerWidth, longestPipe);
  for (let intakeColumns = 1, outtakeColumns = outtakeItems.length ? 1 : 0; intakeColumns + outtakeColumns <= MOST_EDGE_COLUMNS;) {
    const width = intakeColumns + innerWidth + outtakeColumns;
    // The fewest roboports in a row whose areas reach both edges.
    let perRow = 0;
    for (let count = 1; count <= capacity && !perRow; count++) {
      const centers = spreadRoboports(count, intakeColumns, innerWidth, roboportSize.width)!.map((tx) => tx + roboportSize.width / 2);
      const reaches = (x: number) => centers.some((cx) => Math.abs(cx - x) <= radius + robotEpsilon);
      if (reaches(0.5) && reaches(width - 0.5)
        && centers.every((cx, index) => index === 0 || cx - centers[index - 1]! <= 2 * radius + robotEpsilon)) perRow = count;
    }
    if (!perRow) return undefined;
    // Thicker bands reach fewer shelves, so more decks share the roboports: rows grow until they hold every band's share.
    let rows = 1;
    let count = perRow;
    let decks: Deck[] | undefined;
    for (;;) {
      decks = planDecks(shelves, rows * roboportSize.height, radius);
      if (!decks) return undefined;
      count = Math.max(perRow, Math.ceil(wanted / decks.length - robotEpsilon));
      if (Math.ceil(count / capacity) <= rows) break;
      rows = Math.ceil(count / capacity);
    }
    const bandHeight = rows * roboportSize.height;

    const placed: PlacedUnit[] = [];
    const bands: number[] = [];
    let ty = 0;
    const pipeRows: PipeRow[] = [];
    const placeShelf = (shelf: Shelf) => {
      const top = ty + lanesOn(shelf.pins, 'top');
      for (const { unit, dx } of shelf.units) placed.push({ ...unit, tx: intakeColumns + dx, ty: top });
      for (const pin of shelf.pins) {
        const at = shelf.units.flatMap(({ unit, dx }) => {
          const own = unit.plan.pins.find(({ side, lane }) => side === pin.side && lane === pin.lane);
          if (!own) return [];
          const left = intakeColumns + dx;
          const row = own.side === 'top' ? top - 1 : top + unit.plan.size.height;
          return [left, ...(unit.machines === 2 ? [left + unit.plan.size.width + 3] : [])].map((tx) => ({ tx: tx + own.dx, ty: row }));
        });
        const ratePerSecond = shelf.units.reduce((sum, { unit: { plan, machines } }) => sum + (pin.role === 'input' ? plan.node.inputs : plan.node.outputs)
          .reduce((own, { itemId, ratePerSec }) => own + (itemId === pin.itemId && plan.pins.length ? ratePerSec * machines / plan.count : 0), 0), 0);
        const unitHeight = Math.max(...shelf.units.filter(({ unit }) => unit.plan.pins.length).map(({ unit }) => unit.plan.size.height));
        pipeRows.push({ ty: pin.side === 'top' ? top - 1 - pin.lane : top + unitHeight + pin.lane, pin, at, ratePerSecond });
      }
      ty += shelf.height;
    };
    for (const { above, below } of decks) {
      above.forEach(placeShelf);
      bands.push(ty);
      ty += bandHeight;
      below.forEach(placeShelf);
    }
    const height = ty;
    if (width * height > largest) return undefined;
    const roboports: Array<{ tx: number; ty: number }> = [];
    for (const band of bands) {
      for (let row = 0; row < rows; row++) {
        const inRow = Math.floor(count / rows) + Number(row < count % rows);
        for (const tx of spreadRoboports(inRow, intakeColumns, innerWidth, roboportSize.width)!) {
          roboports.push({ tx, ty: band + row * roboportSize.height });
        }
      }
    }
    const centers = roboports.map(({ tx, ty: top }) => center(tx, top, roboportSize.width, roboportSize.height));
    const unitChests = placed.flatMap((unit) => [requesterTile(unit), providerTile(unit)].map(({ tx, ty: top }) => center(tx, top)));
    const gaps = robotNetworkGaps(unitChests, centers, radius);
    if (gaps.uncovered.length || gaps.detached.length) return undefined;

    const toBand = Array.from({ length: height }, (_, row) => Math.min(...bands.map((band) => Math.abs(row + 0.5 - (band + bandHeight / 2)))));
    const isCovered = areaTest(centers, radius);
    const piped = new Set(pipeRows.map((pipe) => pipe.ty));
    const edge = (items: ReadonlyArray<{ itemId: string; ratePerSecond: number }>, columns: number[]) => {
      const free = columns.flatMap((tx) => Array.from({ length: height }, (_, row) => ({ tx, ty: row })))
        .filter(({ tx, ty: row }) => !piped.has(row) && isCovered(center(tx, row)))
        .sort((a, b) => toBand[a.ty]! - toBand[b.ty]! || a.tx - b.tx || a.ty - b.ty);
      if (free.length < items.length) return undefined;
      // Chests of one item stay together, in row order.
      const taken = free.slice(0, items.length).sort((a, b) => b.tx - a.tx || a.ty - b.ty);
      return items.map((item, index) => ({ ...taken[index]!, ...item }));
    };
    const intake = edge(intakeItems, Array.from({ length: intakeColumns }, (_, index) => index));
    const outtake = edge(outtakeItems, Array.from({ length: outtakeColumns }, (_, index) => width - 1 - index));
    if (!intake) intakeColumns++;
    if (!outtake) outtakeColumns++;
    if (!intake || !outtake) continue;
    return { width, height, intakeColumns, outtakeColumns, units: placed, pipeRows: pipeRows.sort((a, b) => a.ty - b.ty), roboports, bands: bands.length, intake, outtake };
  }
  return undefined;
}

function roboportCenters(geometry: Geometry, size: { width: number; height: number }): Point[] {
  return geometry.roboports.map(({ tx, ty }) => center(tx, ty, size.width, size.height));
}

/** Chest tiles of a placed unit. */
const unitTile = (unit: PlacedUnit, { dx, dy }: UnitTile) => ({ tx: unit.tx + dx, ty: unit.ty + dy });
const requesterTile = (unit: PlacedUnit) => unitTile(unit, unit.requester);
const providerTile = (unit: PlacedUnit) => unitTile(unit, unit.provider);

/** What each unit's requester asks for: the node's inputs for its machines; `perCraft` is the recipe's amount or one fuel. */
function unitRequests(unit: Unit, catalog: IGameDataCatalog): UnitRequest[] {
  const { node, count } = unit.plan;
  const recipe = catalog.getRecipe(node.recipeId);
  return solid(node.inputs).map(({ itemId, ratePerSec }) => ({
    itemId,
    ratePerSecond: ratePerSec * unit.machines / count,
    perCraft: unit.machines * (recipe.ingredients.find((ingredient) => ingredient.itemId === itemId)?.amount ?? 1)
  }));
}

/** Where each item comes from: intake chests for raw items, providers of the units that make it otherwise. */
function sources(geometry: Geometry): Map<string, Array<Point & { share: number }>> {
  const found = new Map<string, Array<Point & { weight: number }>>();
  const add = (itemId: string, tile: { tx: number; ty: number }, weight: number) =>
    found.set(itemId, [...(found.get(itemId) ?? []), { ...center(tile.tx, tile.ty), weight }]);
  for (const chest of geometry.intake) add(chest.itemId, chest, chest.ratePerSecond);
  for (const unit of geometry.units) {
    for (const { itemId, ratePerSec } of solid(unit.plan.node.outputs)) add(itemId, providerTile(unit), ratePerSec * unit.machines / unit.plan.count);
  }
  return new Map([...found].map(([itemId, points]) => {
    const total = points.reduce((sum, { weight }) => sum + weight, 0);
    return [itemId, points.map(({ weight, ...point }) => ({ ...point, share: weight / total }))];
  }));
}

/** Every robot delivery of the factory: into each unit's requester and into each outtake chest. */
function deliveries(geometry: Geometry, catalog: IGameDataCatalog): Delivery[] {
  const from = sources(geometry);
  const list: Delivery[] = [];
  for (const unit of geometry.units) {
    const tile = requesterTile(unit);
    for (const { itemId, ratePerSecond } of unitRequests(unit, catalog)) {
      list.push({ itemId, ratePerSecond, to: center(tile.tx, tile.ty), from: from.get(itemId) ?? [] });
    }
  }
  for (const chest of geometry.outtake) {
    list.push({ itemId: chest.itemId, ratePerSecond: chest.ratePerSecond, to: center(chest.tx, chest.ty), from: from.get(chest.itemId) ?? [] });
  }
  return list;
}

interface FactoryLayout {
  entities: CodecPlacedEntity[];
  pole: EntityPrototype;
  poleCount: number;
  powerConnections: Array<[number, number]>;
  outtakeRequests: Map<string, number>;
}

interface Parts {
  requester: LogisticChest;
  provider: LogisticChest;
  roboport: Roboport;
  pole: EntityPrototype;
}

const filters = (requests: ReadonlyArray<{ itemId: string; count: number }>): LogisticRequestFiltersDTO => ({
  sections: [{
    index: 1,
    filters: requests.map(({ itemId, count }, index) => ({ index: index + 1, name: itemId, quality: 'normal', comparator: '=', count }))
  }]
});

/** Places every entity for one pole type, or explains why that pole does not fit the units. */
function layFactory(geometry: Geometry, parts: Parts, rates: RobotRates, catalog: IGameDataCatalog): FactoryLayout | string {
  const { requester, provider, roboport, pole } = parts;
  const grid = new TileGrid(catalog);
  const requests = new Map<number, LogisticRequestFiltersDTO>();
  const intermediateProviders = new Set<number>();
  const exported = new Set(geometry.outtake.map(({ itemId }) => itemId));
  const from = sources(geometry);
  const farthest = (itemId: string, to: Point) => Math.max(0, ...(from.get(itemId) ?? []).map((source) => distance(source, to)));
  /** Poles of the stamps and the entities each of them must power. */
  const stamped: Array<{ tile: { tx: number; ty: number }; powered: PlacedEntity[] }> = [];

  for (const chest of geometry.intake) grid.place({ prototypeId: provider.id, tx: chest.tx, ty: chest.ty, dir: 'N' });
  for (const unit of geometry.units) {
    const { plan, tx, ty } = unit;
    const { machine, node, inputArm, outputArm } = plan;
    const powered: PlacedEntity[] = [];
    const machineAt = (left: number) => {
      const entity = grid.place({
        prototypeId: machine.id, tx: left, ty, dir: plan.dir,
        // Furnaces pick their recipe from the input; the game keeps no recipe on them.
        ...(machine.category !== 'furnace' && { recipeId: node.recipeId }), ...(node.items && { items: node.items })
      });
      if (machine.energySourceType === 'electric') powered.push(entity);
    };
    const into = requesterTile(unit);
    const out = providerTile(unit);
    const chestX = into.tx;
    machineAt(tx);
    if (inputArm) powered.push(grid.place({ prototypeId: inputArm.id, tx: chestX - 1, ty: into.ty, dir: 'E' }));
    if (outputArm) powered.push(grid.place({ prototypeId: outputArm.id, tx: chestX - 1, ty: out.ty, dir: 'W' }));
    const chest = inputArm && grid.place({ prototypeId: requester.id, ...into, dir: 'N' });
    const output = outputArm || plan.ejects ? grid.place({ prototypeId: provider.id, ...out, dir: 'N' }) : undefined;
    const products = solid(node.outputs);
    // A faster branch can stockpile a full chest and starve other consumers of a shared ingredient.
    // Limit single-product intermediates to one stack. Mixed outputs need room for each product.
    if (output && products.length === 1 && !exported.has(products[0]!.itemId)) intermediateProviders.add(output.id);
    if (unit.machines === 2) {
      if (inputArm) powered.push(grid.place({ prototypeId: inputArm.id, tx: chestX + 1, ty, dir: 'W' }));
      if (outputArm) powered.push(grid.place({ prototypeId: outputArm.id, tx: chestX + 1, ty: ty + 1, dir: 'E' }));
      machineAt(chestX + 2);
    }
    const to = center(into.tx, into.ty);
    if (chest) requests.set(chest.id, filters(unitRequests(unit, catalog).map(({ itemId, ratePerSecond, perCraft }) => ({
      itemId, count: requestCount(ratePerSecond, farthest(itemId, to), rates, perCraft)
    }))));
    stamped.push({ tile: unitTile(unit, unit.pole), powered });
  }
  if (geometry.pipeRows.length) {
    const pipes = pipeParts(catalog);
    for (const { ty, at } of geometry.pipeRows) {
      layPipeRow(grid, pipes, ty, at.map(({ tx }) => tx));
      // From a far row past the near one to the machine.
      for (const box of at) for (let row = Math.min(box.ty, ty + 1); row <= Math.max(box.ty, ty - 1); row++) if (row !== ty) grid.place({ prototypeId: pipes.pipe.id, tx: box.tx, ty: row, dir: 'N' });
    }
  }
  const roboportSize = getEntityFootprint(roboport, 'N');
  for (const { tx, ty } of geometry.roboports) {
    const entity = grid.place({ prototypeId: roboport.id, tx, ty, dir: 'N' });
    stamped.push({ tile: { tx: tx + roboportSize.width, ty: ty + 1 }, powered: [entity] });
  }
  const outtakeRequests = new Map<string, number>();
  for (const chest of geometry.outtake) {
    const entity = grid.place({ prototypeId: requester.id, tx: chest.tx, ty: chest.ty, dir: 'N' });
    const count = requestCount(chest.ratePerSecond, farthest(chest.itemId, center(chest.tx, chest.ty)), rates, 0);
    requests.set(entity.id, filters([{ itemId: chest.itemId, count }]));
    outtakeRequests.set(`${chest.tx},${chest.ty}`, count);
  }

  const poles: PlacedEntity[] = [];
  for (const { tile, powered } of stamped) {
    if (!grid.canPlace(pole.id, tile.tx, tile.ty, 'N')) return `the stamp's pole tile (${tile.tx}, ${tile.ty}) is taken`;
    const unpowered = powered.find((entity) => !polePowers(pole, tile.tx, tile.ty, catalog.getEntity(entity.prototypeId), entity));
    if (unpowered) return `a pole at (${tile.tx}, ${tile.ty}) does not power ${unpowered.prototypeId} at (${unpowered.tx}, ${unpowered.ty})`;
    poles.push(grid.place({ prototypeId: pole.id, ...tile, dir: 'N' }));
  }
  const joined = joinPoles(poles, pole, grid, geometry.width, geometry.height);
  if (typeof joined === 'string') return joined;
  const entities = grid.getEntities().map((entity): CodecPlacedEntity => {
    if (intermediateProviders.has(entity.id)) return { ...entity, bar: 1 };
    const requestFilters = requests.get(entity.id);
    return requestFilters ? { ...entity, requestFilters } : entity;
  });
  return { entities, pole, poleCount: joined.poles.length, powerConnections: joined.connections, outtakeRequests };
}

interface Tile {
  tx: number;
  ty: number;
}

/**
 * Joins the stamps' poles into one network: groups that wires already join are linked by the shortest chains of new
 * poles on free tiles, then a spanning tree of wires (shortest first, at most `maxCopperWiresPerPole` per pole) is drawn.
 */
function joinPoles(
  stamped: readonly PlacedEntity[], pole: EntityPrototype, grid: TileGrid, width: number, height: number
): { poles: PlacedEntity[]; connections: Array<[number, number]> } | string {
  const reach = pole.wireReach ?? 0;
  const near = (a: Tile, b: Tile) => (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2 <= reach * reach + robotEpsilon;
  const poles = [...stamped];
  const groups = (): PlacedEntity[][] => {
    const seen = new Set<number>();
    const result: PlacedEntity[][] = [];
    for (const start of poles) {
      if (seen.has(start.id)) continue;
      const group = [start];
      seen.add(start.id);
      for (let index = 0; index < group.length; index++) {
        for (const other of poles) {
          if (seen.has(other.id) || !near(group[index]!, other)) continue;
          seen.add(other.id);
          group.push(other);
        }
      }
      result.push(group);
    }
    return result;
  };
  for (let found = groups(); found.length > 1; found = groups()) {
    const [first, ...others] = found;
    const path = shortestChain(first!, others.flat(), near, reach, width, height, (tile) => grid.canPlace(pole.id, tile.tx, tile.ty, 'N'));
    if (!path) return `${pole.id} wires cannot join the poles over free tiles`;
    for (const tile of path) poles.push(grid.place({ prototypeId: pole.id, ...tile, dir: 'N' }));
  }
  // Kruskal over pairs in reach, shortest first; ties go to the lower ids.
  const pairs: Array<{ a: PlacedEntity; b: PlacedEntity; length: number }> = [];
  for (let i = 0; i < poles.length; i++) {
    for (let j = i + 1; j < poles.length; j++) {
      const a = poles[i]!;
      const b = poles[j]!;
      if (near(a, b)) pairs.push({ a, b, length: (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2 });
    }
  }
  pairs.sort((x, y) => x.length - y.length || Math.min(x.a.id, x.b.id) - Math.min(y.a.id, y.b.id)
    || Math.max(x.a.id, x.b.id) - Math.max(y.a.id, y.b.id));
  const root = new Map(poles.map(({ id }) => [id, id]));
  const find = (id: number): number => {
    let top = id;
    while (root.get(top) !== top) top = root.get(top)!;
    root.set(id, top);
    return top;
  };
  const degree = new Map(poles.map(({ id }) => [id, 0]));
  const connections: Array<[number, number]> = [];
  for (const { a, b } of pairs) {
    if (find(a.id) === find(b.id) || degree.get(a.id)! >= maxCopperWiresPerPole || degree.get(b.id)! >= maxCopperWiresPerPole) continue;
    root.set(find(a.id), find(b.id));
    degree.set(a.id, degree.get(a.id)! + 1);
    degree.set(b.id, degree.get(b.id)! + 1);
    connections.push(a.id < b.id ? [a.id, b.id] : [b.id, a.id]);
  }
  if (connections.length !== poles.length - 1) return `${pole.id} wires cannot join every pole within ${maxCopperWiresPerPole} wires each`;
  return { poles, connections };
}

/**
 * The shortest chain of new poles on free tiles from a pole of `from` to a pole of `to`, by wire hops. Ties go to the
 * tile that comes first in row order, so the result depends only on the layout.
 */
function shortestChain(
  from: readonly PlacedEntity[], to: readonly PlacedEntity[], near: (a: Tile, b: Tile) => boolean, reach: number,
  width: number, height: number, canPlace: (tile: Tile) => boolean
): Tile[] | undefined {
  const order = (a: Tile, b: Tile) => a.ty - b.ty || a.tx - b.tx;
  const span = Math.floor(reach);
  const parents = new Map<string, Tile | undefined>();
  let frontier: Tile[] = [...from].sort(order).map(({ tx, ty }) => ({ tx, ty }));
  const starts = new Set(frontier.map(({ tx, ty }) => `${tx},${ty}`));
  while (frontier.length) {
    const next: Tile[] = [];
    for (const node of frontier) {
      for (let dy = -span; dy <= span; dy++) {
        for (let dx = -span; dx <= span; dx++) {
          const tile = { tx: node.tx + dx, ty: node.ty + dy };
          const key = `${tile.tx},${tile.ty}`;
          if (tile.tx < 0 || tile.ty < 0 || tile.tx >= width || tile.ty >= height || parents.has(key) || starts.has(key)) continue;
          if (!near(node, tile) || !canPlace(tile)) continue;
          parents.set(key, starts.has(`${node.tx},${node.ty}`) ? undefined : node);
          next.push(tile);
        }
      }
    }
    next.sort(order);
    for (const tile of next) {
      if (!to.some((entity) => near(tile, entity))) continue;
      const path: Tile[] = [];
      for (let step: Tile | undefined = tile; step; step = parents.get(`${step.tx},${step.ty}`)) path.push(step);
      return path.reverse();
    }
    frontier = next;
  }
  return undefined;
}

/** Whether a point lies in the area of some roboport. Points come side by side, so the one that covered the last point is asked first. */
function areaTest(roboports: readonly Point[], radius: number): (point: Point) => boolean {
  let last: Point | undefined;
  return (point) => {
    if (last && inLogisticArea(last, radius, point)) return true;
    last = roboports.find((port) => inLogisticArea(port, radius, point));
    return last !== undefined;
  };
}

/** Every chest of the factory lies in a roboport's area and every roboport joins the network of the first one. */
export function robotNetworkGaps(chests: readonly Point[], roboports: readonly Point[], radius: number): { uncovered: number[]; detached: number[] } {
  const isCovered = areaTest(roboports, radius);
  const uncovered = chests.flatMap((chest, index) => (isCovered(chest) ? [] : [index]));
  const queue = roboports.slice(0, 1);
  let detached = Array.from({ length: Math.max(0, roboports.length - 1) }, (_, index) => index + 1);
  for (let head = 0; head < queue.length && detached.length; head++) {
    const from = queue[head]!;
    detached = detached.filter((index) => {
      const port = roboports[index]!;
      if (!roboportsJoin(from, port, radius)) return true;
      queue.push(port);
      return false;
    });
  }
  return { uncovered, detached };
}
