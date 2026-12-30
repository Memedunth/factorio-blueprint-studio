import type { BlockPort, CardinalDir, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { quickGap } from './cellGap.js';
import { seamGap, splitShift } from './factory.js';
import type { Instance, Put } from './factory.js';
import { Canvas, drawSpine, solveSpine, splitDepths } from './spine.js';
import type { ExitSide, SpineMemory, SpineNet, Style, Tag } from './spine.js';
import { turnInstance } from './turn.js';

/**
 * A column cell: one workshop or several workshops side by side with the short lines between them. Cell ports lie only
 * on its west (towards the trunk) and east faces, so a band (`band.ts`) places a pair the same way as one workshop.
 */

export interface CellMember {
  /** A workshop in this shape, already rotated if the cell is rotated. */
  view: Instance;
  tx: number;
  ty: number;
}

export interface CellPort {
  member: number;
  side: 'W' | 'E';
  y: number;
  port: BlockPort;
  external: boolean;
  /** The port in the workshop itself (`portKey` of its kind). */
  key: string;
  /** Link end code (`endCode`), if the port is not external. */
  code: string;
}

export interface LinkEnd {
  y: number;
  /** Row of the second splitter half relative to the port; without it a splitter cannot stand here. */
  dy: -1 | 1 | undefined;
}

export interface Cell {
  id: number;
  width: number;
  height: number;
  /** Entities in the workshops and lines of the cell. */
  entities: number;
  members: readonly CellMember[];
  ports: readonly CellPort[];
  /** Lines inside the cell and the port each of them continues. */
  lines: ReadonlyArray<{ entity: Put; port: number }>;
  /** Link ends of every workshop by code. */
  ends: ReadonlyArray<ReadonlyMap<string, LinkEnd>>;
  /** The two cells this one is made of, and where they stand in it. */
  parts?: ReadonlyArray<{ cell: Cell; tx: number; ty: number }>;
}

export const portKey = (side: CardinalDir, y: number) => `${side}${y}`;

/** A link end does not depend on the workshop shape: item, direction and belt number in the port plan. */
export function endCode({ ports, problem }: Instance, net: number, itemId: string): string {
  const { itemId: main, link, partnerLink } = problem.nets[net]!;
  const { direction } = ports.find((entry) => entry.net === net && entry.port.resourceId === itemId)!;
  return `${direction}:${itemId}:${(itemId === main ? link : partnerLink) ?? ''}`;
}

/** Most workshops side by side: three narrow ones still make an even row, beyond that inner outputs do not fit the seam. */
const maxMembers = 3;
/** A pair larger than the sum of its workshops by this factor saves no space. */
const mostLoss = 1.45;
/** How many of the smallest mutual positions of a pair (by estimate) are composed exactly, and how many are kept. */
const pairAttempts = 6;
const pairShapes = 2;

/** Cells of one composition: every shape and every pair is computed once. */
export class CellShop {
  private readonly singles = new Map<WiredBlueprint, Cell>();
  private readonly turnedCells = new Map<number, Cell>();
  private readonly pairs = new Map<number, readonly Cell[]>();
  private readonly gaps = new Map<number, number>();
  readonly spines: SpineMemory = new Map();
  private count = 0;

  constructor(readonly catalog: IGameDataCatalog, readonly style: Style, readonly clearance: number) {}

  single(instance: Instance): Cell {
    let cell = this.singles.get(instance.blueprint);
    if (!cell) {
      const ports = instance.ports.map((entry): CellPort => ({
        member: 0, side: entry.side, y: entry.y, port: entry.port, external: entry.external, key: portKey(entry.side, entry.y),
        code: entry.external ? '' : endCode(instance, entry.net, entry.port.resourceId)
      }));
      const { width, height, entities } = instance.blueprint;
      cell = {
        id: this.count++, width, height, entities: entities.length, members: [{ view: instance, tx: 0, ty: 0 }], ports, lines: [],
        ends: [new Map(ports.filter(({ external, side }) => !external && side === 'W').map(({ code, y }) => [code, { y, dy: splitShift(instance, y, this.catalog) }]))]
      };
      this.singles.set(instance.blueprint, cell);
    }
    return cell;
  }

  /** Cell of the left column: rotated by 180°. */
  turned(cell: Cell): Cell {
    let found = this.turnedCells.get(cell.id);
    if (!found) {
      const { width, height } = cell;
      found = {
        id: this.count++, width, height, entities: cell.entities,
        ...(cell.parts && { parts: cell.parts.map(({ cell: part, tx, ty }) => ({ cell: this.turned(part), tx: width - tx - part.width, ty: height - ty - part.height })) }),
        members: cell.members.map(({ view, tx, ty }) => ({
          view: turnInstance(view, this.catalog), tx: width - tx - view.blueprint.width, ty: height - ty - view.blueprint.height
        })),
        ports: cell.ports.map((entry) => {
          const own = cell.members[entry.member]!.view.blueprint.height;
          const [side, y] = [entry.key[0]!, Number(entry.key.slice(1))];
          return { ...entry, side: entry.side === 'W' ? 'E' : 'W', y: height - 1 - entry.y, key: portKey(side === 'W' ? 'E' : 'W', own - 1 - y) };
        }),
        lines: cell.lines.map(({ entity, port }) => {
          const prototype = this.catalog.getEntity(entity.prototypeId);
          const size = getEntityFootprint(prototype, entity.dir);
          return { port, entity: { ...entity, tx: width - entity.tx - size.width, ty: height - entity.ty - size.height, dir: prototype.rotatable ? oppositeDirection[entity.dir] : entity.dir } };
        }),
        ends: cell.ends.map((ends) => new Map([...ends].map(([code, { y, dy }]) => [code, { y: height - 1 - y, dy: dy && (-dy as -1 | 1) }])))
      };
      this.turnedCells.set(cell.id, found);
    }
    return found;
  }

  /** Gap between cells of the right column; in the rotated one the neighbours are in the opposite order. */
  gap(upper: Cell, lower: Cell): number {
    const key = upper.id * 2 ** 20 + lower.id;
    let gap = this.gaps.get(key);
    if (gap === undefined) {
      const [above, below] = [probeOf(upper), probeOf(lower)];
      this.gaps.set(key, gap = quickGap(above, below, this.catalog) ?? seamGap(above, below, this.catalog));
    }
    return gap;
  }

  /** Two neighbours side by side: `inner` next to the trunk, `outer` behind it; smallest area first. */
  beside(inner: Cell, outer: Cell): readonly Cell[] {
    if (inner.members.length + outer.members.length > maxMembers) return [];
    const key = inner.id * 2 ** 20 + outer.id;
    let found = this.pairs.get(key);
    if (!found) this.pairs.set(key, found = this.pairUp(inner, outer));
    return found;
  }

  private pairUp(inner: Cell, outer: Cell): Cell[] {
    const own = inner.width * inner.height + outer.width * outer.height;
    const plans: PairPlan[] = [];
    const least = Math.min(0, inner.height - outer.height);
    const most = Math.max(0, inner.height - outer.height);
    for (let shift = least; shift <= most; shift++) for (const west of [false, true]) plans.push(...this.planPair(inner, outer, shift, west));
    const found: Cell[] = [];
    let attempts = 0;
    for (const plan of plans.filter(({ area }) => area <= mostLoss * own).sort((a, b) => a.area - b.area)) {
      if (++attempts > pairAttempts || found.length >= pairShapes) break;
      const cell = this.drawPair(plan);
      if (cell && !found.some(({ width, height }) => width <= cell.width && height <= cell.height)) found.push(cell);
    }
    return found;
  }

  /**
   * Pair position: ports facing empty space leave straight, the rest run on tracks between the workshops to the seams
   * above or below. `west`: raw input of the outer workshop on the trunk side also goes to the trunk if it has room;
   * otherwise it goes around the workshop.
   */
  private planPair(inner: Cell, outer: Cell, shift: number, west: boolean): PairPlan[] {
    const [innerTop, outerTop] = [Math.max(0, -shift), Math.max(0, shift)];
    const height = Math.max(innerTop + inner.height, outerTop + outer.height);
    const nets: PairNet[] = [];
    const straights: PairNet[] = [];
    let free = false;
    for (const [index, { side, y, external }] of inner.ports.entries()) {
      if (side !== 'E') continue;
      const net: PairNet = { from: 'left', index, row: innerTop + y, turn: 'E' };
      (net.row < outerTop || net.row >= outerTop + outer.height ? straights : nets).push(net);
      if (!external) return [];
    }
    for (const [index, { side, y, external }] of outer.ports.entries()) {
      if (side !== 'W') continue;
      const row = outerTop + y;
      const open = row < innerTop || row >= innerTop + inner.height;
      if (external && open) free = true;
      if (open && (west || !external)) straights.push({ from: 'right', index, row, turn: 'W' });
      else nets.push({ from: 'right', index, row, turn: external ? 'E' : 'W' });
    }
    // With no raw input facing empty space both variants are the same.
    if (west && !free) return [];
    nets.sort((a, b) => a.row - b.row);
    const depths = splitDepths([], nets.map(({ row }) => ({ low: row, high: row })));
    const spare = (end: ExitSide, turn: 'W' | 'E') => {
      const [top, own] = turn === 'W' ? [innerTop, inner.height] : [outerTop, outer.height];
      const rows = end === 'N' ? top : height - top - own;
      return rows - straights.filter((net) => net.turn === turn && (end === 'N' ? net.row < top : net.row >= top + own)).length;
    };
    const plans: PairPlan[] = [];
    for (let up = 0; up <= nets.length; up++) {
      const extra = (end: ExitSide, list: readonly PairNet[]) => Math.max(0, ...(['W', 'E'] as const).map((turn) => list.filter((net) => net.turn === turn).length - spare(end, turn)));
      const gap = depths[up] ? depths[up]! + 2 : this.clearance;
      const width = inner.width + gap + outer.width;
      plans.push({
        inner, outer, innerTop, outerTop, height, nets, straights, up,
        area: width * (height + extra('N', nets.slice(0, up)) + extra('S', nets.slice(up)))
      });
    }
    return plans;
  }

  private drawPair({ inner, outer, innerTop, outerTop, height, nets, straights, up }: PairPlan): Cell | undefined {
    const { catalog, style } = this;
    const bottomOf = (turn: 'W' | 'E') => (turn === 'W' ? innerTop + inner.height : outerTop + outer.height) - 1;
    const topOf = (turn: 'W' | 'E') => (turn === 'W' ? innerTop : outerTop);
    const portOf = ({ from, index }: PairNet) => (from === 'left' ? inner : outer).ports[index]!.port;
    const spineNets = nets.map(({ from, row, turn, index }, at): SpineNet => {
      const end = at < up ? 'N' as const : 'S' as const;
      const { kind, direction } = portOf({ from, index, row, turn });
      return {
        tag: { refs: [] }, port: { kind, direction }, ends: [{ side: from, row }],
        exit: {
          end, turn, edge: end === 'N' ? Math.min(topOf(turn), row) : Math.max(bottomOf(turn), row),
          lanes: nets.filter((net, other) => net.turn === turn && other < up === at < up).length
        }
      };
    });
    const spine = solveSpine(spineNets, style.reach, this.spines);
    if (!spine) return undefined;
    const gap = spine.tracks ? Math.max(this.clearance, spine.tracks + 2) : this.clearance;
    if (spine.tracks && gap > spine.tracks + 2) return undefined;
    const width = inner.width + gap + outer.width;
    const canvas = new Canvas(catalog, style);
    canvas.block(imageOf(inner, catalog), 0, innerTop);
    canvas.block(imageOf(outer, catalog), inner.width + gap, outerTop);
    const mouth = inner.width + gap - 1;
    const rowsTo = (turn: 'W' | 'E') => new Set(straights.filter((net) => net.turn === turn).map(({ row }) => row));
    const exits = drawSpine(canvas, spine, mouth, { W: 0, E: width - 1 }, { W: rowsTo('W'), E: rowsTo('E') });
    if (!exits) return undefined;
    const tags = new Map<Tag, PairNet>(spineNets.map(({ tag }, at) => [tag, nets[at]!]));
    const rows = new Map<PairNet, { side: 'W' | 'E'; y: number }>(exits.map(({ net, side, at }) => [nets[net]!, { side: side as 'W' | 'E', y: at }]));
    for (const net of straights) {
      const { from, row, turn } = net;
      const { kind, direction } = portOf(net);
      const tag: Tag = { refs: [] };
      const line = canvas.line([from === 'left' ? inner.width : mouth, row], [turn === 'W' ? 0 : width - 1, row], turn, kind === 'fluid', direction === 'in');
      if (!canvas.putAll(line, tag)) return undefined;
      tags.set(tag, net);
      rows.set(net, { side: turn, y: row });
    }
    let [top, bottom] = [0, height];
    for (const { entity } of canvas.puts) [top, bottom] = [Math.min(top, entity.ty), Math.max(bottom, entity.ty + 1)];
    // Pair ports: the inner workshop first, then the outer one, in their own order.
    const place = { left: { cell: inner, tx: 0, ty: innerTop - top, member: 0 }, right: { cell: outer, tx: inner.width + gap, ty: outerTop - top, member: inner.members.length } };
    const ports = (['left', 'right'] as const).flatMap((from) => place[from].cell.ports.map((entry, index): CellPort => {
      const net = [...rows].find(([own]) => own.from === from && own.index === index)?.[1];
      return { ...entry, member: entry.member + place[from].member, side: net?.side ?? entry.side, y: net ? net.y - top : entry.y + place[from].ty };
    }));
    const base = { left: 0, right: inner.ports.length };
    const lines = [
      ...(['left', 'right'] as const).flatMap((from) => place[from].cell.lines.map(({ entity, port }) => ({
        port: port + base[from], entity: { ...entity, tx: entity.tx + place[from].tx, ty: entity.ty + place[from].ty }
      }))),
      ...canvas.puts.map(({ entity, owner }) => {
        const net = tags.get(owner as Tag)!;
        return { port: base[net.from] + net.index, entity: { ...entity, ty: entity.ty - top } };
      })
    ];
    const members = (['left', 'right'] as const).flatMap((from) => place[from].cell.members.map(({ view, tx, ty }) => ({ view, tx: tx + place[from].tx, ty: ty + place[from].ty })));
    const ends = members.map((_, member) => {
      const direct = member < inner.members.length ? inner.ends[member]! : undefined;
      return new Map(ports.flatMap((entry): Array<[string, LinkEnd]> => (entry.member !== member || entry.external || entry.side !== 'W' ? []
        : [[entry.code, { y: entry.y, dy: direct?.get(entry.code)?.dy }]])));
    });
    return {
      id: this.count++, width, height: bottom - top, entities: inner.entities + outer.entities + canvas.puts.length, members, ports, lines, ends,
      parts: [place.left, place.right]
    };
  }
}

interface PairNet {
  from: 'left' | 'right';
  /** The cell port the net starts from. */
  index: number;
  row: number;
  turn: 'W' | 'E';
}

interface PairPlan {
  inner: Cell;
  outer: Cell;
  innerTop: number;
  outerTop: number;
  height: number;
  nets: readonly PairNet[];
  straights: readonly PairNet[];
  /** The first `up` nets leave above the pair, the rest below it. */
  up: number;
  area: number;
}

const probes = new WeakMap<Cell, Instance>();

/** A cell as one workshop for the seam check. A foreign beacon is allowed only if all its workshops tolerate it (`minBeaconGap`). */
function probeOf(cell: Cell): Instance {
  const { width, height, members, lines, ports } = cell;
  const [{ view }] = members as [CellMember];
  if (!cell.parts) return view;
  const known = probes.get(cell);
  if (known) return known;
  const { beaconRows, ...problem } = view.problem;
  const all = members.every(({ view: own }) => own.problem.beaconRows);
  const entities = [...members.flatMap(({ view: own, tx, ty }) => own.blueprint.entities.map((entity) => ({ ...entity, tx: entity.tx + tx, ty: entity.ty + ty }))), ...lines.map(({ entity }) => entity)]
    .map((entity, index): PlacedEntity => ({ ...entity, id: index + 1 }));
  const probe = {
    ...view, problem: all && beaconRows ? view.problem : problem,
    ports: ports.map(({ side, y, port, external }) => ({ net: 0, side, y, direction: port.direction as 'in' | 'out', port, external })),
    blueprint: { ...view.blueprint, width, height, entities, wires: [], powerConnections: [] }
  };
  probes.set(cell, probe);
  return probe;
}

/** Cell tiles by row: empty ones are `undefined`. */
export interface CellImage {
  width: number;
  height: number;
  tiles: ReadonlyArray<Put | undefined>;
}

const images = new WeakMap<Cell, CellImage>();

export function imageOf(cell: Cell, catalog: IGameDataCatalog): CellImage {
  let image = images.get(cell);
  if (!image) {
    const { width, height } = cell;
    const tiles = new Array<Put | undefined>(width * height).fill(undefined);
    const put = (entity: Put, tx: number, ty: number) => {
      const size = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let y = 0; y < size.height; y++) for (let x = 0; x < size.width; x++) tiles[(ty + entity.ty + y) * width + tx + entity.tx + x] = entity;
    };
    for (const { cell: part, tx, ty } of cell.parts ?? []) {
      const own = imageOf(part, catalog);
      for (let y = 0; y < own.height; y++) for (let x = 0; x < own.width; x++) tiles[(ty + y) * width + tx + x] = own.tiles[y * own.width + x];
    }
    if (!cell.parts) for (const { view, tx, ty } of cell.members) for (const entity of view.blueprint.entities) put(entity, tx, ty);
    for (const { entity } of cell.lines) put(entity, 0, 0);
    images.set(cell, image = { width, height, tiles });
  }
  return image;
}
