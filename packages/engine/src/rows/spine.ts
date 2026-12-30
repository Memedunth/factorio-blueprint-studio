import type { BlockPort, CardinalDir, IGameDataCatalog } from '@fbs/ir';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { beltHops, ChannelSolver, pipeTiles } from './channel.js';
import type { ChannelSolution, Segment } from './channel.js';
import { maxTracks } from './factory.js';
import type { Put } from './factory.js';
import type { RowProblem } from './model.js';
import type { CellImage } from './cells.js';
import { reachOf } from './replay.js';
import type { UndergroundReach } from './route.js';

/**
 * A two-sided trunk: vertical tracks between two columns of workshops (or between two towers). The same channel problem
 * turned by 90°: track 1 is next to the right column (side `top`), the last one next to the left (`bottom`). Besides link
 * belts the trunk carries raw inputs and products to its top or bottom end.
 */

/** One external net: the workshop ports behind it. A shared pipe unites several. */
export interface Tag {
  parent?: Tag;
  refs: Array<{ instance: number; key: string }>;
}

export function rootTag(tag: Tag): Tag {
  let top = tag;
  while (top.parent) top = top.parent;
  return top;
}

export type Owner = number | Tag;

export interface Style {
  belt: string;
  tunnel: string;
  splitter: string;
  pipe: string;
  pipeToGround: string;
  reach: UndergroundReach;
}

export function styleOf(problem: RowProblem, catalog: IGameDataCatalog): Style {
  const { pipe, pipeToGround } = problem.prototypes;
  return {
    belt: catalog.getBeltEntityId(problem.beltTier), tunnel: catalog.getUndergroundBeltEntityId(problem.beltTier),
    splitter: catalog.getSplitterEntityId(problem.beltTier), pipe, pipeToGround, reach: reachOf(problem, catalog)
  };
}

export type ExitSide = 'N' | 'S';

/** Where the tunnel goes from a mouth. */
const tunnelWay = ({ dir, undergroundType }: Put): CardinalDir => (undergroundType === 'input' ? dir : oppositeDirection[dir]);

/** Canvas without bounds: coordinates may be negative until the blueprint is shifted. */
export class Canvas {
  /** Lines placed one by one; workshop entities are in `blocks`. */
  readonly puts: Array<{ entity: Put; owner: Owner }> = [];
  private readonly tiles = new Map<number, Put>();
  private readonly blocks: Array<{ image: CellImage; tx: number; ty: number }> = [];

  constructor(private readonly catalog: IGameDataCatalog, readonly style: Style) {}

  private key(x: number, y: number): number {
    return (y + 2 ** 15) * 2 ** 16 + x + 2 ** 15;
  }

  private at(x: number, y: number): Put | undefined {
    const own = this.tiles.get(this.key(x, y));
    if (own) return own;
    for (const { image: { width, height, tiles }, tx, ty } of this.blocks) {
      if (x >= tx && x < tx + width && y >= ty && y < ty + height) {
        const found = tiles[(y - ty) * width + x - tx];
        if (found) return found;
      }
    }
    return undefined;
  }

  free(x: number, y: number): boolean {
    return !this.at(x, y);
  }

  /** Places a ready cell; the space under it is still empty. */
  block(image: CellImage, tx: number, ty: number): void {
    this.blocks.push({ image, tx, ty });
  }

  /** `false` if the place is taken: then nothing changes on the canvas. */
  put(entity: Put, owner: Owner): boolean {
    const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) if (!this.free(entity.tx + dx, entity.ty + dy)) return false;
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) this.tiles.set(this.key(entity.tx + dx, entity.ty + dy), entity);
    this.puts.push({ entity, owner });
    return true;
  }

  putAll(entities: readonly Put[] | undefined, owner: Owner): boolean {
    return !!entities && entities.every((entity) => this.put(entity, owner));
  }

  /** The first mouth of the same prototype pair on the straight line from a tile in direction `way` that the tunnel reaches. */
  private mouth(x: number, y: number, way: CardinalDir, prototypeId: string): Put | undefined {
    const [dx, dy] = directionStep[way];
    const { reach, tunnel } = this.style;
    for (let i = 1; i <= (prototypeId === tunnel ? reach.belt + 1 : reach.pipe); i++) {
      const found = this.at(x + i * dx, y + i * dy);
      if (found?.prototypeId === prototypeId && (found.dir === way || found.dir === oppositeDirection[way])) return found;
    }
    return undefined;
  }

  /**
   * The game connects a mouth with the nearest one on its line, even an opposing one, and `ValidationPipeline` lets
   * opposing ones pass. So a pair between tiles may neither cover a foreign mouth nor start or end inside a foreign pair.
   */
  private apart(from: { tx: number; ty: number }, to: { tx: number; ty: number }, away: CardinalDir, prototypeId: string): boolean {
    const back = oppositeDirection[away];
    const inside = this.mouth(from.tx, from.ty, away, prototypeId);
    if (inside && Math.abs(inside.tx - from.tx) + Math.abs(inside.ty - from.ty) <= Math.abs(to.tx - from.tx) + Math.abs(to.ty - from.ty)) return false;
    const [before, after] = [this.mouth(from.tx, from.ty, back, prototypeId), this.mouth(to.tx, to.ty, away, prototypeId)];
    return !(before && tunnelWay(before) === away) && !(after && tunnelWay(after) === back);
  }

  /** Whether every underground belt among `entities` reaches exactly its other end. */
  tunnelsPaired(entities: readonly Put[]): boolean {
    return entities.every((entity) => {
      if (entity.prototypeId !== this.style.tunnel) return true;
      const way = tunnelWay(entity);
      const other = this.mouth(entity.tx, entity.ty, way, entity.prototypeId);
      return other?.dir === entity.dir && other.undergroundType !== entity.undergroundType;
    });
  }

  /**
   * A straight line from tile `from` to `to` inclusive in direction `away`: `fluid` by underground pairs with no open
   * sides, items by a belt that dives under occupied tiles. `inward`: flow goes from `to` to `from`. Without room,
   * `undefined`.
   */
  line(from: readonly [number, number], to: readonly [number, number], away: CardinalDir, fluid: boolean, inward: boolean,
    blocked: (x: number, y: number) => boolean = () => false): Put[] | undefined {
    const [dx, dy] = [Math.sign(to[0] - from[0]), Math.sign(to[1] - from[1])];
    const last = Math.abs(to[0] - from[0]) + Math.abs(to[1] - from[1]);
    const tile = (i: number) => ({ tx: from[0] + i * dx, ty: from[1] + i * dy });
    const open = (i: number) => this.free(from[0] + i * dx, from[1] + i * dy) && !blocked(from[0] + i * dx, from[1] + i * dy);
    const back = oppositeDirection[away];
    const { belt, tunnel, pipe, pipeToGround, reach } = this.style;
    const found: Put[] = [];
    for (let i = 0; i <= last;) {
      if (!open(i)) return undefined;
      if (fluid) {
        let end = Math.min(last, i + reach.pipe);
        while (end > i && (!open(end) || (end < last && !open(end + 1)) || (last - end === 1 && end - i > 1))) end--;
        if (end === i) {
          if (last > i) return undefined;
          found.push({ prototypeId: pipe, ...tile(i), dir: 'N' });
        } else {
          if (!this.apart(tile(i), tile(end), away, pipeToGround)) return undefined;
          found.push({ prototypeId: pipeToGround, ...tile(i), dir: back }, { prototypeId: pipeToGround, ...tile(end), dir: away });
        }
        i = end + 1;
        continue;
      }
      const dir = inward ? back : away;
      if (i === last || open(i + 1)) {
        found.push({ prototypeId: belt, ...tile(i), dir });
        i++;
        continue;
      }
      let end = i + 2;
      while (end <= last && (!open(end) || (end < last && !open(end + 1)))) end++;
      if (end > last || end - i > reach.belt + 1 || !this.apart(tile(i), tile(end), away, tunnel)) return undefined;
      found.push({ prototypeId: tunnel, ...tile(i), dir, undergroundType: inward ? 'output' : 'input' },
        { prototypeId: tunnel, ...tile(end), dir, undergroundType: inward ? 'input' : 'output' });
      i = end + 1;
    }
    return found;
  }
}

export interface SpineEnd {
  /** Column the port leaves from. */
  side: 'left' | 'right';
  row: number;
  /** A splitter half in the mouth column (workshop `End.split`), rows already in band coordinates. */
  split?: { base: number; dy: -1 | 1; half: 0 | 1; priority?: 0 | 1 };
}

export interface SpineNet {
  tag: Tag;
  port: Pick<BlockPort, 'kind' | 'direction'>;
  /** Ends next to workshops; for a link belt the last one is the consumer. */
  ends: SpineEnd[];
  /** Raw input or product: the trunk end the net goes to. `edge` is the last trunk row before the exit strip, `lanes` is how many rows
   * that strip may take; `turn` is the side the net turns to in it (without it, it leaves straight from the trunk end). */
  exit?: { end: ExitSide; edge: number; lanes: number; turn?: 'W' | 'E' };
}

export interface SpinePlan {
  nets: readonly SpineNet[];
  segments: Segment[];
  track: number[];
  tracks: number;
}

/**
 * The most nets running side by side if the first `up` nets of `raws` go up and the rest down, for every `up`. `links` are
 * link belt ends in pairs. The largest overlap is in a row where some net starts or ends.
 */
export function splitDepths(links: readonly number[], raws: ReadonlyArray<{ low: number; high: number }>): number[] {
  const count = raws.length;
  const depths = new Array<number>(count + 1).fill(0);
  const probe = (row: number) => {
    let depth = 0;
    for (let index = 0; index < links.length; index += 2) if (links[index]! <= row && row <= links[index + 1]!) depth++;
    for (const { low } of raws) if (low <= row) depth++;
    if (depth > depths[0]!) depths[0] = depth;
    for (let up = 0; up < count; up++) {
      const { low, high } = raws[up]!;
      if (low <= row) depth--;
      if (high >= row) depth++;
      if (depth > depths[up + 1]!) depths[up + 1] = depth;
    }
  };
  probe(0);
  for (let index = 0; index < links.length; index += 2) probe(links[index]!);
  for (const { low, high } of raws) {
    probe(low);
    if (high !== low) probe(high);
  }
  return depths;
}

/** Search nodes per track count. */
const solveBudget = 1_000;
const isFluid = ({ port }: SpineNet) => port.kind === 'fluid';

function segmentOf(net: SpineNet, index: number, reach: UndergroundReach): Segment | undefined {
  const { ends, exit } = net;
  const rows = ends.map(({ row }) => row);
  const [low, high] = [Math.min(...rows), Math.max(...rows)];
  const fluid = isFluid(net);
  const stubs = ends.map(({ side, row }) => ({
    x: row, side: side === 'right' ? 'top' as const : 'bottom' as const, maxDepth: fluid ? reach.pipe : reach.belt + 1, ...(fluid && { pin: true })
  }));
  const base = { net: index, fluid, arms: [], stubs };
  if (!exit) {
    const to = rows.at(-1)!;
    if (fluid) return { ...base, a: low, b: high, joints: [...new Set(rows)].sort((x, y) => x - y) };
    // The consumer stands at the end of the belt: it flows from the producers to it.
    if (to !== low && to !== high) return undefined;
    const keep = rows.slice(0, -1).filter((row) => row !== low && row !== high).map((row): [number, number] => [row, row]);
    return { ...base, a: low, b: high, keep, reach: reach.belt + 1 };
  }
  const { edge, lanes, end } = exit;
  const far = end === 'S' ? edge + lanes : edge - lanes;
  const [a, b] = end === 'S' ? [low, Math.max(far, high)] : [Math.min(far, low), high];
  if (fluid) {
    const zone = Array.from({ length: lanes }, (_, lane) => (end === 'S' ? edge + 1 + lane : edge - 1 - lane));
    const joints = [...new Set([...rows, ...zone])].sort((x, y) => x - y);
    return { ...base, a, b, joints, ...(!lanes && { tail: edge }) };
  }
  // In the exit strip the belt lies on the surface: other nets turn to the edge there.
  const keep: Array<[number, number]> = lanes ? [end === 'S' ? [edge + 1, far] : [far, edge - 1]] : [];
  return { ...base, a, b, keep, reach: reach.belt + 1 };
}

/** Trunk solutions of one composition: arrangements often give the same set of segments. */
export type SpineMemory = Map<string, ChannelSolution | undefined>;

/** Trunk tracks; `undefined` if more than `maxTracks` are needed or the search at every track count is too large. */
export function solveSpine(nets: readonly SpineNet[], reach: UndergroundReach, memory: SpineMemory = new Map()): SpinePlan | undefined {
  const segments: Segment[] = [];
  for (const [index, net] of nets.entries()) {
    const segment = segmentOf(net, index, reach);
    if (!segment) return undefined;
    segments.push(segment);
  }
  // Past a splitter both halves go underground from the first track next to the workshop: there are no others there.
  for (const { ends } of nets) for (const { side, row, split } of ends) if (split) {
    segments.push({ net: segments.length, fluid: false, a: row, b: row, stubs: [],
      arms: [{ machine: -1 - segments.length, side: side === 'right' ? 'top' : 'bottom', near: 1, far: 99, free: 1 }] });
  }
  const key = JSON.stringify(segments);
  let solution = memory.get(key);
  if (!solution && !memory.has(key)) {
    const solver = new ChannelSolver(reach.pipe);
    solution = solver.solveEach(segments.map((segment) => solver.intern(segment)), maxTracks, solveBudget);
    memory.set(key, solution);
  }
  return solution && { nets, segments, track: solution.track, tracks: solution.tracks };
}

export interface SpineExit {
  net: number;
  side: CardinalDir;
  /** Column for `N` and `S`, row for `W` and `E`. */
  at: number;
}

/**
 * Draws the trunk: `mouth` is the mouth column of the right workshops, track `t` lies in column `mouth − t`, the left
 * mouths in `mouth − tracks − 1`. `edges` are the outer columns of the strip the `turn` nets exit to, `taken` are rows
 * already used by straight exits to that side. Without room, `undefined`.
 */
export function drawSpine(canvas: Canvas, plan: SpinePlan, mouth: number, edges: { W: number; E: number },
  taken: { W: ReadonlySet<number>; E: ReadonlySet<number> } = { W: new Set(), E: new Set() }): SpineExit[] | undefined {
  const { nets, segments, track, tracks } = plan;
  const { belt, tunnel, splitter, pipe, pipeToGround, reach } = canvas.style;
  const xOf = (t: number) => mouth - t;
  const stubs = new Set(segments.flatMap(({ stubs: own }, index) => own.map(({ x: row, side }) => `${track[index]! + (side === 'top' ? -1 : 1)}:${row}`)));
  const exits: SpineExit[] = [];
  const lanes: number[] = [];
  for (const [index, net] of nets.entries()) {
    const segment = segments[index]!;
    const t = track[index]!;
    const x = xOf(t);
    const { ends, exit, tag } = net;
    const put = (entity: Put) => canvas.put(entity, tag);
    const fluid = isFluid(net);
    const inward = net.port.direction === 'in';
    for (const [number, { side, row, split }] of ends.entries()) {
      const right = side === 'right';
      const out: CardinalDir = right ? 'W' : 'E';
      const home = oppositeDirection[out];
      const step = right ? -1 : 1;
      const edge = right ? mouth : xOf(tracks + 1);
      const depth = right ? t - 1 : tracks - t;
      if (fluid) {
        if (!(depth ? put({ prototypeId: pipeToGround, tx: edge, ty: row, dir: home }) && put({ prototypeId: pipeToGround, tx: x - step, ty: row, dir: out })
          : put({ prototypeId: pipe, tx: edge, ty: row, dir: 'N' }))) return undefined;
        continue;
      }
      const leaving = exit ? !inward : number < ends.length - 1;
      const dir = leaving ? out : home;
      if (split) {
        if (depth < 2) return undefined;
        const { base, dy, half, priority } = split;
        // Left output of a splitter: for a westward direction the southern row, for eastward the northern one.
        const south = (priority ? dy : -dy) > 0;
        const first = priority === undefined ? undefined : south === right ? 'left' as const : 'right' as const;
        if (!half && !put({ prototypeId: splitter, tx: edge, ty: Math.min(base, base + dy), dir, ...(first && { splitterOutputPriority: first }) })) return undefined;
        if (!put({ prototypeId: tunnel, tx: edge + step, ty: row, dir, undergroundType: 'input' })
          || !put({ prototypeId: tunnel, tx: x - step, ty: row, dir, undergroundType: 'output' })) return undefined;
        continue;
      }
      if (!depth) {
        if (!put({ prototypeId: belt, tx: edge, ty: row, dir })) return undefined;
      } else if (!put({ prototypeId: tunnel, tx: edge, ty: row, dir, undergroundType: leaving ? 'input' : 'output' })
        || !put({ prototypeId: tunnel, tx: x - step, ty: row, dir, undergroundType: leaving ? 'output' : 'input' })) return undefined;
    }
    if (exit?.turn) {
      lanes.push(index);
      continue;
    }
    const rows = ends.map(({ row }) => row);
    if (fluid) {
      for (const { x: row, mouth: open } of pipeTiles(segment, reach.pipe)) {
        if (!put({ prototypeId: open ? pipeToGround : pipe, tx: x, ty: row, dir: open ? (open === 'W' ? 'N' : 'S') : 'N' })) return undefined;
      }
    } else {
      const consumer = ends.at(-1)!;
      const home: CardinalDir = consumer.side === 'right' ? 'E' : 'W';
      const [from, to] = exit ? (inward ? [exit.edge, rows[0]!] : [rows[0]!, exit.edge])
        : [rows.at(-1) === segment.a ? segment.b : segment.a, rows.at(-1)!];
      if (!canvas.putAll(run(segment, stubs, t, x, from, to, !exit || inward ? home : exit.end, canvas.style), tag)) return undefined;
    }
    if (exit) exits.push({ net: index, side: exit.end, at: x });
  }
  const turned = drawLanes(canvas, plan, lanes, stubs, xOf, edges, taken);
  return turned && [...exits, ...turned];
}

/**
 * A vertical track belt from row `from` to `to`; `turn` is where the last tile faces. A one-tile run has no direction, so
 * a product right at the edge faces outwards only thanks to `turn`.
 */
function run(segment: Segment, stubs: ReadonlySet<string>, t: number, x: number, from: number, to: number, turn: CardinalDir,
  { belt, tunnel }: Style): Put[] {
  const dir = to >= from ? 1 : -1;
  const along: CardinalDir = dir === 1 ? 'S' : 'N';
  const hops = beltHops(segment).filter(([lo, hi]) => {
    for (let y = lo + 1; y < hi; y++) if (stubs.has(`${t}:${y}`)) return true;
    return false;
  });
  const tiles: Put[] = [];
  for (let y = from; y !== to + dir; y += dir) {
    const hop = hops.find(([lo, hi]) => lo <= y && y <= hi);
    if (!hop) tiles.push({ prototypeId: belt, tx: x, ty: y, dir: y === to ? turn : along });
    else if (y === hop[0] || y === hop[1]) {
      tiles.push({ prototypeId: tunnel, tx: x, ty: y, dir: along, undergroundType: (dir === 1 ? hop[0] : hop[1]) === y ? 'input' : 'output' });
    }
  }
  return tiles;
}

/**
 * Exit strips past the trunk ends: the outermost track turns first, the next ones lie in further rows, so nets of one side
 * do not cross. A belt or pipe passes a foreign track that goes further underground.
 */
function drawLanes(canvas: Canvas, { nets, segments, track }: SpinePlan, lanes: readonly number[], stubs: ReadonlySet<string>,
  xOf: (t: number) => number, edges: { W: number; E: number }, taken: { W: ReadonlySet<number>; E: ReadonlySet<number> }): SpineExit[] | undefined {
  const { pipe, pipeToGround, reach } = canvas.style;
  const exits: SpineExit[] = [];
  /** Tiles of the tracks that have not turned yet. */
  const waiting = new Map<number, Set<string>>(lanes.map((index) => {
    const { edge, lanes: count, end } = nets[index]!.exit!;
    const x = xOf(track[index]!);
    const own = segments[index]!;
    const rows = new Set<string>();
    for (let y = own.a; y <= own.b; y++) rows.add(`${x}:${y}`);
    for (let lane = 1; lane <= count; lane++) rows.add(`${x}:${end === 'S' ? edge + lane : edge - lane}`);
    return [index, rows];
  }));
  for (const end of ['N', 'S'] as const) for (const side of ['W', 'E'] as const) {
    const own = lanes.filter((index) => nets[index]!.exit!.end === end && nets[index]!.exit!.turn === side)
      .sort((a, b) => (side === 'W' ? track[b]! - track[a]! : track[a]! - track[b]!));
    const step = end === 'S' ? 1 : -1;
    let next: number | undefined;
    for (const index of own) {
      const net = nets[index]!;
      const segment = segments[index]!;
      const { edge, lanes: count } = net.exit!;
      const fluid = isFluid(net);
      const inward = net.port.direction === 'in';
      const x = xOf(track[index]!);
      waiting.delete(index);
      const blocked = (px: number, py: number) => [...waiting.values()].some((rows) => rows.has(`${px}:${py}`));
      const start = edge + step;
      let row = next === undefined ? start : step > 0 ? Math.max(next, start) : Math.min(next, start);
      const limit = row + step * (count + taken[side].size + 3);
      let placed = false;
      for (; row !== limit && !placed; row += step) {
        if (taken[side].has(row)) continue;
        const across: CardinalDir = side;
        const line = canvas.line([x + (side === 'W' ? -1 : 1), row], [edges[side], row], side, fluid, inward, blocked);
        if (!line) continue;
        const port = net.ends[0]!;
        const home: CardinalDir = port.side === 'right' ? 'E' : 'W';
        let column: Put[];
        if (fluid) {
          const rows = net.ends.map((entry) => entry.row);
          const joints = [...new Set([...rows, ...Array.from({ length: Math.abs(row - edge) }, (_, lane) => edge + step * (lane + 1))])].sort((a, b) => a - b);
          column = pipeTiles({ joints }, reach.pipe).map(({ x: y, mouth }): Put =>
            ({ prototypeId: mouth ? pipeToGround : pipe, tx: x, ty: y, dir: mouth === 'E' ? 'S' : 'N' }));
        } else {
          column = inward ? run(segment, stubs, track[index]!, x, row, port.row, home, canvas.style)
            : run(segment, stubs, track[index]!, x, port.row, row, across, canvas.style);
        }
        if (column.some(({ tx, ty }) => !canvas.free(tx, ty))) continue;
        if (!canvas.putAll(column, net.tag) || !canvas.putAll(line, net.tag)) return undefined;
        exits.push({ net: index, side, at: row });
        next = row + step;
        placed = true;
      }
      if (!placed) return undefined;
    }
  }
  return exits;
}

/** Staircase trunk: all mouths on one side, `at` is the net's distance from them. */
export interface NestedPlan {
  nets: readonly SpineNet[];
  side: 'left' | 'right';
  at: number[];
  tracks: number;
}

/** Raw input of several mouths on one belt: splitter taps also take the neighbouring track. */
const branches = (net: SpineNet) => net.ends.length > 1 && !isFluid(net) && net.port.direction === 'in';

/** Net rows from its trunk edge inwards. */
const rowsFrom = ({ ends, exit }: SpineNet): number[] => ends.map(({ row }) => row).sort((a, b) => (exit!.end === 'N' ? a - b : b - a));

/**
 * Nets of one edge, nearest to the mouths first: the one whose mouth farthest from the edge is closer to it lies closer.
 * Pipes of several mouths lie nearest: belts across pass them by a long tunnel, while they themselves do not cross under
 * belts.
 */
function nestedOrder(nets: readonly SpineNet[], end: ExitSide): number[] {
  const joints = (index: number) => isFluid(nets[index]!) && nets[index]!.ends.length > 1;
  const deepest = (index: number) => rowsFrom(nets[index]!).at(-1)! * (end === 'N' ? 1 : -1);
  return nets.flatMap((net, index) => (net.exit?.end === end ? [index] : [])).sort((a, b) => Number(joints(b)) - Number(joints(a)) || deepest(a) - deepest(b));
}

/**
 * Nets of one side. Nets with one mouth do not cross at all, so there can be any number of tracks; an empty one stays
 * between two pipes. Before a pipe of several mouths there is an empty mouth column: a farther pipe dives across from it.
 */
export function nestedSpine(nets: readonly SpineNet[], side: NestedPlan['side']): NestedPlan {
  const at = new Array<number>(nets.length).fill(0);
  const pipes = nets.some((net) => isFluid(net) && net.ends.length > 1);
  let tracks = 0;
  for (const end of ['N', 'S'] as const) {
    let depth = pipes ? 0 : -1;
    let previous: SpineNet | undefined;
    for (const index of nestedOrder(nets, end)) {
      const net = nets[index]!;
      depth += (previous && isFluid(net) && isFluid(previous) ? 2 : 1) + (branches(net) ? 1 : 0);
      at[index] = depth;
      previous = net;
    }
    tracks = Math.max(tracks, depth + 1);
  }
  return { nets, side, at, tracks };
}

/**
 * Whether nets with several mouths compose as a staircase. Belts across lie on the surface, so a net closer to the mouths
 * dives under the rows of farther ones: no more rows in a run than its tunnel, and none at all next to a port, a turn and
 * each tap.
 */
export function nestable(nets: readonly SpineNet[], reach: UndergroundReach): boolean {
  return (['N', 'S'] as const).every((end) => {
    const down = end === 'N' ? 1 : -1;
    const order = nestedOrder(nets, end);
    return order.every((index, place) => {
      const net = nets[index]!;
      const fluid = isFluid(net);
      const own = rowsFrom(net);
      const [edge, last] = [net.exit!.edge, own.at(-1)!];
      const crossing = order.slice(place + 1).flatMap((deeper) => (isFluid(nets[deeper]!) ? [] : rowsFrom(nets[deeper]!)))
        .filter((row) => (last - row) * down > 0).sort((a, b) => (a - b) * down);
      // A splitter stands in the row before a tap: no place there for a port or a previous tap.
      if (branches(net) && own.some((row, at) => row !== last && (row - (at ? own[at - 1]! : edge)) * down < 2)) return false;
      const near = (row: number) => (row - edge) * down < 2 || own.some((branch) => {
        const before = (branch - row) * down;
        return fluid ? Math.abs(before) === 1 : before === 1 || (before === 2 && branch !== last && branches(net));
      });
      let first = 0;
      return crossing.every((row, at) => {
        // Two tunnels need two free rows between them.
        if (at && (row - crossing[at - 1]!) * down > 2) first = at;
        return !near(row) && (row - crossing[first]!) * down < (fluid ? reach.pipe - 1 : reach.belt);
      });
    });
  });
}

/**
 * Draws a staircase: `mouth` is the first column next to the mouths. First all lines across, then the lengthwise nets,
 * which dive under foreign belts. Without room, `undefined`.
 */
export function drawNested(canvas: Canvas, { nets, side, at }: NestedPlan, mouth: number): SpineExit[] | undefined {
  const step = side === 'right' ? -1 : 1;
  const away: CardinalDir = side === 'right' ? 'W' : 'E';
  const { belt, pipe, splitter } = canvas.style;
  const xOf = (index: number) => mouth + step * at[index]!;
  /** Whether a foreign lengthwise net lies on the tile: a pipe across does not surface on it. */
  const taken = (own: number) => (x: number, y: number) => nets.some((net, index) => {
    const { exit } = net;
    const last = rowsFrom(net).at(-1)!;
    return index !== own && (x === xOf(index) || (branches(net) && x === xOf(index) - step)) && y >= Math.min(exit!.edge, last) && y <= Math.max(exit!.edge, last);
  });
  for (const [index, net] of nets.entries()) {
    const x = xOf(index);
    const fluid = isFluid(net);
    const inward = net.port.direction === 'in';
    const rows = rowsFrom(net);
    for (const row of rows) {
      // A raw input tap starts past the splitter, in the neighbouring track; the other lines are in the net's own.
      const own = row === rows.at(-1) || !branches(net);
      if (own && !canvas.put({ prototypeId: fluid ? pipe : belt, tx: x, ty: row, dir: fluid ? 'N' : inward ? oppositeDirection[away] : net.exit!.end }, net.tag)) return undefined;
      if (x !== mouth && !canvas.putAll(canvas.line([mouth, row], [x - step, row], away, fluid, inward, fluid ? taken(index) : undefined), net.tag)) return undefined;
    }
  }
  const exits: SpineExit[] = [];
  for (const [index, net] of nets.entries()) {
    const { end, edge } = net.exit!;
    const x = xOf(index);
    const inward = net.port.direction === 'in';
    const down = end === 'N' ? 1 : -1;
    const rows = rowsFrom(net);
    let start = edge;
    for (const row of rows) {
      const split = row !== rows.at(-1) && branches(net);
      const stop = row - (split ? 2 : 1) * down;
      if ((stop - start) * down >= 0 && !canvas.putAll(canvas.line([x, stop], [x, start], end, isFluid(net), inward), net.tag)) return undefined;
      if (split && !canvas.put({ prototypeId: splitter, tx: Math.min(x, x - step), ty: row - down, dir: oppositeDirection[end] }, net.tag)) return undefined;
      start = split ? row : row + down;
    }
    exits.push({ net: index, side: end, at: x });
  }
  return exits;
}
