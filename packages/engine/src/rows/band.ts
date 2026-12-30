import type { BlockPort, CardinalDir, IGameDataCatalog } from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { imageOf } from './cells.js';
import type { Cell, CellPort, CellShop } from './cells.js';
import { Canvas, drawSpine, rootTag, solveSpine, splitDepths } from './spine.js';
import type { ExitSide, SpineEnd, SpineNet, Style, Tag } from './spine.js';

/**
 * A band: one or two columns of cells (`cells.ts`) with their own trunk between them. The right column stands as recorded
 * (link ports on the west), the left one is rotated 180°. Raw materials and product leave from the outer faces straight to
 * the band edges; from the faces that look at the trunk, straight if nothing is opposite, otherwise by a row in the seam
 * above or below their cell, or by the trunk to its end.
 */

/** A cell with the numbers of the copies standing in it (by `cell.members`), and the parts it is made of. */
export interface Piece {
  /** In the position of the right column. */
  cell: Cell;
  ids: readonly number[];
  parts?: readonly [Piece, Piece];
}

/** Cells in the columns from top to bottom; `low` - the lower column is pressed to the bottom. */
export interface Arrangement {
  left: readonly Piece[];
  right: readonly Piece[];
  low: boolean;
  /** Raw ports on the trunk face no farther from the top or bottom of the cell leave to the outer edge by a seam row (0 - none). */
  seam: number;
}

/** Whether the end of the trunk goes straight to the factory edge; otherwise its nets turn under or over the band to the sides. */
export type OpenEnds = Readonly<Record<ExitSide, boolean>>;

export interface BandEnd {
  instance: number;
  /** End of a link in a workshop (`endCode`). */
  code: string;
  split?: { half: 0 | 1; priority?: 0 | 1 };
}

/** A link belt between copies: `belt` is its number in the factory, `flow` is shared by the two halves of one splitter. */
export interface BandLink {
  belt: number;
  rate: number;
  from: ReadonlyArray<BandEnd & { share: number; flow: string }>;
  to: BandEnd;
}

export interface BandContext {
  shop: CellShop;
  catalog: IGameDataCatalog;
  style: Style;
  links: readonly BandLink[];
  /** The smallest distance between columns without a trunk: the beacon radius. */
  clearance: number;
  laneRate: number;
  /** The largest trunk depth by the estimate. */
  deepest: number;
}

type Side = 'left' | 'right';

interface Column {
  pieces: readonly Piece[];
  /** Cells as they stand in this column. */
  views: Cell[];
  tops: number[];
  top: number;
  bottom: number;
  width: number;
  /** Exits by rows in seams: `row` is the seam row. */
  exits: Array<{ piece: number; port: number; row: number }>;
}

interface Straight {
  side: Side;
  row: number;
  piece: number;
  port: number;
}

/** A net of raw material or product that goes by the trunk to its end. */
interface Raw {
  ports: Straight[];
  low: number;
  high: number;
}

/** A band before the trunk is drawn. Estimate: no fewer tracks than nets in one row. */
interface Sketch {
  columns: Record<Side, Column>;
  height: number;
  links: Array<{ link: BandLink; ends: SpineEnd[] }>;
  straights: Straight[];
  raws: Raw[];
  /** The first `up` nets of `raws` go up, the rest down. */
  up: number;
  west: Record<ExitSide, number>;
  width: number;
  area: number;
  /** Approximate entity count: workshops and line tiles. */
  entities: number;
}

export interface BandPlan extends Pick<Sketch, 'columns' | 'height' | 'straights' | 'width' | 'area' | 'entities'> {
  arrangement: Arrangement;
  nets: SpineNet[];
  /** Nets `nets` by number: a factory belt and external ports. */
  sources: Array<{ belt?: number; ports: Straight[]; seam?: number }>;
}

const mirror = { left: 'right', right: 'left' } as const;
const facing = { left: 'E', right: 'W' } as const;
const outer = { left: 'W', right: 'E' } as const;

const viewOf = ({ shop }: BandContext, side: Side, cell: Cell) => (side === 'right' ? cell : shop.turned(cell));

/** External ports on the trunk face. */
const innerPorts = new WeakMap<Cell, Record<'W' | 'E', number[]>>();
function rawPorts(view: Cell, side: Side): number[] {
  let known = innerPorts.get(view);
  if (!known) {
    const on = (face: 'W' | 'E') => view.ports.flatMap((port, index) => (port.external && port.side === face ? [index] : []));
    innerPorts.set(view, known = { W: on('W'), E: on('E') });
  }
  return known[facing[side]];
}

/** Cell ports leaving by the seam above and below it, from the one nearest the seam. */
function seamPorts(view: Cell, side: Side, seam: number): { above: number[]; below: number[] } {
  if (!seam) return { above: [], below: [] };
  const { ports, height } = view;
  const own = rawPorts(view, side);
  const y = (index: number) => ports[index]!.y;
  return {
    above: own.filter((index) => y(index) < seam && y(index) < height - 1 - y(index)).sort((a, b) => y(a) - y(b)),
    below: own.filter((index) => height - 1 - y(index) < seam && height - 1 - y(index) <= y(index)).sort((a, b) => y(b) - y(a))
  };
}

function columnOf(context: BandContext, side: Side, pieces: readonly Piece[], seam: number): Column {
  const views: Cell[] = [];
  const tops: number[] = [];
  const exits: Column['exits'] = [];
  let bottom = 0;
  let width = 0;
  let last: number[] = [];
  pieces.forEach(({ cell }, piece) => {
    const view = viewOf(context, side, cell);
    const { above, below } = seamPorts(view, side, seam);
    // The port nearer the seam leaves by the nearer row, so the tracks of one cell are nested and do not cross.
    last.forEach((port, at) => exits.push({ piece: piece - 1, port, row: bottom + at }));
    const upper = pieces[piece - 1]?.cell;
    const gap = !upper ? 0 : side === 'right' ? context.shop.gap(upper, cell) : context.shop.gap(cell, upper);
    bottom += Math.max(gap, above.length + last.length);
    above.forEach((port, at) => exits.push({ piece, port, row: bottom - 1 - at }));
    views.push(view);
    tops.push(bottom);
    bottom += cell.height;
    width = Math.max(width, cell.width);
    last = below;
  });
  for (const port of last) exits.push({ piece: pieces.length - 1, port, row: bottom++ });
  return { pieces, views, tops, top: 0, bottom, width, exits };
}

/** Width of the gap between columns: tracks and mouth columns on both sides. */
function between({ clearance }: BandContext, tracks: number, left: boolean, right: boolean, straights: boolean): number {
  if (!tracks) return left && right ? clearance : 0;
  return tracks + Number(left || straights) + Number(right || straights);
}

/** Size of a band without drawing; `undefined` if some belt will not fit or the trunk is too large. */
export function sketchBand(context: BandContext, arrangement: Arrangement, open: OpenEnds): Sketch | undefined {
  const columns = { left: columnOf(context, 'left', arrangement.left, arrangement.seam), right: columnOf(context, 'right', arrangement.right, arrangement.seam) };
  const { left, right } = columns;
  const height = Math.max(left.bottom, right.bottom);
  if (arrangement.low) for (const column of [left, right]) if (column.pieces.length) {
    const shift = height - column.bottom;
    column.tops = column.tops.map((top) => top + shift);
    for (const exit of column.exits) exit.row += shift;
    column.top = shift;
    column.bottom = height;
  }
  /** Where a copy stands: side, cell and number in it. */
  const homes: Array<{ side: Side; piece: number; member: number }> = [];
  for (const side of ['left', 'right'] as const) columns[side].pieces.forEach(({ ids }, piece) => ids.forEach((id, member) => { homes[id] = { side, piece, member }; }));
  const endOf = ({ instance, code, split }: BandEnd): SpineEnd | undefined => {
    const { side, piece, member } = homes[instance]!;
    const { views, tops } = columns[side];
    const end = views[piece]!.ends[member]!.get(code);
    if (!end || (split && !end.dy)) return undefined;
    const base = tops[piece]! + end.y;
    if (!split) return { side, row: base };
    const dy = end.dy!;
    return { side, row: base + (split.half ? dy : 0), split: { base, dy, half: split.half, ...(split.priority !== undefined && { priority: split.priority }) } };
  };
  const spans: number[] = [];
  const links: Sketch['links'] = [];
  for (const link of context.links) {
    const ends: SpineEnd[] = [];
    let [low, high] = [Infinity, -Infinity];
    for (const own of [...link.from, link.to]) {
      const end = endOf(own);
      if (!end) return undefined;
      ends.push(end);
      low = Math.min(low, end.row);
      high = Math.max(high, end.row);
    }
    if (!lanesHold(context, link, ends)) return undefined;
    spans.push(low, high);
    links.push({ link, ends });
  }
  const leaving = new Set<number>();
  const portId = (side: Side, piece: number, port: number) => (piece * 2 ** 10 + port) * 2 + Number(side === 'right');
  for (const side of ['left', 'right'] as const) for (const { piece, port, row } of columns[side].exits) {
    const { views, tops } = columns[side];
    const own = tops[piece]! + views[piece]!.ports[port]!.y;
    leaving.add(portId(side, piece, port));
    spans.push(Math.min(own, row), Math.max(own, row));
  }
  const straights: Straight[] = [];
  const raws: Raw[] = [];
  const fluids = new Map<string, Raw>();
  for (const side of ['left', 'right'] as const) {
    const { views, tops } = columns[side];
    const other = columns[mirror[side]];
    views.forEach((view, piece) => {
      for (const port of rawPorts(view, side)) {
        if (leaving.size && leaving.has(portId(side, piece, port))) continue;
        const { y, port: { kind, resourceId, direction } } = view.ports[port]!;
        const row = tops[piece]! + y;
        const found = { side, row, piece, port };
        if (!other.pieces.length || row < other.top || row >= other.bottom) {
          straights.push(found);
          continue;
        }
        const key = kind === 'fluid' ? `${resourceId}:${direction}` : undefined;
        const known = key && fluids.get(key);
        if (known) {
          known.ports.push(found);
          known.low = Math.min(known.low, row);
          known.high = Math.max(known.high, row);
          continue;
        }
        const raw = { ports: [found], low: row, high: row };
        raws.push(raw);
        if (key) fluids.set(key, raw);
      }
    });
  }
  raws.sort((a, b) => a.low + a.high - b.low - b.high || a.low - b.low);
  /** Free rows beside the shorter column: exits turn there without extra height. */
  const spare = (end: ExitSide, side: Side) => {
    const column = columns[side];
    const rows = end === 'N' ? column.top : height - column.bottom;
    return rows && rows - straights.filter((entry) => entry.side === mirror[side] && (end === 'N' ? entry.row < column.top : entry.row >= column.bottom)).length;
  };
  const free = { N: open.N ? undefined : [spare('N', 'left'), spare('N', 'right')], S: open.S ? undefined : [spare('S', 'left'), spare('S', 'right')] };
  const lanesAt = (end: ExitSide, count: number): { extra: number; west: number } => {
    const own = free[end];
    if (!own || !count) return { extra: 0, west: 0 };
    const [w, e] = own as [number, number];
    let best = { extra: Infinity, west: 0 };
    for (let west = 0; west <= count; west++) {
      const extra = Math.max(0, west - w, count - west - e);
      if (extra < best.extra) best = { extra, west };
    }
    return best;
  };
  // A straight exit passes under all the tracks in one underground span.
  const { reach } = context.style;
  let deepest = context.deepest;
  for (const { side, piece, port } of straights) deepest = Math.min(deepest, columns[side].views[piece]!.ports[port]!.port.kind === 'fluid' ? reach.pipe - 1 : reach.belt);
  let best: Pick<Sketch, 'up' | 'width' | 'area'> | undefined;
  const depths = splitDepths(spans, raws);
  for (let up = 0; up <= raws.length; up++) {
    const tracks = depths[up]!;
    if (tracks > deepest) continue;
    const width = left.width + right.width + between(context, tracks, left.pieces.length > 0, right.pieces.length > 0, straights.length > 0);
    const area = width * (height + lanesAt('N', up).extra + lanesAt('S', raws.length - up).extra);
    if (!best || area < best.area) best = { up, width, area };
  }
  if (!best) return undefined;
  /** Items travel on the surface, fluid through underground pairs. */
  const tiles = (length: number, fluid: boolean) => (fluid ? 2 * Math.ceil(length / (reach.pipe + 1)) : length);
  let entities = 0;
  for (const side of ['left', 'right'] as const) {
    const { views, exits, width: own } = columns[side];
    views.forEach((view) => {
      entities += view.entities;
      if (view.width < own) for (const { side: face, port } of view.ports) if (face === outer[side]) entities += tiles(own - view.width, port.kind === 'fluid');
    });
    for (const { piece, port } of exits) entities += tiles(own, views[piece]!.ports[port]!.port.kind === 'fluid') + 2;
  }
  for (let at = 0; at < spans.length; at += 2) entities += spans[at + 1]! - spans[at]! + 3;
  for (const { side, piece, port } of straights) entities += tiles(best.width - columns[side].width, columns[side].views[piece]!.ports[port]!.port.kind === 'fluid');
  raws.forEach(({ ports, low, high }, at) => {
    const { kind } = columns[ports[0]!.side].views[ports[0]!.piece]!.ports[ports[0]!.port]!.port;
    entities += tiles(at < best!.up ? high + 1 : height - low, kind === 'fluid') + 2 * ports.length;
  });
  return { columns, height, links, entities, straights, raws, west: { N: lanesAt('N', best.up).west, S: lanesAt('S', raws.length - best.up).west }, ...best };
}

export function planBand(context: BandContext, arrangement: Arrangement, open: OpenEnds): BandPlan | undefined {
  const sketch = sketchBand(context, arrangement, open);
  if (!sketch) return undefined;
  const { columns, height, links, straights, raws, up, west: westOf, width, area, entities } = sketch;
  const nets: SpineNet[] = [];
  const sources: BandPlan['sources'] = [];
  const halves = new Map<string, Tag>();
  for (const { link, ends } of links) {
    const tag: Tag = { refs: [] };
    // The two halves of one splitter are different belts of the same flow.
    for (const { split, flow } of link.from) if (split) {
      const known = halves.get(flow);
      if (known && rootTag(known) !== tag) rootTag(known).parent = tag;
      halves.set(flow, tag);
    }
    nets.push({ tag, port: { kind: 'item', direction: 'in' }, ends });
    sources.push({ belt: link.belt, ports: [] });
  }
  const portOf = ({ side, piece, port }: Pick<Straight, 'side' | 'piece' | 'port'>) => columns[side].views[piece]!.ports[port]!;
  // An exit in a seam is a short net between a cell port and a seam row of the same column.
  for (const side of ['left', 'right'] as const) for (const { piece, port, row: seam } of columns[side].exits) {
    const { y, port: { kind, direction } } = portOf({ side, piece, port });
    const row = columns[side].tops[piece]! + y;
    const ends = direction === 'in' ? [{ side, row: seam }, { side, row }] : [{ side, row }, { side, row: seam }];
    nets.push({ tag: { refs: [] }, port: { kind, direction: 'in' }, ends });
    sources.push({ ports: [{ side, row, piece, port }], seam });
  }
  // The belt leaves straight to the edge, so its port cannot lie in the outermost row; the edge is shared by all end exits.
  const reserve = ({ ports }: Raw) => (portOf(ports[0]!).port.kind === 'fluid' ? 0 : 1);
  const rim = {
    N: Math.min(0, ...raws.slice(0, up).map((entry) => entry.low - reserve(entry))),
    S: Math.max(height - 1, ...raws.slice(up).map((entry) => entry.high + reserve(entry)))
  };
  for (const end of ['N', 'S'] as const) {
    const own = end === 'N' ? raws.slice(0, up) : raws.slice(up);
    const west = westOf[end];
    // Westwards, the nets of the left cells go first: their tracks are closer to that side.
    const order = [...own].sort((a, b) => Number(a.ports[0]!.side === 'right') - Number(b.ports[0]!.side === 'right'));
    order.forEach(({ ports, low, high }, at) => {
      const { kind, direction } = portOf(ports[0]!).port;
      const turn = open[end] ? undefined : at < west ? 'W' as const : 'E' as const;
      const beside = turn && columns[turn === 'W' ? 'left' : 'right'];
      const edge = !beside ? rim[end] : end === 'N' ? Math.min(beside.top, low) : Math.max(beside.bottom - 1, high);
      nets.push({
        tag: { refs: [] }, port: { kind, direction }, ends: ports.map(({ side, row }) => ({ side, row })),
        exit: { end, edge, lanes: turn ? order.filter((_, other) => (other < west) === (at < west)).length : 0, ...(turn && { turn }) }
      });
      sources.push({ ports });
    });
  }
  return { arrangement, columns, height, nets, sources, straights, width, area, entities };
}

/**
 * A merge from two sides: the first source turns onto the belt and takes both lanes, each next one side-loads only onto
 * the lane on its side. No lane may get more than its speed.
 */
function lanesHold({ laneRate }: BandContext, { rate: total, from }: BandLink, ends: readonly SpineEnd[]): boolean {
  if (from.length < 2) return true;
  const to = ends.at(-1)!.row;
  // The consumer stands at the end of the belt, not between the producers.
  if (from.some((_, index) => ends[index]!.row < to) && from.some((_, index) => ends[index]!.row > to)) return false;
  const order = from.map(({ share }, index) => ({ rate: total * share, ...ends[index]! })).sort((a, b) => Math.abs(b.row - to) - Math.abs(a.row - to));
  const load = { left: 0, right: 0 };
  order.forEach(({ rate, side, row }, index) => {
    if (index || order[1]!.row === row) load[side] += rate;
    else for (const lane of ['left', 'right'] as const) load[lane] += rate / 2;
  });
  return Math.max(load.left, load.right) <= laneRate + 1e-9;
}

export interface OutPort {
  side: CardinalDir;
  /** Row for `W` and `E`, column for `N` and `S`. */
  at: number;
  port: BlockPort;
  tag: Tag;
}

/** A cell in its place in the band, as it stands there; `tags` is the net of each of its ports. */
export interface PlacedCell {
  view: Cell;
  ids: readonly number[];
  tags: ReadonlyMap<number, Tag>;
  tx: number;
  ty: number;
}

export interface Band {
  width: number;
  height: number;
  tracks: number;
  /** The left column of the trunk: bands of one tower are aligned on it. */
  spine: number;
  /** Lines of the band; workshop entities are in `cells`. */
  puts: Canvas['puts'];
  ports: OutPort[];
  cells: PlacedCell[];
  /** The first tiles of a link belt past the producer's port: places for a limiter. */
  spots: Map<number, Array<[number, number]>>;
}

/** Blueprint of the band in its own coordinates; `undefined` if the trunk does not fit. */
export function drawBand(context: BandContext, plan: BandPlan): Band | undefined {
  const { shop, catalog, style, links } = context;
  const { columns, nets, sources, straights } = plan;
  const spine = solveSpine(nets, style.reach, shop.spines);
  if (!spine) return undefined;
  const { tracks } = spine;
  const [hasLeft, hasRight] = [columns.left.pieces.length > 0, columns.right.pieces.length > 0];
  const gap = between(context, tracks, hasLeft, hasRight, straights.length > 0);
  const total = columns.left.width + gap + columns.right.width;
  /** The first column of the right cells and the last of the left ones. */
  const inner = { left: columns.left.width - 1, right: columns.left.width + gap };
  const canvas = new Canvas(catalog, style);
  const cells: Record<Side, Array<PlacedCell & { tags: Map<number, Tag> }>> = { left: [], right: [] };
  for (const side of ['left', 'right'] as const) columns[side].pieces.forEach(({ ids }, piece) => {
    const view = columns[side].views[piece]!;
    const place = { view, ids, tags: new Map<number, Tag>(), tx: side === 'right' ? inner.right : inner.left + 1 - view.width, ty: columns[side].tops[piece]! };
    cells[side].push(place);
    canvas.block(imageOf(view, catalog), place.tx, place.ty);
  });
  const portOf = ({ side, piece, port }: Pick<Straight, 'side' | 'piece' | 'port'>) => columns[side].views[piece]!.ports[port]!;
  const refOf = ({ side, piece, port }: Pick<Straight, 'side' | 'piece' | 'port'>) => {
    const { member, key } = portOf({ side, piece, port });
    return { instance: cells[side][piece]!.ids[member]!, key };
  };
  /** Lines inside a cell belong to the same net as the port they extend. */
  const own = (tag: Tag, ports: readonly Pick<Straight, 'side' | 'piece' | 'port'>[]) => {
    tag.refs.push(...ports.map(refOf));
    for (const { side, piece, port } of ports) cells[side][piece]!.tags.set(port, tag);
  };
  sources.forEach(({ ports }, index) => own(nets[index]!.tag, ports));
  links.forEach(({ from, to }, index) => {
    for (const { instance, code } of [...from, to]) for (const side of ['left', 'right'] as const) for (const { view, ids, tags } of cells[side]) {
      const member = ids.indexOf(instance);
      if (member >= 0) view.ports.forEach((port, at) => { if (port.member === member && port.code === code && !port.external) tags.set(at, nets[index]!.tag); });
    }
  });
  const mouth = inner.right - Number(hasRight || straights.length > 0);
  const rowsTo = (side: Side) => new Set(straights.filter((entry) => entry.side === side).map(({ row }) => row));
  const exits = drawSpine(canvas, spine, mouth, { W: 0, E: total - 1 }, { W: rowsTo('right'), E: rowsTo('left') });
  if (!exits) return undefined;
  const ports: OutPort[] = exits.map(({ net, side, at }) => {
    const { ports: list } = sources[net]!;
    return { side, at, tag: nets[net]!.tag, port: { ...portOf(list[0]!).port, ratePerSecond: list.reduce((sum, entry) => sum + portOf(entry).port.ratePerSecond, 0) } };
  });
  const reachEdge = (entry: Pick<Straight, 'side' | 'piece' | 'port'>, row: number, from: number, side: 'W' | 'E'): boolean => {
    const { port }: CellPort = portOf(entry);
    const tag: Tag = { refs: [] };
    own(tag, [entry]);
    const to = side === 'W' ? 0 : total - 1;
    ports.push({ side, at: row, port, tag });
    return (side === 'W' ? from < to : from > to) || canvas.putAll(canvas.line([from, row], [to, row], side, port.kind === 'fluid', port.direction === 'in'), tag);
  };
  for (const [index, { ports: list, seam }] of sources.entries()) if (seam !== undefined) {
    const [entry] = list as [Straight];
    const { side } = entry;
    const { port } = portOf(entry);
    const { tag } = nets[index]!;
    ports.push({ side: outer[side], at: seam, port, tag });
    if (!canvas.putAll(canvas.line([inner[side], seam], [side === 'right' ? total - 1 : 0, seam], outer[side], port.kind === 'fluid', port.direction === 'in'), tag)) return undefined;
  }
  for (const entry of straights) {
    const right = entry.side === 'right';
    if (!reachEdge(entry, entry.row, right ? inner.right - 1 : inner.left + 1, right ? 'W' : 'E')) return undefined;
  }
  for (const side of ['left', 'right'] as const) for (const [piece, { view, tx, ty }] of cells[side].entries()) for (const [port, { side: face, y }] of view.ports.entries()) {
    if (face === outer[side] && !reachEdge({ side, piece, port }, ty + y, side === 'right' ? tx + view.width : tx - 1, outer[side])) return undefined;
  }
  const spots: Band['spots'] = new Map();
  sources.forEach(({ belt }, index) => {
    if (belt === undefined) return;
    const { ends } = nets[index]!;
    const x = mouth - spine.track[index]!;
    const step = Math.sign(ends.at(-1)!.row - ends[0]!.row) || 1;
    spots.set(belt, [0, 1, 2].map((at) => [x, ends[0]!.row + step * at]));
  });
  return shifted({ width: total, height: plan.height, tracks, spine: columns.left.width, puts: canvas.puts, ports, cells: [...cells.left, ...cells.right], spots }, catalog);
}

/** Output nets may have risen above zero: shift the band back into place and measure the height by the lines. */
function shifted(band: Band, catalog: IGameDataCatalog): Band {
  let [top, bottom] = [0, band.height];
  for (const { entity } of band.puts) {
    top = Math.min(top, entity.ty);
    bottom = Math.max(bottom, entity.ty + getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir).height);
  }
  if (!top) return { ...band, height: bottom };
  return {
    ...band, height: bottom - top,
    puts: band.puts.map(({ entity, owner }) => ({ owner, entity: { ...entity, ty: entity.ty - top } })),
    ports: band.ports.map((port) => (port.side === 'W' || port.side === 'E' ? { ...port, at: port.at - top } : port)),
    cells: band.cells.map((cell) => ({ ...cell, ty: cell.ty - top })),
    spots: new Map([...band.spots].map(([belt, tiles]) => [belt, tiles.map(([x, y]): [number, number] => [x, y - top])]))
  };
}
