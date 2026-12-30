import type { BeltTier, CardinalDir, IGameDataCatalog, PlacedEntity, PortSpec, RecipePrototype } from '@fbs/ir';
import type { WiredBlueprint } from '../../codec/blueprintCodec.js';
import { directionStep, getActiveFluidPorts } from '../../grid/fluidGeometry.js';
import {
  beltTransferRate, busyLaneArmShare, busyLaneShare, busyLaneSwingRate, busyLaneTransferRate, inserterReach, mixedInserterEfficiency
} from '../../grid/inserterGeometry.js';
import { getEntityFootprint } from '../../grid/tileGrid.js';
import { EntityRole, isBelt, isSplitter, isUndergroundBelt } from '../../grid/entityRoles.js';
import { logisticPalette } from '../../logisticPalette.js';
import { beaconItems, spatialMachineEffects } from '../../productionEffects.js';
import { withBlockPorts } from '../blockPorts.js';
import { portLimit, routePorts } from './cellManifolds.js';
import type { CellBelt, CellDefinition, CellEntity, CellFacts, CellMargin, CellPipe, CellPort, CellSlot } from './cellLibrary.js';

/**
 * The common cell model: catalog facts, a cheap check and expansion into a block. The same code is used by the search
 * in `tools/cell-synth`, the `CellRowStamp` stamp and the library test, so the constraints are the same everywhere.
 */

/** Per-machine rates: solid inputs by slots `in0…` and the product. */
export interface CellRates {
  inputs: readonly number[];
  output: number;
}

/**
 * Per-machine rates for `machines` placed machines. For `ceil` machines as in the current stamps (the flow for the exact
 * number of machines, so a machine runs at full speed); beyond `ceil` the flow is split equally among the placed ones.
 */
export function cellRates(
  inputs: ReadonlyArray<{ ratePerSec: number }>, output: { ratePerSec: number }, exact: number, ceil: number, machines: number
): CellRates {
  const share = machines > ceil ? machines : exact;
  return { inputs: inputs.map(({ ratePerSec }) => ratePerSec / share), output: output.ratePerSec / share };
}

export interface CellIssue {
  code: string;
  message: string;
}

export interface CellAnalysis {
  issues: CellIssue[];
  /** The most machines in one machine row that the lanes and output inserters can sustain. */
  maxMachinesPerRow: number;
  /** Slot flow through a belt per period: key `${y}:${slot}`. */
  loads: ReadonlyMap<string, number>;
}

export const inputSlot = (index: number): CellSlot => `in${index}`;
export const outputSlot: CellSlot = 'out';
export const fluidSlot = (index: number): CellSlot => `f${index}`;
const isBeltLike = (prototype: Parameters<typeof isBelt>[0]) => isBelt(prototype) || isSplitter(prototype) || isUndergroundBelt(prototype);

/** The cell's pipe, from the catalog facts recorded during the cell search. */
function pipeIdOf(cell: CellDefinition): string {
  const id = cell.facts.fluid?.pipeId;
  if (!id) throw new Error(`Cell ${cell.id} places pipes without fluid facts`);
  return id;
}

/** Ports of the machine's fluid inputs for a rotation: the engine assigns fluids to fluid boxes in order, so their count is enough. */
function fluidInputPorts(catalog: IGameDataCatalog, machineId: string, fluidInputs: number, dir: CardinalDir) {
  const shape: RecipePrototype = {
    id: 'cell-fluid-shape', category: 'cell', craftTimeSec: 1, results: [],
    ingredients: Array.from({ length: fluidInputs }, (_, index) => ({ itemId: fluidSlot(index), amount: 1, isFluid: true }))
  };
  return getActiveFluidPorts(catalog.getEntity(machineId), shape, dir).map(({ dx, dy, side }) => ({ dx, dy, side }));
}

const key = (x: number, y: number) => `${x},${y}`;

/** Catalog facts for the cell signature. */
export function computeCellFacts(
  catalog: IGameDataCatalog, machineId: string, machineDir: CardinalDir, beltTier: BeltTier,
  armIds: readonly string[], poleId: string, beaconId?: string, fluidInputs = 0
): CellFacts {
  const beacon = beaconId ? catalog.getEntity(beaconId) : undefined;
  const beaconSize = beacon && getEntityFootprint(beacon, 'N');
  const machine = getEntityFootprint(catalog.getEntity(machineId), machineDir);
  const pole = catalog.getEntity(poleId);
  const poleSize = getEntityFootprint(pole, 'N');
  return {
    machine: { id: machineId, width: machine.width, height: machine.height },
    belt: {
      tier: beltTier, id: catalog.getBeltEntityId(beltTier), throughput: catalog.getBeltThroughput(beltTier),
      splitterId: catalog.getSplitterEntityId(beltTier)
    },
    arms: armIds.map((id) => {
      const arm = catalog.getEntity(id);
      return {
        id, reach: inserterReach(id), beltItemsPerSecond: beltTransferRate(arm), directItemsPerSecond: arm.directItemsPerSecond ?? 0
      };
    }),
    pole: {
      id: poleId, width: poleSize.width, height: poleSize.height,
      supplyRadius: pole.powerSupplyRadius ?? 0, wireReach: pole.wireReach ?? 0
    },
    model: { mixedInserterEfficiency, busyLaneShare, busyLaneSwingRate, busyLaneArmShare },
    ...(beacon && beaconSize && {
      beacon: { id: beacon.id, width: beaconSize.width, height: beaconSize.height, supplyRadius: beacon.beaconProfile?.supplyRadius ?? 0 }
    }),
    ...(fluidInputs > 0 && {
      fluid: {
        pipeId: logisticPalette(catalog).pipe.id, pipeCapacity: logisticPalette(catalog).pipe.fluidCapacity ?? 0,
        ports: { N: fluidInputPorts(catalog, machineId, fluidInputs, 'N'), S: fluidInputPorts(catalog, machineId, fluidInputs, 'S') }
      }
    })
  };
}

export function cellFactsOf(cell: CellDefinition, catalog: IGameDataCatalog): CellFacts {
  return computeCellFacts(
    catalog, cell.signature.machineId, cell.signature.machineDir, cell.signature.beltTier,
    cell.facts.arms.map(({ id }) => id), cell.facts.pole.id, cell.facts.beacon?.id, cell.signature.fluidInputs
  );
}

/**
 * How many beacons affect each machine of period 0 if the beacon pattern repeats in periods `-reach…reach`. The overlap
 * rule is as in `spatialMachineEffects`: the machine footprint overlaps the beacon footprint expanded by the radius.
 */
export function beaconCountsOf(cell: Pick<CellDefinition, 'body' | 'facts' | 'period'>): number[] {
  const beacon = cell.facts.beacon;
  const machines = cell.body.filter(({ kind }) => kind === 'machine');
  if (!beacon) return machines.map(() => 0);
  const beacons = cell.body.filter(({ kind }) => kind === EntityRole.beacon);
  const { width: mw, height: mh } = cell.facts.machine;
  const reach = Math.ceil((beacon.supplyRadius * 2 + beacon.width + mw) / cell.period.width) + 1;
  return machines.map((machine) => {
    let count = 0;
    for (let period = -reach; period <= reach; period++) {
      for (const b of beacons) {
        const left = period * cell.period.width + b.dx - beacon.supplyRadius;
        const right = period * cell.period.width + b.dx + beacon.width + beacon.supplyRadius;
        const top = b.dy - beacon.supplyRadius;
        const bottom = b.dy + beacon.height + beacon.supplyRadius;
        if (machine.dx < right && machine.dx + mw > left && machine.dy < bottom && machine.dy + mh > top) count++;
      }
    }
    return count;
  });
}

/** Input items a belt carries (the product does not count). */
export function beltInputSlots(belt: CellBelt): CellSlot[] {
  const { content } = belt;
  return content.kind === 'single' || content.kind === 'mixed' ? [content.slot]
    : content.kind === 'pair' ? [content.north, content.south] : [];
}

/** The physical side of the product lane on a belt, or `undefined` if the belt takes no product. */
export function outputSides(content: CellBelt['content']): Array<'north' | 'south'> {
  if (content.kind === 'out') return ['north', 'south'];
  if (content.kind === 'mixed') return [content.inSide === 'north' ? 'south' : 'north'];
  return [];
}

/** The lane (`left`/`right` relative to travel) for a physical side of the belt (`north`/`south`). */
export function laneOfSide(dir: 'E' | 'W', side: 'north' | 'south'): 'left' | 'right' {
  return (dir === 'E') === (side === 'north') ? 'left' : 'right';
}

interface ArmRole {
  entity: CellEntity;
  row: number;
  slot: number;
  kind: 'input' | 'output';
  belt: CellBelt;
  /** For an output: the physical side of the lane the inserter puts onto (the far lane). */
  dropSide?: 'north' | 'south';
}

/** Inserter roles of one period, derived from geometry: where they take from and put to. */
export function classifyArms(cell: CellDefinition): { roles: ArmRole[]; issues: CellIssue[] } {
  const { width: mw, height: mh } = cell.facts.machine;
  const machines = cell.body.filter(({ kind }) => kind === 'machine');
  const machineAt = (x: number, y: number) => machines.find((m) => x >= m.dx && x < m.dx + mw && y >= m.dy && y < m.dy + mh);
  const beltAt = (y: number) => cell.belts.find((belt) => belt.y === y);
  const roles: ArmRole[] = [];
  const issues: CellIssue[] = [];
  for (const entity of cell.body.filter(({ kind }) => kind === 'arm')) {
    const [sx, sy] = directionStep[entity.dir];
    const reach = inserterReach(entity.prototypeId!);
    const pickup = { x: entity.dx + reach * sx, y: entity.dy + reach * sy };
    const drop = { x: entity.dx - reach * sx, y: entity.dy - reach * sy };
    const into = machineAt(drop.x, drop.y);
    const from = machineAt(pickup.x, pickup.y);
    const pickBelt = beltAt(pickup.y);
    const dropBelt = beltAt(drop.y);
    if (into && pickBelt && !from) {
      roles.push({ entity, row: into.row!, slot: into.slot!, kind: 'input', belt: pickBelt });
    } else if (from && dropBelt && !into) {
      roles.push({
        entity, row: from.row!, slot: from.slot!, kind: 'output', belt: dropBelt,
        dropSide: entity.dy < dropBelt.y ? 'south' : 'north'
      });
    } else {
      issues.push({ code: 'CELL_ARM_GEOMETRY', message: `Arm at (${entity.dx}, ${entity.dy}) does not link a belt and a machine` });
    }
  }
  for (const role of roles) {
    if (role.kind === 'input' && beltInputSlots(role.belt).length === 0) {
      issues.push({ code: 'CELL_ARM_ITEM', message: `Input arm at (${role.entity.dx}, ${role.entity.dy}) takes from a product belt` });
    }
    if (role.kind === 'output' && !outputSides(role.belt.content).includes(role.dropSide!)) {
      issues.push({ code: 'CELL_ARM_ITEM', message: `Output arm at (${role.entity.dx}, ${role.entity.dy}) drops onto an ingredient lane` });
    }
  }
  return { roles, issues };
}

/**
 * A cheap check of a cell against the catalog and per-machine rates: catalog facts, collisions, inserter roles, their
 * speed (Hall's condition for shared ones), lane load (`maxMachinesPerRow`) and power on a strip of three periods
 * without outside help.
 */
export function analyzeCell(cell: CellDefinition, catalog: IGameDataCatalog, rates: CellRates = cell.probeRates): CellAnalysis {
  const issues: CellIssue[] = [];
  const facts = cellFactsOf(cell, catalog);
  if (JSON.stringify(facts) !== JSON.stringify(cell.facts)) {
    issues.push({ code: 'CELL_FACTS_CHANGED', message: `Catalog facts differ from those cell ${cell.id} was found on` });
  }
  const strip = layoutStrip(cell, 3);
  issues.push(...strip.issues);
  const { roles, issues: armIssues } = classifyArms(cell);
  issues.push(...armIssues);

  const armCap = (id: string) => facts.arms.find((arm) => arm.id === id)?.beltItemsPerSecond ?? 0;
  const loads = new Map<string, number>();
  const outLanes = new Map<string, { load: number; arms: Array<{ id: string; rate: number }> }>();
  const k = cell.period.machines;
  const machines = cell.body.filter(({ kind }) => kind === 'machine');
  for (const machine of machines) {
    const mine = roles.filter((role) => role.row === machine.row && role.slot === machine.slot);
    const inputArms = mine.filter(({ kind }) => kind === 'input').map((role) => {
      const items = beltInputSlots(role.belt).filter((slot) => slot.startsWith('in'));
      const capacity = armCap(role.entity.prototypeId!) * (items.length > 1 ? mixedInserterEfficiency : 1);
      return { role, items, capacity };
    });
    const slots = rates.inputs.map((_, index) => inputSlot(index));
    // Hall's condition for divisible flow: every subset of items has enough inserters that take them.
    for (let mask = 1; mask < 1 << slots.length; mask++) {
      const subset = slots.filter((_, index) => mask & (1 << index));
      const demand = subset.reduce((sum, slot) => sum + rates.inputs[Number(slot.slice(2))]!, 0);
      const supply = inputArms.filter(({ items }) => items.some((item) => subset.includes(item)))
        .reduce((sum, { capacity }) => sum + capacity, 0);
      if (demand > supply + 1e-9) {
        issues.push({
          code: 'CELL_ARM_RATE',
          message: `Machine row ${machine.row} slot ${machine.slot}: ${subset.join('+')} needs ${demand.toFixed(4)}/s, arms give ${supply.toFixed(4)}/s`
        });
        break;
      }
    }
    // An item's flow is split among the inserters that take it, by their share of speed.
    for (const [index, demand] of rates.inputs.entries()) {
      const slot = inputSlot(index);
      const serving = inputArms.filter(({ items }) => items.includes(slot));
      const weight = serving.reduce((sum, { capacity, items }) => sum + capacity / items.length, 0);
      for (const { role, capacity, items } of serving) {
        const id = `${role.belt.y}:${slot}`;
        loads.set(id, (loads.get(id) ?? 0) + demand * (capacity / items.length) / weight);
      }
    }
    const outputArms = mine.filter(({ kind }) => kind === 'output');
    if (outputArms.length === 0) {
      issues.push({ code: 'CELL_ARM_RATE', message: `Machine row ${machine.row} slot ${machine.slot} has no output arm` });
      continue;
    }
    for (const role of outputArms) {
      const rate = rates.output / outputArms.length;
      const id = `${role.belt.y}:${role.dropSide}`;
      const lane = outLanes.get(id) ?? { load: 0, arms: [] };
      lane.load += rate;
      lane.arms.push({ id: role.entity.prototypeId!, rate });
      outLanes.set(id, lane);
      const outKey = `${role.belt.y}:${outputSlot}`;
      loads.set(outKey, (loads.get(outKey) ?? 0) + rate);
    }
  }

  const throughput = facts.belt.throughput;
  const laneCapacity = throughput / 2;
  let maxMachinesPerRow = Infinity;
  for (const belt of cell.belts) {
    for (const slot of beltInputSlots(belt)) {
      const load = loads.get(`${belt.y}:${slot}`) ?? 0;
      if (load <= 0) continue;
      const capacity = belt.content.kind === 'single' ? throughput : laneCapacity;
      // Mixed belt: raw material takes one lane, the product the other (the output lane section below counts it).
      maxMachinesPerRow = Math.min(maxMachinesPerRow, Math.floor(capacity * k / load + 1e-9));
    }
  }
  for (const [, lane] of [...outLanes.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let rowLimit = Math.floor(laneCapacity * k / lane.load + 1e-9);
    // Occupied lane: the last inserter of the row sees the whole flow except its own share (`laneOutputInserters`).
    const fits = (length: number) => lane.arms.every(({ id, rate }) => {
      const laneLoad = lane.load * length / k - rate;
      return laneLoad <= busyLaneShare * laneCapacity + 1e-9 || rate <= busyLaneTransferRate(catalog.getEntity(id)) + 1e-9;
    });
    while (rowLimit > 0 && !fits(rowLimit)) rowLimit--;
    maxMachinesPerRow = Math.min(maxMachinesPerRow, rowLimit);
  }
  if (!Number.isFinite(maxMachinesPerRow)) maxMachinesPerRow = 0;
  if (maxMachinesPerRow < 1) issues.push({ code: 'CELL_LANE_RATE', message: 'Lanes cannot carry even one machine per row' });
  issues.push(...checkFluids(cell));
  if (beaconCountsOf(cell).some((count) => count !== cell.signature.beaconsPerMachine)) {
    issues.push({ code: 'CELL_BEACON_COUNT', message: `Machines must see exactly ${cell.signature.beaconsPerMachine} beacons` });
  }
  issues.push(...checkPower(cell, strip.entities, facts, catalog));
  return { issues, maxMachinesPerRow, loads };
}

/** Every active port of a machine's fluid input touches a pipe row with that fluid. */
function checkFluids(cell: CellDefinition): CellIssue[] {
  const fluid = cell.facts.fluid;
  if (cell.signature.fluidInputs === 0) return [];
  if (!fluid) return [{ code: 'CELL_FLUID', message: 'Cell has fluid inputs but no fluid facts' }];
  const issues: CellIssue[] = [];
  for (const machine of cell.body.filter(({ kind }) => kind === 'machine')) {
    const ports = machine.dir === 'N' || machine.dir === 'S' ? fluid.ports[machine.dir] : [];
    if (ports.length !== cell.signature.fluidInputs) {
      issues.push({ code: 'CELL_FLUID', message: `Machine at (${machine.dx}, ${machine.dy}) has no fluid ports for direction ${machine.dir}` });
      continue;
    }
    ports.forEach((port, index) => {
      const [sx, sy] = directionStep[port.side];
      const y = machine.dy + port.dy + sy;
      if (sx !== 0 || !cell.pipes.some((pipe) => pipe.y === y && pipe.slot === fluidSlot(index))) {
        issues.push({ code: 'CELL_FLUID', message: `Fluid port ${index} of the machine at (${machine.dx}, ${machine.dy}) has no pipe` });
      }
    });
  }
  return issues;
}

interface StripEntity {
  prototypeId: string;
  kind: CellEntity['kind'];
  tx: number;
  ty: number;
  dir: CardinalDir;
}

/** The cell body over `periods` periods with full-length belts; collisions become findings. */
export function layoutStrip(cell: CellDefinition, periods: number): { entities: StripEntity[]; issues: CellIssue[] } {
  const occupied = new Set<string>();
  const entities: StripEntity[] = [];
  const issues: CellIssue[] = [];
  const size = sizeOf(cell);
  const put = (entity: StripEntity) => {
    const { width, height } = size(entity);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        const tile = key(entity.tx + dx, entity.ty + dy);
        if (occupied.has(tile)) issues.push({ code: 'CELL_OVERLAP', message: `Tile ${tile} is occupied twice` });
        occupied.add(tile);
      }
    }
    entities.push(entity);
  };
  for (let period = 0; period < periods; period++) {
    for (const entity of cell.body) {
      put({ prototypeId: prototypeOf(cell, entity), kind: entity.kind, tx: period * cell.period.width + entity.dx, ty: entity.dy, dir: entity.dir });
    }
  }
  for (const belt of cell.belts) {
    for (let tx = 0; tx < periods * cell.period.width; tx++) {
      put({ prototypeId: cell.facts.belt.id, kind: 'belt', tx, ty: belt.y, dir: belt.dir });
    }
  }
  for (const pipe of cell.pipes) {
    for (let tx = 0; tx < periods * cell.period.width; tx++) put({ prototypeId: pipeIdOf(cell), kind: EntityRole.pipe, tx, ty: pipe.y, dir: 'N' });
  }
  return { entities, issues };
}

function prototypeOf(cell: CellDefinition, entity: CellEntity): string {
  if (entity.kind === 'machine') return cell.signature.machineId;
  if (entity.kind === EntityRole.beacon) return cell.facts.beacon!.id;
  if (entity.kind === EntityRole.pipe) return pipeIdOf(cell);
  if (entity.kind === 'belt') return cell.facts.belt.id;
  return entity.prototypeId!;
}

function sizeOf(cell: CellDefinition) {
  return ({ kind }: { kind: CellEntity['kind'] }) => kind === 'machine'
    ? { width: cell.facts.machine.width, height: cell.facts.machine.height }
    : kind === 'pole' ? { width: cell.facts.pole.width, height: cell.facts.pole.height }
      : kind === EntityRole.beacon ? { width: cell.facts.beacon!.width, height: cell.facts.beacon!.height } : { width: 1, height: 1 };
}

/** Power pole coverage and connectivity by the rules of `PowerCoverageRule`, in doubled coordinates. */
function checkPower(cell: CellDefinition, entities: readonly StripEntity[], facts: CellFacts, catalog: IGameDataCatalog): CellIssue[] {
  const size = sizeOf(cell);
  const poles = entities.filter(({ kind }) => kind === 'pole').map((pole) => ({
    x: 2 * pole.tx + facts.pole.width, y: 2 * pole.ty + facts.pole.height,
    radius: 2 * facts.pole.supplyRadius, reach: 2 * facts.pole.wireReach
  }));
  const issues: CellIssue[] = [];
  for (const entity of entities) {
    if (entity.kind !== 'machine' && entity.kind !== 'arm' && entity.kind !== EntityRole.beacon) continue;
    if (entity.kind === 'machine' && catalog.getEntity(entity.prototypeId).energySourceType === 'burner') continue;
    const { width, height } = size(entity);
    const covered = poles.some(({ x, y, radius }) => 2 * entity.tx < x + radius && 2 * (entity.tx + width) > x - radius
      && 2 * entity.ty < y + radius && 2 * (entity.ty + height) > y - radius);
    if (!covered) {
      issues.push({ code: 'CELL_POWER', message: `${entity.kind} at (${entity.tx}, ${entity.ty}) is outside pole coverage` });
      return issues;
    }
  }
  const parent = poles.map((_, index) => index);
  const find = (index: number): number => (parent[index] === index ? index : (parent[index] = find(parent[index]!)));
  for (let a = 0; a < poles.length; a++) {
    for (let b = a + 1; b < poles.length; b++) {
      const pa = poles[a]!, pb = poles[b]!;
      if ((pa.x - pb.x) ** 2 + (pa.y - pb.y) ** 2 <= Math.min(pa.reach, pb.reach) ** 2) parent[find(a)] = find(b);
    }
  }
  if (poles.length === 0 || new Set(poles.map((_, index) => find(index))).size > 1) {
    issues.push({ code: 'CELL_POWER_WIRE', message: 'Poles of the strip do not form one network' });
  }
  return issues;
}

/** What a belt needs on this side: a straight input or output, a T-junction or nothing. */
type TrackEnd = 'straight-in' | 'merge-in' | 'half-in' | 'straight-out' | 'split-out' | 'none';

function trackEnd(belt: CellBelt, side: 'left' | 'right'): TrackEnd {
  const upstream = (belt.dir === 'E') === (side === 'left');
  if (belt.content.kind === 'out') return upstream ? 'none' : 'straight-out';
  if (belt.content.kind === 'mixed') return upstream ? 'half-in' : 'split-out';
  if (!upstream) return 'none';
  return belt.content.kind === 'pair' ? 'merge-in' : 'straight-in';
}

/**
 * The head or tail field for the given belt directions. T-junction: two feeds along rows `y ± 1` turn into the belt from
 * opposite sides in the column next to the body (side-loading onto the north and south lanes). Returns `undefined` if
 * the junction lacks free rows.
 */
export function buildCellMargin(
  belts: readonly CellBelt[], height: number, side: 'left' | 'right', pipes: readonly CellPipe[] = []
): CellMargin | undefined {
  const ends = belts.map((belt) => ({ belt, end: trackEnd(belt, side) }));
  const width = ends.some(({ end }) => end === 'merge-in' || end === 'half-in' || end === 'split-out') ? 2 : 0;
  const entities: CellEntity[] = [];
  const occupied = new Set<string>();
  // Column 0 of the field adjoins the block edge on the left side and the body on the right.
  const column = (index: number) => (side === 'left' ? index : width - 1 - index);
  const along: CardinalDir = side === 'left' ? 'E' : 'W';
  const put = (dx: number, dy: number, dir: CardinalDir): boolean => {
    if (dy < 0 || dy >= height || occupied.has(key(dx, dy))) return false;
    occupied.add(key(dx, dy));
    entities.push({ kind: 'belt', dx, dy, dir });
    return true;
  };
  const mouth = side === 'left' ? width - 1 : 0;
  const edge = side === 'left' ? 0 : width - 1;
  for (const { belt, end } of ends) {
    if (end === 'none' || width === 0) continue;
    if (end === 'half-in' && belt.content.kind === 'mixed') {
      // One feed by side-loading onto the raw material lane. An empty stub behind the start of the belt makes the junction
      // a side-load rather than a turn: otherwise the item would fill both lanes and take the product lane.
      const dy = belt.content.inSide === 'north' ? -1 : 1;
      for (let x = Math.min(edge, mouth); x <= Math.max(edge, mouth); x++) {
        if (x === mouth) continue;
        if (!put(x, belt.y + dy, along)) return undefined;
        if (!put(x, belt.y, belt.dir)) return undefined;
      }
      if (!put(mouth, belt.y + dy, dy < 0 ? 'S' : 'N')) return undefined;
      if (!put(mouth, belt.y, belt.dir)) return undefined;
      continue;
    }
    if (end === 'split-out') {
      // A filtered splitter next to the body: the product goes to the belt row and on to the port, the raw material rest into a dead-end branch.
      const placed = [1, -1].some((other) => {
        const top = Math.min(belt.y, belt.y + other);
        const rows = [belt.y, belt.y + other];
        if (rows.some((y) => y < 0 || y >= height || occupied.has(key(mouth, y)) || occupied.has(key(edge, y)))) return false;
        const productOnTop = belt.y === top;
        const priority: 'left' | 'right' = belt.dir === 'E' ? (productOnTop ? 'left' : 'right') : (productOnTop ? 'right' : 'left');
        for (const y of rows) occupied.add(key(mouth, y));
        entities.push({ kind: EntityRole.splitter, dx: mouth, dy: top, dir: belt.dir, filterSlot: outputSlot, priority });
        put(edge, belt.y, belt.dir);
        put(edge, belt.y + other, belt.dir);
        return true;
      });
      if (!placed) return undefined;
      continue;
    }
    if (end === 'straight-in' || end === 'straight-out') {
      for (let index = 0; index < width; index++) {
        if (!put(column(index), belt.y, belt.dir)) return undefined;
      }
      continue;
    }
    // Feeds come from the block edge, the mouths are in the column next to the body, the main belt starts there too.
    for (const [dy, turn] of [[-1, 'S'], [1, 'N']] as const) {
      for (let x = Math.min(edge, mouth); x <= Math.max(edge, mouth); x++) {
        if (x === mouth) continue;
        if (!put(x, belt.y + dy, along)) return undefined;
      }
      if (!put(mouth, belt.y + dy, turn)) return undefined;
    }
    if (!put(mouth, belt.y, belt.dir)) return undefined;
  }
  // A pipe enters straight from the edge; in the field, a straight section to the body.
  for (const pipe of pipes) {
    if (pipe.side !== side) continue;
    for (let index = 0; index < width; index++) {
      if (occupied.has(key(column(index), pipe.y))) return undefined;
      occupied.add(key(column(index), pipe.y));
      entities.push({ kind: EntityRole.pipe, dx: column(index), dy: pipe.y, dir: 'N' });
    }
  }
  return { width, entities };
}

/** Cell ports at lane level and flow shares by the loads of `analyzeCell`. */
export function cellPorts(cell: CellDefinition, loads: ReadonlyMap<string, number>): CellPort[] {
  const { roles } = classifyArms(cell);
  const ports: CellPort[] = [];
  const rowsOf = (belt: CellBelt, kind: 'input' | 'output') =>
    [...new Set(roles.filter((role) => role.belt === belt && role.kind === kind).map(({ row }) => row))].sort((a, b) => a - b);
  for (const side of ['left', 'right'] as const) {
    for (const belt of [...cell.belts].sort((a, b) => a.y - b.y)) {
      const end = trackEnd(belt, side);
      if (end === 'none') continue;
      if (end === 'straight-out' || end === 'split-out') {
        const sides = [...new Set(roles.filter((role) => role.belt === belt && role.kind === 'output').map(({ dropSide }) => dropSide!))];
        const lanes = { left: null as CellSlot | null, right: null as CellSlot | null };
        for (const physical of sides) lanes[laneOfSide(belt.dir, physical)] = outputSlot;
        const rows = rowsOf(belt, 'output');
        const total = cell.belts.filter((other) => rowsOf(other, 'output').some((row) => rows.includes(row)))
          .reduce((sum, other) => sum + (loads.get(`${other.y}:${outputSlot}`) ?? 0), 0);
        ports.push({ side, y: belt.y, direction: 'out', slot: outputSlot, lanes, share: (loads.get(`${belt.y}:${outputSlot}`) ?? 0) / total, rows });
        continue;
      }
      const rows = rowsOf(belt, 'input');
      const feeds: Array<{ y: number; slot: CellSlot }> = belt.content.kind === 'pair'
        ? [{ y: belt.y - 1, slot: belt.content.north }, { y: belt.y + 1, slot: belt.content.south }]
        : belt.content.kind === 'mixed'
          ? [{ y: belt.y + (belt.content.inSide === 'north' ? -1 : 1), slot: belt.content.slot }]
          : [{ y: belt.y, slot: beltInputSlots(belt)[0]! }];
      for (const feed of feeds) {
        const total = cell.belts.filter((other) => beltInputSlots(other).includes(feed.slot)
          && rowsOf(other, 'input').some((row) => rows.includes(row)))
          .reduce((sum, other) => sum + (loads.get(`${other.y}:${feed.slot}`) ?? 0), 0);
        ports.push({
          side, y: feed.y, direction: 'in', slot: feed.slot, lanes: { left: feed.slot, right: feed.slot },
          share: (loads.get(`${belt.y}:${feed.slot}`) ?? 0) / total, rows
        });
      }
    }
    for (const pipe of cell.pipes) {
      if (pipe.side !== side) continue;
      const rows = cell.machineRows.flatMap((y, row) => {
        const machine = cell.body.find((entity) => entity.kind === 'machine' && entity.row === row);
        const ports = machine && cell.facts.fluid && (machine.dir === 'N' || machine.dir === 'S') ? cell.facts.fluid.ports[machine.dir] : [];
        return (ports ?? []).some((port) => y + port.dy + directionStep[port.side][1] === pipe.y) ? [row] : [];
      });
      ports.push({ side, y: pipe.y, direction: 'in', slot: pipe.slot, lanes: { left: null, right: null }, share: 1, rows });
    }
  }
  return ports;
}

export interface CellBlockSlots {
  /** The item and the block's full rate for each slot (`in0…`, `out`). */
  [slot: string]: { port: PortSpec };
}

export interface CellBlockRequest {
  id: string;
  label: string;
  machineCount: number;
  /** How many machines the plan counts (`ceilMachineCount`): port rates are divided over exactly this many. */
  ceilMachineCount: number;
  recipeId?: string;
  items?: PlacedEntity['items'];
  slots: CellBlockSlots;
  maxMachinesPerRow: number;
}

export interface CellBlock {
  blueprint: WiredBlueprint;
  issues: CellIssue[];
  stacks: number;
}

/**
 * Expands a cell into a block: stacks of rows of `⌈N / rows⌉` machines, head and tail fields, ports and power wires. The
 * number of stacks is the smallest `maxMachinesPerRow` allows, or one more if that gives a smaller area.
 */
export function buildCellBlock(cell: CellDefinition, catalog: IGameDataCatalog, request: CellBlockRequest): CellBlock {
  const rowsPerStack = cell.machineRows.length;
  const minStacks = Math.ceil(request.machineCount / (rowsPerStack * Math.max(1, request.maxMachinesPerRow)));
  let best: CellBlock | undefined;
  for (let stacks = minStacks; stacks <= minStacks + 1; stacks++) {
    const built = buildStacks(cell, catalog, request, stacks);
    const area = built.blueprint.width * built.blueprint.height;
    const bestArea = best ? best.blueprint.width * best.blueprint.height : Infinity;
    if (built.issues.length === 0 && (area < bestArea || (best && best.issues.length > 0))) best = built;
    else if (!best) best = built;
  }
  return best!;
}

function buildStacks(cell: CellDefinition, catalog: IGameDataCatalog, request: CellBlockRequest, stacks: number): CellBlock {
  const pipes = logisticPalette(catalog);
  const rowsPerStack = cell.machineRows.length;
  const rowTotal = rowsPerStack * stacks;
  const rowCounts = Array.from({ length: rowTotal }, (_, row) =>
    Math.floor(request.machineCount / rowTotal) + Number(row < request.machineCount % rowTotal));
  const k = cell.period.machines;
  const W = cell.period.width;
  const periods = Math.ceil(Math.max(...rowCounts) / k);
  const bodyWidth = periods * W;
  const left = cell.left.width;
  let width = left + bodyWidth + cell.right.width;
  const size = sizeOf(cell);
  const entities: PlacedEntity[] = [];
  const occupied = new Map<string, PlacedEntity>();
  const issues: CellIssue[] = [];
  const beacon = cell.facts.beacon;
  const beaconPlan = beacon ? beaconItems(catalog, catalog.getEntity(beacon.id)) : undefined;
  let nextId = 1;
  const put = (kind: CellEntity['kind'], prototypeId: string, tx: number, ty: number, dir: CardinalDir,
    extra: Partial<PlacedEntity> = {}): PlacedEntity => {
    const entity: PlacedEntity = { id: nextId++, prototypeId, tx, ty, dir, ...extra };
    const { width: w, height: h } = kind === EntityRole.splitter ? getEntityFootprint(catalog.getEntity(prototypeId), dir) : size({ kind });
    for (let dx = 0; dx < w; dx++) {
      for (let dy = 0; dy < h; dy++) {
        const tile = key(tx + dx, ty + dy);
        if (occupied.has(tile)) issues.push({ code: 'CELL_OVERLAP', message: `Tile ${tile} is occupied twice (${occupied.get(tile)!.prototypeId} and ${prototypeId})` });
        occupied.set(tile, entity);
      }
    }
    entities.push(entity);
    return entity;
  };
  const outputItem = request.slots[outputSlot]?.port.itemId;
  const placeMargin = (entity: CellEntity, tx: number, ty: number) => {
    if (entity.kind === EntityRole.splitter) {
      put(EntityRole.splitter, cell.facts.belt.splitterId, tx, ty, entity.dir, {
        splitterOutputPriority: entity.priority!, ...(outputItem && { splitterFilterItemId: outputItem })
      });
      return;
    }
    put(entity.kind, entity.kind === EntityRole.pipe ? pipes.pipe.id : cell.facts.belt.id, tx, ty, entity.dir);
  };
  const placeBody = (entity: CellEntity, tx: number, ty: number): PlacedEntity => entity.kind === 'machine'
    ? put('machine', cell.signature.machineId, tx, ty, entity.dir, {
      ...(request.recipeId && { recipeId: request.recipeId }), ...(request.items && { items: request.items })
    })
    : put(entity.kind, entity.prototypeId!, tx, ty, entity.dir, entity.kind === EntityRole.beacon && beaconPlan ? { items: beaconPlan } : {});
  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  const { roles } = classifyArms(cell);
  const roleOf = (entity: CellEntity) => roles.find((role) => role.entity === entity);
  const poles: PlacedEntity[] = [];
  const deadEnds: Array<{ x: number; y: number }> = [];

  for (let stack = 0; stack < stacks; stack++) {
    const y0 = stack * cell.height;
    const present = (entity: CellEntity, period: number) => entity.row === undefined
      || period * k + entity.slot! < rowCounts[stack * rowsPerStack + entity.row]!;
    for (const entity of cell.left.entities) placeMargin(entity, entity.dx, y0 + entity.dy);
    for (const pipe of cell.pipes) {
      for (let tx = left; tx < left + bodyWidth; tx++) put(EntityRole.pipe, pipes.pipe.id, tx, y0 + pipe.y, 'N');
    }
    // Body belt limits: the input one ends at the last pickup, the output one starts from the first drop.
    const extent = new Map<number, { min: number; max: number }>();
    const machines: Array<{ x: number; y: number }> = [];
    for (let period = 0; period < periods; period++) {
      for (const entity of cell.body) {
        if (!present(entity, period)) continue;
        const tx = left + period * W + entity.dx;
        const placed = placeBody(entity, tx, y0 + entity.dy);
        if (entity.kind === 'machine') machines.push({ x: tx, y: y0 + entity.dy });
        if (entity.kind === 'pole') poles.push(placed);
        const role = entity.kind === 'arm' ? roleOf(entity) : undefined;
        if (role) {
          const span = extent.get(role.belt.y) ?? { min: Infinity, max: -Infinity };
          extent.set(role.belt.y, { min: Math.min(span.min, tx), max: Math.max(span.max, tx) });
        }
      }
    }
    if (beacon) {
      // Edge beacons: the same beacons of the neighboring periods past the row ends, if they affect a stack machine, so that
      // the edge machines see as many beacons as the inner ones. Poles of the same periods under them, if needed.
      const { width: mw, height: mh } = cell.facts.machine;
      const reach = Math.ceil((beacon.supplyRadius * 2 + beacon.width + mw) / W) + 1;
      const edgePeriods = [
        ...Array.from({ length: reach }, (_, index) => -reach + index),
        ...Array.from({ length: reach }, (_, index) => periods + index)
      ];
      const edgeBeacons: PlacedEntity[] = [];
      for (const period of edgePeriods) {
        for (const entity of cell.body.filter(({ kind }) => kind === EntityRole.beacon)) {
          const bx = left + period * W + entity.dx;
          const by = y0 + entity.dy;
          const touches = machines.some((m) => m.x < bx + beacon.width + beacon.supplyRadius && m.x + mw > bx - beacon.supplyRadius
            && m.y < by + beacon.height + beacon.supplyRadius && m.y + mh > by - beacon.supplyRadius);
          if (touches) edgeBeacons.push(placeBody(entity, bx, by));
        }
      }
      const radius = 2 * cell.facts.pole.supplyRadius;
      const covered = (target: PlacedEntity) => poles.some((pole) => {
        const cx = 2 * pole.tx + cell.facts.pole.width, cy = 2 * pole.ty + cell.facts.pole.height;
        return 2 * target.tx < cx + radius && 2 * (target.tx + beacon.width) > cx - radius
          && 2 * target.ty < cy + radius && 2 * (target.ty + beacon.height) > cy - radius;
      });
      for (const target of edgeBeacons) {
        if (covered(target)) continue;
        const period = Math.floor((target.tx - left) / W);
        for (const entity of cell.body.filter(({ kind }) => kind === 'pole')) {
          if (covered(target)) break;
          const tx = left + period * W + entity.dx;
          if (!occupied.has(key(tx, y0 + entity.dy))) poles.push(placeBody(entity, tx, y0 + entity.dy));
        }
      }
    }
    for (const belt of cell.belts) {
      const span = extent.get(belt.y);
      if (!span) continue;
      const out = belt.content.kind === 'out';
      const mixed = belt.content.kind === 'mixed';
      const east = belt.dir === 'E';
      // The input belt runs from its port to the last pickup, the output one from the first drop to the port,
      // the mixed one through the whole body (from the feed to the filtered splitter).
      const from = mixed ? left : out ? (east ? span.min : left) : (east ? left : span.min);
      const to = mixed ? left + bodyWidth - 1 : out ? (east ? left + bodyWidth - 1 : span.max) : (east ? span.max : left + bodyWidth - 1);
      for (let tx = from; tx <= to; tx++) put('belt', cell.facts.belt.id, tx, y0 + belt.y, belt.dir);
      if (!out && !mixed) deadEnds.push({ x: east ? to + 1 : from - 1, y: y0 + belt.y });
    }
    for (const entity of cell.right.entities) placeMargin(entity, left + bodyWidth + entity.dx, y0 + entity.dy);

    for (const port of cell.ports) {
      const spec = request.slots[port.slot];
      if (!spec) throw new Error(`Cell ${cell.id} has no block port for slot ${port.slot}`);
      const machineCount = port.rows.reduce((sum, row) => sum + rowCounts[stack * rowsPerStack + row]!, 0);
      // The flow is split among the placed machines (there may be more of them than `ceilMachineCount`).
      const ratePerSec = spec.port.ratePerSec * machineCount * port.share / request.machineCount;
      const ty = y0 + port.y;
      (port.direction === 'in' ? inputs : outputs).push({
        ...spec.port, id: `${spec.port.id}-${ty}`, side: port.side, offsetTile: ty, laneCount: 1, ratePerSec
      });
    }
  }
  // The dead end of an input belt must not face another belt: it would side-load its item there.
  for (const end of deadEnds) {
    const facing = occupied.get(key(end.x, end.y));
    if (facing && isBeltLike(catalog.getEntity(facing.prototypeId))) {
      issues.push({ code: 'CELL_BELT_END', message: `Belt at y=${end.y} ends into another belt` });
    }
  }

  // Port limit: identical ports of one side are reduced by manifolds inside the block.
  const ratesByItem = new Map<string, number>();
  for (const { port } of Object.values(request.slots)) ratesByItem.set(port.itemId, (ratesByItem.get(port.itemId) ?? 0) + port.ratePerSec);
  const limitOf = (port: PortSpec, direction: 'in' | 'out') =>
    portLimit(port, ratesByItem.get(port.itemId) ?? port.ratePerSec, cell.facts.belt.throughput, rowsPerStack === 2, direction);
  const undergroundId = catalog.getUndergroundBeltEntityId(cell.facts.belt.tier);
  const routed = routePorts({ entities, occupied, nextId: () => nextId++ }, {
    belt: cell.facts.belt.id, underground: undergroundId,
    undergroundRange: catalog.getEntity(undergroundId).maxUndergroundDistance ?? 0,
    splitter: cell.facts.belt.splitterId, pipe: pipes.pipe.id, undergroundPipe: pipes.pipeToGround.id,
    undergroundPipeRange: pipes.pipeToGround.maxUndergroundDistance ?? 0,
    laneCapacity: cell.facts.belt.throughput / 2, beltCapacity: cell.facts.belt.throughput
  }, { inputs, outputs }, width, stacks * cell.height, limitOf);
  for (const reason of routed.failed) issues.push({ code: 'CELL_ROUTE', message: reason });
  for (const [direction, list] of [['in', inputs], ['out', outputs]] as const) {
    const counted = new Map<string, PortSpec[]>();
    for (const port of list) counted.set(`${port.isFluid}:${port.itemId}`, [...(counted.get(`${port.isFluid}:${port.itemId}`) ?? []), port]);
    for (const group of counted.values()) {
      const limit = limitOf(group[0]!, direction);
      if (group.length > limit) {
        issues.push({ code: 'CELL_PORT_LIMIT', message: `${group[0]!.itemId}: ${group.length} ${direction} ports, limit ${limit}` });
      }
    }
  }

  // Edge beacons and manifolds may go beyond the fields: the block then gets wider, and the other port belts are extended to the edge.
  const minX = Math.min(0, ...entities.map(({ tx }) => tx));
  const maxX = Math.max(width, ...entities.map((entity) => entity.tx + size({ kind: kindOf(cell, entity) }).width));
  if (minX < 0 || maxX > width) {
    for (const entity of entities) entity.tx -= minX;
    for (const port of [...inputs, ...outputs]) {
      // Ports of the top and bottom edge (combs) only shift together with the entities.
      if (port.side === 'top' || port.side === 'bottom') {
        port.offsetTile = port.offsetTile! - minX;
        continue;
      }
      const ty = port.offsetTile!;
      // A port the manifold has already extended to the edge is left alone.
      if (occupied.has(key(port.side === 'left' ? minX : maxX - 1, ty))) continue;
      const runFrom = port.side === 'left' ? 0 : width - minX;
      const runTo = port.side === 'left' ? -minX : maxX - minX;
      const dir: CardinalDir = (port.side === 'left') === inputs.includes(port) ? 'E' : 'W';
      for (let tx = runFrom; tx < runTo; tx++) {
        if (occupied.has(key(tx + minX, ty))) {
          issues.push({ code: 'CELL_OVERLAP', message: `Port belt at (${tx}, ${ty}) crosses an edge entity` });
          continue;
        }
        // The coordinates are already shifted, so the occupancy map (old coordinates) is not touched here.
        entities.push(port.isFluid ? { id: nextId++, prototypeId: pipes.pipe.id, tx, ty, dir: 'N' }
          : { id: nextId++, prototypeId: cell.facts.belt.id, tx, ty, dir });
      }
    }
    width = maxX - minX;
  }

  // A comb may have gone past the top or bottom edge: the block grows, the left and right side ports shift with it.
  let height = stacks * cell.height;
  const minY = Math.min(0, ...entities.map(({ ty }) => ty));
  const maxY = Math.max(height, ...entities.map((entity) => entity.ty + (kindOf(cell, entity) === 'machine' ? cell.facts.machine.height
    : kindOf(cell, entity) === EntityRole.beacon ? cell.facts.beacon!.height : kindOf(cell, entity) === 'pole' ? cell.facts.pole.height : 1)));
  if (minY < 0 || maxY > height) {
    for (const entity of entities) entity.ty -= minY;
    for (const port of [...inputs, ...outputs]) if (port.side === 'left' || port.side === 'right') port.offsetTile = port.offsetTile! - minY;
    height = maxY - minY;
  }
  const powerConnections = connectPoles(poles, cell.facts.pole.wireReach, cell.facts.pole.width, issues);
  const raw = { id: request.id, label: request.label, width, height, entities, inputs, outputs, powerConnections };
  let blueprint: WiredBlueprint;
  try {
    blueprint = withBlockPorts(raw, catalog);
  } catch (error) {
    // A port without a belt or pipe at the edge is a defect of this layout, not an exception for the search.
    issues.push({ code: 'CELL_PORT', message: error instanceof Error ? error.message : String(error) });
    return { blueprint: raw, issues, stacks };
  }
  if (beacon) {
    const effects = spatialMachineEffects(blueprint, catalog);
    const wrong = entities.filter(({ prototypeId }) => prototypeId === cell.signature.machineId)
      .filter((machine) => effects(machine).beaconCount !== cell.signature.beaconsPerMachine);
    if (wrong.length) issues.push({ code: 'CELL_BEACON_COUNT', message: `${wrong.length} machines do not see ${cell.signature.beaconsPerMachine} beacons` });
  }
  return { blueprint, issues, stacks };
}

function kindOf(cell: CellDefinition, entity: PlacedEntity): CellEntity['kind'] {
  if (entity.prototypeId === cell.signature.machineId) return 'machine';
  if (entity.prototypeId === cell.facts.pole.id) return 'pole';
  if (cell.facts.beacon && entity.prototypeId === cell.facts.beacon.id) return EntityRole.beacon;
  return 'arm';
}

/** The minimum-length wire tree (Prim), with deterministic tie-breaking by pole order. */
function connectPoles(poles: readonly PlacedEntity[], wireReach: number, size: number, issues: CellIssue[]): Array<[number, number]> {
  const ordered = [...poles].sort((a, b) => a.ty - b.ty || a.tx - b.tx);
  const connections: Array<[number, number]> = [];
  if (ordered.length === 0) return connections;
  const inTree = new Set<number>([0]);
  const centre = (pole: PlacedEntity) => ({ x: 2 * pole.tx + size, y: 2 * pole.ty + size });
  while (inTree.size < ordered.length) {
    let bestEdge: [number, number, number] | undefined;
    for (const a of inTree) {
      for (let b = 0; b < ordered.length; b++) {
        if (inTree.has(b)) continue;
        const pa = centre(ordered[a]!), pb = centre(ordered[b]!);
        const distance = (pa.x - pb.x) ** 2 + (pa.y - pb.y) ** 2;
        if (distance > (2 * wireReach) ** 2) continue;
        if (!bestEdge || distance < bestEdge[2] || (distance === bestEdge[2] && (b < bestEdge[1] || (b === bestEdge[1] && a < bestEdge[0])))) {
          bestEdge = [a, b, distance];
        }
      }
    }
    if (!bestEdge) {
      issues.push({ code: 'CELL_POWER_WIRE', message: 'Block poles do not form one network' });
      break;
    }
    inTree.add(bestEdge[1]);
    connections.push([ordered[bestEdge[0]]!.id, ordered[bestEdge[1]]!.id]);
  }
  return connections;
}
