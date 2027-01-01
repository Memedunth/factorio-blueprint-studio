import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity, WiredBlueprint } from '../codec/blueprintCodec.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, flowWords, idWords, nameOfId, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { placeLaneMerger } from '../stamps/laneMerger.js';
import { connectPoles } from '../stamps/rowPower.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { fillTimes } from './mallFill.js';
import type { FillMachine } from './mallFill.js';
import { beltArmRate, enoughArm, mallArms, mallEpsilon, mallPoles, MallRequestError, selectMallChest } from './mallModel.js';
import type { MallChest, MallMachine, MallRequest } from './mallModel.js';
import { planMall } from './mallPlan.js';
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

/** A material the player brings to the west edge. */
export interface MallSupply {
  itemId: string;
  trunk: number;
  /** Row of the port. */
  ty: number;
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
  out?: EntityPrototype;
  links: EntityPrototype[];
  craftsPerSecond: number;
}

/** Everything of the catalog a mall is built of. */
interface Palette {
  machine: MallMachine;
  belt: EntityPrototype;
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
 * length change sides as long as that leaves them less to do.
 */
function splitRows(
  chains: MallTrunk['chains'], rankOf: (cell: MallCell) => number, far: (chain: readonly MallCell[], upper: boolean) => number
): { upper: MallCell[]; lower: MallCell[] } {
  const rank = (chain: readonly MallCell[]) => Math.min(...chain.map(rankOf));
  const placed: Array<{ chain: readonly MallCell[]; upper: boolean }> = [];
  const length = (upper: boolean) => placed.reduce((sum, entry) => sum + (entry.upper === upper ? entry.chain.length : 0), 0);
  for (const chain of [...chains].sort((a, b) => b.length - a.length || rank(a) - rank(b))) {
    const longer = length(true) - length(false);
    // The first chain goes up: the drawing begins with the chests of the upper row.
    placed.push({ chain, upper: !placed.length || longer < 0 || (longer === 0 && far(chain, true) <= far(chain, false)) });
  }
  const gain = ({ chain, upper }: (typeof placed)[number]) => far(chain, upper) - far(chain, !upper);
  for (let moved = true; moved;) {
    moved = false;
    for (const a of placed) {
      const b = placed.find((other) => other.upper !== a.upper && other.chain.length === a.chain.length && gain(a) + gain(other) > mallEpsilon);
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

/**
 * A mall: one machine per item between a chest of its own and a trunk of two belts with one material on each lane. Machines
 * stand on both sides of the trunk. An arm of reach one takes from the nearer belt and a long one from the farther belt, so
 * every machine reaches all four lanes. What a machine needs of another item's product it takes straight from that machine,
 * which stands next to it: the chests belong to the player alone, and a full one stops nobody but the arm in front of it.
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
  const belt = catalog.getEntity(catalog.getBeltEntityId(request.beltTier ?? 'yellow'));
  const palette = {
    machine, belt, chest, nearArms: mallArms(catalog, research, 1, request.inserterId), farArms: mallArms(catalog, research, 2)
  };
  const failures: string[] = [];
  for (const pole of mallPoles(catalog, research, request.poleId)) {
    const mall = layMall(request, plan, { ...palette, pole }, catalog);
    if (typeof mall !== 'string') return mall;
    failures.push(`${pole.id}: ${mall}`);
  }
  throw new MallRequestError('MALL_POLE_UNSUITABLE', `No pole fits the ${machine.id}: ${failures.join('; ')}`);
}

/** The whole mall with one kind of pole, or why this pole does not fit. */
function layMall(request: MallRequest, { machine, trunks, refused }: MallPlan, palette: Palette, catalog: IGameDataCatalog): Mall | string {
  const size = getEntityFootprint(machine, 'N');
  const shape: CellShape = {
    machine: size, pitch: size.width + 1, nearColumn: size.width - 2, farColumn: size.width - 1, poleRow: Math.floor(size.height / 2), linkRow: 0
  };
  const stackSize = (itemId: string) => {
    const items = catalog.getStackSize?.(itemId);
    if (!items) throw new MallRequestError('MALL_LIMIT', `Catalog has no stack size of ${itemId}`);
    return items;
  };
  const grid = new TileGrid(catalog);
  const powerConnections: Array<[number, number]> = [];
  const stock: MallStock[] = [];
  const supplies: MallSupply[] = [];
  const inputs: PortSpec[] = [];
  const rank = new Map(request.items.map(({ itemId }, index) => [itemId, index]));
  let lastPole: PlacedEntity | undefined;
  let top = 0;
  for (const [index, trunk] of trunks.entries()) {
    const countOf = ({ itemId, stacks }: MallCell) => (stacks ?? 0) * stackSize(itemId);
    const crafts = totalCrafts(trunk, countOf);
    const totals = new Map(trunk.materials.map((material) => [material, trunk.cells.reduce((sum, cell) =>
      sum + crafts.get(cell)! * (cell.materials.find(({ itemId }) => itemId === material)?.amount ?? 0), 0)]));
    const belts = splitLanes(trunk.materials, totals);
    const rows = splitRows(trunk.chains, ({ itemId, stacks }) => (stacks === undefined ? Infinity : rank.get(itemId)!), (chain, upper) =>
      chain.reduce((sum, cell) => sum + crafts.get(cell)! * perCraft(onBelt(cell, belts[upper ? 1 : 0])), 0));

    const beltRow = top + 2 + size.height + 1;
    const head = layHead(grid, palette.belt.id, beltRow, belts);
    const plans = (['upper', 'lower'] as const).map((side) => rows[side].map((cell, at): CellPlan => planCell(
      cell, head.width + at * shape.pitch, side === 'upper', belts, machine.craftingSpeed, palette)));
    const all = plans.flat();
    const planOf = new Map(all.map((entry) => [entry.cell, entry]));

    for (const entry of all) {
      const chest = layCell(grid, entry, planOf, shape, beltRow, palette);
      const { itemId, stacks } = entry.cell;
      if (chest) stock.push({ itemId, tx: chest.tx, ty: chest.ty, stacks: stacks!, count: countOf(entry.cell), fullAfterSeconds: 0 });
    }
    for (const [row] of belts.entries()) {
      // A belt ends at the last arm that takes from it: nothing on it goes past a machine that wants it.
      const last = Math.max(...all.flatMap(({ tx, upper, near, far }) =>
        (upper === (row === 0) ? (near ? [tx + shape.nearColumn] : []) : far ? [tx + shape.farColumn] : [])));
      for (let tx = head.starts[row]!; tx <= last; tx++) grid.place({ prototypeId: palette.belt.id, tx, ty: beltRow + row, dir: 'E' });
    }

    const poles: PlacedEntity[] = [];
    for (const side of plans) {
      const placed = layPoles(grid, side, shape, beltRow, palette.pole, catalog);
      if (typeof placed === 'string') return placed;
      for (let at = 1; at < placed.length; at++) powerConnections.push([placed[at - 1]!.id, placed[at]!.id]);
      if (placed[0]) poles.push(placed[0]);
    }
    for (const pole of poles) {
      // Relay poles are looked for tile by tile, so the reach is a whole number.
      if (lastPole) connectPoles(grid, lastPole, pole, Math.floor(palette.pole.wireReach!), powerConnections);
      lastPole = pole;
    }

    const { lanes, fullAfter } = fillTrunk(all, belts, countOf, palette.belt.beltCapacity!);
    for (const [{ itemId, stacks }, seconds] of fullAfter) if (stacks !== undefined) stock.find((entry) => entry.itemId === itemId)!.fullAfterSeconds = seconds;
    for (const { itemId, ratePerSecond } of lanes) {
      const ty = head.ports.get(itemId)!;
      supplies.push({ itemId, trunk: index, ty, ratePerSecond, total: totals.get(itemId)! });
      inputs.push({ id: `mall-in-${index + 1}-${itemId}`, itemId, isFluid: false, laneCount: 1, side: 'left', offsetTile: ty, ratePerSec: ratePerSecond });
    }
    // An empty lower row leaves only the feeds of the head below the belts.
    top = Math.max(head.bottom, rows.lower.length ? machineTop(shape, beltRow, false) + size.height + 1 : 0) + 1 + aisle;
  }

  stock.sort((a, b) => a.fullAfterSeconds - b.fullAfterSeconds || rank.get(a.itemId)! - rank.get(b.itemId)!);
  const fullAfterSeconds = stock.at(-1)!.fullAfterSeconds;
  if (!Number.isFinite(fullAfterSeconds)) throw new MallRequestError('MALL_STALLED', `The chest of ${stock.at(-1)!.itemId} never fills up`);
  const { width, height } = grid.getBounds();
  const entities: CodecPlacedEntity[] = [...grid.getEntities()];
  const powerKW = entities.reduce((sum, { prototypeId }) => {
    const { electricPowerKW = 0, electricDrainKW = 0 } = catalog.getEntity(prototypeId);
    return sum + electricPowerKW + electricDrainKW;
  }, 0);
  const cells = trunks.flatMap(({ cells: own }) => own);
  const id = 'mall';
  const issues: ValidationIssue[] = [{
    code: 'MALL_CALCULATED', severity: 'warning', blockId: id, message: 'The time to fill the chests is calculated for full belts; in the game the last chest was full within 15 % of it'
  }];
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      id, label: `Mall: ${nameOfId(request.items.find(({ itemId }) => stock.some((entry) => entry.itemId === itemId))!.itemId)}${stock.length > 1 ? ` and ${stock.length - 1} more` : ''}`, width, height, entities, inputs, outputs: [], powerConnections,
      description: plainWords([
        ...flowLines({ bring: `at most ${flowWords(inputs)}`, get: stock.length > 1 ? `${stock.length} kinds of items, each in its own chest` : idWords(stock[0]!.itemId) }),
        `${cells.length} × ${machine.id}, ${stock.length} chests with a limit: ${stock.map(({ itemId, stacks }) => `${itemId} ${stacks}`).join(', ')} stacks.`,
        `In on the west edge, one material per belt: ${supplies.map(({ itemId, ratePerSecond, ty }) =>
          `${itemId} ${round(ratePerSecond)}/s in row ${ty + 1}`).join(', ')}.`,
        `Peak power ${round(powerKW / 1000)} MW. All chests are full after about ${Math.ceil(fullAfterSeconds / 60)} min.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n'), catalog)
    }, catalog),
    machineId: machine.id, machineCount: cells.length, helperCount: cells.length - stock.length, chestId: palette.chest.id, poleId: palette.pole.id,
    stock, supplies, refused, fullAfterSeconds, powerKW, issues
  };
}

/** When the chests of one trunk are full, and the most each lane must bring for that. */
function fillTrunk(
  plans: readonly CellPlan[], belts: readonly string[][], countOf: (cell: MallCell) => number, beltRate: number
): { lanes: Array<{ itemId: string; ratePerSecond: number }>; fullAfter: Map<MallCell, number> } {
  const lanes = belts.flatMap((belt) => belt.map((itemId) => ({ itemId, rate: beltRate / belt.length })));
  const order = [...plans].sort((a, b) => a.tx - b.tx || Number(b.upper) - Number(a.upper));
  const { fullAfter, peak } = fillTimes(order.map(({ cell, craftsPerSecond, links, out }): FillMachine => ({
    craftsPerSecond, amount: cell.amount,
    materials: cell.materials.map(({ itemId, amount }) => ({ lane: lanes.findIndex((lane) => lane.itemId === itemId), amount })),
    parts: cell.parts.map(({ maker, amount }, at) => ({
      maker: order.findIndex((other) => other.cell === maker), amount, armRate: links[at]!.directItemsPerSecond!
    })),
    ...(out && { chest: { items: countOf(cell), armRate: out.directItemsPerSecond! } })
  })), lanes.map(({ rate }) => rate));
  return {
    lanes: lanes.map(({ itemId }, lane) => ({ itemId, ratePerSecond: peak[lane]! })),
    fullAfter: new Map(order.map(({ cell }, at) => [cell, fullAfter[at] ?? 0]))
  };
}

/** The belts that put each material on its lane. */
interface Head {
  width: number;
  /** The last row it takes. */
  bottom: number;
  /** Column from which each trunk belt goes on. */
  starts: number[];
  /** Row of the port of every material. */
  ports: Map<string, number>;
}

function layHead(grid: TileGrid, beltId: string, beltRow: number, belts: readonly string[][]): Head {
  const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) => grid.place({ prototypeId, tx, ty, dir });
  const ports = new Map<string, number>();
  const starts: number[] = [];
  let width = 0;
  for (const [row, belt] of belts.entries()) {
    const ty = beltRow + row;
    if (belt.length === 1) {
      ports.set(belt[0]!, ty);
      starts.push(0);
      continue;
    }
    // The second belt joins its lanes two rows lower, clear of the feed of the first one, and then moves up beside it.
    const mergeRow = ty + 2 * row;
    const start = placeLaneMerger(put, beltId, 0, mergeRow);
    ports.set(belt[0]!, mergeRow - 1);
    ports.set(belt[1]!, mergeRow + 1);
    if (mergeRow === ty) starts.push(start);
    else {
      const turn = start + 2;
      for (let tx = start; tx < turn; tx++) put(beltId, tx, mergeRow, 'E');
      for (let at = mergeRow; at > ty; at--) put(beltId, turn, at, 'N');
      starts.push(turn);
    }
    width = Math.max(width, starts.at(-1)! + 1);
  }
  return { width, bottom: Math.max(beltRow + belts.length - 1, ...ports.values()), starts, ports };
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
  const far = onBelt(cell, belts[upper ? 1 : 0]);
  const beltArm = (arms: readonly EntityPrototype[], items: MallCell['materials']) => (items.length
    ? enoughArm(arms, fullSpeed * perCraft(items), (arm) => beltArmRate(arm, items.length)) : undefined);
  const nearArm = beltArm(nearArms, near);
  const farArm = beltArm(farArms, far);
  const craftsPerSecond = Math.min(fullSpeed,
    ...(nearArm ? [beltArmRate(nearArm, near.length) / perCraft(near)] : []), ...(farArm ? [beltArmRate(farArm, far.length) / perCraft(far)] : []));
  const direct = (need: number) => enoughArm(nearArms, need, (arm) => arm.directItemsPerSecond!);
  return {
    cell, tx, upper, craftsPerSecond, ...(nearArm && { near: nearArm }), ...(farArm && { far: farArm }),
    ...(cell.stacks !== undefined && { out: direct(craftsPerSecond * cell.amount) }), links: cell.parts.map(({ amount }) => direct(craftsPerSecond * amount))
  };
}

/** Top row of the machines on one side of the trunk. */
const machineTop = (shape: CellShape, beltRow: number, upper: boolean) => (upper ? beltRow - 1 - shape.machine.height : beltRow + 3);

/** Places a machine with its arms and its chest, which is returned. An arm faces what it takes. */
function layCell(
  grid: TileGrid, { cell, tx, upper, near, far, out, links }: CellPlan, planOf: ReadonlyMap<MallCell, CellPlan>, shape: CellShape, beltRow: number,
  { machine, chest }: Palette
): PlacedEntity | undefined {
  const top = machineTop(shape, beltRow, upper);
  const armRow = upper ? beltRow - 1 : beltRow + 2;
  const chestArmRow = upper ? top - 1 : top + shape.machine.height;
  const toTrunk = upper ? 'S' : 'N';
  grid.place({ prototypeId: machine.id, tx, ty: top, dir: 'N', recipeId: cell.recipe.id });
  if (near) grid.place({ prototypeId: near.id, tx: tx + shape.nearColumn, ty: armRow, dir: toTrunk });
  if (far) grid.place({ prototypeId: far.id, tx: tx + shape.farColumn, ty: armRow, dir: toTrunk });
  for (const [index, { maker }] of cell.parts.entries()) {
    const makerLeft = planOf.get(maker)!.tx < tx;
    const service = makerLeft ? tx - 1 : tx + shape.machine.width;
    grid.place({ prototypeId: links[index]!.id, tx: service, ty: top + shape.linkRow, dir: makerLeft ? 'W' : 'E' });
  }
  if (!out || cell.stacks === undefined) return undefined;
  grid.place({ prototypeId: out.id, tx: tx + shape.nearColumn, ty: chestArmRow, dir: toTrunk });
  const limited: Omit<CodecPlacedEntity, 'id'> = {
    prototypeId: chest.id, tx: tx + shape.nearColumn, ty: chestArmRow - directionStep[toTrunk][1], dir: 'N', bar: cell.stacks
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
  const columns = cells.map(({ tx }) => tx + shape.machine.width);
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
