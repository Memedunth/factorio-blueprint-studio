import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity, WiredBlueprint } from '../codec/blueprintCodec.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, flowWords, idWords, nameOfId, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { placeLaneMerger } from '../stamps/laneMerger.js';
import { connectPoles } from '../stamps/rowPower.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { pipeParts } from '../robots/fluidLanes.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { busPitch, layBus } from './mallBus.js';
import type { BusColumn } from './mallBus.js';
import { fillTimes } from './mallFill.js';
import type { FillLane, FillMachine, FillSource } from './mallFill.js';
import { materialTotals, planMakers } from './mallMakers.js';
import type { LaidTrunk, MallMade } from './mallMakers.js';
import { beltArmRate, enoughArm, mallArms, mallEpsilon, mallPoles, MallRequestError, selectMallChest } from './mallModel.js';
import type { MallChest, MallMachine, MallRequest } from './mallModel.js';
import { needsUpperRow, planMall } from './mallPlan.js';
import type { MallCell, MallPlan, MallRefusal, MallTrunk } from './mallPlan.js';

/** One item the mall keeps in stock, with the chest where the player finds it. */
export interface MallStock {
  itemId: string;
  tx: number;
  ty: number;
  stacks: number;
  /** Items in the full chest. */
  count: number;
  /** Calculated time until the chest is full, from empty chests and full belts. */
  fullAfterSeconds: number;
}

/** A material the player brings: a belt to the north edge, a pipe to the east one. */
export interface MallSupply {
  itemId: string;
  isFluid: boolean;
  /** Column of a port on the north edge, row of one on the east edge. */
  offset: number;
  /** The most the mall takes at once. */
  ratePerSecond: number;
  /** All of it that empty chests need. */
  total: number;
}

export interface Mall {
  blueprint: WiredBlueprint;
  machineId: string;
  machineCount: number;
  /** Machines without a chest: they make a part for one or two neighbours only. */
  helperCount: number;
  /** Materials the mall makes for itself. */
  made: MallMade[];
  chestId: string;
  poleId: string;
  /** In the order the chests fill up. */
  stock: MallStock[];
  supplies: MallSupply[];
  refused: readonly MallRefusal[];
  fullAfterSeconds: number;
  /** Peak electric power of machines and arms. */
  powerKW: number;
  /** Warnings about what is calculated only; the description repeats them. */
  issues: ValidationIssue[];
}

/** Rows between two trunks: the player walks there to the chests. */
const aisle = 2;
const round = (value: number) => Number(value.toFixed(3));

/** What the cell of a machine looks like; the lower row is the upper one mirrored, and a machine with its column is the repeating pattern. */
interface CellShape {
  machine: { width: number; height: number };
  /** Columns from one machine to the next: the machine and the service column with its pole and the arm to the neighbour. */
  pitch: number;
  /** Column of the arm at the nearer belt and of the arm into the chest. */
  nearColumn: number;
  farColumn: number;
  /** Column of a long arm that takes from behind the machine. */
  behindColumn: number;
  /** Rows of the service column, from the machine's top. */
  poleRow: number;
  linkRow: number;
}

/** Arms and rates of one machine. */
interface CellPlan {
  cell: MallCell;
  /** Column of the machine and the side of the trunk it stands on. */
  tx: number;
  upper: boolean;
  near?: EntityPrototype;
  far?: EntityPrototype;
  /** Long arm to the belt behind the machine. */
  behind?: EntityPrototype;
  out?: EntityPrototype;
  links: EntityPrototype[];
  craftsPerSecond: number;
}

/** Everything of the catalog a mall is built of. */
interface Palette {
  machine: MallMachine;
  belt: EntityPrototype;
  undergroundId: string;
  splitterId: string;
  nearArms: readonly EntityPrototype[];
  farArms: readonly EntityPrototype[];
  chest: MallChest;
  pole: EntityPrototype;
}

/** Crafts of every machine until all chests are full: makers come after their followers. */
function totalCrafts(trunk: MallTrunk, countOf: (cell: MallCell) => number): Map<MallCell, number> {
  const crafts = new Map<MallCell, number>();
  const craftsOf = (cell: MallCell): number => {
    const known = crafts.get(cell);
    if (known !== undefined) return known;
    let items = countOf(cell);
    for (const follower of trunk.cells) {
      for (const { maker, amount } of follower.parts) if (maker === cell) items += craftsOf(follower) * amount;
    }
    const result = Math.ceil(items / cell.amount - mallEpsilon);
    crafts.set(cell, result);
    return result;
  };
  trunk.cells.forEach(craftsOf);
  return crafts;
}

/**
 * Chains on both sides of the trunk: rows of about the same length, and along a row in the order the items were asked for.
 * `far` counts what the long arms of a chain carry on a side. They are the slowest part of a mall, so chains of the same
 * length change sides as long as that leaves them less to do. What takes something from behind stands in the upper row.
 */
function splitRows(
  chains: MallTrunk['chains'], rankOf: (cell: MallCell) => number, far: (chain: readonly MallCell[], upper: boolean) => number
): { upper: MallCell[]; lower: MallCell[] } {
  const rank = (chain: readonly MallCell[]) => Math.min(...chain.map(rankOf));
  const placed: Array<{ chain: readonly MallCell[]; upper: boolean }> = [];
  const length = (upper: boolean) => placed.reduce((sum, entry) => sum + (entry.upper === upper ? entry.chain.length : 0), 0);
  for (const chain of [...chains].sort((a, b) => Number(needsUpperRow(b)) - Number(needsUpperRow(a)) || b.length - a.length || rank(a) - rank(b))) {
    const longer = length(true) - length(false);
    // The first chain goes up: the drawing begins with the chests of the upper row.
    placed.push({ chain, upper: !placed.length || needsUpperRow(chain) || longer < 0 || (longer === 0 && far(chain, true) <= far(chain, false)) });
  }
  const gain = ({ chain, upper }: (typeof placed)[number]) => far(chain, upper) - far(chain, !upper);
  for (let moved = true; moved;) {
    moved = false;
    for (const a of placed) {
      if (needsUpperRow(a.chain)) continue;
      const b = placed.find((other) => other.upper !== a.upper && !needsUpperRow(other.chain) && other.chain.length === a.chain.length && gain(a) + gain(other) > mallEpsilon);
      if (!b) continue;
      [a.upper, b.upper] = [b.upper, a.upper];
      moved = true;
    }
  }
  const row = (upper: boolean) => placed.filter((entry) => entry.upper === upper).map(({ chain }) => chain).sort((a, b) => rank(a) - rank(b)).flat();
  return { upper: row(true), lower: row(false) };
}

/**
 * Materials of each belt, the lanes of the belt in order. The material the mall needs most shares a belt with the one it
 * needs least, and with fewer than four materials it has a belt of its own: one arm then has less to carry.
 */
function splitLanes(materials: readonly string[], totals: ReadonlyMap<string, number>): string[][] {
  const [first, second, third, fourth] = [...materials].sort((a, b) => totals.get(b)! - totals.get(a)! || materials.indexOf(a) - materials.indexOf(b));
  return [[first, fourth], [second, third]].map((belt) => belt.filter((id): id is string => id !== undefined)).filter(({ length }) => length > 0);
}

/** Rows of a trunk, from its upper belt. */
const rowsOf = ({ height }: CellShape['machine']) => {
  const [above, below] = [-1 - height, 3];
  return {
    above, below,
    /** The chests, or the belt that collects a product. */
    upperEnd: above - 2, lowerEnd: below + height + 1,
    /** The pipe or the belt behind the upper machines. */
    behind: above - 3
  };
};
/** Rows where the materials of a belt leave the bus: a belt of two is joined from two runs, and the second belt comes up from below. */
const pairRows = [[-1, 1], [4, 6]] as const;
const singleRows = [0, 4] as const;
/** Columns the joining belts take between the bus and the machines. */
const headWidth = 4;
/** Items on one tile of one lane. */
const itemsPerLaneTile = 4;
const lanesOfBelt = 2;

/**
 * A mall: one machine per item between a chest of its own and a trunk of two belts with one material on each lane. Machines
 * stand on both sides of the trunk. An arm of reach one takes from the nearer belt and a long one from the farther belt, so
 * every machine reaches all four lanes. What a machine needs of another item's product it takes straight from that machine,
 * which stands next to it: the chests belong to the player alone, and a full one stops nobody but the arm in front of it.
 *
 * All trunks hang on one bus at the west side with a belt for every material, so the player brings each of them once, to the
 * north edge. Materials the mall makes for itself come from trunks of their own further up and join the bus there. A fluid
 * comes in a pipe from the east edge along the backs of the upper machines.
 */
export function buildMall(request: MallRequest, catalog: IGameDataCatalog): Mall {
  const plan = planMall(request, catalog);
  const wrong = request.items.find(({ stacks }) => !Number.isInteger(stacks) || stacks < 1);
  if (wrong) throw new MallRequestError('MALL_LIMIT', `${wrong.itemId}: a chest limit is a whole number of stacks from 1`);
  if (!plan.trunks.length) throw new MallRequestError('MALL_EMPTY', 'None of the chosen items can be made here');
  const { research, machine } = plan;
  const limits = plan.trunks.flatMap(({ cells }) => cells.flatMap(({ stacks }) => stacks ?? []));
  const most = Math.max(...limits);
  const chest = selectMallChest(catalog, research, most, request.chestId);
  const slots = chest.container.inventorySize;
  if (most > slots) throw new MallRequestError('MALL_LIMIT', `${chest.id} has ${slots} slots, not ${most}`);
  const tier = request.beltTier ?? 'yellow';
  const palette = {
    machine, belt: catalog.getEntity(catalog.getBeltEntityId(tier)), undergroundId: catalog.getUndergroundBeltEntityId(tier),
    splitterId: catalog.getSplitterEntityId(tier), chest, nearArms: mallArms(catalog, research, 1, request.inserterId), farArms: mallArms(catalog, research, 2)
  };
  const failures: string[] = [];
  for (const pole of mallPoles(catalog, research, request.poleId)) {
    const mall = layMall(request, plan, { ...palette, pole }, catalog);
    if (typeof mall !== 'string') return mall;
    failures.push(`${pole.id}: ${mall}`);
  }
  throw new MallRequestError('MALL_POLE_UNSUITABLE', `No pole fits the ${machine.id}: ${failures.join('; ')}`);
}

/** A trunk in its place. */
interface PlacedTrunk {
  trunk: LaidTrunk;
  /** Row of the upper belt. */
  beltRow: number;
  plans: readonly [CellPlan[], CellPlan[]];
  /** Column where each belt begins. */
  starts: number[];
}

/** The whole mall with one kind of pole, or why this pole does not fit. */
function layMall(request: MallRequest, plan: MallPlan, palette: Palette, catalog: IGameDataCatalog): Mall | string {
  const { machine, refused } = plan;
  const size = getEntityFootprint(machine, 'N');
  const shape: CellShape = {
    machine: size, pitch: size.width + 1, nearColumn: size.width - 2, farColumn: size.width - 1, behindColumn: 0, poleRow: Math.floor(size.height / 2), linkRow: 0
  };
  const rows = rowsOf(size);
  const beltRate = palette.belt.beltCapacity!;
  const stackSize = (itemId: string) => {
    const items = catalog.getStackSize?.(itemId);
    if (!items) throw new MallRequestError('MALL_LIMIT', `Catalog has no stack size of ${itemId}`);
    return items;
  };
  const countOf = ({ itemId, stacks }: MallCell) => (stacks ?? 0) * stackSize(itemId);
  const rank = new Map(request.items.map(({ itemId }, index) => [itemId, index]));
  const craftsOf = new Map(plan.trunks.flatMap((trunk) => [...totalCrafts(trunk, countOf)]));
  const totals = materialTotals(plan, craftsOf);
  const makers = planMakers(plan, totals, beltRate, (cell, belts) => planCell(cell, 0, true, belts, machine.craftingSpeed, palette).craftsPerSecond * cell.amount,
    (materials) => splitLanes(materials, totals));
  const trunks: LaidTrunk[] = [...makers.trunks, ...plan.trunks.map((trunk): LaidTrunk => {
    const needed = new Map(trunk.materials.map((material) => [material, trunk.cells.reduce((sum, cell) =>
      sum + craftsOf.get(cell)! * (cell.materials.find(({ itemId }) => itemId === material)?.amount ?? 0), 0)]));
    return { ...trunk, belts: splitLanes(trunk.materials, needed) };
  })];

  // Columns of the bus: what the player brings in the west, then each product where its makers stand.
  const isMade = new Set(plan.made.map(({ itemId }) => itemId));
  const order = [...new Set(trunks.flatMap(({ belts, outer }) => [...belts.flat(), ...(outer && !outer.isFluid ? [outer.itemId] : [])]))];
  const columnIds = [...order.filter((itemId) => !isMade.has(itemId)), ...plan.made.map(({ itemId }) => itemId)];
  const columns = new Map(columnIds.map((itemId, index): [string, BusColumn] => [itemId, { tx: index * busPitch, fromY: 0, taps: [] }]));
  const headX = columnIds.length * busPitch;
  // What is made of fluids alone needs no bus.
  const fieldX = columnIds.length ? headX + headWidth : 0;

  const grid = new TileGrid(catalog);
  const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) => grid.place({ prototypeId, tx, ty, dir });
  const powerConnections: Array<[number, number]> = [];
  const stock: MallStock[] = [];
  const inputs: PortSpec[] = [];
  const placed: PlacedTrunk[] = [];
  let bottom: number | undefined;
  for (const trunk of trunks) {
    const { belts, outer } = trunk;
    const split = trunk.makers ?? splitRows(trunk.chains, ({ itemId, stacks }) => (stacks === undefined ? Infinity : rank.get(itemId)!), (chain, upper) =>
      chain.reduce((sum, cell) => sum + craftsOf.get(cell)! * perCraft(onBelt(cell, belts[upper ? 1 : 0])), 0));
    const top = outer ? rows.behind : rows.upperEnd;
    // The splitter of a belt behind the machines stands one row higher, and the first row belongs to the ports.
    const beltRow = bottom === undefined ? (outer && !outer.isFluid ? 2 : 0) - top : bottom + (trunk.makers ? 0 : aisle) + 1 - top;
    const plans = (['upper', 'lower'] as const).map((side) => split[side].map((cell, at): CellPlan => planCell(
      cell, fieldX + at * shape.pitch, side === 'upper', belts, machine.craftingSpeed, palette))) as [CellPlan[], CellPlan[]];
    const tap = (itemId: string, row: number, toX: number) => columns.get(itemId)!.taps.push({ ty: beltRow + row, toX });
    const starts = belts.map((belt, row) => {
      if (belt.length === 1) tap(belt[0]!, singleRows[row]!, row && belts[0]!.length > 1 ? fieldX - 1 : headX);
      else {
        // The run from the eastern column goes first, or the other one would stand in its way.
        const [first, second] = [...belt].sort((a, b) => columns.get(b)!.tx - columns.get(a)!.tx);
        tap(first!, pairRows[row]![0], headX);
        tap(second!, pairRows[row]![1], headX);
      }
      return layHead(put, palette.belt.id, headX, beltRow, row, belts);
    });
    const all = plans.flat();
    for (const [row, start] of starts.entries()) {
      // A belt ends at the last arm that takes from it: nothing on it goes past a machine that wants it.
      const last = Math.max(...all.flatMap(({ tx, upper, near, far }) =>
        (upper === (row === 0) ? (near ? [tx + shape.nearColumn] : []) : far ? [tx + shape.farColumn] : [])));
      for (let tx = start; tx <= last; tx++) put(palette.belt.id, tx, beltRow + row, 'E');
    }
    if (outer && !outer.isFluid) tap(outer.itemId, rows.behind, Math.max(...all.flatMap(({ tx, behind }) => (behind ? [tx + shape.behindColumn + 1] : []))));
    if (trunk.makers) {
      for (const [side, own] of plans.entries()) {
        if (!own.length) continue;
        const ty = beltRow + (side ? rows.lowerEnd : rows.upperEnd);
        const column = columns.get(own[0]!.cell.itemId)!;
        column.fromY = ty;
        for (let tx = own.at(-1)!.tx + shape.nearColumn; tx > column.tx; tx--) put(palette.belt.id, tx, ty, 'W');
      }
    }
    const planOf = new Map(all.map((entry) => [entry.cell, entry]));
    for (const entry of all) {
      const chest = layCell(grid, entry, planOf, shape, beltRow, palette);
      const { itemId, stacks } = entry.cell;
      if (chest) stock.push({ itemId, tx: chest.tx, ty: chest.ty, stacks: stacks!, count: countOf(entry.cell), fullAfterSeconds: 0 });
    }
    placed.push({ trunk, beltRow, plans, starts });
    bottom = beltRow + (plans[1].length ? rows.lowerEnd : belts.length > 1 ? pairRows[1][1] + 1 : pairRows[0][1] + 1);
  }
  const blocked = layBus((entity) => grid.place(entity), [...columns.values()], {
    beltId: palette.belt.id, undergroundId: palette.undergroundId, splitterId: palette.splitterId,
    undergroundSpan: catalog.getEntity(palette.undergroundId).maxUndergroundDistance ?? 0
  });
  if (blocked) throw new MallRequestError('MALL_BUS_BLOCKED', `The belts of the mall cannot pass each other: ${blocked}`);

  const supplies: MallSupply[] = [];
  const width = Math.max(...placed.flatMap(({ plans }) => plans.map((own) => fieldX + own.length * shape.pitch)));
  for (const { trunk: { outer }, beltRow, plans: [upper] } of placed) {
    if (!outer?.isFluid) continue;
    const users = upper.filter(({ cell }) => cell.outer);
    layPipe(grid, users.map(({ cell, tx }) => tx + getActiveFluidPorts(machine, cell.recipe, 'N')[0]!.dx), beltRow + rows.behind, beltRow + rows.above, width, catalog);
    supplies.push({
      itemId: outer.itemId, isFluid: true, offset: beltRow + rows.behind, ratePerSecond: users.reduce((sum, { cell, craftsPerSecond }) => sum + craftsPerSecond * cell.outer!.amount, 0),
      total: users.reduce((sum, { cell }) => sum + craftsOf.get(cell)! * cell.outer!.amount, 0)
    });
  }

  const poles: PlacedEntity[] = [];
  for (const { plans, beltRow } of placed) {
    for (const side of plans) {
      const row = layPoles(grid, side, shape, beltRow, palette.pole, catalog);
      if (typeof row === 'string') return row;
      for (let at = 1; at < row.length; at++) powerConnections.push([row[at - 1]!.id, row[at]!.id]);
      if (row[0]) poles.push(row[0]);
    }
  }
  for (let at = 1; at < poles.length; at++) {
    try {
      // Relay poles are looked for tile by tile, so the reach is a whole number.
      connectPoles(grid, poles[at - 1]!, poles[at]!, Math.floor(palette.pole.wireReach!), powerConnections);
    } catch {
      return 'its wires are too short from one row to the next';
    }
  }

  const { rates, fullAfter } = fillMall(placed, columns, isMade, countOf, beltRate);
  // The first items go down the bus and along the trunk before a machine sees them, and the first craft starts when all are there.
  const tilesPerSecond = beltRate / (itemsPerLaneTile * lanesOfBelt);
  for (const { beltRow, plans } of placed) {
    for (const { cell: { itemId, stacks }, cell, tx } of plans.flat()) {
      if (stacks !== undefined) stock.find((entry) => entry.itemId === itemId)!.fullAfterSeconds = fullAfter.get(cell)! + Math.round((beltRow + tx) / tilesPerSecond + cell.recipe.craftTimeSec / machine.craftingSpeed);
    }
  }
  const solid = [...columns].filter(([itemId]) => !isMade.has(itemId)).map(([itemId, { tx }]): MallSupply =>
    ({ itemId, isFluid: false, offset: tx, ratePerSecond: rates.get(itemId)!, total: totals.get(itemId)! }));
  supplies.unshift(...solid);
  for (const { itemId, isFluid, offset, ratePerSecond } of supplies) {
    inputs.push({ id: `mall-in-${inputs.length + 1}-${itemId}`, itemId, isFluid, laneCount: 1, side: isFluid ? 'right' : 'top', offsetTile: offset, ratePerSec: ratePerSecond });
  }

  stock.sort((a, b) => a.fullAfterSeconds - b.fullAfterSeconds || rank.get(a.itemId)! - rank.get(b.itemId)!);
  const fullAfterSeconds = stock.at(-1)!.fullAfterSeconds;
  if (!Number.isFinite(fullAfterSeconds)) throw new MallRequestError('MALL_STALLED', `The chest of ${stock.at(-1)!.itemId} never fills up`);
  const bounds = grid.getBounds();
  const entities: CodecPlacedEntity[] = [...grid.getEntities()];
  const powerKW = entities.reduce((sum, { prototypeId }) => {
    const { electricPowerKW = 0, electricDrainKW = 0 } = catalog.getEntity(prototypeId);
    return sum + electricPowerKW + electricDrainKW;
  }, 0);
  const cells = trunks.flatMap(({ cells: own }) => own);
  const id = 'mall';
  const issues: ValidationIssue[] = [{
    code: 'MALL_CALCULATED', severity: 'warning', blockId: id, message: 'The time to fill the chests is calculated for full belts'
  }];
  const first = request.items.find(({ itemId }) => stock.some((entry) => entry.itemId === itemId))!.itemId;
  const places = ({ itemId, ratePerSecond }: MallSupply, place: string) => `${itemId} ${round(ratePerSecond)}/s in ${place}`;
  const pipes = supplies.filter(({ isFluid }) => isFluid);
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      id, label: `Mall: ${nameOfId(first)}${stock.length > 1 ? ` and ${stock.length - 1} more` : ''}`, width: bounds.width, height: bounds.height, entities, inputs, outputs: [], powerConnections,
      description: plainWords([
        ...flowLines({ bring: `at most ${flowWords(inputs)}`, get: stock.length > 1 ? `${stock.length} kinds of items, each in its own chest` : idWords(stock[0]!.itemId) }),
        `${cells.length} × ${machine.id}, ${stock.length} chests with a limit: ${stock.map(({ itemId, stacks }) => `${itemId} ${stacks}`).join(', ')} stacks.`,
        `In on the north edge, one material per belt: ${solid.map((supply) => places(supply, `column ${supply.offset + 1}`)).join(', ')}.`,
        ...(pipes.length ? [`Pipes on the east edge: ${pipes.map((supply) => places(supply, `row ${supply.offset + 1}`)).join(', ')}.`] : []),
        ...(makers.made.length ? [`Made here: ${makers.made.map(({ itemId, machines }) => `${itemId} by ${machines} × ${machine.id}`).join(', ')}.`] : []),
        `Peak power ${round(powerKW / 1000)} MW. All chests are full after about ${Math.ceil(fullAfterSeconds / 60)} min.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n'), catalog)
    }, catalog),
    machineId: machine.id, machineCount: cells.length, helperCount: cells.filter(({ stacks, isMaker }) => stacks === undefined && !isMaker).length, made: makers.made,
    chestId: palette.chest.id, poleId: palette.pole.id, stock, supplies, refused, fullAfterSeconds, powerKW, issues
  };
}

/** When the chests of the mall are full, and the most each belt of the bus must bring for that. */
function fillMall(
  placed: readonly PlacedTrunk[], columns: ReadonlyMap<string, BusColumn>, isMade: ReadonlySet<string>, countOf: (cell: MallCell) => number, beltRate: number
): { rates: Map<string, number>; fullAfter: Map<MallCell, number> } {
  const ids = [...columns.keys()];
  // One row of arms fills one lane, so a belt made in the mall is half full at best.
  const sources = ids.map((itemId): FillSource => {
    const { fromY, taps } = columns.get(itemId)!;
    return isMade.has(itemId) ? { rate: beltRate / 2, stock: itemsPerLaneTile * (Math.max(...taps.map(({ ty }) => ty)) - fromY) } : { rate: beltRate };
  });
  const lanes: FillLane[] = [];
  const machines: Array<{ entry: CellPlan; materials: Array<{ lane: number; amount: number }> }> = [];
  for (const { trunk: { belts, outer }, plans } of placed) {
    const laneOf = belts.map((belt) => new Map(belt.map((itemId) => {
      lanes.push({ source: ids.indexOf(itemId), rate: isMade.has(itemId) ? beltRate / 2 : beltRate / belt.length });
      return [itemId, lanes.length - 1];
    })));
    if (outer && !outer.isFluid) lanes.push({ source: ids.indexOf(outer.itemId), rate: sources[ids.indexOf(outer.itemId)]!.rate });
    const behind = lanes.length - 1;
    for (const entry of plans.flat().sort((a, b) => a.tx - b.tx || Number(b.upper) - Number(a.upper))) {
      const [near, far] = entry.upper ? [laneOf[0], laneOf[1]] : [laneOf[1], laneOf[0]];
      machines.push({ entry, materials: [
        ...entry.cell.materials.map(({ itemId, amount }) => ({ lane: (near?.get(itemId) ?? far?.get(itemId))!, amount })),
        ...(entry.cell.outer && !entry.cell.outer.isFluid ? [{ lane: behind, amount: entry.cell.outer.amount }] : [])
      ] });
    }
  }
  const { fullAfter, peak } = fillTimes(machines.map(({ entry: { cell, craftsPerSecond, links, out }, materials }): FillMachine => ({
    craftsPerSecond, amount: cell.amount, materials,
    parts: cell.parts.map(({ maker, amount }, at) => ({ maker: machines.findIndex(({ entry }) => entry.cell === maker), amount, armRate: links[at]!.directItemsPerSecond! })),
    ...(cell.isMaker && { feeds: ids.indexOf(cell.itemId) }),
    ...(out && !cell.isMaker && { chest: { items: countOf(cell), armRate: out.directItemsPerSecond! } })
  })), sources, lanes);
  return { rates: new Map(ids.map((itemId, at) => [itemId, Math.min(peak[at]!, sources[at]!.rate)])), fullAfter: new Map(machines.map(({ entry }, at) => [entry.cell, fullAfter[at] ?? 0])) };
}

/** The belts between the bus and the machines: two runs are joined lane by lane, and the second belt comes up beside the first. Returns where the belt goes on. */
function layHead(
  put: (prototypeId: string, tx: number, ty: number, dir: CardinalDir) => unknown, beltId: string, headX: number, beltRow: number, row: number, belts: readonly string[][]
): number {
  const ty = beltRow + row;
  const isPair = belts[row]!.length > 1;
  const joinRow = row === 0 ? ty : beltRow + (isPair ? pairRows[1][0] + 1 : singleRows[1]);
  const joined = isPair ? placeLaneMerger(put, beltId, headX, joinRow) : headX;
  if (row === 0) return joined;
  const climb = belts[0]!.length > 1 ? headX + headWidth - 1 : isPair ? joined + 1 : headX;
  if (isPair) for (let tx = joined; tx < climb; tx++) put(beltId, tx, joinRow, 'E');
  for (let at = joinRow; at > ty; at--) put(beltId, climb, at, 'N');
  return climb;
}

/** A pipe from the east edge along row `ty` to every column of `at`, and from there down to the machine below. Underground between the machines. */
function layPipe(grid: TileGrid, at: readonly number[], ty: number, machineTopRow: number, width: number, catalog: IGameDataCatalog): void {
  const { pipe, toGround } = pipeParts(catalog);
  const put = (prototypeId: string, tx: number, row: number, dir: CardinalDir) => grid.place({ prototypeId, tx, ty: row, dir });
  let from = width;
  for (const to of [...at].sort((a, b) => b - a)) {
    while (from - to > 1) {
      if (from - to === 2) {
        put(pipe.id, --from, ty, 'N');
        continue;
      }
      put(toGround.id, from - 1, ty, 'E');
      from = Math.max(from - 1 - toGround.maxUndergroundDistance!, to + 1);
      put(toGround.id, from, ty, 'W');
    }
    for (let row = ty; row < machineTopRow; row++) put(pipe.id, to, row, 'N');
    from = to;
  }
}

/** What a machine takes from a belt. The first belt is the nearer one of the upper row, the second belt that of the lower row. */
const onBelt = (cell: MallCell, belt: readonly string[] | undefined) => cell.materials.filter(({ itemId }) => belt?.includes(itemId));
const perCraft = (items: MallCell['materials']) => items.reduce((sum, { amount }) => sum + amount, 0);

/** Arms of one machine, each just fast enough, and the crafts per second they allow. */
function planCell(
  cell: MallCell, tx: number, upper: boolean, belts: readonly string[][], craftingSpeed: number, { nearArms, farArms }: Palette
): CellPlan {
  const fullSpeed = craftingSpeed / cell.recipe.craftTimeSec;
  const near = onBelt(cell, belts[upper ? 0 : 1]);
  // Both belts of a trunk with makers may carry the same material.
  const far = onBelt(cell, belts[upper ? 1 : 0]).filter((material) => !near.includes(material));
  const beltArm = (arms: readonly EntityPrototype[], items: MallCell['materials']) => (items.length
    ? enoughArm(arms, fullSpeed * perCraft(items), (arm) => beltArmRate(arm, items.length)) : undefined);
  const nearArm = beltArm(nearArms, near);
  const farArm = beltArm(farArms, far);
  const solidOuter = cell.outer && !cell.outer.isFluid ? [cell.outer] : [];
  const behindArm = beltArm(farArms, solidOuter);
  const fed = Math.min(fullSpeed,
    ...(nearArm ? [beltArmRate(nearArm, near.length) / perCraft(near)] : []), ...(farArm ? [beltArmRate(farArm, far.length) / perCraft(far)] : []),
    ...(behindArm ? [beltArmRate(behindArm, 1) / perCraft(solidOuter)] : []));
  // An arm that puts a product on a belt is the last thing that can hold its machine up.
  const toBelt = cell.isMaker && enoughArm(nearArms, fed * cell.amount, (arm) => beltArmRate(arm, 1));
  const craftsPerSecond = toBelt ? Math.min(fed, beltArmRate(toBelt, 1) / cell.amount) : fed;
  const direct = (need: number) => enoughArm(nearArms, need, (arm) => arm.directItemsPerSecond!);
  return {
    cell, tx, upper, craftsPerSecond, ...(nearArm && { near: nearArm }), ...(farArm && { far: farArm }), ...(behindArm && { behind: behindArm }), ...(toBelt && { out: toBelt }),
    ...(cell.stacks !== undefined && { out: direct(craftsPerSecond * cell.amount) }), links: cell.parts.map(({ amount }) => direct(craftsPerSecond * amount))
  };
}

/** Top row of the machines on one side of the trunk. */
const machineTop = (shape: CellShape, beltRow: number, upper: boolean) => (upper ? beltRow - 1 - shape.machine.height : beltRow + 3);

/** Places a machine with its arms and its chest, which is returned. An arm faces what it takes. */
function layCell(
  grid: TileGrid, { cell, tx, upper, near, far, behind, out, links }: CellPlan, planOf: ReadonlyMap<MallCell, CellPlan>, shape: CellShape, beltRow: number,
  { machine, chest }: Palette
): PlacedEntity | undefined {
  const top = machineTop(shape, beltRow, upper);
  const armRow = upper ? beltRow - 1 : beltRow + 2;
  const chestArmRow = upper ? top - 1 : top + shape.machine.height;
  const toTrunk = upper ? 'S' : 'N';
  grid.place({ prototypeId: machine.id, tx, ty: top, dir: 'N', recipeId: cell.recipe.id });
  if (near) grid.place({ prototypeId: near.id, tx: tx + shape.nearColumn, ty: armRow, dir: toTrunk });
  if (far) grid.place({ prototypeId: far.id, tx: tx + shape.farColumn, ty: armRow, dir: toTrunk });
  if (behind) grid.place({ prototypeId: behind.id, tx: tx + shape.behindColumn, ty: chestArmRow, dir: upper ? 'N' : 'S' });
  for (const [index, { maker }] of cell.parts.entries()) {
    const makerLeft = planOf.get(maker)!.tx < tx;
    const service = makerLeft ? tx - 1 : tx + shape.machine.width;
    grid.place({ prototypeId: links[index]!.id, tx: service, ty: top + shape.linkRow, dir: makerLeft ? 'W' : 'E' });
  }
  if (!out) return undefined;
  // The pipe of a fluid comes down the middle of the machine, so the chest stands beside it.
  const chestColumn = tx + (cell.outer?.isFluid ? shape.behindColumn : shape.nearColumn);
  grid.place({ prototypeId: out.id, tx: chestColumn, ty: chestArmRow, dir: toTrunk });
  if (cell.stacks === undefined) return undefined;
  const limited: Omit<CodecPlacedEntity, 'id'> = {
    prototypeId: chest.id, tx: chestColumn, ty: chestArmRow - directionStep[toTrunk][1], dir: 'N', bar: cell.stacks
  };
  return grid.place(limited);
}

/**
 * Poles in the service columns of one row, each as far along as it can stand while everything before it has power: with a
 * wide supply area every other column needs none. Returns what the pole cannot do, if it does not fit.
 */
function layPoles(
  grid: TileGrid, cells: readonly CellPlan[], shape: CellShape, beltRow: number, pole: EntityPrototype, catalog: IGameDataCatalog
): PlacedEntity[] | string {
  const first = cells[0];
  if (!first) return [];
  const top = machineTop(shape, beltRow, first.upper);
  const ty = top + shape.poleRow;
  // The first column is before the machines: above the trunk it is free, and a small pole there reaches what stands at the edge.
  const columns = [...(first.upper && first.tx > 0 ? [first.tx - 1] : []), ...cells.map(({ tx }) => tx + shape.machine.width)];
  // From the arm into the chest to the arm at the belt, whichever of them is above.
  const [from, to] = [top - 1, top + shape.machine.height];
  const consumers = grid.getEntities()
    .filter((entity) => entity.ty >= from && entity.ty <= to && (catalog.getEntity(entity.prototypeId).electricPowerKW ?? 0) > 0)
    .sort((a, b) => a.tx - b.tx || a.ty - b.ty);
  const placed: PlacedEntity[] = [];
  const powers = (tx: number, entity: PlacedEntity) => poleCoversEntity(pole, { tx, ty, dir: 'N' }, catalog.getEntity(entity.prototypeId), entity);
  const put = (tx: number) => placed.push(grid.place({ prototypeId: pole.id, tx, ty, dir: 'N' }));
  for (const entity of consumers) {
    if (placed.some(({ tx }) => powers(tx, entity))) continue;
    const column = columns.filter((tx) => powers(tx, entity)).at(-1);
    if (column === undefined) return `its supply area does not cover the ${entity.prototypeId}`;
    for (let last = placed.at(-1)?.tx; last !== undefined && column - last > pole.wireReach!; last = placed.at(-1)!.tx) {
      const next = columns.filter((tx) => tx > last! && tx - last! <= pole.wireReach!).at(-1);
      if (next === undefined) return `its wires are too short for ${shape.pitch} tiles`;
      put(next);
    }
    put(column);
  }
  return placed;
}
