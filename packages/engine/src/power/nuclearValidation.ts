import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { inserterEndpoints, tileKey } from '../grid/beltNetwork.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { buildFluidNetwork } from '../grid/fluidNetwork.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import type { LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import {
  ambientHeatTemperatureC, discoverNuclearFuel, isFluidGenerator, isHeatExchanger, isNuclearReactor,
  rotatedHeatConnections, solveHeatTemperatures
} from './nuclearModel.js';
import type { HeatExchanger, HeatGraphEdge, HeatGraphNode, NuclearReactor } from './nuclearModel.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { isFluidPipe, rotatedBoxes, waterPerSteamUnit } from './steamModel.js';
import type { ShorePump, SteamGenerator } from './steamModel.js';

export interface NuclearValidationOptions {
  /** Net electric power the plant promises, MW. */
  plannedMW: number;
  /** Fuel item ID expected on input ports; auto-discovered from the reactor tech if omitted. */
  fuelItemId?: string;
  /** Spent-fuel item ID expected on output ports; auto-discovered from reprocessing tech if omitted. */
  spentFuelItemId?: string;
  /** The reactors burn ordinary fuel and leave nothing behind (heating towers): fuel is counted from their burner power. */
  noSpentFuel?: boolean;
}

/** Codes of the general stamp rules that nuclear validation answers itself (non-recipe reactor spent-fuel outputs). */
export const nuclearReplacedIssueCodes: readonly string[] = ['LANE_OUTPUT_SHORTFALL'];

const tolerance = 1e-6;
const tempToleranceC = 1e-3;

interface FluidPart {
  entity: PlacedEntity;
  kind: 'cold' | 'hot' | 'conduit';
}

export interface NuclearThermalReport {
  temperatures: Map<number, number>;
  minExchangerTempC: number;
  reactorThermalMW: number;
}

/** True when the blueprint contains any thermal reactor or heat-powered exchanger. */
export function isNuclearPowerPlant(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
  return bp.entities.some((entity) => {
    const proto = catalog.getEntity(entity.prototypeId);
    return isNuclearReactor(proto) || isHeatExchanger(proto);
  });
}

function opensTowards(prototype: EntityPrototype, entity: PlacedEntity, side: CardinalDir): boolean {
  return isFluidPipe(prototype) || entity.dir === side;
}

/**
 * Checks whether two placed entities share a flush-aligned orthogonal border (required for Factorio reactor neighbor bonus).
 */
function areFlushNeighbors(
  a: PlacedEntity,
  sa: { width: number; height: number },
  b: PlacedEntity,
  sb: { width: number; height: number }
): boolean {
  if (a.tx === b.tx && sa.width === sb.width && (a.ty + sa.height === b.ty || b.ty + sb.height === a.ty)) return true;
  if (a.ty === b.ty && sa.height === sb.height && (a.tx + sa.width === b.tx || b.tx + sb.width === a.tx)) return true;
  return false;
}

/**
 * Validates a nuclear power plant blueprint against Factorio 2.0/2.1.25 physics:
 * - Reactor fuel-in belt/inserter supply and spent-fuel-out belt/inserter removal (no burnt-inventory deadlock).
 * - Flush-aligned orthogonal neighbor bonus among active fueled+drained reactors.
 * - Heat connection graph connectivity from active reactors to every heat exchanger.
 * - Steady-state thermal conduction temperature drop (ΔT = 1 + P / 15 °C per pipe) keeping every exchanger >= 500°C.
 * - Cold fluid supply (1:10 water:steam ratio), hot fluid separation (no water/steam mixing), and 320x320 fluid segment limits.
 * - Turbine steam balance, electric pole coverage, and net electric output >= plannedMW + own inserter draw.
 */
export function validateNuclearPlant(
  bp: SpatialBlueprintIR,
  catalog: IGameDataCatalog,
  options: NuclearValidationOptions
): ValidationIssue[] {
  return analyseNuclearPlant(bp, catalog, options).issues;
}

/** Runs full nuclear validation and also returns solved steady-state heat temperatures. */
export function analyseNuclearPlant(
  bp: SpatialBlueprintIR,
  catalog: IGameDataCatalog,
  options: NuclearValidationOptions
): { issues: ValidationIssue[]; thermal: NuclearThermalReport } {
  const issues: ValidationIssue[] = [];
  const report = (code: string, message: string, entity?: PlacedEntity, severity: ValidationIssue['severity'] = 'error') => {
    issues.push({
      code,
      message,
      severity,
      blockId: bp.id,
      ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
  };

  const prototypes = new Map(bp.entities.map((entity) => [entity.id, catalog.getEntity(entity.prototypeId)]));
  const reactors: Array<{ entity: PlacedEntity; prototype: NuclearReactor }> = [];
  const exchangers: Array<{ entity: PlacedEntity; prototype: HeatExchanger }> = [];
  const generators: Array<{ entity: PlacedEntity; prototype: SteamGenerator }> = [];
  const pumps: Array<{ entity: PlacedEntity; prototype: ShorePump }> = [];
  const heatEntities: Array<{ entity: PlacedEntity; prototype: EntityPrototype }> = [];

  for (const entity of bp.entities) {
    const prototype = prototypes.get(entity.id)!;
    if (prototype.heat) heatEntities.push({ entity, prototype });
    if (isNuclearReactor(prototype)) reactors.push({ entity, prototype });
    else if (isHeatExchanger(prototype)) exchangers.push({ entity, prototype });
    else if (isFluidGenerator(prototype)) generators.push({ entity, prototype });
    else if (prototype.offshorePump) pumps.push({ entity, prototype: prototype as ShorePump });
  }

  if (!generators.length) report('POWER_OUTPUT_SHORTFALL', 'The blueprint has no generator');
  if (!reactors.length) report('POWER_OUTPUT_SHORTFALL', 'The blueprint has no reactor');

  const discovered = reactors[0] ? discoverNuclearFuel(catalog, reactors[0].prototype) : undefined;
  const fuelItemId = options.fuelItemId ?? discovered?.fuelItemId;
  const spentFuelItemId = options.spentFuelItemId ?? discovered?.spentFuelItemId;
  const fuelMJ = fuelItemId ? (catalog.getFuelValueMJ?.(fuelItemId) ?? 0) : 0;
  if (!(fuelMJ > 0)) report('POWER_FUEL_MISSING', `${fuelItemId ?? 'reactor fuel'} has no fuel value in the catalog`);

  // Tile occupancy map and belt lane graph for fuel-in and spent-fuel-out reachability.
  const tiles = new Map<string, PlacedEntity>();
  for (const entity of bp.entities) {
    const { width, height } = getEntityFootprint(prototypes.get(entity.id)!, entity.dir);
    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
  }
  const lanes = buildLaneNetwork(bp, catalog);
  const outgoingLanes = new Map<LaneNode, LaneNode[]>();
  const incomingLanes = new Map<LaneNode, LaneNode[]>();
  for (const edge of lanes.edges) {
    const out = outgoingLanes.get(edge.from) ?? [];
    out.push(edge.to);
    outgoingLanes.set(edge.from, out);
    const inc = incomingLanes.get(edge.to) ?? [];
    inc.push(edge.from);
    incomingLanes.set(edge.to, inc);
  }
  const portNode = (port: SpatialBlueprintIR['inputs'][number]) => {
    if (port.isFluid || port.offsetTile === undefined) return undefined;
    const tx = port.side === 'left' ? 0 : port.side === 'right' ? bp.width - 1 : port.offsetTile;
    const ty = port.side === 'top' ? 0 : port.side === 'bottom' ? bp.height - 1 : port.offsetTile;
    return lanes.byTile.get(lanes.tileKey(tx, ty));
  };

  // Forward BFS from fuel input ports.
  const fuelPorts = bp.inputs.filter(({ itemId, isFluid }) => !isFluid && (!fuelItemId || itemId === fuelItemId));
  const fedEntities = new Set<number>();
  {
    const visited = new Set<LaneNode>();
    const queue = fuelPorts.map(portNode).filter((node): node is LaneNode => !!node);
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head]!;
      if (visited.has(node)) continue;
      visited.add(node);
      fedEntities.add(node.entity.id);
      for (const next of outgoingLanes.get(node) ?? []) queue.push(next);
    }
  }

  // Backward BFS from spent-fuel output ports.
  const spentPorts = bp.outputs.filter(({ itemId, isFluid }) => !isFluid && (!spentFuelItemId || itemId === spentFuelItemId));
  const drainEntities = new Set<number>();
  {
    const visited = new Set<LaneNode>();
    const queue = spentPorts.map(portNode).filter((node): node is LaneNode => !!node);
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head]!;
      if (visited.has(node)) continue;
      visited.add(node);
      drainEntities.add(node.entity.id);
      for (const prev of incomingLanes.get(node) ?? []) queue.push(prev);
    }
  }

  const reactorIds = new Set(reactors.map(({ entity }) => entity.id));
  const fuelArms = new Map<number, number>();
  const drainArms = new Map<number, number>();
  for (const entity of bp.entities) {
    const prototype = prototypes.get(entity.id)!;
    if (prototype.beltItemsPerSecond === undefined) continue;
    const [pickup, drop] = inserterEndpoints(entity, tiles);
    if (!pickup || !drop) continue;
    const rate = prototype.beltItemsPerSecond ?? 0;
    if (reactorIds.has(drop.id) && fedEntities.has(pickup.id)) {
      fuelArms.set(drop.id, (fuelArms.get(drop.id) ?? 0) + rate);
    }
    if (reactorIds.has(pickup.id) && drainEntities.has(drop.id)) {
      drainArms.set(pickup.id, (drainArms.get(pickup.id) ?? 0) + rate);
    }
  }

  // Check every reactor's fuel supply and spent-fuel removal.
  const activeReactors = new Map<number, { entity: PlacedEntity; prototype: NuclearReactor; thermalMW: number }>();
  let totalFuelNeed = 0;
  for (const { entity, prototype } of reactors) {
    const baseMW = prototype.powerSource.heatOutputKW / 1000;
    const neededRate = fuelMJ > 0 ? (options.noSpentFuel ? (prototype.burnerPowerKW ?? 0) / 1000 : baseMW) / fuelMJ : 0;
    totalFuelNeed += neededRate;
    const supplied = fuelArms.get(entity.id) ?? 0;
    const drained = drainArms.get(entity.id) ?? 0;
    let ok = true;
    if (!(supplied > 0) || (fuelMJ > 0 && supplied + tolerance < neededRate)) {
      report('POWER_FUEL_MISSING', `Reactor #${entity.id} has no arm feeding ${fuelItemId ?? 'fuel'} from a supplied belt`, entity);
      ok = false;
    }
    if (options.noSpentFuel) {
      // Nothing to take out.
    } else if (!(drained > 0) || (fuelMJ > 0 && drained + tolerance < neededRate)) {
      report('POWER_SPENT_FUEL_BLOCKED', `Reactor #${entity.id} has no arm removing spent fuel to an output port`, entity);
      ok = false;
    }
    if (ok && fuelMJ > 0) activeReactors.set(entity.id, { entity, prototype, thermalMW: baseMW });
  }

  if (fuelMJ > 0 && reactors.length) {
    const suppliedPorts = fuelPorts.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    if (suppliedPorts + tolerance < totalFuelNeed) {
      report('POWER_FUEL_SHORTFALL',
        `${reactors.length} reactors burn ${totalFuelNeed.toFixed(4)} ${fuelItemId}/s, input ports bring ${suppliedPorts.toFixed(4)}`);
    }
    const drainedPorts = spentPorts.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    if (!options.noSpentFuel && drainedPorts + tolerance < totalFuelNeed) {
      report('POWER_SPENT_FUEL_SHORTFALL',
        `${reactors.length} reactors produce ${totalFuelNeed.toFixed(4)} ${spentFuelItemId ?? 'spent-fuel'}/s, output ports carry ${drainedPorts.toFixed(4)}`);
    }
  }

  // Neighbor bonus among active fueled+drained flush-aligned reactors.
  const activeList = [...activeReactors.values()];
  const activeSizes = new Map(activeList.map(({ entity, prototype }) => [entity.id, getEntityFootprint(prototype, entity.dir)]));
  let totalReactorThermalMW = 0;
  for (let i = 0; i < activeList.length; i++) {
    const a = activeList[i]!;
    let neighbors = 0;
    for (let j = 0; j < activeList.length; j++) {
      if (i === j) continue;
      const b = activeList[j]!;
      if (areFlushNeighbors(a.entity, activeSizes.get(a.entity.id)!, b.entity, activeSizes.get(b.entity.id)!)) neighbors++;
    }
    a.thermalMW = (a.prototype.powerSource.heatOutputKW / 1000) * (1 + a.prototype.powerSource.neighbourBonus * neighbors);
    totalReactorThermalMW += a.thermalMW;
  }

  // Fluid network: union-find joining pipe networks and all touching fluid boxes of exchangers, generators, pumps.
  const fluidParent = new Map<FluidPart, FluidPart>();
  const findFluid = (part: FluidPart): FluidPart => {
    let root = part;
    while (fluidParent.get(root) !== root) root = fluidParent.get(root)!;
    fluidParent.set(part, root);
    return root;
  };
  const joinFluid = (a: FluidPart, b: FluidPart) => fluidParent.set(findFluid(a), findFluid(b));
  const addFluid = (part: FluidPart) => {
    fluidParent.set(part, part);
    return part;
  };

  const { nodes: pipeNodes } = buildFluidNetwork(bp, catalog);
  const pipeParts = new Map(pipeNodes.map((node) => [node, addFluid({ entity: node.entity, kind: 'conduit' })]));
  for (const [node, part] of pipeParts) {
    for (const next of [...node.forward, ...node.backward]) joinFluid(part, pipeParts.get(next)!);
  }
  const pipeAt = new Map(pipeNodes.map((node) => [tileKey(node.entity.tx, node.entity.ty), node]));
  const fluidContacts = new Map<string, FluidPart>();
  const fluidPartsOf = new Map<number, { cold?: FluidPart; hot?: FluidPart }>();

  for (const { entity, prototype } of [...exchangers, ...generators, ...pumps]) {
    const own: { cold?: FluidPart; hot?: FluidPart } = {};
    fluidPartsOf.set(entity.id, own);
    for (const box of rotatedBoxes(prototype, entity.dir)) {
      const kind = prototype.powerSource?.kind === 'fluid-generator'
        || (prototype.powerSource?.kind === 'fluid-heater' && box.role === 'output')
        ? 'hot' : 'cold';
      const part = own[kind] ?? addFluid({ entity, kind });
      own[kind] = part;
      const [dx, dy] = directionStep[box.side];
      const tx = entity.tx + box.dx + dx;
      const ty = entity.ty + box.dy + dy;
      const pipe = pipeAt.get(tileKey(tx, ty));
      if (pipe && opensTowards(prototypes.get(pipe.entity.id)!, pipe.entity, oppositeDirection[box.side])) {
        joinFluid(part, pipeParts.get(pipe)!);
      }
      const facing = fluidContacts.get(`${tileKey(entity.tx + box.dx, entity.ty + box.dy)}:${box.side}`);
      if (facing) joinFluid(part, facing);
      fluidContacts.set(`${tileKey(tx, ty)}:${oppositeDirection[box.side]}`, part);
    }
  }

  interface FluidSystem {
    exchangersCold: PlacedEntity[];
    exchangersHot: PlacedEntity[];
    generators: PlacedEntity[];
    pumpRate: number;
    left: number;
    top: number;
    right: number;
    bottom: number;
    sample: PlacedEntity;
  }
  const systems = new Map<FluidPart, FluidSystem>();
  const systemOf = (part: FluidPart) => {
    const root = findFluid(part);
    let sys = systems.get(root);
    if (!sys) {
      sys = {
        exchangersCold: [], exchangersHot: [], generators: [], pumpRate: 0,
        left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity, sample: part.entity
      };
      systems.set(root, sys);
    }
    return sys;
  };
  const includeBounds = (sys: FluidSystem, entity: PlacedEntity) => {
    const { width, height } = getEntityFootprint(prototypes.get(entity.id)!, entity.dir);
    sys.left = Math.min(sys.left, entity.tx);
    sys.top = Math.min(sys.top, entity.ty);
    sys.right = Math.max(sys.right, entity.tx + width);
    sys.bottom = Math.max(sys.bottom, entity.ty + height);
  };

  for (const part of fluidParent.keys()) includeBounds(systemOf(part), part.entity);
  for (const { entity } of exchangers) {
    const own = fluidPartsOf.get(entity.id)!;
    if (own.cold) systemOf(own.cold).exchangersCold.push(entity);
    if (own.hot) systemOf(own.hot).exchangersHot.push(entity);
  }
  for (const { entity } of generators) {
    const hot = fluidPartsOf.get(entity.id)?.hot;
    if (hot) systemOf(hot).generators.push(entity);
  }
  for (const { entity, prototype } of pumps) {
    const cold = fluidPartsOf.get(entity.id)?.cold;
    if (cold) systemOf(cold).pumpRate += prototype.fluidCapacity ?? 0;
  }

  const segmentLimit = catalog.fluidSegmentLimit;
  for (const sys of systems.values()) {
    if ((sys.exchangersCold.length || sys.pumpRate > 0) && (sys.exchangersHot.length || sys.generators.length)) {
      report('POWER_FLUID_MIXED', 'One fluid system mixes cold feed fluid with hot exchanger or generator fluid',
        sys.generators[0] ?? sys.exchangersHot[0]);
    }
    if (segmentLimit && sys.right > sys.left && (sys.right - sys.left > segmentLimit || sys.bottom - sys.top > segmentLimit)) {
      report('POWER_FLUID_SEGMENT',
        `Fluid segment spans ${sys.right - sys.left} × ${sys.bottom - sys.top} tiles (limit ${segmentLimit} × ${segmentLimit})`,
        sys.sample);
    }
  }

  // Cold water share per exchanger (Factorio 2.0 1:10 water:steam ratio).
  const exchangerById = new Map(exchangers.map((entry) => [entry.entity.id, entry]));
  const waterShare = new Map<number, number>();
  for (const sys of systems.values()) {
    if (!sys.exchangersCold.length) continue;
    const coldDemand = sys.exchangersCold.reduce((sum, entity) =>
      sum + exchangerById.get(entity.id)!.prototype.powerSource.outputFluidPerSecond * waterPerSteamUnit, 0);
    if (sys.pumpRate <= 0) {
      for (const entity of sys.exchangersCold) {
        report('POWER_WATER_DISCONNECTED', `Exchanger #${entity.id} has no cold fluid from a shore pump`, entity);
        waterShare.set(entity.id, 0);
      }
      continue;
    }
    const share = Math.min(1, sys.pumpRate / coldDemand);
    for (const entity of sys.exchangersCold) waterShare.set(entity.id, share);
  }

  // Build heat network graph from rotated heat connections.
  const heatIndex = new Map<number, number>();
  const sortedHeat = [...heatEntities].sort((a, b) => a.entity.id - b.entity.id);
  sortedHeat.forEach(({ entity }, index) => heatIndex.set(entity.id, index));

  const heatContacts = new Map<string, number>();
  const heatEdges: HeatGraphEdge[] = [];
  const heatAdj: number[][] = Array.from({ length: sortedHeat.length }, () => []);
  for (let idx = 0; idx < sortedHeat.length; idx++) {
    const { entity, prototype } = sortedHeat[idx]!;
    for (const conn of rotatedHeatConnections(prototype, entity.dir)) {
      const [dx, dy] = directionStep[conn.side];
      const hereKey = `${tileKey(entity.tx + conn.dx, entity.ty + conn.dy)}:${conn.side}`;
      const neighborKey = `${tileKey(entity.tx + conn.dx + dx, entity.ty + conn.dy + dy)}:${oppositeDirection[conn.side]}`;
      const other = heatContacts.get(hereKey);
      if (other !== undefined && other !== idx) {
        heatEdges.push({ u: other, v: idx });
        heatAdj[other]!.push(idx);
        heatAdj[idx]!.push(other);
      }
      heatContacts.set(neighborKey, idx);
    }
  }

  // Heat connected components: determine reactor thermal budget per component and check connectivity.
  const heatComp = new Int32Array(sortedHeat.length).fill(-1);
  const compReactorMW: number[] = [];
  const compExchangerMW: number[] = [];
  let compCount = 0;
  for (let start = 0; start < sortedHeat.length; start++) {
    if (heatComp[start] !== -1) continue;
    const compId = compCount++;
    let rMW = 0;
    let hxMW = 0;
    const queue = [start];
    heatComp[start] = compId;
    for (let head = 0; head < queue.length; head++) {
      const u = queue[head]!;
      const { entity, prototype } = sortedHeat[u]!;
      const active = activeReactors.get(entity.id);
      if (active) rMW += active.thermalMW;
      if (isHeatExchanger(prototype)) {
        hxMW += (prototype.powerSource.consumptionKW / 1000) * (waterShare.get(entity.id) ?? 0);
      }
      for (const v of heatAdj[u]!) {
        if (heatComp[v] !== -1) continue;
        heatComp[v] = compId;
        queue.push(v);
      }
    }
    compReactorMW.push(rMW);
    compExchangerMW.push(hxMW);
  }

  // Prepare steady-state thermal solver nodes: active reactors fixed at maxTemperature; watered exchangers draw their share.
  const solverNodes: HeatGraphNode[] = sortedHeat.map(({ entity, prototype }, idx) => {
    const heat = prototype.heat!;
    const active = activeReactors.has(entity.id);
    const compId = heatComp[idx]!;
    let demandMW = 0;
    if (isHeatExchanger(prototype) && compReactorMW[compId]! > 0) {
      const ws = waterShare.get(entity.id) ?? 0;
      const supplyScale = compExchangerMW[compId]! > tolerance ? Math.min(1, compReactorMW[compId]! / compExchangerMW[compId]!) : 1;
      demandMW = (prototype.powerSource.consumptionKW / 1000) * ws * supplyScale;
    }
    return {
      id: entity.id,
      isSource: active,
      maxTemperature: heat.maxTemperature,
      specificHeatMJ: heat.specificHeatMJ,
      maxTransferMW: heat.maxTransferMW,
      demandMW
    };
  });

  const temperatures = solveHeatTemperatures(solverNodes, heatEdges);

  // Evaluate each exchanger's thermal status and final operating share.
  const hotShare = new Map<number, number>();
  let minExchangerTempC = Infinity;
  for (const { entity, prototype } of exchangers) {
    const idx = heatIndex.get(entity.id)!;
    const compId = heatComp[idx]!;
    const rMW = compReactorMW[compId]!;
    if (!(rMW > 0)) {
      report('POWER_HEAT_DISCONNECTED', `Exchanger #${entity.id} is not connected to an active reactor`, entity);
      hotShare.set(entity.id, 0);
      minExchangerTempC = Math.min(minExchangerTempC, ambientHeatTemperatureC);
      continue;
    }
    const tempC = temperatures.get(entity.id) ?? ambientHeatTemperatureC;
    minExchangerTempC = Math.min(minExchangerTempC, tempC);
    const minTemp = prototype.heat.minWorkingTemperature ?? 500;
    if (tempC + tempToleranceC < minTemp) {
      report('POWER_HEAT_TEMPERATURE',
        `Exchanger #${entity.id} reaches only ${tempC.toFixed(1)}°C (needs ${minTemp}°C); heat path is too long or narrow`,
        entity);
      hotShare.set(entity.id, 0);
      continue;
    }
    const ws = waterShare.get(entity.id) ?? 0;
    const supplyScale = compExchangerMW[compId]! > tolerance ? Math.min(1, rMW / compExchangerMW[compId]!) : 1;
    hotShare.set(entity.id, ws * supplyScale);
  }
  if (!Number.isFinite(minExchangerTempC)) minExchangerTempC = ambientHeatTemperatureC;

  // Steam-to-electric balance and pole coverage on every generator.
  const poles = bp.entities.filter((entity) => prototypes.get(entity.id)!.category === 'power-pole');
  const onNetwork = (entity: PlacedEntity, prototype: EntityPrototype) =>
    poles.some((pole) => poleCoversEntity(prototypes.get(pole.id)!, pole, prototype, entity));
  const generatorById = new Map(generators.map((entry) => [entry.entity.id, entry]));

  let deliverableMW = 0;
  for (const sys of systems.values()) {
    if (!sys.generators.length) continue;
    let hotFluid = 0;
    let heatMW = 0;
    for (const entity of sys.exchangersHot) {
      const { prototype } = exchangerById.get(entity.id)!;
      const share = hotShare.get(entity.id) ?? 0;
      hotFluid += share * prototype.powerSource.outputFluidPerSecond;
      heatMW += share * (prototype.powerSource.consumptionKW / 1000);
    }
    if (!sys.exchangersHot.length) {
      for (const entity of sys.generators) {
        report('POWER_GENERATOR_DRY', `Generator #${entity.id} has no hot fluid from an exchanger`, entity);
      }
      continue;
    }
    let fluidLeft = hotFluid;
    for (const entity of sys.generators) {
      const { prototype } = generatorById.get(entity.id)!;
      if (!onNetwork(entity, prototype)) {
        report('POWER_GENERATOR_UNPOWERED', `Generator #${entity.id} is outside every pole supply area`, entity);
        continue;
      }
      const used = Math.min(fluidLeft, prototype.powerSource.fluidPerSecond);
      fluidLeft -= used;
      const { maxOutputKW, fluidPerSecond, effectivity } = prototype.powerSource;
      if (used > 0 && hotFluid > tolerance) {
        deliverableMW += used * Math.min(maxOutputKW / 1000 / fluidPerSecond, heatMW * effectivity / hotFluid);
      }
    }
  }

  const ownUseMW = bp.entities.reduce((sum, entity) => {
    const prototype = prototypes.get(entity.id)!;
    return sum + (prototype.energySourceType === 'electric' && prototype.category !== 'power-pole'
      ? (prototype.electricPowerKW ?? 0) / 1000 : 0);
  }, 0);

  if (deliverableMW - ownUseMW + tolerance < options.plannedMW) {
    report('POWER_OUTPUT_SHORTFALL',
      `The plant promises ${options.plannedMW.toFixed(3)} MW, its generators deliver ${deliverableMW.toFixed(3)} of which its own arms take up to ${ownUseMW.toFixed(4)}`);
  }

  return {
    issues,
    thermal: { temperatures, minExchangerTempC, reactorThermalMW: totalReactorThermalMW }
  };
}

/**
 * Default stamp validation plus nuclear validation. Replaces only LANE_OUTPUT_SHORTFALL from LaneFlowValidationRule
 * because reactors have no crafting recipe and spent-fuel output balance is checked directly by validateNuclearPlant.
 */
export function createNuclearValidation(options: NuclearValidationOptions): ValidationPipeline {
  const general = createStampValidation();
  return new ValidationPipeline([{
    code: 'STAMP',
    validate: (bp, catalog) => general.run(bp, catalog).filter(({ code }) => !nuclearReplacedIssueCodes.includes(code))
  }, {
    code: 'POWER_PLANT',
    validate: (bp, catalog) => validateNuclearPlant(bp, catalog, options)
  }]);
}
