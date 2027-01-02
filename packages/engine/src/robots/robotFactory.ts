import type { EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ProductionGraphIR, ProductionNode, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity, LogisticRequestFiltersDTO, WiredBlueprint } from '../codec/blueprintCodec.js';
import { ejectionTile, ejectsProducts } from '../grid/ejection.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { polePowers } from '../mining/miningModel.js';
import { flowLines, plainWords, productWords } from '../naming/playerNames.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { meetsSurfaceConditions } from '../surfaces/surfaceScope.js';
import { maxCopperWiresPerPole } from '../validators/powerCoverageRule.js';
import {
  armRate, chestArms, fleetNeed, inLogisticArea, mostRobotMachines, passiveProviderMode, requestCount, requesterMode, requestSection, robotBonuses,
  robotEpsilon, robotPoleCandidates, robotRates, RobotRequestError, roboportsJoin, RoboportSquares, selectLogisticChest, selectLogisticRobot,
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

/** The same unit several times side by side: a large factory has thousands of units of a few kinds. */
interface UnitRun {
  unit: Unit;
  count: number;
}

interface Shelf {
  runs: Array<UnitRun & { dx: number }>;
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
  checkMachineCount(graph.nodes.map(({ ceilMachineCount }) => ceilMachineCount));
  const plans = orderNodes(graph).map((node) => planMachines(node, arms, catalog));
  checkMachineCount(plans.map(({ count }) => count));
  // A player feeds an intake chest from a belt, and empties an outtake chest onto one, with one arm each.
  const beltArmRate = Math.max(...arms.map(({ beltItemsPerSecond }) => beltItemsPerSecond ?? 0));
  if (!(beltArmRate > 0)) throw new RobotRequestError('ROBOTS_INSERTER_UNSUITABLE', 'No arm of the catalog moves items from a belt');
  const split = (items: ReadonlyArray<{ itemId: string; ratePerSecond: number }>) => items.flatMap(({ itemId, ratePerSecond }) => {
    const count = Math.max(1, Math.ceil(ratePerSecond / beltArmRate - robotEpsilon));
    return Array.from({ length: count }, () => ({ itemId, ratePerSecond: ratePerSecond / count }));
  });
  const intakeItems = split(flows.raw);
  const outtakeItems = split(flows.out);

  const runs = plans.flatMap((plan): UnitRun[] => {
    const { width, height } = plan.size;
    if (plan.ejects) {
      const drop = ejectionTile(plan.machine, { tx: 0, ty: 0, dir: plan.dir });
      const provider = { dx: drop.tx, dy: drop.ty };
      // The arm takes the other of the first two rows: chests stand there in every unit.
      const armRow = provider.dy === 0 ? 1 : 0;
      const alone: Unit = {
        plan, machines: 1, width: width + 2, height, provider, requester: { dx: width + 1, dy: armRow }, pole: { dx: width + 1, dy: provider.dy }
      };
      return [{ unit: alone, count: plan.count }];
    }
    const chests = { requester: { dx: width + 1, dy: 0 }, provider: { dx: width + 1, dy: 1 }, pole: { dx: width + 1, dy: 2 } };
    const unitHeight = Math.max(height, 3);
    // Two rows of pipe on one side need a free column between machines for the ends of their undergrounds.
    const gap = Math.max(lanesOn(plan.pins, 'top'), lanesOn(plan.pins, 'bottom')) > 1 ? 1 : 0;
    const pair: Unit = { plan, machines: 2, width: 2 * width + 3 + gap, height: unitHeight, ...chests };
    const single: Unit = { plan, machines: 1, width: width + 2 + gap, height: unitHeight, ...chests };
    return [{ unit: pair, count: Math.floor(plan.count / 2) }, { unit: single, count: plan.count % 2 }].filter(({ count }) => count > 0);
  });
  const roboportSize = getEntityFootprint(roboport, 'N');
  const radius = roboport.roboport.logisticsRadius;
  const shelfWidths = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
  const narrowest = Math.max(roboportSize.width + 1, ...runs.map(({ unit }) => unit.width));
  const widest = Math.max(narrowest, runs.reduce((sum, { unit, count }) => sum + unit.width * count, 0));
  const longestPipe = (catalog.fluidSegmentLimit ?? Infinity) - MOST_EDGE_COLUMNS;
  const unitTiles = runs.reduce((sum, { unit, count }) => sum + unit.width * unit.height * count, 0);
  const lay = (innerWidth: number, roboports: number, largest = Infinity) => {
    // No packing is smaller than its units, each roboport with its pole column, and one band. For a large factory most of the thousands of widths end here.
    const bandTiles = Math.max(innerWidth, roboports * (roboportSize.width + 1)) * roboportSize.height;
    if (unitTiles + bandTiles > largest) return undefined;
    return arrange(runs, longestPipe, innerWidth, roboports, roboportSize, radius, intakeItems, outtakeItems, largest);
  };
  const need = (geometry: Geometry) => fleetNeed(deliveries(geometry, catalog), roboportCenters(geometry, roboportSize), rates, roboport.roboport);
  /** Smallest rectangle first, then the squarer one, then the narrower one. */
  const better = (a: Geometry, b: Geometry | undefined) => !b || a.width * a.height < b.width * b.height
    || (a.width * a.height === b.width * b.height && Math.abs(a.width - a.height) < Math.abs(b.width - b.height));
  /** The `count` best shelf widths for a number of roboports; a factory is at least one shelf and one band high. */
  const bestWidths = (roboports: number, count: number): Array<{ innerWidth: number; geometry: Geometry }> => {
    const ranked: Array<{ innerWidth: number; geometry: Geometry }> = [];
    const lowest = Math.min(...runs.map(({ unit }) => unit.height)) + roboportSize.height;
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
      description: plainWords([
        ...flowLines({ bring: [...named(flows.raw), ...pipedFlows('in')], get: named(flows.out), surplus: pipedFlows('out') }),
        `${machines.map(({ machineId, count, recipeId }) => `${count} × ${machineId} (${recipeId})`).join(', ')}.`,
        `${geometry.roboports.length} × ${roboport.id}, ${robotCount} × ${robot.id} at ${round(rates.tilesPerSecond)} tiles/s and ${rates.payload} per trip.`,
        `In on the west edge: ${raw || 'only fluids'}. Out on the east edge: ${out}.`,
        `Peak power ${round((machineKW + inserterKW + roboportKW) / 1000)} MW.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n'), catalog)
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

/** Three decimals, or three digits of a small rate: it must not read as zero. */
const round = (value: number) => Number(value < 0.01 ? value.toPrecision(3) : value.toFixed(3));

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

/** Refuses a plan that would keep the caller busy for minutes, before anything is placed. */
function checkMachineCount(counts: readonly number[]): void {
  const count = counts.reduce((sum, own) => sum + own, 0);
  if (!(count <= mostRobotMachines)) throw new RobotRequestError('ROBOTS_TOO_LARGE', `The plan needs ${count} machines, a robot factory takes at most ${mostRobotMachines}`);
}

/** A refusal about one item; `params` are catalog IDs for the UI to put into its own words. */
class RobotItemError extends RobotRequestError {
  constructor(code: string, message: string, readonly params: Readonly<Record<string, string>>) {
    super(code, message);
  }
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
      if (toNodeId === 'FINAL_OUTPUT') {
        throw new RobotItemError('ROBOTS_FINAL_CONSUMED', `${itemId} is both a product and an ingredient: the outtake would starve the machines that use it`, { item: itemId });
      }
      // Nobody asked for it: recycled scrap gives more gears than the plan turns into plates. Left inside, they would fill the chests.
      // Brought ready, what is made from it frees it; a target cannot be brought, but the other ingredients that hold it back can.
      const targets = new Set(graph.edges.flatMap((edge) => (edge.toNodeId === 'FINAL_OUTPUT' ? [edge.itemId] : [])));
      const given = new Set([...targets, ...graph.rawInputs.map((input) => input.itemId), itemId]);
      const bring = new Set(graph.nodes.filter(({ inputs }) => inputs.some((input) => input.itemId === itemId))
        .flatMap(({ inputs, outputs }) => solid(outputs.some((output) => targets.has(output.itemId)) ? inputs : outputs))
        .flatMap((entry) => (given.has(entry.itemId) ? [] : [entry.itemId])));
      // Another target's leftovers: nothing brought would use them up.
      if (!bring.size) throw new RobotItemError('ROBOTS_SURPLUS_SPLIT', `${itemId} is left over from one target, but another one uses it: build them separately`, { item: itemId });
      const list = [...bring].join(', ');
      throw new RobotItemError('ROBOTS_SURPLUS_CONSUMED', `${itemId} is left over, but the factory also uses it: the outtake would starve those machines; bring from outside ${list}`, { item: itemId, bring: list });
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
function packPipedShelves(runs: readonly UnitRun[], innerWidth: number, longestPipe: number): Shelf[] {
  const shelves: Array<Shelf & { first: number; key: string }> = [];
  const put = ({ unit, count }: UnitRun, first: number) => {
    const { pins } = unit.plan;
    const key = pins.length ? `${unit.height} ${lanesKey(pins)}` : '';
    const limit = key ? Math.min(innerWidth, longestPipe) : innerWidth;
    for (let at = 0, placed = 0; placed < count; at++) {
      const shelf = shelves[at];
      if (shelf) placed += !key || shelf.key === key ? fillShelf(shelf, unit, count - placed, limit) : 0;
      else {
        const fresh = { runs: [], width: 0, height: 0, pins, first: first + placed, key };
        shelves.push(fresh);
        placed += fillShelf(fresh, unit, count - placed, limit);
      }
    }
  };
  let first = 0;
  const starts = runs.map(({ count }) => (first += count) - count);
  runs.forEach((run, index) => run.unit.plan.pins.length && put(run, starts[index]!));
  runs.forEach((run, index) => run.unit.plan.pins.length || put(run, starts[index]!));
  return shelves.sort((a, b) => a.first - b.first).map(({ runs: own, width, height, pins }) => {
    const below = lanesOn(pins, 'bottom');
    // One free row keeps the pipes below a shelf off those above the next one.
    return { runs: own, width, height: lanesOn(pins, 'top') + height + (below && below + 1), pins };
  });
}

/** Units in order, row by row: a shelf takes units while they fit its width. */
function packShelves(runs: readonly UnitRun[], innerWidth: number, longestPipe: number): Shelf[] {
  if (runs.some(({ unit }) => unit.plan.pins.length)) return packPipedShelves(runs, innerWidth, longestPipe);
  const shelves: Shelf[] = [];
  for (const { unit, count } of runs) {
    for (let placed = 0; placed < count;) {
      const last = shelves.at(-1);
      placed += last ? fillShelf(last, unit, count - placed, innerWidth) : 0;
      if (placed < count) shelves.push({ runs: [], width: 0, height: 0, pins: [] });
    }
  }
  return shelves;
}

/** Puts up to `count` units at the end of a shelf and says how many: as many as fit `limit`, and at least one on an empty shelf. */
function fillShelf(shelf: Shelf, unit: Unit, count: number, limit: number): number {
  const fitting = Math.min(count, Math.max(shelf.width ? 0 : 1, Math.floor((limit - shelf.width) / unit.width)));
  if (fitting <= 0) return 0;
  shelf.runs.push({ unit, count: fitting, dx: shelf.width });
  shelf.width += fitting * unit.width;
  shelf.height = Math.max(shelf.height, unit.height);
  return fitting;
}

/** Units of a shelf one by one. */
const shelfUnits = ({ runs }: Shelf) => runs.flatMap(({ unit, count, dx }) => Array.from({ length: count }, (_, index) => ({ unit, dx: dx + index * unit.width })));

/**
 * Shelves grouped around bands of roboports: each deck takes as many shelves above and below its band as the logistic
 * radius reaches from the band's middle (chests stand in the two top rows of a shelf), split as evenly as it allows.
 */
function planDecks(shelves: readonly Shelf[], bandHeight: number, radius: number): Deck[] | undefined {
  const decks: Deck[] = [];
  for (let index = 0; index < shelves.length;) {
    const rest = shelves.length - index;
    // Shelves above: the deck's top chest row is within reach of the band's middle.
    let aboveMax = 0;
    for (let height = 0; aboveMax < rest; aboveMax++) {
      const shelf = shelves[index + aboveMax]!;
      if (height + shelf.height + bandHeight / 2 - 0.5 > radius + robotEpsilon) break;
      height += shelf.height;
    }
    // Shelves below: the second row of the lowest shelf is within reach.
    let belowMax = 0;
    for (let height = 0; belowMax < rest; belowMax++) {
      const shelf = shelves[index + belowMax]!;
      if (bandHeight / 2 + height + lanesOn(shelf.pins, 'top') + 1.5 > radius + robotEpsilon) break;
      height += shelf.height;
    }
    const total = Math.min(rest, aboveMax + belowMax);
    if (total === 0) return undefined;
    let above = Math.min(aboveMax, Math.ceil(total / 2));
    if (total - above > belowMax) above = total - belowMax;
    decks.push({ above: shelves.slice(index, index + above), below: shelves.slice(index + above, index + total) });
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

/** Items of the chests of one edge, one entry per chest. */
type EdgeItems = ReadonlyArray<{ itemId: string; ratePerSecond: number }>;

/** A value that is worked out when somebody asks, and then kept. */
function once<Value>(work: () => Value): () => Value {
  let known: { value: Value } | undefined;
  return () => (known ??= { value: work() }).value;
}

/** Units of the shelves, `left` columns in; `tops` are the top edges of the shelves. */
function placeUnits(shelves: readonly Shelf[], tops: readonly number[], left: number): PlacedUnit[] {
  return shelves.flatMap((shelf, index) => shelfUnits(shelf).map(({ unit, dx }) => ({ ...unit, tx: left + dx, ty: tops[index]! + lanesOn(shelf.pins, 'top') })));
}

/** Rows of pipe of one shelf. */
function shelfPipes(shelf: Shelf, shelfTop: number, firstColumn: number): PipeRow[] {
  const top = shelfTop + lanesOn(shelf.pins, 'top');
  const units = shelf.pins.length ? shelfUnits(shelf) : [];
  return shelf.pins.map((pin) => {
    const at = units.flatMap(({ unit, dx }) => {
      const own = unit.plan.pins.find(({ side, lane }) => side === pin.side && lane === pin.lane);
      if (!own) return [];
      const left = firstColumn + dx;
      const row = own.side === 'top' ? top - 1 : top + unit.plan.size.height;
      return [left, ...(unit.machines === 2 ? [left + unit.plan.size.width + 3] : [])].map((tx) => ({ tx: tx + own.dx, ty: row }));
    });
    const ratePerSecond = units.reduce((sum, { unit: { plan, machines } }) => sum + (pin.role === 'input' ? plan.node.inputs : plan.node.outputs)
      .reduce((own, { itemId, ratePerSec }) => own + (itemId === pin.itemId && plan.pins.length ? ratePerSec * machines / plan.count : 0), 0), 0);
    const unitHeight = Math.max(...units.filter(({ unit }) => unit.plan.pins.length).map(({ unit }) => unit.plan.size.height));
    return { ty: pin.side === 'top' ? top - 1 - pin.lane : top + unitHeight + pin.lane, pin, at, ratePerSecond };
  });
}

/**
 * Places shelves, bands and edge chests for one shelf width. Each band gets the fewest roboports whose areas reach both
 * edges, or its share of `wanted` if that is more, in as many rows as they need; every chest must lie in a roboport's area
 * and every roboport must join one network. Nothing for a layout of more than `largest` tiles: more columns for the edge chests only widen it. Edge chests take the rows nearest to a band first.
 */
function arrange(
  runs: readonly UnitRun[], longestPipe: number, innerWidth: number, wanted: number, roboportSize: { width: number; height: number }, radius: number,
  intakeItems: EdgeItems, outtakeItems: EdgeItems, largest: number
): Geometry | undefined {
  const capacity = Math.floor(innerWidth / (roboportSize.width + 1));
  if (capacity < 1) return undefined;
  const shelves = packShelves(runs, innerWidth, longestPipe);
  const shelvesHeight = shelves.reduce((sum, { height }) => sum + height, 0);
  /** The bands tried last: whether their roboports reach every chest, and the edges with room for their own chests. */
  let found: { rows: number; count: number; reachesAll: () => boolean; intake: boolean; outtake: boolean } | undefined;
  for (let intakeColumns = 1, outtakeColumns = outtakeItems.length ? 1 : 0; intakeColumns + outtakeColumns <= MOST_EDGE_COLUMNS;) {
    const width = intakeColumns + innerWidth + outtakeColumns;
    // Too many tiles even with one band of one row.
    if (width * (shelvesHeight + roboportSize.height) > largest) return undefined;
    /** The fewest roboports in a row whose areas reach both edges, or 0. */
    const perRow = once(() => {
      // Areas side by side from edge to edge: no smaller number can reach.
      for (let count = Math.max(1, Math.ceil((width - 1) / (2 * radius) - 1)); count <= capacity; count++) {
        const lefts = spreadRoboports(count, intakeColumns, innerWidth, roboportSize.width)!;
        const toMiddle = roboportSize.width / 2 - 0.5;
        if (lefts[0]! + toMiddle <= radius + robotEpsilon && width - 1 - (lefts.at(-1)! + toMiddle) <= radius + robotEpsilon
          && lefts.every((left, index) => index === 0 || left - lefts[index - 1]! <= 2 * radius + robotEpsilon)) return count;
      }
      return 0;
    });
    // So many always reach: one tile is left for the rounding of their places. The exact number is needed only below it.
    const reach = radius - Math.max(intakeColumns, outtakeColumns) - 1;
    const enough = reach > 0 ? Math.ceil(innerWidth / (2 * reach)) : Infinity;
    if (enough > capacity && !perRow()) return undefined;
    // Thicker bands reach fewer shelves, so more decks share the roboports: rows grow until they hold every band's share.
    let rows = 1;
    let count: number;
    let decks: Deck[] | undefined;
    for (;;) {
      decks = planDecks(shelves, rows * roboportSize.height, radius);
      if (!decks) return undefined;
      count = Math.ceil(wanted / decks.length - robotEpsilon);
      if (count < enough) count = Math.max(perRow(), count);
      if (Math.ceil(count / capacity) <= rows) break;
      rows = Math.ceil(count / capacity);
    }
    const bandHeight = rows * roboportSize.height;
    const height = shelvesHeight + decks.length * bandHeight;
    if (width * height > largest) return undefined;

    /** Top edge of each shelf and of each band. */
    const tops: number[] = [];
    const bands: number[] = [];
    let ty = 0;
    const stack = (shelf: Shelf) => {
      tops.push(ty);
      ty += shelf.height;
    };
    for (const { above, below } of decks) {
      above.forEach(stack);
      bands.push(ty);
      ty += bandHeight;
      below.forEach(stack);
    }
    const firstColumn = intakeColumns;
    /** Rows of roboports from the top down; those with the same number stand in the same columns. */
    const portRows = once(() => {
      const spread = new Map<number, number[]>();
      return bands.flatMap((band) => Array.from({ length: rows }, (_, row) => {
        const inRow = Math.floor(count / rows) + Number(row < count % rows);
        const lefts = spread.get(inRow) ?? spreadRoboports(inRow, firstColumn, innerWidth, roboportSize.width)!;
        spread.set(inRow, lefts);
        return { ty: band + row * roboportSize.height, lefts };
      }));
    });
    const roboports = once(() => portRows().flatMap(({ ty: top, lefts }) => lefts.map((tx) => ({ tx, ty: top }))));
    // One more edge column moves machines and roboports together: what was found about the same bands still holds.
    if (found?.rows !== rows || found.count !== count) {
      if (found && !found.reachesAll()) return undefined;
      const reachesAll = once(() => {
        const unitChests = placeUnits(shelves, tops, firstColumn).flatMap((unit) => [requesterTile(unit), providerTile(unit)].map(({ tx, ty: top }) => center(tx, top)));
        const centers = roboports().map(({ tx, ty: top }) => center(tx, top, roboportSize.width, roboportSize.height));
        const gaps = robotNetworkGaps(unitChests, centers, radius);
        return !gaps.uncovered.length && !gaps.detached.length;
      });
      found = { rows, count, reachesAll, intake: false, outtake: false };
    }

    const edges = once(() => {
      const pipeRows = shelves.flatMap((shelf, index) => shelfPipes(shelf, tops[index]!, intakeColumns)).sort((a, b) => a.ty - b.ty);
      const piped = new Set(pipeRows.map((pipe) => pipe.ty));
      let nearest = 0;
      const toBand = Array.from({ length: height }, (_, row) => {
        const away = (band: number) => Math.abs(row + 0.5 - (bands[band]! + bandHeight / 2));
        while (nearest + 1 < bands.length && away(nearest + 1) <= away(nearest)) nearest++;
        return away(nearest);
      });
      const edge = (items: EdgeItems, columns: number[]) => {
        const free = columns.flatMap((tx) => {
          // Only the roboports near the edge matter here, and a large factory has thousands of others.
          const covering = new Map<number[], boolean>();
          const isCovered = new Set<number>();
          for (const { ty: top, lefts } of portRows()) {
            if (!covering.has(lefts)) covering.set(lefts, lefts.some((left) => Math.abs(left + roboportSize.width / 2 - (tx + 0.5)) <= radius + robotEpsilon));
            if (!covering.get(lefts)) continue;
            const middle = top + roboportSize.height / 2 - 0.5;
            for (let row = Math.max(0, Math.ceil(middle - radius - robotEpsilon)); row < height && row <= middle + radius + robotEpsilon; row++) isCovered.add(row);
          }
          return [...isCovered].filter((row) => !piped.has(row)).map((row) => ({ tx, ty: row }));
        }).sort((a, b) => toBand[a.ty]! - toBand[b.ty]! || a.tx - b.tx || a.ty - b.ty);
        if (free.length < items.length) return undefined;
        // Chests of one item stay together, in row order.
        const taken = free.slice(0, items.length).sort((a, b) => b.tx - a.tx || a.ty - b.ty);
        return items.map((item, index) => ({ ...taken[index]!, ...item }));
      };
      return {
        pipeRows,
        intake: once(() => edge(intakeItems, Array.from({ length: intakeColumns }, (_, index) => index))),
        outtake: once(() => edge(outtakeItems, Array.from({ length: outtakeColumns }, (_, index) => width - 1 - index)))
      };
    });
    found.intake ||= intakeColumns * height >= intakeItems.length && !!edges().intake();
    found.outtake ||= outtakeColumns * height >= outtakeItems.length && !!edges().outtake();
    if (!found.intake) intakeColumns++;
    if (!found.outtake) outtakeColumns++;
    if (!found.intake || !found.outtake) continue;
    if (!found.reachesAll()) return undefined;
    const { pipeRows, intake, outtake } = edges();
    return {
      width, height, intakeColumns, outtakeColumns, units: placeUnits(shelves, tops, intakeColumns), pipeRows, roboports: roboports(),
      bands: bands.length, intake: intake()!, outtake: outtake()!
    };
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
    void (found.get(itemId) ?? found.set(itemId, []).get(itemId)!).push({ ...center(tile.tx, tile.ty), weight });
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
    if (chest) requests.set(chest.id, requestSection(unitRequests(unit, catalog).map(({ itemId, ratePerSecond, perCraft }) => ({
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
    requests.set(entity.id, requestSection([{ itemId: chest.itemId, count }]));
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

/** Poles by squares with sides of one wire, so those a wire reaches stand in the nine squares around a tile. */
class PoleSquares {
  private readonly squares = new Map<number, PlacedEntity[]>();
  private readonly columns: number;

  constructor(private readonly side: number, width: number) {
    this.columns = Math.ceil(width / side);
  }

  add(pole: PlacedEntity): void {
    const key = Math.floor(pole.ty / this.side) * this.columns + Math.floor(pole.tx / this.side);
    (this.squares.get(key) ?? this.squares.set(key, []).get(key)!).push(pole);
  }

  /** Poles of the squares at most `span` rows and columns away. */
  around({ tx, ty }: Tile, span: number): PlacedEntity[] {
    const row = Math.floor(ty / this.side);
    const column = Math.floor(tx / this.side);
    const found: PlacedEntity[] = [];
    for (let y = row - span; y <= row + span; y++) {
      for (let x = Math.max(0, column - span); x <= Math.min(this.columns - 1, column + span); x++) {
        for (const pole of this.squares.get(y * this.columns + x) ?? []) found.push(pole);
      }
    }
    return found;
  }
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
  const placed = new PoleSquares(Math.max(1, reach), width);
  for (const own of poles) placed.add(own);
  /** Poles that wires join to the first one. */
  const joined = new Set<PlacedEntity>();
  const join = (starts: readonly PlacedEntity[]) => {
    const queue = [...starts];
    for (const start of starts) joined.add(start);
    for (const from of queue) {
      for (const other of placed.around(from, 1)) {
        if (joined.has(other) || !near(from, other)) continue;
        joined.add(other);
        queue.push(other);
      }
    }
  };
  join(poles.slice(0, 1));
  while (joined.size < poles.length) {
    const isNearOther = (tile: Tile) => placed.around(tile, 1).some((other) => !joined.has(other) && near(tile, other));
    const canPlace = (tile: Tile) => grid.canPlace(pole.id, tile.tx, tile.ty, 'N');
    // One new pole is enough only beside a pole with another group within two wires: such poles are few, so they are asked first.
    const close = [...joined].filter((own) => placed.around(own, 2).some((other) => !joined.has(other)));
    const path = shortestChain(close, isNearOther, near, reach, width, height, canPlace, 1)
      ?? shortestChain([...joined], isNearOther, near, reach, width, height, canPlace);
    if (!path) return `${pole.id} wires cannot join the poles over free tiles`;
    const added = path.map((tile) => grid.place({ prototypeId: pole.id, ...tile, dir: 'N' }));
    for (const own of added) {
      poles.push(own);
      placed.add(own);
    }
    join(added);
  }
  // Kruskal over pairs in reach, shortest first; ties go to the lower ids.
  const pairs: Array<{ a: PlacedEntity; b: PlacedEntity; length: number }> = [];
  for (const a of poles) {
    for (const b of placed.around(a, 1)) if (a.id < b.id && near(a, b)) pairs.push({ a, b, length: (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2 });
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
 * The shortest chain of at most `longest` new poles on free tiles from a pole of `from` to a tile near another group, by wire
 * hops. Ties go to the tile that comes first in row order, so the result depends only on the layout.
 */
function shortestChain(
  from: readonly PlacedEntity[], isNearOther: (tile: Tile) => boolean, near: (a: Tile, b: Tile) => boolean, reach: number,
  width: number, height: number, canPlace: (tile: Tile) => boolean, longest = Infinity
): Tile[] | undefined {
  const order = (a: Tile, b: Tile) => a.ty - b.ty || a.tx - b.tx;
  const span = Math.floor(reach);
  const parents = new Map<string, Tile | undefined>();
  let frontier: Tile[] = [...from].sort(order).map(({ tx, ty }) => ({ tx, ty }));
  const starts = new Set(frontier.map(({ tx, ty }) => `${tx},${ty}`));
  for (let length = 1; frontier.length && length <= longest; length++) {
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
      if (!isNearOther(tile)) continue;
      const path: Tile[] = [];
      for (let step: Tile | undefined = tile; step; step = parents.get(`${step.tx},${step.ty}`)) path.push(step);
      return path.reverse();
    }
    frontier = next;
  }
  return undefined;
}

/** Whether a point lies in the area of some roboport. Points come side by side, so the one that covered the last point is asked first. */
function areaTest(roboports: readonly Point[], radius: number, squares: RoboportSquares): (point: Point) => boolean {
  let last: Point | undefined;
  return (point) => {
    if (last && inLogisticArea(last, radius, point)) return true;
    last = undefined;
    for (const { ports } of squares.around(squares.at(point), 1)) {
      const index = ports.find((port) => inLogisticArea(roboports[port]!, radius, point));
      if (index !== undefined) return !!(last = roboports[index]);
    }
    return false;
  };
}

/** Every chest of the factory lies in a roboport's area and every roboport joins the network of the first one. */
export function robotNetworkGaps(chests: readonly Point[], roboports: readonly Point[], radius: number): { uncovered: number[]; detached: number[] } {
  const squares = new RoboportSquares(roboports, radius);
  const isCovered = areaTest(roboports, radius, squares);
  const uncovered = chests.flatMap((chest, index) => (isCovered(chest) ? [] : [index]));
  const queue = squares.all.slice(0, 1);
  const joined = new Set(queue);
  for (const from of queue) {
    for (const square of squares.around(from, 2)) {
      if (joined.has(square) || !from.ports.some((a) => square.ports.some((b) => roboportsJoin(roboports[a]!, roboports[b]!, radius)))) continue;
      joined.add(square);
      queue.push(square);
    }
  }
  const detached = squares.all.filter((square) => !joined.has(square)).flatMap(({ ports }) => ports);
  return { uncovered, detached: detached.sort((a, b) => a - b) };
}
