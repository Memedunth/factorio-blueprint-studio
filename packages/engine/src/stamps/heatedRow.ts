import type {
  BeltTier, BlockSpec, BuildContext, CardinalDir, EntityPrototype, IGameDataCatalog, IStampStrategy,
  PlacedEntity, PortSpec
} from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getActiveFluidPorts, oppositeDirection, productOnOpenFluidBox } from '../grid/fluidGeometry.js';
import {
  beltTransferRate, busyLaneShare, busyLaneTransferRate, inserterCount, isInserter, mixedInserterEfficiency
} from '../grid/inserterGeometry.js';
import { isRocketSilo } from '../grid/entityRoles.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { burnerFuelItemId } from '../solvers/machineSelection.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { withBlockPorts } from './blockPorts.js';
import { controlledCrackingFluid } from './crackingControl.js';
import { placeLaneMerger } from './laneMerger.js';
import { machineKind, takesRecipe, withMachineFuel } from './machineCapabilities.js';
import { connectPoles } from './rowPower.js';
import { heatedLoopLines, placeLoopTerminal, placeSortTerminal, terminalEntry, terminalOf } from './heatedTerminal.js';
import type { HeatedTerminal } from './heatedTerminal.js';

/** Burner reactor with zero neighbour bonus used to heat Aquilo blocks (`heating-tower`). */
export function findHeatingTower(catalog: IGameDataCatalog): EntityPrototype | undefined {
  return catalog.listEntities?.()
    .filter((e) => e.powerSource?.kind === 'reactor' && e.energySourceType === 'burner' && e.powerSource.neighbourBonus === 0)
    .sort((a, b) => a.id.localeCompare(b.id))[0];
}

/** Passive heat-conducting body (`heat-pipe`). */
export function findHeatPipe(catalog: IGameDataCatalog): EntityPrototype | undefined {
  return catalog.listEntities?.()
    .filter((e) => e.heat && !e.powerSource && !e.craftingCategories?.length)
    .sort((a, b) => a.id.localeCompare(b.id))[0];
}

function findLongInserter(catalog: IGameDataCatalog): EntityPrototype {
  const long = catalog.listEntities?.()
    .filter((e) => isInserter(e) && e.baseWidth === 1 && e.baseHeight === 1
      && (e.beltItemsPerSecond ?? 0) > 0 && e.id.includes('long'))
    .sort((a, b) => (b.beltItemsPerSecond ?? 0) - (a.beltItemsPerSecond ?? 0) || a.id.localeCompare(b.id))[0];
  return long ?? catalog.getEntity('long-handed-inserter');
}

export function findFastInserter(catalog: IGameDataCatalog): EntityPrototype {
  const fast = catalog.listEntities?.()
    .filter((e) => isInserter(e) && !e.id.includes('long') && !e.id.includes('burner')
      && !e.id.includes('bulk') && !e.id.includes('stack') && (e.beltItemsPerSecond ?? 0) > 1)
    .sort((a, b) => (a.beltItemsPerSecond ?? 0) - (b.beltItemsPerSecond ?? 0) || a.id.localeCompare(b.id))[0];
  return fast ?? catalog.getEntity('fast-inserter');
}

/** Fuel a player puts into every tower of a row before it starts; a factory may need more (`primedFactory`). */
export const defaultPrimer = 10;
export const primerLine = (count: number, fuel: string): string =>
  `Prime each heating tower with ${count} × ${fuel} before starting the fuel belts.`;

/** The tower, its fuel and the arm that feeds it: every heated stamp burns one item per tower at full power. */
export function heatingKit({ catalog, intent }: BuildContext) {
  const tower = findHeatingTower(catalog)!;
  const heat = findHeatPipe(catalog)!;
  const fuel = burnerFuelItemId(tower, catalog, intent.options.fuelItemId ?? 'rocket-fuel');
  const value = fuel && catalog.getFuelValueMJ?.(fuel);
  if (!fuel || !value || !tower.burnerPowerKW) throw new Error('Missing heating tower fuel or burner power');
  const burn = tower.burnerPowerKW / (value * 1000);
  const long = findLongInserter(catalog);
  const feedArm = findFastInserter(catalog);
  if (burn > beltTransferRate(feedArm)) throw new Error('Fuel exceeds tower inserter capacity');
  return { tower, heat, fuel, burn, long, feedArm, primer: primerLine(defaultPrimer, fuel) };
}

type Face = 'N' | 'S';
const faces = ['N', 'S'] as const;
/** Longest bank in tiles: a heat pipe loses about a degree per tile, so the far end has to stay near the tower. */
const maxBankLength = 66;
/** Depth of the belt row on either face: arms at depth 1, a heat row at depth 2, long arms reach over it. */
const beltDepth = 3;
const beltTiers: readonly BeltTier[] = ['yellow', 'red', 'blue', 'turbo'];

interface HeatedFluid {
  itemId: string;
  role: 'input' | 'output';
  /** Column of the mouth from the west edge of the machine; the machine's width for an outlet on its east side. */
  dx: number;
  /** Row of an east-side outlet, counted from the top of the machine. */
  riser?: number;
}

/** A belt of one face. The main belt touches the west edge; a woven one shares its row and enters from the east. */
interface FaceBelt {
  ports: PortSpec[];
  /** Columns of one machine step the belt surfaces on, inclusive; the rest of the step it runs underground. */
  run: readonly [number, number];
  /** Columns that can hold an arm of this belt, in order of preference. */
  slots: number[];
  tier: BeltTier;
  output: boolean;
}

interface FacePlan {
  fluids: HeatedFluid[];
  main?: FaceBelt;
  woven?: FaceBelt;
}

interface HeatedPlan {
  block: BlockSpec;
  dir: CardinalDir;
  width: number;
  height: number;
  /** Machine width plus the service column(s) with the pole, the heat tooth and the riser of an east outlet. */
  pitch: number;
  faces: Record<Face, FacePlan>;
  count: number;
  /** What the west end does with a product belt of two items. */
  terminal?: HeatedTerminal;
}

/**
 * Turn of the machine for the recipe: fluid mouths face the two belt rows (north and south) and at most one faces
 * east, where the service column takes it to a face. Inlets go south when there is a choice.
 */
function heatedOrientation(machine: EntityPrototype, block: BlockSpec, catalog: IGameDataCatalog) {
  const recipe = catalog.getRecipe(block.nodes[0]!.recipeId);
  if (productOnOpenFluidBox(machine, recipe)) return undefined;
  let best: { dir: CardinalDir; cost: number; fluids: Record<Face, HeatedFluid[]> } | undefined;
  for (const dir of ['N', 'S', 'W', 'E'] as const) {
    if (dir !== 'N' && !machine.rotatable) continue;
    const { width, height } = getEntityFootprint(machine, dir);
    const fluids: Record<Face, HeatedFluid[]> = { N: [], S: [] };
    let cost = 0;
    let risers = 0;
    for (const { side, dx, dy, itemId, role } of getActiveFluidPorts(machine, recipe, dir)) {
      if (side === 'W') cost = Infinity;
      else if (side === 'E') {
        cost += 10;
        if (++risers > 1) cost = Infinity;
        fluids[2 * dy < height ? 'N' : 'S'].push({ itemId, role, dx: width, riser: dy });
      } else {
        cost += Number(side !== (role === 'input' ? 'S' : 'N'));
        fluids[side].push({ itemId, role, dx });
      }
    }
    if (cost < (best?.cost ?? Infinity)) best = { dir, cost, fluids };
  }
  return best;
}

/** Rate an arm of the belt has to move, with the time a mixed belt costs the arms that pick from it. */
const beltLoad = ({ ports, output }: Pick<FaceBelt, 'ports' | 'output'>) =>
  ports.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0) / (ports.length === 2 && !output ? mixedInserterEfficiency : 1);

/** Tier of the belt woven through the main one: underground belts of different tiers pass through each other. */
function wovenTier(main: BeltTier): BeltTier {
  const index = beltTiers.indexOf(main);
  return beltTiers[index > 0 ? index - 1 : 1]!;
}

/** Splits inputs over `belts` belts of at most two items (one per lane), balancing the load of their arms. */
function assignInputs(inputs: readonly PortSpec[], belts: number): PortSpec[][] {
  if (belts <= 1) return belts ? [[...inputs]] : [];
  const groups: PortSpec[][] = Array.from({ length: belts }, () => []);
  const load = (group: readonly PortSpec[]) => group.reduce((sum, port) => sum + port.ratePerSec, 0);
  for (const port of [...inputs].sort((a, b) => b.ratePerSec - a.ratePerSec || a.itemId.localeCompare(b.itemId))) {
    const free = groups.filter((group) => group.length < 2);
    free.reduce((least, group) => load(group) < load(least) ? group : least).push(port);
  }
  return groups;
}

/**
 * Plans a heated row of one recipe on a surface with `requiresHeating`, or returns `undefined` if the shape does not
 * fit: any single machine with up to three fluid mouths per face and up to six solid inputs. Two solid products share
 * the product belt up to the west end of the row (`terminalOf`).
 */
export function planHeatedRow(planned: BlockSpec, { catalog, intent }: BuildContext): HeatedPlan | undefined {
  if (!surfaceScopeOf(catalog)?.surface.requiresHeating) return undefined;
  const block = withMachineFuel(planned, catalog);
  const [node] = block.nodes;
  if (!node?.machineId || block.nodes.length !== 1 || node.beaconCount) return undefined;
  if (!findHeatingTower(catalog) || !findHeatPipe(catalog)) return undefined;
  const machine = catalog.getEntity(node.machineId);
  if (!machine.craftingCategories?.length || (machineKind(machine, catalog) === 'retainer' && !isRocketSilo(machine))) return undefined;
  const orientation = heatedOrientation(machine, block, catalog);
  if (!orientation) return undefined;
  const { dir, fluids } = orientation;
  const { width, height } = getEntityFootprint(machine, dir);
  const inputs = block.inputs.filter((port) => !port.isFluid);
  const products = block.outputs.filter((port) => !port.isFluid);
  const terminal = products.length > 1 ? terminalOf(block, catalog) : undefined;
  if (width < 2 || height < 2 || (products.length > 1 && !terminal) || faces.some((side) => fluids[side].length > 3)) return undefined;
  const [product] = products;
  const belts = Math.ceil(inputs.length / 2);
  // Main south belt, then the north row (its own belt without a product), then belts woven into either row.
  if (belts > 3) return undefined;

  // The surplus control of cracking (tank and pump) has no heated layout.
  if (controlledCrackingFluid(catalog, node.recipeId)) return undefined;
  for (const side of faces) fluids[side].sort((a, b) => a.dx - b.dx);
  const pitch = width + (faces.some((side) => fluids[side].some(({ riser }) => riser !== undefined)) ? 2 : 1);
  const groups = assignInputs(inputs, belts);
  const mainTier = intent.options.beltTier;
  const secondTier = wovenTier(mainTier);
  const long = beltTransferRate(findLongInserter(catalog));
  const machinesFor = (belt: FaceBelt) => belt.slots.length ? Math.ceil(beltLoad(belt) / (belt.slots.length * long) - 1e-9) : Infinity;
  const gapOf = (tier: BeltTier) => catalog.getEntity(catalog.getUndergroundBeltEntityId(tier)).maxUndergroundDistance ?? 0;

  /** Slots from the east, so the pole east of the machine reaches them. */
  const slotsOf = (side: Face, from: number, to: number) => Array.from({ length: width }, (_, i) => width - 1 - i)
    .filter((dx) => dx >= from && dx <= to && !fluids[side].some((fluid) => fluid.dx === dx));
  const planFace = (side: Face, main?: PortSpec[], woven?: PortSpec[], output = false): FacePlan => {
    const face: FacePlan = { fluids: fluids[side] };
    if (!main) return face;
    const whole: FaceBelt = { ports: main, run: [0, pitch - 1], slots: slotsOf(side, 0, pitch - 1), tier: mainTier, output };
    if (!woven) return { ...face, main: whole };
    let best: { main: FaceBelt; woven: FaceBelt; cost: number[] } | undefined;
    for (let split = 2; split <= pitch - 2; split++) {
      if (pitch - split > gapOf(mainTier) || split > gapOf(secondTier)) continue;
      const first: FaceBelt = { ...whole, run: [0, split - 1], slots: slotsOf(side, 0, split - 1) };
      const second: FaceBelt = { ports: woven, run: [split, pitch - 1], slots: slotsOf(side, split, pitch - 1), tier: secondTier, output: false };
      const cost = [Math.max(node.ceilMachineCount, machinesFor(first), machinesFor(second)), Math.abs(2 * split - pitch)];
      if (!best || cost[0]! < best.cost[0]! || (cost[0] === best.cost[0] && cost[1]! < best.cost[1]!)) {
        best = { main: first, woven: second, cost };
      }
    }
    return { ...face, ...(best ? { main: best.main, woven: best.woven } : { main: { ...whole, slots: [] } }) };
  };
  const spare = product ? 1 : 2;
  const candidates: Record<Face, FacePlan>[] = belts <= spare
    ? [{ S: planFace('S', groups[0]), N: planFace('N', product ? products : groups[1], undefined, !!product) }]
    : belts === spare + 1
      ? (['S', 'N'] as const).map((side) => ({
        S: planFace('S', groups[0], side === 'S' ? groups.at(-1) : undefined),
        N: planFace('N', product ? [product] : groups[1], side === 'N' ? groups.at(-1) : undefined, !!product)
      }))
      : [{ S: planFace('S', groups[0], groups[1]), N: planFace('N', [product!], groups[2], true) }];
  let best: HeatedPlan | undefined;
  for (const candidate of candidates) {
    const count = Math.max(node.ceilMachineCount, ...faces.flatMap((side) => {
      const { main, woven } = candidate[side];
      return [main, woven].flatMap((belt) => belt ? [machinesFor(belt)] : []);
    }));
    if (Number.isFinite(count) && (!best || count < best.count)) {
      best = { block, dir, width, height, pitch, faces: candidate, count, ...(terminal && { terminal }) };
    }
  }
  return best;
}

export const supportsHeatedRow = (block: BlockSpec, ctx: BuildContext): boolean => planHeatedRow(block, ctx) !== undefined;

/**
 * Heated rows of one recipe (Aquilo). Each face has arms and fluid mouths at depth 1, a heat row at depth 2 and the
 * belt at depth 3, so fluids tunnel under the belt to their headers and every heat row stays unbroken. A face with
 * four solid items weaves a second belt of another tier through the same row. One heating tower ends each bank.
 */
export class HeatedRowStamp implements IStampStrategy {
  readonly id = 'heated-row';

  score(block: BlockSpec, ctx: BuildContext): number {
    return supportsHeatedRow(block, ctx) ? 4 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const plan = planHeatedRow(block, ctx);
    if (!plan) throw new Error(`Block ${block.id} does not fit a heated row`);
    return heatedRow(plan, ctx);
  }
}

/**
 * Machines, banks and arms per belt. Arms that cannot keep up get more machines, each busy a smaller share of the time:
 * a full lane slows the arms that drop onto it, so the count grows until every arm has room.
 */
function sizeRow({ block, count: planned, pitch, faces: { N, S } }: HeatedPlan, belts: readonly FaceBelt[], long: EntityPrototype, catalog: IGameDataCatalog) {
  const { ceilMachineCount, exactMachineCount } = block.nodes[0]!;
  const laneOf = (tier: BeltTier) => catalog.getBeltThroughput(tier) / 2;
  // The woven belt ends at the tunnel exit of the product belt; one machine has no tunnel, and the belts would join.
  const least = [N, S].some(({ main, woven }) => main?.output && woven) ? 2 : 1;
  for (let count = planned; count <= 2 * planned; count++) {
    const active = count > ceilMachineCount ? count : exactMachineCount;
    // Two inputs take a lane each; the arms drop every product onto the far lane.
    const laneLoad = ({ ports, output }: FaceBelt) => output ? ports.reduce((sum, port) => sum + port.ratePerSec, 0)
      : Math.max(...ports.map((port) => port.ratePerSec));
    const limit = belts.reduce((bank, belt) => Math.min(bank,
      Math.floor(laneOf(belt.tier) / (laneLoad(belt) / active) + 1e-9)), Math.floor(maxBankLength / pitch));
    if (!limit) continue;
    const rows = Math.ceil(count / limit);
    if (Math.floor(count / rows) < least) continue;
    const machinesInRow = Math.ceil(count / rows);
    const arms = new Map(belts.map((belt) => {
      const load = beltLoad(belt);
      const peak = inserterCount(long, load / active);
      const needed = belt.slots.length <= peak ? inserterCount(long, load / count) : peak;
      const busy = belt.output && load / count * machinesInRow > busyLaneShare * laneOf(belt.tier);
      return [belt, busy ? Math.max(needed, Math.ceil(load / count / busyLaneTransferRate(long, catalog) - 1e-9)) : needed];
    }));
    if (belts.every((belt) => arms.get(belt)! <= belt.slots.length)) return { count, rows, machinesInRow, arms };
  }
  throw new Error('No room for the arms of a heated row');
}

function heatedRow(plan: HeatedPlan, ctx: BuildContext): WiredBlueprint {
  const { catalog, intent } = ctx;
  const { block, dir, width: machineWidth, height: machineHeight, pitch, terminal } = plan;
  const node = block.nodes[0]!;
  const machine = catalog.getEntity(node.machineId);
  const { tower, heat, fuel, burn, long, feedArm, primer } = heatingKit(ctx);
  const body = getEntityFootprint(tower, 'N');
  const { pipe, pipeToGround, pole } = logisticPalette(catalog);
  const poleReach = Math.floor(pole.powerSupplyRadius ?? 0);

  const allBelts = faces.flatMap((side) => [plan.faces[side].main, plan.faces[side].woven].filter((belt) => belt !== undefined));
  const { count, rows, machinesInRow, arms } = sizeRow(plan, allBelts, long, catalog);

  // The pole east of a machine misses the arms on the west side of a wide one: the row then starts with a pole.
  const westPole = allBelts.some((belt) => belt.slots.slice(0, arms.get(belt)).some((dx) => dx < machineWidth - poleReach));
  /** The terminal takes the main belt of this face over at its west end. */
  const terminated = (side: Face) => terminal?.kind === 'loop' || (!!terminal && side === 'N');
  const westPair = faces.some((side) => plan.faces[side].main?.ports.length === 2 && !terminated(side));
  const eastPair = faces.some((side) => plan.faces[side].woven?.ports.length === 2);
  const entry = Math.max(westPair ? 4 : 0, westPole ? 1 : 0, terminal ? terminalEntry[terminal.kind] : 0);
  const towerX = entry + machinesInRow * pitch;
  const spine = towerX + Math.floor(body.width / 2);
  const towerEnd = towerX + body.width;
  const width = towerEnd + (eastPair ? 3 : 2);

  /** Depths of the heat rows, and of the tunnel exit and header of each fluid of a face. */
  const layers = (side: Face) => {
    const { fluids, main, woven } = plan.faces[side];
    const first = main ? 5 : 3;
    const exits = fluids.map((_, index) => first + 3 * index);
    const pair = (main?.ports.length === 2 && !terminated(side)) || woven?.ports.length === 2;
    const heatRows = main ? [2, ...(fluids.length || pair ? [4] : [])] : fluids.length ? [2] : [1];
    heatRows.push(...exits.map((exit) => exit + 2));
    return { exits, heatRows, depth: Math.max(main ? beltDepth : 1, pair ? 5 : 0, terminal?.kind === 'loop' ? beltDepth + 1 : 0, heatRows.at(-1)!) };
  };
  const north = layers('N');
  const south = layers('S');
  const bankHeight = north.depth + machineHeight + south.depth;

  const grid = new TileGrid(catalog);
  const put = (prototypeId: string, tx: number, ty: number, facing: CardinalDir = 'N') => grid.place({ prototypeId, tx, ty, dir: facing });
  const heated = new Set<string>();
  const warm = (tx: number, ty: number) => {
    const key = `${tx},${ty}`;
    if (heated.has(key)) return;
    heated.add(key);
    put(heat.id, tx, ty);
  };
  const powerConnections: Array<[number, number]> = [];
  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  const link = (from: PlacedEntity, to: PlacedEntity) => connectPoles(grid, from, to, pole.wireReach!, powerConnections);
  let previous: PlacedEntity | undefined;
  const addPole = (tx: number, ty: number) => {
    const next = put(pole.id, tx, ty);
    if (previous) link(previous, next);
    previous = next;
    return next;
  };

  for (let row = 0; row < rows; row++) {
    const n = Math.floor(count / rows) + Number(row < count % rows);
    const top = row * bankHeight + north.depth;
    const center = top + Math.floor(machineHeight / 2);
    const towerY = center - Math.floor(body.height / 2);
    const xs = Array.from({ length: n }, (_, i) => entry + pitch * i);
    const portAt = (p: PortSpec, offsetTile: number, side: PortSpec['side'] = 'left') => ({
      ...p, id: `${p.id}-bank-${row}`, laneCount: 1, side, offsetTile, ratePerSec: p.ratePerSec * n / count
    });

    put(tower.id, towerX, towerY);
    put(feedArm.id, towerEnd, center, 'E');
    for (let x = towerEnd + 1; x < width; x++) put(catalog.getBeltEntityId(intent.options.beltTier), x, center, 'W');
    inputs.push({ id: `${block.id}-heat-${row}`, side: 'right', offsetTile: center, laneCount: 1,
      itemId: fuel, isFluid: false, ratePerSec: burn });
    // Wrap the north outlet around the fuel arm to keep its pickup belt warm.
    for (let x = spine + 1; x < towerEnd + 2; x++) warm(x, towerY - 1);
    for (let y = towerY; y < center; y++) warm(towerEnd + 1, y);

    for (const tx of xs) {
      grid.place({ prototypeId: machine.id, tx, ty: top, dir, ...(takesRecipe(machine) && { recipeId: node.recipeId }),
        ...(isRocketSilo(machine) && { recipeQuality: 'normal' }), ...(node.items && { items: node.items }) });
    }
    const risers = new Set(faces.flatMap((side) => plan.faces[side].fluids.flatMap(({ riser }) => riser ?? [])));
    const poleColumn = machineWidth + Number(risers.has(center - top));
    let toothed = false;

    for (const side of faces) {
      const feed = side === 'S';
      const edge = feed ? top + machineHeight - 1 : top;
      const y = (depth: number) => edge + (feed ? depth : -depth);
      const { fluids, main, woven } = plan.faces[side];
      const { exits, heatRows } = feed ? south : north;
      const pairEntry = main?.ports.length === 2 && !terminated(side);
      const heatStart = terminal && terminated(side) ? terminalEntry[terminal.kind] - 1 : 0;
      const mouths = new Set(xs.flatMap((x) => fluids.map(({ dx }) => x + dx)));

      if (main) {
        const [first, second] = main.ports;
        const list = main.output ? outputs : inputs;
        if (terminated(side)) {
          // The terminal below places the ports and the belts west of here.
          placeRun(main, main.output ? entry - 1 + Number(terminal!.kind === 'loop') : entry - 2, xs, y(beltDepth), !main.output);
        } else if (second) {
          placeLaneMerger(put, catalog.getBeltEntityId(main.tier), 0, y(beltDepth));
          list.push(portAt(first!, y(2)), portAt(second, y(4)));
          // Heat teeth beside the two arms of the lane merger.
          for (const depth of [1, 5]) for (let x = 0; x < entry; x++) warm(x, y(depth));
        } else list.push(portAt(first!, y(beltDepth)));
        if (!terminated(side)) placeRun(main, second ? 2 : 0, xs, y(beltDepth), !main.output);
      } else {
        for (let x = 0; x < spine; x++) if (!mouths.has(x)) warm(x, y(1));
        toothed = true;
      }
      // Heat rows, and the spine that joins them to the tower.
      for (const depth of heatRows) {
        for (let x = pairEntry && depth < 5 ? 3 : heatStart; x < spine; x++) warm(x, y(depth));
      }
      const furthest = heatRows.at(-1)!;
      const end = feed ? towerY + body.height : towerY - 1;
      for (let ty = Math.min(y(furthest), end); ty <= Math.max(y(furthest), end); ty++) warm(spine, ty);

      if (woven) {
        const [first, second] = woven.ports;
        const belt = catalog.getBeltEntityId(woven.tier);
        const underground = catalog.getUndergroundBeltEntityId(woven.tier);
        // Tunnel under the heat spine, then reach the last machine of a short bank on the surface.
        grid.place({ prototypeId: underground, tx: spine + 1, ty: y(beltDepth), dir: 'W', undergroundType: 'input' });
        grid.place({ prototypeId: underground, tx: towerX - 1, ty: y(beltDepth), dir: 'W', undergroundType: 'output' });
        for (let x = towerX - 2; x >= xs.at(-1)! + pitch; x--) put(belt, x, y(beltDepth), 'W');
        placeRun(woven, towerX - 1, xs, y(beltDepth), false);
        for (let x = spine; x < (second ? towerEnd : width); x++) warm(x, y(2));
        if (second) {
          for (const [dy, turn] of [[-1, 'S'], [1, 'N']] as const) {
            for (let x = width - 1; x > width - 3; x--) put(belt, x, y(beltDepth) + dy, 'W');
            put(belt, width - 3, y(beltDepth) + dy, turn);
          }
          put(belt, width - 3, y(beltDepth), 'W');
          warm(spine, y(4));
          warm(spine + 1, y(4));
          for (const depth of [1, 5]) for (let x = spine + 1; x < width; x++) warm(x, y(depth));
          inputs.push(portAt(first!, y(2), 'right'), portAt(second, y(4), 'right'));
        } else {
          for (let x = towerEnd; x < width; x++) put(belt, x, y(beltDepth), 'W');
          inputs.push(portAt(first!, y(beltDepth), 'right'));
        }
      }

      // Each fluid header has its own row, so distinct fluids never mix.
      fluids.forEach((fluid, index) => {
        const exit = exits[index]!;
        const flow = (fluid.role === 'input' ? block.inputs : block.outputs).find((p) => p.itemId === fluid.itemId && p.isFluid)!;
        const list = fluid.role === 'input' ? inputs : outputs;
        const header = y(exit + 1);
        const last = xs.at(-1)! + fluid.dx;
        list.push(portAt(flow, header));
        for (let x = 0; x <= last; x++) put(pipe.id, x, header);
      });

      const spare = main && !woven ? main.slots[arms.get(main)!] : undefined;
      const beside: boolean = spare === undefined && !toothed && !fluids.some(({ riser }) => riser !== undefined);
      const tunnels = (x: number) => fluids.forEach((fluid, index) => {
        put(pipeToGround.id, x + fluid.dx, y(1), oppositeDirection[side]);
        put(pipeToGround.id, x + fluid.dx, y(exits[index]!), side);
        if (fluid.riser === undefined) return;
        // An east outlet climbs the service column to this face, beside its own heat tooth.
        const port = top + fluid.riser;
        for (let ty = port; ty !== y(1); ty += feed ? 1 : -1) put(pipe.id, x + machineWidth, ty);
        for (let ty = y(1); ty !== port; ty += feed ? -1 : 1) warm(x + machineWidth + 1, ty);
      });
      for (const x of xs) {
        tunnels(x);
        // The machine is two tiles from the heat row: a tooth in a free slot, else beside its corner, reaches it.
        if (spare !== undefined) warm(x + spare, y(1));
        else if (beside) warm(x + machineWidth, y(1));
        for (const belt of [main, woven]) {
          if (!belt) continue;
          // An arm faces the side it picks up from.
          for (const dx of belt.slots.slice(0, arms.get(belt))) put(long.id, x + dx, y(1), belt.output ? oppositeDirection[side] : side);
        }
      }
      toothed ||= spare !== undefined || beside;
    }

    if (terminal) {
      const belts = { belt: catalog.getBeltEntityId(intent.options.beltTier), tunnel: catalog.getUndergroundBeltEntityId(intent.options.beltTier),
        splitter: catalog.getSplitterEntityId(intent.options.beltTier) };
      const productRow = top - beltDepth;
      if (terminal.kind === 'loop') {
        const ports = placeLoopTerminal(grid, warm, belts, terminal, productRow, top + machineHeight - 1 + beltDepth);
        inputs.push(portAt(ports.input, productRow));
        outputs.push(portAt(ports.output, ports.outputRow));
      } else {
        placeSortTerminal(grid, warm, belts, terminal, productRow);
        outputs.push(...terminal.products.map((port, index) => portAt(port, productRow + index)));
      }
    }

    // One pole in the middle misses the arms of a tall machine (a rocket silo): it then gets one near either face.
    const armsReached = Math.max(center - top, top + machineHeight - 1 - center) + 1 <= poleReach;
    const poleRows = armsReached ? [center] : [top + poleReach - 1, top + machineHeight - poleReach];
    const addPoles = (tx: number) => poleRows.map((ty) => addPole(tx, ty))[0]!;
    const west = westPole ? addPoles(xs[0]! - 1) : undefined;
    const firstPole = addPoles(xs[0]! + poleColumn);
    for (const x of xs.slice(1)) addPoles(x + poleColumn);
    addPole(towerEnd, center + 1);
    previous = west ?? firstPole;
  }

  /** Surface pieces of a belt along the machines; a woven face hides the rest of every step underground. */
  function placeRun(belt: FaceBelt, start: number, xs: readonly number[], ty: number, eastward: boolean) {
    const surface = catalog.getBeltEntityId(belt.tier);
    const underground = catalog.getUndergroundBeltEntityId(belt.tier);
    const facing = eastward ? 'E' : 'W';
    const [from, to] = belt.run;
    const isWoven = to - from + 1 < pitch;
    const tail = xs.at(-1)! + machineWidth - 1;
    if (!isWoven) {
      for (let x = start; x <= tail; x++) put(surface, x, ty, facing);
      return;
    }
    const fromEast = from > 0;
    xs.forEach((x, index) => {
      const left = !fromEast && index === 0 ? start : x + from;
      const right = x + to;
      for (let tx = left; tx <= right; tx++) {
        const westEnd = tx === left && (index > 0);
        const eastEnd = tx === right && (index < xs.length - 1);
        if (westEnd || eastEnd) {
          grid.place({ prototypeId: underground, tx, ty, dir: facing, undergroundType: westEnd === eastward ? 'output' : 'input' });
        } else if (!(fromEast && tx === towerX - 1)) put(surface, tx, ty, facing);
      }
    });
  }

  return withBlockPorts({
    id: block.id, label: block.label, width, height: rows * bankHeight, inputs, outputs, powerConnections,
    description: [primer, ...(terminal?.kind === 'loop' ? heatedLoopLines(block, terminal, count, rows, machinesInRow * pitch, catalog) : [])].join('\n'),
    entities: [...grid.getEntities()]
  }, catalog);
}
