import type { BlockSpec, BuildContext, CardinalDir, FactoryPlanIR, IGameDataCatalog, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { buildBeltNetwork } from '../grid/beltNetwork.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { isBelt, isSplitter, isUndergroundBelt } from '../grid/entityRoles.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { LaneFlowValidationRule } from '../validators/laneFlowRule.js';
import { burnerFuel } from '../validators/burnerFuel.js';
import { spoilageSteps } from '../surfaces/spoilage.js';
import { bufferCatalystOverflow, reserveSeconds } from './catalystOverflow.js';
import { withBlockPorts } from './blockPorts.js';

type BeltNetwork = ReturnType<typeof buildBeltNetwork>;

/** Loops up to this many: the route search tries every order and side of them; more loops get ordered layouts. */
const exhaustiveLoops = 4;
/** Loops one block closes at most (one per returned item and machine row). */
const maxLoops = 160;
/** Items a belt lane holds per tile. */
const itemsPerLaneTile = 4;

/** A tile as one number: the route search tries up to hundreds of frames over the same large block, and text keys took most of its time. */
const tileKey = (tx: number, ty: number) => tx * 0x100000 + ty;

type Route = 'top' | 'bottom';
/**
 * `gain`: the block makes more than it takes back, and the surplus passes the machines on its way out; `hold`: it
 * makes more, but the machines need most of it back (Kovarex: 40 of 41), so the loop keeps a stock and only the
 * overflow of a priority splitter leaves; `loss`: it takes more (the rest comes in); `even`: the loop alone.
 */
type Kind = 'gain' | 'hold' | 'loss' | 'even';
/**
 * Share of a returned item that the machines need back above which a gain loop holds its stock. A loop that passes
 * the machines leaks what an arm misses: in Factorio 2.1.25 Kovarex (40 of 41) delivered 54 % of plan that way, eggs
 * (1 of 2.5) and nutrients burnt as fuel deliver their plan.
 */
const holdShare = 0.5;

interface Loop {
  item: string;
  input: PortSpec;
  output: PortSpec;
  net: number;
  kind: Kind;
  /** Lane of the item at the output port: 0 right of travel, 1 left. */
  lane: 0 | 1;
  /** A gain loop's surplus leaves past the last machine: the end of the input belt inside the block. */
  end?: { tx: number; ty: number };
}

export interface CatalystLoopOutcome {
  /** Solid items that are both an input and an output of the block. */
  items: string[];
  /** The block with the loops closed; absent when they could not be (see `reason`). */
  spatial?: WiredBlueprint;
  reason?: string;
}

/** Solid items with both an input and an output port: the block returns them to itself. */
export function sharedSolidItems(spatial: Pick<WiredBlueprint, 'inputs' | 'outputs'>): string[] {
  const inputs = new Set(spatial.inputs.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId));
  return [...new Set(spatial.outputs.filter(({ isFluid, itemId }) => !isFluid && inputs.has(itemId)).map(({ itemId }) => itemId))].sort();
}

/** Links below this rate are rounding left over from re-pairing (`withoutClosedLoopLinks`). */
const linkEpsilon = 1e-12;
const externalBlocks = new Set(['RAW_INPUT', 'FINAL_OUTPUT', 'SURPLUS_OUTPUT']);

/**
 * The plan as the single-blueprint layouts route it. The solver plans a looped item at gross rates: the block takes all
 * it needs and gives all it makes, partly to itself (the feedback link) and partly to or from other blocks. A block
 * whose loop frame closed (`closeCatalystLoops`) returns the item inside itself and exposes one port of it, at the net
 * rate, so its links of the item are re-paired: what came in from a source and what went out to a consumer cancel, the
 * source then serves that consumer itself, and only the net rate stays on the block's own side. A link from the block to
 * itself just goes, a pair from the outside to the outside (raw input that left as surplus) too. The flows of every
 * other block keep their totals. Blocks that kept gross ports keep their links, and the plan is the same object when
 * nothing changes. Generic: no recipe is named; the built ports decide.
 */
export function withoutClosedLoopLinks(
  plan: FactoryPlanIR,
  blocks: ReadonlyArray<{ spec: Pick<BlockSpec, 'id'>; spatial: Pick<WiredBlueprint, 'inputs' | 'outputs'> }>
): FactoryPlanIR {
  type Link = FactoryPlanIR['links'][number];
  let links: Link[] = plan.links;
  for (const { spec, spatial } of blocks) {
    const shared = new Set(sharedSolidItems(spatial));
    const items = [...new Set(links.filter((link) => !link.isFluid && link.toBlockId === spec.id && !shared.has(link.itemId)
      && links.some((out) => !out.isFluid && out.fromBlockId === spec.id && out.itemId === link.itemId)).map(({ itemId }) => itemId))].sort();
    for (const item of items) {
      const own = (link: Link) => !link.isFluid && link.itemId === item;
      const ins = links.filter((link) => own(link) && link.toBlockId === spec.id && link.fromBlockId !== spec.id).map((link) => ({ link, rate: link.ratePerSec }));
      const outs = links.filter((link) => own(link) && link.fromBlockId === spec.id && link.toBlockId !== spec.id).map((link) => ({ link, rate: link.ratePerSec }));
      const paired: Link[] = [];
      for (const into of ins) {
        for (const out of outs) {
          const rate = Math.min(into.rate, out.rate);
          if (rate <= linkEpsilon) continue;
          into.rate -= rate;
          out.rate -= rate;
          const { fromBlockId } = into.link;
          const { toBlockId } = out.link;
          if ((externalBlocks.has(fromBlockId) && externalBlocks.has(toBlockId)) || fromBlockId === toBlockId) continue;
          paired.push({ ...into.link, toBlockId, ratePerSec: rate, laneCount: Math.max(1, Math.min(into.link.laneCount, out.link.laneCount)) });
        }
      }
      const left = new Map([...ins, ...outs].map(({ link, rate }) => [link, rate]));
      links = links.flatMap((link): Link[] => {
        if (own(link) && link.fromBlockId === spec.id && link.toBlockId === spec.id) return [];
        const rate = left.get(link);
        if (rate === undefined) return [link];
        return rate > linkEpsilon ? [{ ...link, ratePerSec: rate }] : [];
      });
      links.push(...paired);
    }
  }
  return links === plan.links ? plan : { ...plan, links };
}

interface Column {
  x: number;
  /** Rows the column occupies between its two turns (exclusive). */
  top: number;
  bottom: number;
}

/** Area, entities and place among the tried frames: compared in this order, less is better. */
type Cost = readonly [number, number, number];

interface Placement {
  /** Empty when the frame was only counted. */
  entities: Array<Omit<PlacedEntity, 'id'>>;
  entityCount: number;
  inputs: PortSpec[];
  outputs: PortSpec[];
  minX: number;
  minY: number;
  width: number;
  height: number;
  /** Belt tiles that each loop adds, by its output port. */
  frameTiles: Map<string, number>;
  /** Belt tiles of a `hold` loop past its splitter, which fill before the surplus leaves, by its output port. */
  backlogTiles: Map<string, number>;
}

/**
 * Closes the catalyst loops of a built block. A block whose recipe returns its own input (Kovarex, eggs, bacteria,
 * crushed chunks, a burner that makes its own fuel) gets a belt frame around it that carries each returned item from its
 * output port back to its input port, so the machines are served first:
 * - `gain` (the block makes more than it takes): the input belt runs on past the last machine to the output port, so
 *   the machines take what they need from the passing loop and only the surplus leaves; nothing has to back up first,
 *   and whatever spoils on the way leaves with the surplus instead of clogging the belt;
 * - `loss` (it takes more): the outside supply side-loads onto the returning lane, which keeps the right of way, so
 *   it only fills the gaps the loop leaves;
 * - `even`: the loop alone.
 * The ports then carry net rates. The frame runs around the top or the bottom of the block; other ports pass through
 * it under its columns by underground belts or pipes. Every order and side of the loops is tried; the smallest area
 * wins, then the fewest entities. `undefined` when the block returns nothing; `reason` when it cannot be closed.
 */
export function closeCatalystLoops(spatial: WiredBlueprint, block: BlockSpec, ctx: BuildContext): CatalystLoopOutcome | undefined {
  // Only items a recipe of the block both takes (or burns) and makes: a port pair of another item is not a loop.
  const own = new Set(block.nodes.flatMap((node) => {
    const recipe = ctx.catalog.getRecipe(node.recipeId);
    const fuel = node.machineId ? burnerFuel(ctx.catalog.getEntity(node.machineId), ctx.catalog, node)?.itemId : undefined;
    return [...recipe.ingredients.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId), ...(fuel ? [fuel] : [])]
      .filter((itemId) => recipe.results.some((result) => !result.isFluid && result.itemId === itemId));
  }));
  const items = sharedSolidItems(spatial).filter((item) => own.has(item));
  if (!items.length) return undefined;
  const fail = (reason: string): CatalystLoopOutcome => ({ items, reason });
  const { catalog, intent } = ctx;
  // Returned items come in from the west and leave east; other ports may also sit on the north or south side (a
  // manifold's fluid header), and the frame then runs around the other side only.
  const ports = [...spatial.inputs, ...spatial.outputs];
  if (ports.some(({ offsetTile }) => offsetTile === undefined)
    || spatial.inputs.some(({ side, itemId, isFluid }) => side !== 'left' && !isFluid && items.includes(itemId))
    || spatial.outputs.some(({ side, itemId, isFluid }) => side !== 'right' && !isFluid && items.includes(itemId))
    || spatial.inputs.some(({ side }) => side === 'right') || spatial.outputs.some(({ side }) => side === 'left')) {
    return fail('returned items or ports on unexpected sides');
  }
  const blockedRoutes = new Set(ports.flatMap(({ side }): Route[] => (side === 'top' ? ['top'] : side === 'bottom' ? ['bottom'] : [])));
  if (blockedRoutes.size === 2) return fail('ports on both the north and south sides');
  const loops: Loop[] = [];
  let lanes: Map<string, [number, number]> | undefined;
  // One network for every row: building it walks the whole block, and a large block has a hundred rows.
  let network: BeltNetwork | undefined;
  for (const item of items) {
    // Rows of machines each have their own ports: the n-th input of the item from the top pairs with its n-th output.
    const byRow = (ports: readonly PortSpec[]) => ports.filter((port) => !port.isFluid && port.itemId === item)
      .sort((a, b) => a.offsetTile! - b.offsetTile!);
    const ins = byRow(spatial.inputs);
    const outs = byRow(spatial.outputs);
    if (ins.length !== outs.length) return fail(`${item} has ${ins.length} input and ${outs.length} output ports`);
    for (const [row, input] of ins.entries()) {
      const output = outs[row]!;
      lanes ??= new LaneFlowValidationRule().outputLanes(spatial, catalog);
      const [right, left] = lanes.get(output.id) ?? [0, 0];
      const flowing = Math.max(right, left) * 1e-9;
      if ((right > flowing) === (left > flowing)) return fail(`${item} leaves on ${right > flowing ? 'both lanes' : 'no lane'}`);
      const net = output.ratePerSec - input.ratePerSec;
      const scale = Math.max(output.ratePerSec, input.ratePerSec) * 1e-9;
      const kind: Kind = net > scale ? (input.ratePerSec > holdShare * output.ratePerSec ? 'hold' : 'gain') : net < -scale ? 'loss' : 'even';
      const loop: Loop = { item, input, output, net, kind, lane: right > flowing ? 0 : 1 };
      if (kind === 'gain') {
        const end = beltEnd(network ??= buildBeltNetwork(spatial, catalog), input, catalog);
        if (!end) return fail(`the ${item} input belt does not end facing east`);
        loop.end = end;
      }
      loops.push(loop);
    }
  }
  // A growing, short-lived input destined for a passive buffer needs a local return.
  // Use the free aisle immediately below each row, independent of the number of rows.
  const local = loops.every(({ item, kind }) => {
    const result = catalog.getSpoilage?.(item)?.resultItemId;
    return kind === 'gain' && result && spoilageSteps(catalog).byResult.get(result)
      ?.some((recipe) => recipe.ingredients.some((input) => input.itemId === item));
  });
  // The same aisle serves any growing loop whose way around a tall block is too long, or that has too many rows to frame.
  const aisles = !local && loops.length > exhaustiveLoops && loops.every(({ kind }) => kind === 'gain');
  if (!local && !aisles && loops.length > maxLoops) return fail(`${loops.length} loops (one per returned item and machine row), at most ${maxLoops}`);

  const tiles = blockTiles(spatial, loops, catalog);
  // Belt tiles per second: a belt moves both lanes of `itemsPerLaneTile` items per tile.
  const tilesPerSecond = catalog.getBeltThroughput(intent.options.beltTier) / (2 * itemsPerLaneTile);
  /** Why a returned item would not live to the machines: on average it rides half the block's output belt and half its input belt besides the frame back. */
  const spoiled = (placed: Placement): string | undefined => {
    for (const loop of loops) {
      const spoil = catalog.getSpoilage?.(loop.item);
      const transit = (placed.frameTiles.get(loop.output.id)! + spatial.width) / tilesPerSecond;
      if (spoil && transit >= spoil.spoilTimeSec) return `${loop.item} would spoil on the loop (${transit.toFixed(0)} s of ${spoil.spoilTimeSec} s)`;
    }
    return undefined;
  };
  let best: Placement | undefined;
  let tooSlow: string | undefined;
  const errors = new Set<string>();
  // Columns two tiles apart first (a tunnel under several of them is one long tunnel), then three (one short tunnel each).
  for (const spacing of local ? [0] : [...(loops.length > maxLoops ? [] : [2, 3]), ...(aisles ? [0] : [])]) {
    const plans = !spacing ? [{ order: loops, routes: loops.map(() => 'bottom' as const) }] : routePlans(loops);
    const candidates: Array<{ order: Loop[]; routes: Route[]; cost: Cost }> = [];
    for (const { order, routes } of plans) {
      // The outside supply side-loads from the west: onto the right lane of a column that runs south, the left of one
      // that runs north. It must join the lane the loop returns on, or the arms take it first and the loop backs up.
      if (order.some((loop, index) => loop.kind === 'loss' && loop.lane !== (routes[index] === 'top' ? 0 : 1))) continue;
      if (routes.some((route) => blockedRoutes.has(route))) continue;
      // A large block has up to `maxLoops` + 1 frames, each with as many belts as the block itself and mostly equal: they
      // are counted first, and the smallest that fits is the only one built to the end. One that cannot even be counted
      // fails for sure, so it comes last, only to say why.
      let cost: Cost = [Infinity, Infinity, candidates.length];
      try {
        const { width, height, entityCount } = layout(spatial, tiles, order, routes, ctx, spacing, true);
        cost = [width * height, entityCount, candidates.length];
      } catch {
        // The build below reports the reason.
      }
      candidates.push({ order, routes, cost });
    }
    candidates.sort(({ cost: a }, { cost: b }) => (a[0] === b[0] ? 0 : a[0] - b[0]) || (a[1] === b[1] ? 0 : a[1] - b[1]) || a[2] - b[2]);
    for (const { order, routes } of candidates) {
      try {
        best = layout(spatial, tiles, order, routes, ctx, spacing);
        break;
      } catch (error) {
        errors.add(error instanceof Error ? error.message : String(error));
      }
    }
    const late = best && spoiled(best);
    if (best && !late) break;
    tooSlow ??= late;
    best = undefined;
  }
  if (!best && tooSlow) return fail(tooSlow);
  if (!best) return fail(errors.size ? [...errors].sort()[0]! : 'no route keeps the returned lane');

  const placed = best;
  const shift = (entity: PlacedEntity): PlacedEntity => ({ ...entity, tx: entity.tx - placed.minX, ty: entity.ty - placed.minY });
  let nextId = spatial.entities.reduce((max, { id }) => Math.max(max, id), 0) + 1;
  const closed: WiredBlueprint = {
    ...spatial,
    width: placed.width,
    height: placed.height,
    entities: [...spatial.entities.map(shift), ...placed.entities.map((entity) => shift({ ...entity, id: nextId++ }))],
    inputs: placed.inputs.map((port) => ({ ...port, offsetTile: port.offsetTile! - (vertical(port) ? placed.minX : placed.minY) })),
    outputs: placed.outputs.map((port) => ({ ...port, offsetTile: port.offsetTile! - (vertical(port) ? placed.minX : placed.minY) }))
  };
  delete closed.ports;
  const buffered = local && closed.outputs.length === loops.length ? bufferCatalystOverflow(closed, ctx) : closed;
  buffered.description = [
    spatial.description?.replace(/^Catalyst loop \([^)]*\): [^\n]*\n?/, ''),
    loopDescription(spatial, block, loops, catalog, placed, buffered !== closed)
  ].filter(Boolean).join('\n');
  return { items, spatial: withBlockPorts(buffered, catalog) };
}

/**
 * Orders (inner loop first) and sides to try. Up to `exhaustiveLoops` loops: all of them. More (one per machine row):
 * nested by row, which keeps the frames from crossing each other: loops over the top nest outward with their rows
 * going down, loops under the bottom with their rows going up; every split of the rows between the two sides, and the
 * side a loss loop's lane needs.
 */
/** A port on the north or south side: its offset runs along x. */
const vertical = ({ side }: PortSpec) => side === 'top' || side === 'bottom';

function* routePlans(loops: readonly Loop[]): Generator<{ order: Loop[]; routes: Route[] }> {
  if (loops.length <= exhaustiveLoops) {
    for (const order of permutations(loops)) {
      for (let mask = 0; mask < 1 << order.length; mask++) {
        yield { order, routes: order.map((_, index) => ((mask >> index) & 1 ? 'bottom' : 'top') as Route) };
      }
    }
    return;
  }
  const byRow = [...loops].sort((a, b) => a.input.offsetTile! - b.input.offsetTile! || a.output.offsetTile! - b.output.offsetTile!);
  for (let split = 0; split <= byRow.length; split++) {
    const forced = (loop: Loop, index: number): Route => loop.kind === 'loss' ? (loop.lane === 0 ? 'top' : 'bottom') : index < split ? 'top' : 'bottom';
    const route = new Map(byRow.map((loop, index) => [loop, forced(loop, index)]));
    const top = byRow.filter((loop) => route.get(loop) === 'top');
    const bottom = byRow.filter((loop) => route.get(loop) === 'bottom').reverse();
    const order: Loop[] = [];
    for (let index = 0; index < Math.max(top.length, bottom.length); index++) order.push(...[top[index], bottom[index]].filter((loop): loop is Loop => !!loop));
    yield { order, routes: order.map((loop) => route.get(loop)!) };
  }
}

function* permutations<T>(list: readonly T[]): Generator<T[]> {
  if (list.length <= 1) {
    yield [...list];
    return;
  }
  for (const [index, head] of list.entries()) {
    for (const rest of permutations([...list.slice(0, index), ...list.slice(index + 1)])) yield [head, ...rest];
  }
}

/** Tiles of the belt that an input port feeds, to its end. */
function beltLength(network: BeltNetwork, port: PortSpec): number {
  const seen = new Set<number>();
  for (let belt = network.atPort(port); belt && !seen.has(belt.id); belt = network.next.get(belt.id)) seen.add(belt.id);
  return seen.size;
}

/** The last tile of the belt that an input port feeds, when it faces east (a dead end past the last machine). */
function beltEnd(network: BeltNetwork, port: PortSpec, catalog: IGameDataCatalog): { tx: number; ty: number } | undefined {
  const seen = new Set<number>();
  let belt = network.atPort(port);
  while (belt && !seen.has(belt.id)) {
    seen.add(belt.id);
    const next = network.next.get(belt.id);
    if (!next) break;
    belt = next;
  }
  if (!belt || belt.dir !== 'E' || !isBelt(catalog.getEntity(belt.prototypeId))) return undefined;
  return { tx: belt.tx, ty: belt.ty };
}

/** Rows above (top) or below (bottom) the block that a loop's level takes: its turn row, and a loss loop's supply row. */
const levelRows: Record<Kind, number> = { gain: 1, hold: 3, loss: 2, even: 1 };

/** Tiles of the block and the tiles its entities reach out to: the same for every order and side of the loops. */
interface BlockTiles {
  block: ReadonlyMap<number, PlacedEntity>;
  reserved: ReadonlySet<number>;
}

function blockTiles(spatial: WiredBlueprint, loops: readonly Loop[], catalog: IGameDataCatalog): BlockTiles {
  const block = new Map<number, PlacedEntity>();
  for (const entity of spatial.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) block.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
  }
  return { block, reserved: reservedTiles(spatial, catalog, loops.flatMap(({ end }) => (end ? [end] : []))) };
}

function layout(spatial: WiredBlueprint, { block, reserved }: BlockTiles, order: readonly Loop[], routes: readonly Route[], { catalog, intent }: BuildContext, spacing: number,
  /** Only count the entities: no tile is checked or filled, so a frame that meets something still gets its count. */
  countOnly = false
): Placement {
  const { width: W, height: H } = spatial;
  const tier = intent.options.beltTier;
  const belt = catalog.getBeltEntityId(tier);
  const tunnel = catalog.getUndergroundBeltEntityId(tier);
  const tunnelReach = catalog.getEntity(tunnel).maxUndergroundDistance ?? 0;
  const pipeTunnel = logisticPalette(catalog).pipeToGround;
  const byInput = new Map(order.map((loop, index) => [loop.input.id, index]));
  const byOutput = new Map(order.map((loop, index) => [loop.output.id, index]));

  const turnRow: number[] = [];
  let top = 0;
  let bottom = H - 1;
  for (const [index, loop] of order.entries()) {
    if (!spacing) turnRow[index] = loop.output.offsetTile! + 1;
    else if (routes[index] === 'top') turnRow[index] = top -= levelRows[loop.kind];
    else turnRow[index] = bottom += levelRows[loop.kind];
  }
  // The row next to the turn takes a loss loop's outside supply, or a hold loop's surplus; its splitter is one nearer.
  const supplyRow = (index: number) => turnRow[index]! + (routes[index] === 'top' ? 1 : -1);
  const splitterRow = (index: number) => turnRow[index]! + (routes[index] === 'top' ? 2 : -2);
  const splitter = catalog.getSplitterEntityId(tier);
  // Columns, inner first, `spacing` tiles apart: a belt that crosses one has a tile on each side for its tunnel.
  const rightX = order.map((_, index) => W + 1 + spacing * index);
  const leftX = order.map((_, index) => -2 - spacing * index);
  const edgeL = leftX.at(-1)! - 1;
  const edgeR = rightX.at(-1)! + 1;
  const columns: Column[] = order.flatMap((loop, index) => {
    const yIn = loop.input.offsetTile!;
    const yOut = loop.output.offsetTile!;
    const turn = turnRow[index]!;
    return routes[index] === 'top'
      ? [{ x: leftX[index]!, top: turn, bottom: yIn }, { x: rightX[index]!, top: turn, bottom: yOut }]
      : [{ x: leftX[index]!, top: yIn, bottom: turn }, { x: rightX[index]!, top: yOut, bottom: turn }];
  });

  // The frame passes the tiles of the block only underground, and only past its east edge.
  const minY = Math.min(0, ...turnRow);
  const maxY = Math.max(H - 1, ...turnRow);
  const width = edgeR - edgeL + 1;
  const height = maxY - minY + 1;
  const inside = (tx: number, ty: number) => tx >= 0 && tx < W && ty >= 0 && ty < H;

  const entities: Array<Omit<PlacedEntity, 'id'>> = [];
  const taken = new Set<number>();
  const frameTiles = new Map<string, number>();
  const backlogTiles = new Map<string, number>();
  let current: string | undefined;
  let backlog = false;
  let entityCount = 0;
  const put = (entity: Omit<PlacedEntity, 'id'>) => {
    entityCount++;
    if (countOnly) return;
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        const key = tileKey(entity.tx + dx, entity.ty + dy);
        if (block.has(key)) throw new Error('the loop frame meets the block');
        if (taken.has(key)) throw new Error('loop frame tiles overlap');
        if (reserved.has(key)) throw new Error('the loop frame stands where the block reaches out');
        taken.add(key);
      }
    }
    if (current) frameTiles.set(current, (frameTiles.get(current) ?? 0) + 1);
    if (current && backlog) backlogTiles.set(current, (backlogTiles.get(current) ?? 0) + 1);
    entities.push(entity);
  };
  const beltAt = (tx: number, ty: number, dir: CardinalDir) => put({ prototypeId: belt, tx, ty, dir });
  /** Belts along `dir` from a tile. */
  const beltLine = (tx: number, ty: number, dir: CardinalDir, length: number) => {
    if (length <= 0) return;
    if (countOnly) {
      entityCount += length;
      return;
    }
    const [dx, dy] = directionStep[dir];
    for (let step = 0; step < length; step++) beltAt(tx + step * dx, ty + step * dy, dir);
  };

  /**
   * A straight eastbound run from `from` to `to`; it tunnels under every frame column that occupies its row and, past
   * the end of an input belt, under the block's own entities. A fluid run is one pipe tunnel.
   */
  const run = (row: number, from: number, to: number, fluid = false) => {
    if (from > to) return;
    if (fluid) {
      if (from === to) throw new Error('a fluid port has no room for a pipe tunnel through the frame');
      if (to - from - 1 > (pipeTunnel.maxUndergroundDistance ?? 0)) throw new Error('the pipe tunnel through the frame is too long');
      put({ prototypeId: pipeTunnel.id, tx: from, ty: row, dir: 'W' });
      put({ prototypeId: pipeTunnel.id, tx: to, ty: row, dir: 'E' });
      return;
    }
    const crossed = new Set(columns.filter(({ top: from, bottom: to }) => row > from && row < to).map(({ x }) => x));
    const blocked = (x: number) => crossed.has(x) || (inside(x, row) && block.has(tileKey(x, row)));
    const tunnels: Array<[number, number]> = [];
    for (let x = from; x <= to; x++) {
      if (!blocked(x)) continue;
      const last = tunnels.at(-1);
      if (last && x - 1 <= last[1]) last[1] = x + 1;
      else tunnels.push([x - 1, x + 1]);
    }
    let x = from;
    for (const [entry, exit] of tunnels) {
      if (entry < from || exit > to || blocked(entry) || blocked(exit)) throw new Error('no room for a tunnel under the frame');
      if (exit - entry - 1 > tunnelReach) throw new Error('the belt tunnel under the frame is too long');
      // A tunnel of the block on this row would pair with ours.
      for (let t = entry; t <= exit; t++) {
        const other = inside(t, row) ? block.get(tileKey(t, row)) : undefined;
        if (other && isUndergroundBelt(catalog.getEntity(other.prototypeId))) throw new Error('a block tunnel shares the row');
      }
      beltLine(x, row, 'E', entry - x);
      put({ prototypeId: tunnel, tx: entry, ty: row, dir: 'E', undergroundType: 'input' });
      put({ prototypeId: tunnel, tx: exit, ty: row, dir: 'E', undergroundType: 'output' });
      x = exit + 1;
    }
    beltLine(x, row, 'E', to - x + 1);
  };

  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  for (const [index, loop] of order.entries()) {
    current = loop.output.id;
    const route = routes[index]!;
    const yIn = loop.input.offsetTile!;
    const yOut = loop.output.offsetTile!;
    const turn = turnRow[index]!;
    const xL = leftX[index]!;
    const xR = rightX[index]!;
    const along: CardinalDir = route === 'top' ? 'N' : 'S';
    const back: CardinalDir = route === 'top' ? 'S' : 'N';
    const step = route === 'top' ? -1 : 1;
    // Out of the block's east side, along its column to the turn, back west and down (or up) to its input.
    run(yOut, W, xR - 1);
    beltAt(xR, yOut, along);
    if (loop.kind === 'hold') {
      for (let y = yOut + step; y !== turn; y += step) {
        if (y === splitterRow(index)) {
          // Priority to the column: the surplus goes on only once the loop backs up. A northbound splitter's left half
          // is its west tile, a southbound one's its east tile.
          put({ prototypeId: splitter, tx: xR, ty: y, dir: along, splitterOutputPriority: route === 'top' ? 'left' : 'right' });
          backlog = true;
        } else {
          beltAt(xR, y, along);
        }
      }
    } else {
      beltLine(xR, yOut + step, along, Math.abs(turn - yOut) - 1);
    }
    beltAt(xR, turn, 'W');
    if (spacing) beltLine(xR - 1, turn, 'W', xR - xL - 1);
    for (let x = xR - 1; !spacing && x > xL; x--) {
      // A relay pole between rows stays in place. Count the underground distance as travel too.
      if (block.has(tileKey(x - 1, turn))) {
        const entry = x;
        do { x--; } while (block.has(tileKey(x - 1, turn)));
        if (entry - x > tunnelReach) throw new Error('row return tunnel too long');
        put({ prototypeId: tunnel, tx: entry, ty: turn, dir: 'W', undergroundType: 'input' });
        put({ prototypeId: tunnel, tx: --x, ty: turn, dir: 'W', undergroundType: 'output' });
        frameTiles.set(current, (frameTiles.get(current) ?? 0) + entry - x - 1);
      } else beltAt(x, turn, 'W');
    }
    beltAt(xL, turn, back);
    beltLine(xL, turn - step, back, Math.abs(turn - yIn) - 1);
    beltAt(xL, yIn, 'E');
    run(yIn, xL + 1, -1);
    // The return trip ends here; what follows carries the surplus away.
    current = undefined;
    if (loop.end) {
      // Past the last machine the input belt runs on to the east edge: the surplus port.
      run(loop.end.ty, loop.end.tx + 1, edgeR);
    }
    backlog = false;
    if (loop.kind === 'hold') {
      beltAt(xR + 1, supplyRow(index), 'E');
      run(supplyRow(index), xR + 2, edgeR);
    }
    if (loop.kind === 'loss') run(supplyRow(index), edgeL, xL - 1);
  }
  for (const port of spatial.inputs) {
    const index = byInput.get(port.id);
    if (index !== undefined) {
      const loop = order[index]!;
      if (loop.kind === 'loss') inputs.push({ ...port, ratePerSec: -loop.net, offsetTile: supplyRow(index), laneCount: 1 });
      continue;
    }
    if (!vertical(port)) run(port.offsetTile!, edgeL, -1, port.isFluid);
    inputs.push({ ...port });
  }
  for (const port of spatial.outputs) {
    const index = byOutput.get(port.id);
    if (index !== undefined) {
      const loop = order[index]!;
      if (loop.end) outputs.push({ ...port, ratePerSec: loop.net, offsetTile: loop.end.ty, laneCount: 1 });
      if (loop.kind === 'hold') outputs.push({ ...port, ratePerSec: loop.net, offsetTile: supplyRow(index), laneCount: 1 });
      continue;
    }
    if (!vertical(port)) run(port.offsetTile!, W, edgeR, port.isFluid);
    outputs.push({ ...port });
  }
  return { entities, entityCount, inputs, outputs, minX: edgeL, minY, width, height, frameTiles, backlogTiles };
}

/**
 * Tiles that the block's own entities reach: the front of a belt, splitter or tunnel exit (outside the block, or past
 * a gain loop's input belt), and an arm's pickup or drop on a free tile. The frame must not stand there, or the block
 * would feed it or take from it. The fronts of the output ports and of a gain loop's input belt are the frame's own.
 */
function reservedTiles(spatial: WiredBlueprint, catalog: IGameDataCatalog, ends: ReadonlyArray<{ tx: number; ty: number }>): Set<number> {
  const { width: W } = spatial;
  const occupied = new Set<number>();
  for (const entity of spatial.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) occupied.add(tileKey(entity.tx + dx, entity.ty + dy));
  }
  const own = new Set([
    ...spatial.outputs.map(({ offsetTile }) => tileKey(W, offsetTile!)),
    ...ends.map(({ tx, ty }) => tileKey(tx + 1, ty))
  ]);
  const reserved = new Set<number>();
  const reserve = (tx: number, ty: number) => {
    const key = tileKey(tx, ty);
    if (!occupied.has(key)) reserved.add(key);
  };
  for (const entity of spatial.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    const [dx, dy] = directionStep[entity.dir];
    if (isBelt(prototype) || isSplitter(prototype) || (isUndergroundBelt(prototype) && entity.undergroundType === 'output')) {
      const { width, height } = getEntityFootprint(prototype, entity.dir);
      for (let ox = 0; ox < width; ox++) {
        for (let oy = 0; oy < height; oy++) {
          const [tx, ty] = [entity.tx + ox + dx, entity.ty + oy + dy];
          if (!own.has(tileKey(tx, ty))) reserve(tx, ty);
        }
      }
    } else if (isInserter(prototype)) {
      const reach = inserterReach(entity.prototypeId);
      for (const sign of [1, -1]) reserve(entity.tx + sign * reach * dx, entity.ty + sign * reach * dy);
    }
  }
  return reserved;
}

function loopDescription(spatial: WiredBlueprint, block: BlockSpec, loops: readonly Loop[], catalog: IGameDataCatalog, placed: Placement, buffered: boolean): string {
  const node = block.nodes[0]!;
  const machine = catalog.getEntity(node.machineId);
  const recipe = catalog.getRecipe(node.recipeId);
  const machines = spatial.entities.filter(({ prototypeId }) => prototypeId === node.machineId).length;
  const fuel = burnerFuel(machine, catalog, node);
  const craftSec = recipe.craftTimeSec / (machine.craftingSpeed ?? 1);
  const rate = (value: number) => `${Number(value.toPrecision(4))}/s`;
  // One line per item: a block of several machine rows closes one loop per row.
  const items = [...new Set(loops.map(({ item }) => item))];
  const net = (item: string) => loops.filter((loop) => loop.item === item).reduce((sum, loop) => sum + loop.net, 0);
  const kindOf = (item: string) => loops.find((loop) => loop.item === item)!.kind;
  const flows = items.map((item) => {
    const kind = kindOf(item);
    return kind === 'gain' || kind === 'hold' ? `${item} ${rate(net(item))} out` : kind === 'loss' ? `${item} ${rate(-net(item))} in` : `${item} even`;
  });
  // An item that spoils before the machine's own spoilable fuel does not outlast the wait for the other ingredients (the
  // 2026-12-22 stand: one bacterium spoils in 60 s, bioflux came after 2-5 minutes and no machine ever crafted).
  const fuelSpoils = fuel && catalog.getSpoilage?.(fuel.itemId)?.spoilTimeSec;
  const seededLate = (item: string) => !!fuelSpoils && fuel.itemId !== item
    && (catalog.getSpoilage?.(item)?.spoilTimeSec ?? Infinity) < fuelSpoils;
  const seedsOf = (late: boolean) => items.filter((item) => seededLate(item) === late).flatMap((item) => {
    const ingredient = recipe.ingredients.find(({ itemId, isFluid }) => !isFluid && itemId === item)?.amount ?? 0;
    // Fuel that spoils fills the slot (5, as in a ring of blocks): at 0.55/s `nutrients-from-bioflux` crafts every 100 s, and a
    // row seeded with one stopped after four crafts for two hours, until its bioflux spoiled (2026-12-23 stand).
    const slotFill = fuelSpoils && !ingredient ? catalog.defaults?.burnerFuelSlotFill ?? 1 : 1;
    const burned = fuel?.itemId === item ? Math.max(slotFill, Math.ceil(fuel.perSecond * craftSec)) : 0;
    const perMachine = Math.ceil(ingredient + burned);
    if (!(perMachine > 0)) return [];
    const where = burned && !ingredient ? ' in the fuel slot' : '';
    return [`${perMachine} ${item}${where}${kindOf(item) === 'loss' ? ' (optional: the input brings it)' : ''}`];
  });
  const seedLine = (seeds: readonly string[], when: string) => seeds.length
    ? [`Seed per ${machine.id} ${when} (${machines} ${machines === 1 ? 'machine' : 'machines'}): ${seeds.join(', ')}.`] : [];
  const lines = [
    `Catalyst loop (${flows.join(', ')}): ${items.join(' and ')} go back to the machines first; the ports carry net rates.`,
    ...seedLine(seedsOf(false), 'before start'),
    ...seedLine(seedsOf(true), 'once it holds its other ingredients for two crafts'),
    ...(seedsOf(true).length ? ['If that loop stops during the first half hour, while the factory still fills, seed it the same way again.'] : []),
    buffered
      ? `Keep inputs and power on. Empty the overflow chests after a stop to restore the ${reserveSeconds} s reserve.`
      : 'A blocked output stops the loop with it; the block resumes when the output clears.'
  ];
  const held = items.filter((id) => kindOf(id) === 'hold');
  const network = held.length ? buildBeltNetwork(spatial, catalog) : undefined;
  for (const item of held) {
    // The stock a hold loop keeps before its splitter overflows: its belt past the splitter, the input belt inside the
    // block to the last machine (one lane each), and one more craft in every machine.
    const own = loops.filter((loop) => loop.item === item);
    const tiles = own.reduce((sum, loop) => sum + (placed.backlogTiles.get(loop.output.id) ?? 0) + beltLength(network!, loop.input), 0);
    const ingredient = recipe.ingredients.find(({ itemId, isFluid }) => !isFluid && itemId === item)?.amount ?? 0;
    const stock = tiles * itemsPerLaneTile + machines * ingredient;
    lines.push(`${item} leaves only once the loop holds its stock, about ${stock} more on its belt and in the machines; pre-fill it to deliver at once.`);
  }
  for (const item of items) {
    const spoil = catalog.getSpoilage?.(item);
    if (!spoil) continue;
    const seconds = `${item} spoils in ${Number(spoil.spoilTimeSec.toPrecision(4))} s`;
    const result = spoil.resultItemId;
    if (kindOf(item) !== 'gain' && kindOf(item) !== 'hold') lines.push(`${seconds}: a longer stop leaves ${result ?? 'gaps'} on the loop; clear it before restarting.`);
    else lines.push(result
      ? `${seconds}: after a longer stop the surplus port first carries ${result}.`
      : `${seconds}: after a longer stop the loop holds fewer; reseed if the machines run dry.`);
  }
  return lines.join('\n');
}
