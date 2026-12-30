import type { BlockPort, BlueprintWire, CardinalDir, IGameDataCatalog, PlacedEntity, PortSpec } from '@fbs/ir';
import type { CompactBlueprint } from '../assemblers/compactBlueprint.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { drawBand, planBand, sketchBand } from './band.js';
import type { Arrangement, Band, BandContext, BandEnd, BandLink, OpenEnds, OutPort, Piece } from './band.js';
import { CellShop, endCode, imageOf, portKey } from './cells.js';
import type { Cell } from './cells.js';
import { EmitError, PoleError, placePoles, wirePoles } from './emit.js';
import { assertConnected, beltsOf, buildWorkshop, buildWorkshops, instanceProduction, maxTracks, placeLimiters, probeGap, specSide, WorkshopJoinError } from './factory.js';
import type { StoredPlacement } from './replay.js';
import type { Belt, Composed, End, FactoryInput, Instance, Put, Trunk } from './factory.js';
import { sumProduction } from './relabel.js';
import { findCouplings } from './seam.js';
import { Canvas, drawNested, drawSpine, nestable, nestedSpine, rootTag, solveSpine, splitDepths, styleOf } from './spine.js';
import type { ExitSide, Owner, SpineNet, NestedPlan, SpinePlan, Style, Tag } from './spine.js';
import { cropped } from './turn.js';

/**
 * A factory of workshops in several columns. Linked workshops form a band (`band.ts`): two columns facing a shared
 * trunk. Independent groups are separate bands with their own trunks; bands stand in towers of one, two or three, and
 * between towers there are identical corridors through which the ports of the inner faces reach the top or bottom edge.
 * Narrow workshops stand side by side as one cell (`cells.ts`), and a workshop with several recorded shapes takes the
 * one that packs better.
 *
 * The search is deterministic and has a fixed number of steps: cheap estimate → exact band trunk → blueprints of the
 * best factories.
 */

/** How many factories of each tower count reach the blueprint stage, smallest estimate first. */
const maxFloors = 12;
/** The most factories to draw. */
const maxDrawings = 36;
const maxTowers = 3;
/** Band annealing steps per workshop: one of many bands in a mix, and the only band of the whole factory. */
const bandSteps = { mixed: 80, single: 1_280 };
/** Tower compositions (product of the group counts of each kind) still enumerated; larger factories are split by annealing. */
const maxStates = 2_048;
/** Steps of the annealing that deals bands to towers when a factory is too large to enumerate. */
const dealSteps = 6_000;
/** Depths of outputs into seams (`Arrangement.seam`): none, ports near the workshop edge, further from it, all. */
const seams = [0, 3, 8, Infinity];
/** On average every such step changes the output depth, workshop shape and neighbourhood. */
const seamOdds = 8;
const shapeOdds = 6;
const pairOdds = 5;
/** Largest share of worse results accepted at the start of an annealing pass: from a random layout and from a found one, so as not to lose it. */
const heat = { random: 0.12, kept: 0.05 };
/** Band annealing passes: whether its ends are open and what the pass minimises: area, area of a narrower or lower band. */
const passes: ReadonlyArray<{ open: OpenEnds; lean: (size: { area: number; width: number }) => number }> = [
  { open: { N: true, S: true }, lean: ({ area }) => area },
  { open: { N: false, S: false }, lean: ({ area }) => area },
  { open: { N: true, S: true }, lean: ({ area }) => area },
  { open: { N: false, S: false }, lean: ({ area, width }) => area * width },
  { open: { N: false, S: false }, lean: ({ area, width }) => area * area / width }
];
const passesOf = (copies: number) => passes.slice(0, copies > 2 ? passes.length : 2);
/** How many attempts to draw a band of each width, and spare arrangements per attempt. */
const maxPerWidth = 6;
/** How many of the best bands by estimate are solved exactly. */
const exactBands = 48;
/**
 * Largest trunk depth by estimate. The estimate counts only net overlap, so the tightest trunks may all fail to
 * compose: then the same set is searched again with a shallower trunk.
 */
const depthLimits = [maxTracks, 9, 7];
/** Distinct group sets in one band: how many are scanned with a part of the steps and how many of the best are searched fully. */
const maxSets = 64;
const probedShare = 0.25;
const keptSets = 24;
const maxUnitsInBand = 3;
const maxCopiesInBand = 12;

/** A longer search is not always better, so shorter ones among these run first: more effort never gives a larger factory. */
const quickEfforts = [0.1, 0.3];
/** Efforts of the longer passes the caller may order via `budget.longer`. */
const longerEfforts = [0.3, 1];
/** Share of the work budget a pass may spend on drawing: the first plan is always drawn. */
const drawnShare = 0.25;
/** This many entities squared cost one unit of work: drawing, a failed drawing and checking (`accept`), by time measurements. */
const squarePrice = { drawn: 2_500, failed: 10_000, checked: 1_000 };
/** Cost of a step that deals bands to towers, per band and width. */
const dealPrice = 0.02;

/** Work counter: a measure of time that is the same on every computer. */
export interface WorkBudget {
  left: number;
  /** Cost estimate of the longer passes over the same workshops, shortest first. */
  longer?: ReadonlyArray<{ effort: number; work: number }>;
}

/** Factory limits and search effort. */
export interface ArrangeOptions {
  /** Maximum ratio of the longer side to the shorter one. */
  maxRatio?: number;
  /** Maximum number of entities. */
  maxEntities?: number;
  /** The factory must be smaller than this area. */
  below?: number;
  /** Share of the search steps: 1 is full, 0.1 a quick first blueprint. */
  effort?: number;
  /** Whether to skip a longer search: asked before every one except the first. */
  stop?: () => boolean;
  /** Work budget shared by several calls: only the pass with `effort` runs, it deducts its cost, and `longer` gets the costs of the longer ones. */
  budget?: WorkBudget;
}

/** Linear congruential generator: the same sequence on any machine. */
function sequence(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * limit);
  };
}

interface Shape {
  arrangement: Arrangement;
  width: number;
  height: number;
  entities: number;
  /** Nets on the side edges: items one by one, fluids distinct. */
  west: number;
  east: number;
}

/** A factory band: which groups stand in it. */
interface Slot {
  units: readonly number[];
  shape: Shape;
}

interface Floor {
  towers: ReadonlyArray<ReadonlyArray<Slot>>;
  corridor: number;
  area: number;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ratioOf = (width: number, height: number) => Math.max(width / height, height / width);

/** Share of the `dealTowers` steps by pass effort. */
const dealShare = (effort: number) => Math.min(1, effort * 3);
/** How many group sets a pass scans; `alone` are single-group ones, they are always included. */
const setsAt = (effort: number, alone: number) => alone + Math.round((maxSets - alone) * Math.min(1, effort));

/** Factory copies: the shapes of each and the links between them. */
interface Stock {
  instances: readonly Instance[];
  /** Shapes of a copy, the first is the recorded one. */
  cells: ReadonlyArray<readonly Cell[]>;
  links: readonly BandLink[];
  belts: readonly Belt[];
}

class Arranger {
  private readonly pools = new Map<string, Arrangement[]>();
  private readonly fronts = new Map<string, Shape[]>();
  private readonly gaps = new Map<string, number>();
  private readonly names = new WeakMap<Arrangement, number>();
  private named = 0;
  /** Sets searched with all steps; the rest keep the shapes of the first scan. */
  private readonly thorough = new Set<string>();
  readonly effort: number;
  /** Annealing steps weighted by the number of copies in a band. */
  private steps = 0;
  /** Work of `dealTowers`: independent of the number of sets. */
  dealt = 0;
  /** How much of the factory entity limit falls on one entity of the recorded workshops. */
  private readonly allowance: number;
  /** Widest corridor between towers by estimate. */
  readonly corridor: number;

  constructor(readonly context: BandContext, readonly stock: Stock, private readonly units: ReadonlyArray<readonly number[]>,
    private readonly types: readonly string[], readonly options: ArrangeOptions) {
    this.effort = options.effort ?? 1;
    this.corridor = pooledCorridor(stock);
    this.allowance = this.effort > quickEfforts.at(-1)! ? Infinity : (options.maxEntities ?? Infinity) / this.recorded(units.flat());
  }

  /** Groups of one kind are interchangeable: the shapes of a set are computed once, by positions in it. */
  private members(set: readonly number[]): number[] {
    return set.flatMap((unit) => this.units[unit]!);
  }

  sorted(set: readonly number[]): number[] {
    return [...set].sort((a, b) => compareText(this.types[a]!, this.types[b]!) || a - b);
  }

  private keyOf(set: readonly number[]): string {
    return set.map((unit) => this.types[unit]!).join('|');
  }

  typeOf(unit: number): string {
    return this.types[unit]!;
  }

  private fits(set: readonly number[]): boolean {
    return set.length <= maxUnitsInBand && this.members(set).length <= maxCopiesInBand;
  }

  private recorded(copies: readonly number[]): number {
    return copies.reduce((sum, id) => sum + this.stock.cells[id]![0]!.entities, 0);
  }

  /** Links of a set by positions in it. */
  private local(set: readonly number[], deepest: number): BandContext {
    const members = this.members(set);
    const at = new Map(members.map((id, index) => [id, index]));
    const links = this.stock.links.filter(({ from, to }) => at.has(to.instance) && from.every(({ instance }) => at.has(instance)));
    return { ...this.context, deepest, links: renumbered(links, (id) => at.get(id)!) };
  }

  private pool(set: readonly number[], deepest: number, share = 1): Arrangement[] {
    const key = `${this.keyOf(set)}/${deepest}/${share}`;
    let pool = this.pools.get(key);
    if (!pool) {
      const alone = this.units.length === 1;
      const cells = this.members(set).map((id) => this.stock.cells[id]!);
      const steps = share * this.effort * (alone ? bandSteps.single : bandSteps.mixed);
      this.steps += steps * cells.length ** 2 * passesOf(cells.length).length;
      this.pools.set(key, pool = searchBand(this.local(set, deepest), cells, steps, alone ? this.options : { maxEntities: this.allowance * this.recorded(this.members(set)) }, alone));
    }
    return pool;
  }

  /**
   * Shapes of a set none of which is worse than another in both width and height (`every`: all the best by area); all of
   * them compose exactly.
   */
  front(set: readonly number[], open: OpenEnds, every = false): Shape[] {
    const key = `${this.keyOf(set)}/${Number(open.N)}${Number(open.S)}${every ? '*' : ''}`;
    const known = this.fronts.get(key);
    if (known) return known;
    let shapes: Shape[] = [];
    for (const deepest of depthLimits) if (!shapes.length) shapes = this.shapesOf(set, open, every, deepest);
    // Every set keeps to its share of the entity limit: otherwise a factory of the lowest bands would exceed it.
    const dear = every ? Infinity : this.allowance * this.recorded(this.members(set));
    if (shapes.some(({ entities }) => entities <= dear)) shapes = shapes.filter(({ entities }) => entities <= dear);
    shapes.sort((a, b) => a.width - b.width || a.height - b.height || a.west + a.east - b.west - b.east);
    const front: Shape[] = [];
    for (const shape of shapes) if (every || !front.length || shape.height < front.at(-1)!.height) front.push(shape);
    this.fronts.set(key, front);
    return front;
  }

  /** Exactly composed shapes of a set, as long as the estimate promises better than those already drawn. */
  private shapesOf(set: readonly number[], open: OpenEnds, every: boolean, deepest: number): Shape[] {
    const context = this.local(set, deepest);
    const full = this.units.length === 1 || this.thorough.has(this.keyOf(set));
    const plans = this.pool(set, deepest, full ? 1 : probedShare).flatMap((arrangement) => {
      const size = sketchBand(context, arrangement, open);
      return size ? [{ arrangement, width: size.width, area: size.area }] : [];
    }).sort((a, b) => a.area - b.area);
    const shapes: Shape[] = [];
    const tried = new Map<number, number>();
    const share = full ? 1 : 1 / 3;
    for (const [at, { arrangement, width, area }] of plans.entries()) {
      const attempt = (tried.get(width) ?? 0) + 1;
      if (at >= share * exactBands && (every || attempt > share * maxPerWidth)) continue;
      // The estimate never exceeds the real size: a shape worse than an already drawn one is not solved exactly.
      if (!every && shapes.some((shape) => shape.width <= width && shape.height * width <= area)) continue;
      tried.set(width, attempt);
      const plan = planBand(context, arrangement, open)!;
      const band = drawBand(context, plan);
      if (!band) continue;
      const side = (own: CardinalDir) => new Set(band.ports.filter((port) => port.side === own)
        .map(({ port, at: row }) => (port.kind === 'fluid' ? `${port.resourceId}:${port.direction}` : String(row)))).size;
      shapes.push({
        arrangement, width: band.width, height: band.height, west: side('W'), east: side('E'),
        entities: band.puts.length + band.cells.reduce((sum, { view }) => sum + view.entities, 0)
      });
    }
    return shapes;
  }

  /** The smallest estimated area of a set among the other bands of a tower; `Infinity` if it does not compose. */
  private ground(set: readonly number[]): number {
    const context = this.local(set, depthLimits[0]!);
    return this.pool(set, depthLimits[0]!, probedShare).reduce((least, arrangement) => Math.min(least, sketchBand(context, arrangement, { N: false, S: false })?.area ?? Infinity), Infinity);
  }

  /**
   * Group sets the arrangement will choose from: every group alone, then all pairs, then one more group added to the
   * sets that gained most over separate bands, until there are `maxSets`; the `keptSets` best are searched fully.
   */
  joinSets(): number[][] {
    const all = this.units.map((_, unit) => unit);
    const gains = new Map<string, { set: number[]; gain: number }>();
    const first = all.filter((unit) => all.findIndex((other) => this.types[other] === this.types[unit]) === unit);
    const alone = all.map((unit) => this.ground([unit]));
    let level = first.map((unit) => ({ set: [unit], gain: 0 }));
    const alike = level.map(({ set }) => set);
    const most = setsAt(this.effort, first.length);
    while (level.length) {
      const next: typeof level = [];
      for (const { set } of level) for (const unit of all) {
        if (set.includes(unit)) continue;
        const joined = this.sorted([...set, unit]);
        const key = this.keyOf(joined);
        if (gains.has(key) || !this.fits(joined) || first.length + gains.size >= most) continue;
        const found = { set: joined, gain: joined.reduce((sum, own) => sum + alone[own]!, 0) - this.ground(joined) };
        gains.set(key, found);
        next.push(found);
      }
      level = next.filter(({ gain }) => gain > 0).sort((a, b) => b.gain - a.gain || compareText(this.keyOf(a.set), this.keyOf(b.set)));
    }
    const worth = [...gains.values()].filter(({ gain }) => gain > 0).sort((a, b) => b.gain - a.gain || compareText(this.keyOf(a.set), this.keyOf(b.set)));
    for (const set of [...alike, ...worth.slice(0, keptSets).map(({ set: own }) => own)]) this.thorough.add(this.keyOf(set));
    return [...alike, ...[...gains.values()].filter(({ gain }) => gain > -Infinity).map(({ set }) => set)];
  }

  /**
   * Work of a pass, and for another effort its estimate: both the steps and the number of sets grow. A measure of time
   * that is the same on every computer; the group factor is the cost of towers made of them, which by measurements grows
   * faster than the count.
   */
  workAt(effort: number): number {
    const count = this.units.length;
    const kinds = new Set(this.types).size;
    // Sets of one, two and three groups: of distinct groups and distinct kinds of them.
    const possible = Math.min(count * (count * count + 5) / 6, kinds * (kinds * kinds + 6 * kinds + 11) / 6);
    const sets = (own: number) => Math.min(possible, setsAt(own, kinds));
    return this.steps * (1 + count * count / 4) * (effort / this.effort) * (sets(effort) / sets(this.effort)) + this.dealt * dealShare(effort) / dealShare(this.effort);
  }

  arrangementOf({ units, shape: { arrangement } }: Slot): Arrangement {
    const members = this.members(units);
    const move = ({ cell, ids, parts }: Piece): Piece => ({ cell, ids: ids.map((id) => members[id]!), ...(parts && { parts: [move(parts[0]), move(parts[1])] }) });
    return { ...arrangement, left: arrangement.left.map(move), right: arrangement.right.map(move) };
  }

  /** Cache of gaps between bands: identical bands of different factories are measured once. */
  gap(upper: Slot, lower: Slot, place: string, measure: () => number): number {
    const nameOf = ({ shape: { arrangement } }: Slot) => {
      let name = this.names.get(arrangement);
      if (name === undefined) this.names.set(arrangement, name = this.named++);
      return name;
    };
    const key = `${nameOf(upper)}/${nameOf(lower)}/${place}`;
    let gap = this.gaps.get(key);
    if (gap === undefined) this.gaps.set(key, gap = measure());
    return gap;
  }
}

function renumbered(links: readonly BandLink[], id: (instance: number) => number): BandLink[] {
  return links.map((link) => ({ ...link, from: link.from.map((end) => ({ ...end, instance: id(end.instance) })), to: { ...link.to, instance: id(link.to.instance) } }));
}

interface Found {
  key: string;
  arrangement: Arrangement;
  area: number;
  width: number;
}

/** Smallest by area and lowest for every width: the widest band sets the tower width, so the others need shapes for it. */
function shortlist(found: Iterable<Found>): Found[] {
  const sorted = [...found].sort((a, b) => a.area - b.area);
  const perWidth = new Map<number, number>();
  return sorted.filter(({ width }, at) => {
    const count = (perWidth.get(width) ?? 0) + 1;
    perWidth.set(width, count);
    return at < exactBands || count <= maxPerWidth;
  });
}

/** The entity estimate is inexact: factories slightly over the limit still reach the drawing stage. */
const entityError = 1.03;

const pieceKey = ({ cell, ids }: Piece) => `${cell.id}:${ids.join('.')}`;
const columnKey = (pieces: readonly Piece[]) => pieces.map(pieceKey).join();

type Columns = [Piece[], Piece[]];

/** The same cell with another shape of copy `id`; `undefined` if the pair does not compose with it. */
function reshaped(shop: CellShop, piece: Piece, id: number, cell: Cell): Piece | undefined {
  if (!piece.ids.includes(id)) return piece;
  if (!piece.parts) return { cell, ids: piece.ids };
  const [inner, outer] = piece.parts.map((part) => reshaped(shop, part, id, cell));
  return inner && outer ? joined(inner, outer, shop.beside(inner.cell, outer.cell)[0]) : undefined;
}

const joined = (inner: Piece, outer: Piece, cell: Cell | undefined): Piece | undefined => cell && { cell, ids: [...inner.ids, ...outer.ids], parts: [inner, outer] };

/** Annealing of the arrangements of one band; the best by estimate. `cells` are the shapes of each copy, copy numbers are positions in it; `strict`: none outside the limits. */
function searchBand(context: BandContext, cells: ReadonlyArray<readonly Cell[]>, effort: number,
  { maxRatio = Infinity, maxEntities = Infinity }: ArrangeOptions, strict: boolean): Arrangement[] {
  const { shop } = context;
  const size = cells.length;
  const found = new Map<string, Found>();
  const first = cells.map(([cell], id): Piece => ({ cell: cell!, ids: [id] }));
  const varied = cells.flatMap((shapes, id) => (shapes.length > 1 ? [id] : []));
  const next = sequence(20_261_229 + size);
  for (const [start, { open, lean }] of passesOf(size).entries()) {
    const costOf = (left: readonly Piece[], right: readonly Piece[], seam: number): number => {
      let best = Infinity;
      const sides = `${columnKey(left)}/${columnKey(right)}/${seam}`;
      let level = !left.length || !right.length;
      for (const low of [false, true]) {
        // There is nothing to press together in even columns: the second arrangement is the same.
        if (low && level) continue;
        const arrangement = { left: [...left], right: [...right], low, seam };
        const sketch = sketchBand(context, arrangement, open);
        if (!sketch) continue;
        level ||= sketch.columns.left.bottom === sketch.columns.right.bottom;
        const { area, width } = sketch;
        // The search still sees a factory that is too long or too expensive, but is pulled from it towards the limits.
        const long = ratioOf(width, area / width) / maxRatio;
        const dear = sketch.entities / maxEntities;
        best = Math.min(best, lean(sketch) * Math.max(1, long) * Math.max(1, dear) ** 3);
        if (strict && (long > 1 || dear > entityError)) continue;
        const key = `${sides}/${Number(low)}`;
        const known = found.get(key);
        if (!known || area < known.area) found.set(key, { key, arrangement, area, width });
      }
      return best;
    };
    // A single column in the recorded order is always among the candidates.
    costOf([], first, 0);
    costOf([...first].reverse(), [], 0);
    // Every other pass continues the smallest arrangement found, the rest start from a random one.
    let columns: Columns = [[], []];
    let seam = seams[start % seams.length]!;
    const kept = start > 0 && start % 2 === 0 && found.size > 0;
    if (kept) {
      const { left, right, seam: known } = [...found.values()].reduce((least, own) => (own.area < least.area ? own : least)).arrangement;
      columns = [[...left], [...right]];
      seam = known;
    } else for (const piece of first) columns[next(2)]!.push(piece);
    let cost = costOf(...columns, seam);
    const steps = Math.max(8, Math.round(effort * size));
    for (let step = 0; step < steps; step++) {
      const other = next(seamOdds) ? seam : seams[next(seams.length)]!;
      const moved = other === seam ? moveOf(shop, columns, cells, varied, next) : columns;
      if (!moved) continue;
      const value = costOf(...moved, other);
      // A threshold instead of a probability: a worse state is accepted while within a share that falls to zero.
      const slack = (kept ? heat.kept : heat.random) * (1 - step / steps) * (next(1000) / 1000);
      if (value <= cost * (1 + slack) || (cost === Infinity && value === Infinity)) {
        columns = moved;
        seam = other;
        cost = value;
      }
    }
    const best = shortlist(found.values());
    found.clear();
    for (const own of best) found.set(own.key, own);
  }
  return [...found.values()].map(({ arrangement }) => arrangement);
}

/** A random move: another workshop shape, two neighbours side by side or apart again, a swap or a new position. */
function moveOf(shop: CellShop, columns: Columns, cells: ReadonlyArray<readonly Cell[]>, varied: readonly number[], next: (limit: number) => number): Columns | undefined {
  const moved: Columns = [[...columns[0]], [...columns[1]]];
  if (varied.length && !next(shapeOdds)) {
    const id = varied[next(varied.length)]!;
    const shape = cells[id]![next(cells[id]!.length)]!;
    // Copies of one workshop tend to change shape together: the factory stays made of identical rows.
    const same = next(3) ? varied.filter((other) => cells[other] === cells[id]) : [id];
    for (const column of moved) for (const [at, piece] of column.entries()) {
      let changed: Piece | undefined = piece;
      for (const own of same) changed = changed && reshaped(shop, changed, own, shape);
      if (!changed) return undefined;
      column[at] = changed;
    }
    return moved;
  }
  const count = moved[0].length + moved[1].length;
  const spot = (index: number) => (index < moved[0].length ? { from: 0, at: index } : { from: 1, at: index - moved[0].length });
  const pick = spot(next(count));
  const piece = moved[pick.from]![pick.at]!;
  if (!next(pairOdds) && (piece.parts || count > 1)) {
    if (piece.parts) {
      moved[pick.from]!.splice(pick.at, 1, piece.parts[0]);
      const to = moved[next(2)]!;
      to.splice(next(to.length + 1), 0, piece.parts[1]);
      return moved;
    }
    const mate = spot(next(count));
    if (mate.from === pick.from && mate.at === pick.at) return undefined;
    const outer = moved[mate.from]![mate.at]!;
    const pairs = shop.beside(piece.cell, outer.cell);
    const pair = pairs.length ? joined(piece, outer, pairs[next(pairs.length)]) : undefined;
    if (!pair) return undefined;
    moved[pick.from]![pick.at] = pair;
    moved[mate.from]!.splice(mate.at, 1);
    return moved;
  }
  const swap = count > 1 && !next(3) ? spot(next(count)) : pick;
  if (swap.from !== pick.from || swap.at !== pick.at) {
    moved[pick.from]![pick.at] = moved[swap.from]![swap.at]!;
    moved[swap.from]![swap.at] = piece;
  } else {
    moved[pick.from]!.splice(pick.at, 1);
    const to = moved[next(2)]!;
    to.splice(next(to.length + 1), 0, piece);
  }
  return moved;
}

/**
 * Width of the corridor between towers from the nets of its side faces: they split equally up and down. Many nets ride
 * shared lines, so the corridor is never wider than `pooled`.
 */
function corridorOf(context: BandContext, facing: number, pooled: number): number {
  return Math.max(context.clearance, facing ? Math.min(Math.ceil(facing / 2) + 2, pooled) : 0, 1);
}

/** A corridor with shared lines: in each half, a belt with taps or a pipe with a spacer for every raw input and product. */
function pooledCorridor({ instances }: Stock): number {
  const raws = new Set(instances.flatMap(({ ports }) => ports.flatMap(({ external, port }) => (external && port.direction === 'in' ? [port.resourceId] : []))));
  return 2 * (2 * raws.size + 1) + 1;
}

/** A tower of bands from top to bottom; `west` and `east` are the nets of its side faces. */
interface TowerPlan {
  width: number;
  height: number;
  west: number;
  east: number;
  entities: number;
  slots: ReadonlyArray<Slot>;
}

/**
 * Dealing bands to towers, exhaustive by dynamic programming. The state is how many groups of each kind already stand
 * (groups of one kind are interchangeable). For every width limit a tower is filled from top to bottom: the top band with
 * an open top, the middle ones, the bottom one with an open bottom. Then the compositions are split between one, two and
 * three towers.
 */
function searchFloors(arranger: Arranger, units: number): Floor[] {
  const { maxRatio = Infinity, maxEntities = Infinity } = arranger.options;
  if (units === 1) {
    // A single band: worse shapes are returned too, as the validator may reject the smallest one.
    return arranger.front([0], { N: true, S: true }, true).filter(({ width, height, entities }) => ratioOf(width, height) <= maxRatio && entities <= maxEntities).map((shape) => ({ area: shape.width * shape.height, corridor: 0, towers: [[{ units: [0], shape }]] }))
      .sort((a, b) => a.area - b.area);
  }
  const types = [...new Set(Array.from({ length: units }, (_, unit) => arranger.typeOf(unit)))];
  const own = types.map((type) => Array.from({ length: units }, (_, unit) => unit).filter((unit) => arranger.typeOf(unit) === type));
  const radix = own.map((_, at) => own.slice(0, at).reduce((product, group) => product * (group.length + 1), 1));
  const states = own.reduce((product, group) => product * (group.length + 1), 1);
  if (states > maxStates) return dealTowers(arranger, units);
  const digits = (state: number) => own.map((group, at) => Math.floor(state / radix[at]!) % (group.length + 1));
  const counts = Array.from({ length: states }, (_, state) => digits(state));
  const holds = (whole: number, part: number) => counts[part]!.every((count, at) => count <= counts[whole]![at]!);
  const sets = arranger.joinSets().map((set) => ({ set, state: set.reduce((sum, unit) => sum + radix[types.indexOf(arranger.typeOf(unit))]!, 0) }));
  const opens = { only: { N: true, S: true }, top: { N: true, S: false }, middle: { N: false, S: false }, bottom: { N: false, S: true } } as const;
  const frontOf = (kind: keyof typeof opens) => sets.map(({ set }) => arranger.front(set, opens[kind]));
  const fronts = { only: frontOf('only'), top: frontOf('top'), middle: frontOf('middle'), bottom: frontOf('bottom') };
  const widths = [...new Set(Object.values(fronts).flat(2).map(({ width }) => width))].sort((a, b) => a - b);
  /** Towers of every composition, none of which is worse than another in both width and height. */
  const towers: TowerPlan[][] = Array.from({ length: states }, () => []);
  for (const limit of widths) {
    const fit = (kind: keyof typeof opens) => fronts[kind].map((front) => front.filter(({ width }) => width <= limit).at(-1));
    const [only, top, middle, bottom] = [fit('only'), fit('top'), fit('middle'), fit('bottom')];
    /** A tower without its bottom band: height, last band and the composition above it. */
    const open = new Array<number>(states).fill(Infinity);
    const last = new Array<{ at: number; shape: Shape; above: number } | undefined>(states);
    for (let state = 1; state < states; state++) sets.forEach(({ state: part }, at) => {
      if (part > state || !holds(state, part)) return;
      const above = state - part;
      const shape = above ? middle[at] : top[at];
      const height = shape && shape.height + (above ? open[above]! : 0);
      if (height !== undefined && height < open[state]!) [open[state], last[state]] = [height, { at, shape: shape!, above }];
    });
    for (let state = 1; state < states; state++) {
      let best: { height: number; at: number; shape: Shape; above: number } | undefined;
      sets.forEach(({ state: part }, at) => {
        if (part > state || !holds(state, part)) return;
        const above = state - part;
        const shape = above ? bottom[at] : only[at];
        const height = shape && shape.height + (above ? open[above]! : 0);
        if (height !== undefined && height < (best?.height ?? Infinity)) best = { height, at, shape: shape!, above };
      });
      if (!best || best.height >= (towers[state]!.at(-1)?.height ?? Infinity)) continue;
      const slots: Array<Slot> = [];
      for (let step: typeof last[number] = best; step; step = last[step.above]) slots.unshift({ units: sets[step.at]!.set, shape: step.shape });
      towers[state]!.push({
        width: Math.max(...slots.map(({ shape }) => shape.width)), height: best.height, slots,
        west: slots.reduce((sum, { shape }) => sum + shape.west, 0), east: slots.reduce((sum, { shape }) => sum + shape.east, 0),
        entities: slots.reduce((sum, { shape }) => sum + shape.entities, 0)
      });
    }
  }
  /** Smallest factories separately for every tower count: corridors may fail to compose, and one tower has none. */
  const best: Array<Array<{ area: number; corridor: number; plans: TowerPlan[] }>> = Array.from({ length: maxTowers }, () => []);
  const limits = best.map(() => Infinity);
  const consider = (plans: TowerPlan[]) => {
    let width = 0;
    let height = 0;
    for (const own of plans) [width, height] = [width + own.width, Math.max(height, own.height)];
    if (width * height >= limits[plans.length - 1]! || plans.reduce((sum, { entities }) => sum + entities, 0) > maxEntities) return;
    const corridor = plans.length > 1 ? Math.max(...plans.slice(1).map(({ west }, at) => corridorOf(arranger.context, plans[at]!.east + west, arranger.corridor))) : 0;
    width += corridor * (plans.length - 1);
    if (ratioOf(width, height) > maxRatio) return;
    const area = width * height;
    const floors = best[plans.length - 1]!;
    if (area >= limits[plans.length - 1]!) return;
    let at = floors.length;
    while (at && floors[at - 1]!.area > area) at--;
    floors.splice(at, 0, { area, corridor, plans });
    if (floors.length > maxFloors) floors.pop();
    if (floors.length === maxFloors) limits[plans.length - 1] = floors.at(-1)!.area;
  };
  /** Smallest sum of tower areas of every composition with at most as many towers as the row number. */
  const least: number[][] = [towers.map(() => Infinity), towers.map((plans, state) => (state ? Math.min(Infinity, ...plans.map(({ width, height }) => width * height)) : 0))];
  for (let count = 2; count <= maxTowers; count++) least.push(least[1]!.map((alone, state) => {
    let found = alone;
    for (let part = 1; part < state; part++) if (holds(state, part)) found = Math.min(found, least[1]![part]! + least[count - 1]![state - part]!);
    return found;
  }));
  const split = (rest: number, chosen: TowerPlan[]) => {
    // No extension is smaller than the area of the towers already chosen.
    let [wide, high] = [0, 0];
    for (const { width, height } of chosen) [wide, high] = [wide + width, Math.max(high, height)];
    const ground = wide * high + least[maxTowers - chosen.length]![rest]!;
    if (limits.slice(chosen.length).every((limit) => ground >= limit)) return;
    for (const plan of towers[rest]!) if ((wide + plan.width) * Math.max(high, plan.height) < limits[chosen.length]!) consider([...chosen, plan]);
    if (chosen.length + 1 >= maxTowers) return;
    for (let part = 1; part < rest; part++) if (holds(rest, part)) for (const plan of towers[part]!) split(rest - part, [...chosen, plan]);
  };
  split(states - 1, []);
  return best.flat().sort((a, b) => a.area - b.area).map(({ area, corridor, plans }) => {
    // Sets are written with the numbers of the first groups of a kind: every group stands in the factory once.
    const free = own.map((group) => [...group]);
    const place = ({ units: set, shape }: Slot) => ({ shape, units: set.map((unit) => free[types.indexOf(arranger.typeOf(unit))]!.shift()!) });
    return { area, corridor, towers: plans.map(({ slots }) => slots.map(place)) };
  });
}

/**
 * Towers of a factory of many different groups, where enumerating all compositions is too expensive: the best group sets
 * become bands, and annealing moves bands between towers. A tower is estimated by the sum of the heights of the lowest
 * shapes that fit its width.
 */
function dealTowers(arranger: Arranger, units: number): Floor[] {
  const { maxRatio = Infinity, maxEntities = Infinity } = arranger.options;
  const inner = { N: false, S: false };
  // Every group goes into one band: first from the sets that gain most over separate bands.
  const sets = arranger.joinSets().map((set) => ({ set, front: arranger.front(set, inner) })).filter(({ front }) => front.length);
  const least = (front: readonly Shape[]) => Math.min(...front.map(({ width, height }) => width * height));
  const alone = new Map(sets.flatMap(({ set, front }) => (set.length === 1 ? [[arranger.typeOf(set[0]!), least(front)] as const] : [])));
  const gain = ({ set, front }: typeof sets[number]) => set.reduce((sum, unit) => sum + (alone.get(arranger.typeOf(unit)) ?? Infinity), 0) - least(front);
  const free = new Map<string, number[]>();
  for (let unit = 0; unit < units; unit++) free.set(arranger.typeOf(unit), [...free.get(arranger.typeOf(unit)) ?? [], unit]);
  const slots: Array<{ units: number[]; front: Shape[] }> = [];
  for (const { set, front } of [...sets].sort((a, b) => b.set.length - a.set.length || gain(b) - gain(a))) {
    if (set.length > 1 && !(gain({ set, front }) > 0)) continue;
    const types = set.map((unit) => arranger.typeOf(unit));
    const holds = () => types.every((type) => free.get(type)!.length >= types.filter((other) => other === type).length);
    while (holds()) slots.push({ units: types.map((type) => free.get(type)!.shift()!), front });
  }
  if ([...free.values()].some((rest) => rest.length)) return [];
  const widths = [...new Set(slots.flatMap(({ front }) => front.map(({ width }) => width)))].sort((a, b) => a - b);
  /** The lowest shape of every band for every width limit. */
  const fit = slots.map(({ front }) => widths.map((limit) => front.filter(({ width }) => width <= limit).at(-1)));
  const next = sequence(20_261_230 + slots.length);
  const floors: Floor[] = [];
  for (let count = 1; count <= maxTowers; count++) {
    const found = new Map<string, Floor>();
    const costOf = (tower: readonly number[]): number => {
      const chosen = Array.from({ length: count }, (_, own) => slots.flatMap((_slot, at) => (tower[at] === own ? [at] : [])));
      if (chosen.some((own) => !own.length)) return Infinity;
      const heights = chosen.map((own) => widths.map((_, limit) => own.reduce((sum, at) => sum + (fit[at]![limit]?.height ?? Infinity), 0)));
      let best: { area: number; limits: number[] } | undefined;
      for (const height of new Set(heights.flat())) {
        if (height === Infinity) continue;
        const limits = heights.map((own) => own.findIndex((value) => value <= height));
        if (limits.includes(-1)) continue;
        const area = height * limits.reduce((sum, limit) => sum + widths[limit]!, 0);
        if (area < (best?.area ?? Infinity)) best = { area, limits };
      }
      if (!best) return Infinity;
      const towers = chosen.map((own, at) => own.map((slot): Slot => ({ units: slots[slot]!.units, shape: fit[slot]![best!.limits[at]!]! })));
      const facing = (own: readonly Slot[], side: 'west' | 'east') => own.reduce((sum, { shape }) => sum + shape[side], 0);
      const corridor = Math.max(...towers.slice(1).map((own, at) => corridorOf(arranger.context, facing(towers[at]!, 'east') + facing(own, 'west'), arranger.corridor)));
      const width = best.limits.reduce((sum, limit) => sum + widths[limit]!, 0) + corridor * (count - 1);
      const height = Math.max(...best.limits.map((limit, at) => heights[at]![limit]!));
      const entities = towers.flat().reduce((sum, { shape }) => sum + shape.entities, 0);
      const long = ratioOf(width, height) / maxRatio;
      const dear = entities / maxEntities;
      if (long <= 1 && dear <= 1) found.set(tower.join(), { towers, corridor, area: width * height });
      return width * height * Math.max(1, long) * Math.max(1, dear) ** 3;
    };
    let tower = slots.map((_, at) => at % count);
    let cost = costOf(tower);
    const steps = Math.round(dealSteps * dealShare(arranger.effort));
    arranger.dealt += dealPrice * steps * slots.length * widths.length;
    for (let step = 0; step < steps; step++) {
      const moved = [...tower];
      const [one, two] = [next(slots.length), next(slots.length)];
      if (next(2)) moved[one] = next(count);
      else [moved[one], moved[two]] = [moved[two]!, moved[one]!];
      const value = costOf(moved);
      if (value <= cost * (1 + heat.random * (1 - step / steps) * (next(1000) / 1000)) || cost === Infinity) [tower, cost] = [moved, value];
    }
    floors.push(...[...found.values()].sort((a, b) => a.area - b.area).slice(0, maxFloors));
  }
  return floors.sort((a, b) => a.area - b.area);
}

/**
 * A recorded column cell: a copy `<workshop>#<copy>` in the recorded shape, in another one (`shape` is its number in the
 * workshop's `FactoryInput.shapes`) or two cells side by side (`pair` is the number of their mutual position among
 * `CellShop.beside`).
 */
export type StoredPiece = string | { copy: string; shape: number } | { inner: StoredPiece; outer: StoredPiece; pair: number };

/** A recorded band: column cells from top to bottom; without `seam`, all outputs into seams (`Arrangement`). */
export interface StoredBand {
  left: StoredPiece[];
  right: StoredPiece[];
  low?: true;
  seam?: number;
}

/** A recorded arrangement: towers left to right made of bands top to bottom, and the belt distribution variant (`beltsOf`). The factory is drawn from it without search. */
export interface StoredFloor {
  towers: StoredBand[][];
  variant?: number;
  /** Identical raw inputs of a corridor ride shared belts with taps; 2: fluids share pipes too (`corridorPlans`). */
  bus?: 1 | 2;
}

/** What is shared in corridors: nothing, belts, belts and pipes. */
type Pooling = 0 | NonNullable<StoredFloor['bus']>;

/** A factory in columns together with the record of its arrangement. */
export interface Arranged extends Composed {
  floor: StoredFloor;
}

const nameOf = ({ workshop, copy }: Instance) => `${workshop}#${copy}`;

function packFloor(towers: ReadonlyArray<readonly Arrangement[]>, { instances }: Stock, shop: CellShop, shapes: ReadonlyMap<Cell, number>, variant: number, bus: Pooling): StoredFloor {
  const pack = ({ cell, ids, parts }: Piece): StoredPiece => {
    if (parts) return { inner: pack(parts[0]), outer: pack(parts[1]), pair: shop.beside(parts[0].cell, parts[1].cell).indexOf(cell) };
    const copy = nameOf(instances[ids[0]!]!);
    const shape = shapes.get(cell);
    return shape === undefined ? copy : { copy, shape };
  };
  return {
    towers: towers.map((bands) => bands.map(({ left, right, low, seam }) => ({
      left: left.map(pack), right: right.map(pack), ...(low && { low }), ...(Number.isFinite(seam) && { seam })
    }))),
    ...(variant && { variant }), ...(bus && { bus })
  };
}

function unpackFloor({ towers }: StoredFloor, instances: readonly Instance[], shop: CellShop, shapeOf: (instance: Instance, shape?: number) => Cell | undefined): Arrangement[][] {
  const at = new Map(instances.map((instance, index) => [nameOf(instance), index]));
  const used = new Set<number>();
  const unpack = (piece: StoredPiece): Piece => {
    if (typeof piece === 'object' && 'pair' in piece) {
      const [inner, outer] = [unpack(piece.inner), unpack(piece.outer)];
      const pair = joined(inner, outer, shop.beside(inner.cell, outer.cell)[piece.pair]);
      if (!pair) throw new WorkshopJoinError('Stored columns name an unknown pair of workshops');
      return pair;
    }
    const { copy, shape } = typeof piece === 'string' ? { copy: piece, shape: undefined } : piece;
    const id = at.get(copy);
    if (id === undefined || used.has(id)) throw new WorkshopJoinError('Stored columns do not match the workshops');
    used.add(id);
    const cell = shapeOf(instances[id]!, shape);
    if (!cell) throw new WorkshopJoinError(`Stored columns name an unknown shape of ${copy}`);
    return { cell, ids: [id] };
  };
  const found = towers.map((bands) => bands.map(({ left, right, low, seam }) => ({ left: left.map(unpack), right: right.map(unpack), low: !!low, seam: seam ?? Infinity })));
  if (used.size !== instances.length) throw new WorkshopJoinError('Stored columns do not match the workshops');
  return found;
}

/** A band placed in a factory: top left corner. */
interface PlacedBand extends Band {
  tx: number;
  ty: number;
}

/** All entities of a band with their owners: a workshop copy or a line net. */
function entitiesOf({ cells, puts }: Band): Canvas['puts'] {
  return [...cells.flatMap(({ view, ids, tags, tx, ty }) => {
    const shift = (entity: Put, dx: number, dy: number): Put => ({ ...entity, tx: entity.tx + tx + dx, ty: entity.ty + ty + dy });
    return [
      ...view.members.flatMap((member, at) => member.view.blueprint.entities.map(({ id: _id, ...entity }) => ({ owner: ids[at]!, entity: shift(entity, member.tx, member.ty) }))),
      ...view.lines.map(({ entity, port }) => ({ owner: tags.get(port)!, entity: shift(entity, 0, 0) }))
    ];
  }), ...puts];
}

/** Gap between bands of a tower of width `width`: the same seam check as between workshops of a stack. */
function bandGap(upper: PlacedBand, lower: PlacedBand, width: number, sample: Instance, catalog: IGameDataCatalog): number {
  // A band may hold workshops of both kinds, so a foreign beacon is forbidden to all here (`minBeaconGap`).
  const { beaconRows: _own, ...problem } = sample.problem;
  const pseudo = (band: PlacedBand): Instance => ({
    ...sample, problem, ports: band.ports.filter(({ side }) => side === 'E').map(({ at, port }) => ({ net: 0, side: 'E', y: at, direction: port.direction as 'in' | 'out', port, external: true })),
    blueprint: { ...sample.blueprint, width, height: band.height, wires: [], powerConnections: [],
      entities: entitiesOf(band).map(({ entity }, index): PlacedEntity => ({ ...entity, tx: entity.tx + band.tx, id: index + 1 })) }
  });
  return probeGap(pseudo(upper), pseudo(lower), catalog);
}

/** Cache of gaps between bands: tower, number of the lower band in it, position and the measurement itself. */
type GapMemory = (tower: number, lower: number, place: string, measure: () => number) => number;

/**
 * Draws a factory by a plan (towers of bands); `undefined` if some line or corridor has no room. `bus`: with shared belts
 * in the corridors; `rim`: empty rows at the top and bottom for corridor turns.
 */
function drawFloor(shared: BandContext, stock: Stock, floor: ReadonlyArray<readonly Arrangement[]>, label: string, bus: Pooling,
  gapOf: GapMemory = (_tower, _lower, _place, measure) => measure(), rim = 0): Composed | undefined {
  const context = { ...shared, links: stock.links };
  const { catalog, style } = context;
  const { instances } = stock;
  const towers: PlacedBand[][] = [];
  for (const [tower, slots] of floor.entries()) {
    const drawn: Band[] = [];
    for (const [at, arrangement] of slots.entries()) {
      const own = new Set([...arrangement.left, ...arrangement.right].flatMap(({ ids }) => ids));
      const local = { ...context, links: context.links.filter(({ to }) => own.has(to.instance)) };
      const plan = planBand(local, arrangement, { N: at === 0, S: at === slots.length - 1 });
      const band = plan && drawBand(local, plan);
      if (!band) return undefined;
      drawn.push(band);
    }
    // Band trunks are aligned on one line as far as the tower width allows.
    const widest = drawn.reduce((a, b) => (b.width > a.width ? b : a));
    const bands: PlacedBand[] = [];
    for (const [at, band] of drawn.entries()) {
      const above = bands.at(-1);
      const own: PlacedBand = { ...band, tx: Math.max(0, Math.min(widest.width - band.width, widest.spine - band.spine)), ty: rim };
      if (above) own.ty = above.ty + above.height + gapOf(tower, at, `${at === 1}${at === slots.length - 1}/${above.tx}/${own.tx}/${widest.width}`, () => bandGap(above, own, widest.width, instances[0]!, catalog));
      bands.push(own);
    }
    towers.push(bands);
  }
  const height = Math.max(...towers.map((bands) => bands.at(-1)!.ty + bands.at(-1)!.height)) + rim;
  const widths = towers.map((bands) => Math.max(...bands.map(({ width }) => width)));
  // Corridors: nets of the inner faces of two towers go to the top or bottom edge.
  const choices = towers.slice(1).map((bands, at) => corridorPlans(towers[at]!, bands, height, style, bus));
  const corridor = choices.length ? Math.max(context.clearance, 1, ...choices.map((plans) => Math.min(...plans.map(corridorWidth)))) : 0;
  // The shared trunk comes first: halves are used only if it does not fit the corridor width.
  const spines = choices.map((plans) => plans.find((plan) => corridorWidth(plan) <= corridor)!.map(merge));
  const width = widths.reduce((sum, own) => sum + own, 0) + corridor * spines.length;
  const lefts = widths.map((_, tower) => widths.slice(0, tower).reduce((sum, own) => sum + own + corridor, 0));
  const canvas = new Canvas(catalog, style);
  const ports: OutPort[] = [];
  towers.forEach((bands, tower) => bands.forEach((band) => {
    band.tx += lefts[tower]!;
    for (const { view, tx, ty } of band.cells) canvas.block(imageOf(view, catalog), band.tx + tx, band.ty + ty);
    for (const { entity, owner } of band.puts) {
      if (!canvas.put({ ...entity, tx: entity.tx + band.tx, ty: entity.ty + band.ty }, owner)) throw new EmitError('Bands overlap');
    }
  }));
  const draw = (from: readonly [number, number], to: readonly [number, number], { side, port, tag }: OutPort) =>
    canvas.putAll(canvas.line(from, to, side, port.kind === 'fluid', port.direction === 'in'), tag);
  for (const [tower, bands] of towers.entries()) for (const band of bands) for (const entry of band.ports) {
    const { side, at } = entry;
    if (side === 'N' || side === 'S') {
      const x = band.tx + at;
      const [from, to] = side === 'N' ? [band.ty - 1, 0] : [band.ty + band.height, height - 1];
      if ((side === 'N' ? from >= to : from <= to) && !draw([x, from], [x, to], entry)) return undefined;
      ports.push({ ...entry, at: x });
      continue;
    }
    const row = band.ty + at;
    const [from, to] = side === 'W' ? [band.tx - 1, lefts[tower]!] : [band.tx + band.width, lefts[tower]! + widths[tower]! - 1];
    if ((side === 'W' ? from >= to : from <= to) && !draw([from, row], [to, row], entry)) return undefined;
    if (side === 'W' ? !tower : tower === towers.length - 1) ports.push({ ...entry, at: row });
  }
  for (const [at, plans] of spines.entries()) {
    const start = lefts[at]! + widths[at]!;
    // A corridor narrower than the common width is pushed to the right tower; nets of the left one stretch to it.
    const own = corridorWidth(plans);
    if (!own) continue;
    const mouth = start + corridor - 1;
    for (const spine of plans) {
      for (const net of spine.nets) for (const { side, row } of net.ends) {
        if (side === 'left' && corridor > own && !canvas.putAll(canvas.line([start, row], [start + corridor - own - 1, row], 'E', net.port.kind === 'fluid', net.port.direction === 'in'), net.tag)) return undefined;
      }
      const exits = 'side' in spine ? drawNested(canvas, spine, spine.side === 'left' ? mouth - own + 1 : mouth) : drawSpine(canvas, spine, mouth, { W: start, E: mouth });
      if (!exits) return undefined;
      for (const { net, side, at: x } of exits) {
        const { tag, port } = spine.nets[net]! as CorridorNet;
        ports.push({ side, at: x, port, tag });
      }
    }
  }
  // A consumer in the outer row: the port belt already turns towards it, while the next blueprint expects it straight.
  const bent = ({ side, at, port }: OutPort) => port.kind === 'item' && port.direction === 'in' && (side === 'N' || side === 'S')
    && canvas.puts.some(({ entity: { tx, ty, dir } }) => tx === at && ty === (side === 'N' ? 0 : height - 1) && dir !== oppositeDirection[side]);
  if (ports.some(bent)) {
    // Nets of corridor halves do not choose their edge, so they need an extra row for the turn.
    return rim || !spines.some((plans) => plans.length > 1) ? undefined : drawFloor(shared, stock, floor, label, bus, gapOf, 1);
  }
  return finish(context, stock, label, canvas, ports, towers.flat(), width, height);
}

interface CorridorNet extends SpineNet {
  /** Nets of the towers it connects. */
  parts: Tag[];
  port: BlockPort;
}

const corridorWidth = (plans: ReadonlyArray<SpinePlan | NestedPlan>): number => {
  const tracks = plans.reduce((sum, plan) => sum + plan.tracks, 0);
  return tracks && tracks + (plans.length > 1 ? 1 : 2);
};

/**
 * The corridor of two adjacent towers. A shared trunk is the narrowest, but a wide factory with many belts lacks tracks
 * in it; then every tower has its own half, where nets lie as a staircase without any crossing. With `bus`, identical
 * raw inputs of a half ride one belt while it can carry them. The first in the list is the shared trunk, if it composes.
 */
function corridorPlans(left: readonly PlacedBand[], right: readonly PlacedBand[], height: number, style: Style, bus: Pooling): Array<Array<SpinePlan | NestedPlan>> {
  const solved = (nets: readonly CorridorNet[]): SpinePlan | undefined => {
    const spans = nets.map(({ ends }) => ({ low: Math.min(...ends.map(({ row }) => row)), high: Math.max(...ends.map(({ row }) => row)) }));
    let best: SpinePlan | undefined;
    // From the shallowest split by estimate: a corridor deeper than the one already found is no better.
    for (const { up, depth } of splitDepths([], spans).map((own, count) => ({ up: count, depth: own })).sort((a, b) => a.depth - b.depth || a.up - b.up)) {
      if (best && depth >= best.tracks) break;
      const plan = solveSpine(nets.map((net, index) => exitOf(net, index < up ? 'N' : 'S', height)), style.reach);
      if (plan && (!best || plan.tracks < best.tracks)) best = plan;
    }
    return best;
  };
  const half = (nets: readonly CorridorNet[], side: NestedPlan['side']) => {
    const own = nets.map((net, index) => exitOf(net, index * 2 < nets.length ? 'N' : 'S', height));
    return nestedSpine(bus ? pooled(own, bus === 2, style.reach) : own, side);
  };
  const shared = solved(corridorNets(left, right));
  if (shared && !bus) return [[shared]];
  const halves = [half(corridorNets(left, [], true), 'left'), half(corridorNets([], right, true), 'right')];
  return shared ? [[shared], halves] : [halves];
}

/** Annealing steps of shared lines per net of a corridor edge. */
const poolSteps = 30;

/**
 * Nets of one item leaving through the same edge become shared lines while a staircase with them composes (`nestable`);
 * with `pipes`, fluids too. Raw inputs branch off through splitters, so the belt carries its whole throughput; a product
 * side-loads onto one lane, which is half of it. Annealing looks for the fewest tracks, then the fewest lines.
 */
function pooled(nets: readonly CorridorNet[], pipes: boolean, reach: Style['reach']): CorridorNet[] {
  const kindOf = ({ port }: CorridorNet, index: number) => (port.kind === 'fluid' && !pipes ? String(index)
    : [port.kind, port.direction, port.resourceId, port.quality, port.temperature].join());
  const roomOf = ({ port }: CorridorNet) => (port.kind === 'fluid' ? Infinity : port.direction === 'in' ? port.capacity : port.capacity / 2) + 1e-9;
  const joined = ([first, ...rest]: readonly CorridorNet[]): CorridorNet => rest.reduce((line, net) => ({
    ...line, port: { ...line.port, ratePerSecond: line.port.ratePerSecond + net.port.ratePerSecond }, tag: { refs: [...line.tag.refs, ...net.tag.refs] },
    parts: [...line.parts, ...net.parts], ends: [...line.ends, ...net.ends]
  }), first!);
  return (['N', 'S'] as const).flatMap((end) => {
    const own = nets.filter(({ exit }) => exit!.end === end);
    const kinds = own.map(kindOf);
    const next = sequence(20_261_231 + own.length);
    /** Lines by the line number of every net; `undefined` if they cannot carry the flow or do not compose. */
    const linesOf = (choice: readonly number[]): CorridorNet[] | undefined => {
      const lines = [...new Set(choice)].map((line) => joined(own.filter((_, index) => choice[index] === line)));
      return lines.every((line) => line.ends.length === 1 || line.port.ratePerSecond <= roomOf(line)) && nestable(lines, reach) ? lines : undefined;
    };
    const costOf = (lines: readonly CorridorNet[]) => nestedSpine(lines, 'left').tracks * 100 + lines.length;
    let choice = own.map((_, index) => index);
    let lines = [...own];
    let cost = costOf(lines);
    let best = { lines, cost };
    const steps = poolSteps * own.length;
    for (let step = 0; step < steps; step++) {
      const moved = next(own.length);
      const mates = kinds.flatMap((kind, index) => (kind === kinds[moved] && index !== moved ? [choice[index]!] : []));
      if (!mates.length) continue;
      const pick = next(mates.length + 1);
      const changed = [...choice];
      changed[moved] = mates[pick] ?? [...own.keys()].find((line) => !choice.includes(line)) ?? choice[moved]!;
      if (changed[moved] === choice[moved]) continue;
      const found = linesOf(changed);
      if (!found) continue;
      const value = costOf(found);
      // Several taps pay off only together: an extra track or two is allowed at first.
      if (value > cost + 200 * (1 - step / steps) * (next(1000) / 1000)) continue;
      [choice, lines, cost] = [changed, found, value];
      if (cost < best.cost) best = { lines, cost };
    }
    return best.lines;
  });
}

/** Belts and pipes of the towers become one corridor net only when the corridor has been chosen. */
function merge<T extends SpinePlan | NestedPlan>(plan: T): T {
  for (const { tag, parts } of plan.nets as readonly CorridorNet[]) for (const part of parts) part.parent = tag;
  return plan;
}

/** Corridor nets from top to bottom; the same fluid from both towers is one pipe, with `apart` every mouth has its own. */
function corridorNets(left: readonly PlacedBand[], right: readonly PlacedBand[], apart = false): CorridorNet[] {
  const nets = new Map<string, CorridorNet>();
  for (const [side, bands] of [['left', left], ['right', right]] as const) for (const band of bands) for (const { side: own, at, port, tag } of band.ports) {
    if (own !== (side === 'left' ? 'E' : 'W')) continue;
    const row = band.ty + at;
    const key = port.kind === 'fluid' && !apart ? `${port.resourceId}:${port.direction}` : `${side}${row}`;
    const known = nets.get(key);
    if (!known) {
      nets.set(key, { tag: { refs: [...rootTag(tag).refs] }, parts: [rootTag(tag)], port: { ...port }, ends: [{ side, row }] });
      continue;
    }
    known.ends.push({ side, row });
    known.port.ratePerSecond += port.ratePerSecond;
    known.tag.refs.push(...rootTag(tag).refs);
    known.parts.push(rootTag(tag));
  }
  const middle = ({ ends }: SpineNet) => ends.reduce((sum, { row }) => sum + row, 0) / ends.length;
  return [...nets.values()].sort((a, b) => middle(a) - middle(b) || a.ends[0]!.row - b.ends[0]!.row);
}

const exitOf = (net: CorridorNet, end: ExitSide, height: number): CorridorNet => ({ ...net, exit: { end, edge: end === 'N' ? 0 : height - 1, lanes: 0 } });

/** Poles, ports, blueprint composition and a check that entities of different workshops and nets never affect each other. */
function finish(context: BandContext, { instances: recorded, belts }: Stock, label: string, canvas: Canvas, outPorts: readonly OutPort[], bands: readonly PlacedBand[], width: number, height: number): Composed | undefined {
  const { catalog } = context;
  const { prototypes } = recorded[0]!.problem;
  const { pole } = prototypes;
  /** Copies in the shapes and positions they stand in. */
  const spotOf = new Map(bands.flatMap((band) => band.cells.flatMap(({ view, ids, tx, ty }) => view.members.map((member, at): [number, { view: Instance; tx: number; ty: number }] =>
    [ids[at]!, { view: { ...member.view, workshop: recorded[ids[at]!]!.workshop, copy: recorded[ids[at]!]!.copy }, tx: band.tx + tx + member.tx, ty: band.ty + ty + member.ty }]))));
  const places = recorded.map(({ workshop, copy }, index) => {
    const place = spotOf.get(index);
    if (!place) throw new EmitError(`${workshop}#${copy} has no place`);
    return place;
  });
  const instances = places.map(({ view }) => view);
  const blockPorts = places.map(({ view, tx, ty }) => new Map(view.ports.map((entry): [string, BlockPort] => [portKey(entry.side, entry.y), {
    ...entry.port, id: `${view.workshop}#${view.copy}:${entry.port.id}`, tx: entry.port.tx + tx, ty: entry.port.ty + ty
  }])));
  const flows: CompactBlueprint['composition']['beltFlows'] = [];
  const fluidGroups: CompactBlueprint['composition']['fluidGroups'] = [];
  belts.forEach(({ link, from, to }) => {
    const portOf = ({ instance, net }: End) => {
      const { view } = places[instance]!;
      const code = endCode(recorded[instance]!, net, link.itemId);
      const { side, y } = view.ports.find((entry) => !entry.external && entry.port.resourceId === link.itemId && endCode(view, entry.net, link.itemId) === code)!;
      return blockPorts[instance]!.get(portKey(side, y))!;
    };
    for (const end of from) flows.push({ source: portOf(end), target: portOf(to), rate: link.rate * end.share });
  });
  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  const ports: BlockPort[] = [];
  const sorted = [...outPorts].sort((a, b) => compareText(a.side, b.side) || a.at - b.at);
  for (const { side, at, port, tag } of sorted) {
    const id = `${port.resourceId}-${port.direction}-${side}${at}`;
    const own: BlockPort = { ...port, id, side, tx: side === 'W' ? 0 : side === 'E' ? width - 1 : at, ty: side === 'N' ? 0 : side === 'S' ? height - 1 : at };
    ports.push(own);
    (port.direction === 'in' ? inputs : outputs).push({
      id, itemId: port.resourceId, isFluid: port.kind === 'fluid', ratePerSec: port.ratePerSecond, laneCount: 1, side: specSide[side], offsetTile: at
    });
    const inner = rootTag(tag).refs.map(({ instance, key }) => blockPorts[instance]!.get(key)!);
    if (port.kind === 'fluid') fluidGroups.push([own, ...inner]);
    else for (const block of inner) {
      const rate = inner.length > 1 ? block.ratePerSecond : port.ratePerSecond;
      flows.push(port.direction === 'in' ? { source: own, target: block, rate } : { source: block, target: own, rate });
    }
  }
  const puts: Canvas['puts'] = [...bands.flatMap((band) => entitiesOf({ ...band, puts: [] }).map(({ entity, owner }) => ({ owner, entity: { ...entity, tx: entity.tx + band.tx, ty: entity.ty + band.ty } }))), ...canvas.puts];
  const entities = puts.map(({ entity }) => entity);
  if (!canvas.tunnelsPaired(entities)) return undefined;
  const tiles = new Map<number, Put>();
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (!canvas.free(x, y)) tiles.set(y * width + x, entities[0]!);
  const existing = entities.filter(({ prototypeId }) => prototypeId === pole).map(({ tx, ty }) => ({ x: tx, y: ty }));
  try {
    for (const { x, y } of placePoles(entities, tiles, width, height, catalog, pole, existing).slice(existing.length)) {
      puts.push({ entity: { prototypeId: pole, tx: x, ty: y, dir: 'N' }, owner: { refs: [] } });
    }
  } catch (error) {
    if (error instanceof PoleError) return undefined;
    throw error;
  }
  // Entity numbers of one workshop are consecutive, followed by trunks and corridors.
  const groups: Array<Canvas['puts']> = Array.from({ length: instances.length + 1 }, () => []);
  for (const put of puts) groups[typeof put.owner === 'number' ? put.owner : instances.length]!.push(put);
  const ordered = groups.flatMap((group) => group.sort(({ entity: a }, { entity: b }) => a.ty - b.ty || a.tx - b.tx));
  const placed = ordered.map(({ entity }, index): PlacedEntity => ({ ...entity, id: index + 1 }));
  const firstOf = instances.map((_, index) => groups.slice(0, index).reduce((sum, group) => sum + group.length, 1));
  const tileOf = new Map(placed.map(({ id, tx, ty }) => [ty * width + tx, id]));
  const wires = places.flatMap(({ view: { blueprint }, tx, ty }) => {
    if (!blueprint.wires?.length) return [];
    const own = new Map(blueprint.entities.map((entity) => [entity.id, tileOf.get((entity.ty + ty) * width + entity.tx + tx)!]));
    return blueprint.wires.map(([from, a, to, b]): BlueprintWire => [own.get(from)!, a, own.get(to)!, b]);
  });
  const poles = placed.filter(({ prototypeId }) => prototypeId === pole);
  const powerConnections = wirePoles(poles.map(({ tx, ty }) => ({ x: tx, y: ty })), catalog, pole).map(([a, b]): [number, number] => [poles[a]!.id, poles[b]!.id]);
  const blueprint: WiredBlueprint & CompactBlueprint = {
    id: 'row-factory', label, width, height, entities: placed, inputs, outputs, ports, production: sumProduction(instances.flatMap(instanceProduction)), powerConnections,
    ...(wires.length && { wires }),
    composition: {
      blocks: places.map(({ view, tx, ty }, index) => ({
        id: `${view.workshop}#${view.copy}`, tx, ty, width: view.blueprint.width, height: view.blueprint.height,
        firstEntityId: firstOf[index]!, entityCount: groups[index]!.length, ports: [...blockPorts[index]!.values()], production: instanceProduction(view)
      })),
      beltFlows: flows, fluidGroups
    }
  };
  if (!separate(blueprint, ordered.map(({ owner }) => owner), blockPorts, instances, catalog)) return undefined;
  const spots = new Map(bands.flatMap((band) => [...band.spots].map(([belt, own]): [number, Array<[number, number]>] => [belt, own.map(([x, y]) => [x + band.tx, y + band.ty])])));
  const limiters = placeLimiters(blueprint, instances, belts, catalog, (belt) => spots.get(belt)!);
  const tracks = Math.max(...bands.map((band) => band.tracks));
  const trunk: Trunk = { order: instances.map((_, index) => index), top: places.map(({ ty }) => ty), height, tracks, margin: 0, mouth: 1, segments: [], track: [], belts: [...belts], length: 0 };
  return { blueprint, trunk, instances, width, limiters };
}

/** Workshops are not linked to each other, and the trunk touches them only at ports; different nets do not merge. */
function separate(blueprint: WiredBlueprint, owners: readonly Owner[], blockPorts: ReadonlyArray<ReadonlyMap<string, BlockPort>>,
  instances: readonly Instance[], catalog: IGameDataCatalog): boolean {
  const ids = new Map<Owner, number>();
  const labels = owners.map((owner) => {
    if (typeof owner === 'number') return owner;
    const root = rootTag(owner);
    if (!ids.has(root)) ids.set(root, blockPorts.length + ids.size);
    return ids.get(root)!;
  });
  const doors = blockPorts.map((ports) => new Set([...ports.values()].map(({ tx, ty }) => `${tx}:${ty}`)));
  return findCouplings(blueprint, ({ id }) => labels[id - 1]!, catalog).every(({ kind, to, ends }) => {
    // A foreign beacon next to machines with beacon rows is allowed, as in a stack (`minBeaconGap`); `to` is the machine owner.
    if (kind === 'emitter') return !!instances[to]?.problem.beaconRows;
    const inner = ends.filter(({ id }) => labels[id - 1]! < blockPorts.length);
    return inner.length === 1 && (kind === 'conveyor' || kind === 'underground-conveyor' || kind === 'fluid')
      && doors[labels[inner[0]!.id - 1]!]!.has(`${inner[0]!.tx}:${inner[0]!.ty}`);
  });
}

/** A group of linked copies and its kind: groups of one kind are interchangeable. */
export interface ColumnGroup {
  type: string;
  workshops: readonly string[];
}

/** Another placement of a workshop (`FactoryInput.shapes`) as a cell; throws if it serves another problem or catalog. */
function shapeCell(input: FactoryInput, shop: CellShop, workshop: string, placement: StoredPlacement): Cell {
  const built = cropped(buildWorkshop(input, input.partition.workshops.find(({ id }) => id === workshop)!, placement), input.catalog);
  return shop.single({ ...built, workshop, copy: 0 });
}

/** Shapes of a workshop, the first is the recorded one: the others have the same link ports and none is worse in both width and height. */
function shapesOf(input: FactoryInput, shop: CellShop, base: Instance, numbers: Map<Cell, number>): Cell[] {
  const own = shop.single({ ...base, copy: 0 });
  const codes = (cell: Cell) => [...cell.ends[0]!.keys()].sort().join();
  const found = [own];
  for (const [number, placement] of (input.shapes?.get(base.workshop) ?? []).entries()) {
    try {
      const cell = shapeCell(input, shop, base.workshop, placement);
      if (codes(cell) !== codes(own) || found.some(({ width, height }) => width <= cell.width && height <= cell.height)) continue;
      numbers.set(cell, number);
      found.push(cell);
    } catch (error) {
      // A placement for another problem or catalog does not serve the workshop.
      if (!(error instanceof Error)) throw error;
    }
  }
  return found;
}

/** Workshop copies, cell shop, shared band values and belts between copies by their distribution variant. */
function floorContext(input: FactoryInput) {
  const { catalog } = input;
  const { partition, built } = buildWorkshops(input);
  const instances: Instance[] = partition.workshops.flatMap(({ id, copies }) => Array.from({ length: copies }, (_, copy) => ({ ...built.get(id)!, copy })));
  if (!instances.length) throw new WorkshopJoinError('Empty workshop partition');
  const { problem } = instances[0]!;
  const style: Style = styleOf(problem, catalog);
  const clearance = Math.max(1, ...instances.flatMap(({ blueprint }) => blueprint.entities)
    .map(({ prototypeId }) => catalog.getEntity(prototypeId).beaconProfile?.supplyRadius ?? 0));
  const shop = new CellShop(catalog, style, clearance);
  const context: BandContext = { shop, catalog, style, links: [], clearance, laneRate: problem.laneRate, deepest: maxTracks };
  const { variants } = beltsOf(partition, instances, catalog);
  const linksOf = (variant: number): Pick<Stock, 'links' | 'belts'> => {
    const { belts } = beltsOf(partition, instances, catalog, variant);
    assertConnected(instances, belts);
    const end = ({ instance, net, split }: End, itemId: string): BandEnd => ({
      instance, code: endCode(instances[instance]!, net, itemId), ...(split && { split: { half: split.half, ...(split.priority !== undefined && { priority: split.priority }) } })
    });
    const links = belts.map(({ link, from, to }, belt): BandLink => ({
      belt, rate: link.rate, from: from.map((own) => ({ ...end(own, link.itemId), share: own.share, flow: `${own.instance}:${own.net}` })), to: end(to, link.itemId)
    }));
    return { links, belts };
  };
  return { instances, shop, context, variants, linksOf };
}

/** A factory by a recorded arrangement (`StoredFloor`), without search; `input.shapes` are needed only if the record names other shapes. */
export function replayFloor(input: FactoryInput, floor: StoredFloor): Composed {
  const { instances, shop, context, variants, linksOf } = floorContext(input);
  const { variant = 0, bus = 0 } = floor;
  if (variant >= variants) throw new WorkshopJoinError('Stored columns name an unknown split of belts');
  const known = new Map<string, Cell>();
  const shapeOf = (instance: Instance, shape?: number): Cell | undefined => {
    if (shape === undefined) return shop.single({ ...instance, copy: 0 });
    const { workshop } = instance;
    const placement = input.shapes?.get(workshop)?.[shape];
    const key = `${shape}/${workshop}`;
    if (placement && !known.has(key)) known.set(key, shapeCell(input, shop, workshop, placement));
    return known.get(key);
  };
  const drawn = drawFloor(context, { instances, cells: [], ...linksOf(variant) }, unpackFloor(floor, instances, shop, shapeOf), input.label, bus);
  if (!drawn) throw new EmitError(`Cannot replay columns of ${input.label}`);
  return drawn;
}

/**
 * The smallest factory of the same workshops in several columns. `groups` are the independent workshop groups of the
 * partition. Blueprints are drawn from the smallest estimate; `accept` says whether the result is valid
 * (`ValidationPipeline`) and is called only for one smaller than the already accepted.
 */
export function arrangeFactory(input: FactoryInput, groups: readonly ColumnGroup[], accept: (arranged: Arranged) => boolean, options: ArrangeOptions = {}): Arranged | undefined {
  const { label } = input;
  const { instances, shop, context, variants, linksOf } = floorContext(input);
  // Workshops of groups of one kind are the same record: their shapes are computed once.
  const known = new Map<WiredBlueprint, Cell[]>();
  const numbers = new Map<Cell, number>();
  const cells = instances.map((instance) => {
    let shapes = known.get(instance.blueprint);
    if (!shapes) known.set(instance.blueprint, shapes = shapesOf(input, shop, instance, numbers));
    return shapes;
  });
  const units = groups.map(({ workshops }) => instances.flatMap(({ workshop }, index) => (workshops.includes(workshop) ? [index] : [])));
  const area = ({ blueprint }: Composed) => blueprint.width * blueprint.height;
  let best: Arranged | undefined;
  const { effort = 1, budget } = options;
  const efforts = budget ? [effort] : [...quickEfforts.filter((own) => own < effort), effort];
  const bound = () => (best ? area(best) : options.below ?? Infinity);
  const longer = longerEfforts.filter((own) => own > effort).map((own) => ({ effort: own, work: 0 }));
  for (let variant = 0; variant < Math.min(variants, 4); variant++) {
    const stock: Stock = { instances, cells, ...linksOf(variant) };
    for (const own of efforts) {
      if ((variant || own !== efforts[0]) && options.stop?.()) return best;
      const arranger = new Arranger(context, stock, units, groups.map(({ type }) => type), { ...options, effort: own });
      const most = budget ? budget.left * drawnShare : Infinity;
      let drawing = 0;
      for (const { area: ground, towers: slots } of searchFloors(arranger, units.length).slice(0, maxDrawings)) {
        if (ground >= bound() || (drawing && drawing >= most)) break;
        const square = slots.flat().reduce((sum, { shape: { entities } }) => sum + entities, 0) ** 2;
        const towers = slots.map((tower) => tower.map((slot) => arranger.arrangementOf(slot)));
        // Without corridors there is nowhere for shared belts to be.
        for (const bus of towers.length > 1 ? [2, 1, 0] as const : [0] as const) {
          const drawn = drawFloor(context, stock, towers, label, bus, (tower, at, place, measure) => arranger.gap(slots[tower]![at - 1]!, slots[tower]![at]!, place, measure));
          drawing += square / (drawn ? squarePrice.drawn : squarePrice.failed);
          if (!drawn) continue;
          if (area(drawn) >= bound() || ratioOf(drawn.blueprint.width, drawn.blueprint.height) > (options.maxRatio ?? Infinity)) break;
          if (drawn.blueprint.entities.length > (options.maxEntities ?? Infinity)) continue;
          const arranged: Arranged = { ...drawn, floor: packFloor(towers, stock, shop, numbers, variant, bus) };
          drawing += square / squarePrice.checked;
          if (!accept(arranged)) continue;
          best = arranged;
          break;
        }
      }
      if (budget) {
        budget.left -= arranger.workAt(own) + drawing;
        for (const next of longer) next.work += arranger.workAt(next.effort) + drawing;
      }
    }
  }
  if (budget) budget.longer = longer;
  return best;
}
