import type { BlockLink, BlockPort, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { rotateBlock } from '../assemblers/compactFloorplan.js';
import { directionStep } from '../grid/fluidGeometry.js';
import type { CityBlockCell } from './cityBlock.js';
import { secondSiding, type Layout, type ModuleStand } from './stationModule.js';

/**
 * Places of the parts of a factory below the stops of a flat block, as players choose them: rows along the stops, side by side and
 * close below them, with every stop next to where its goods are needed. All orders of the parts and of the stops are rated by an
 * estimate; the best few of them, no two nearly the same, are worth a router.
 */
export interface TidyPart { readonly id: string; readonly spatial: SpatialBlueprintIR }
export interface TidyPlacement {
  readonly layout: Layout;
  readonly parts: ReadonlyArray<TidyPart & { readonly tx: number; readonly ty: number }>;
  /** Lowest row below the parts, and the free rows below that. */
  readonly bottom: number;
  readonly room: number;
  readonly cost: number;
}

/** Placements that the router tries, and how many of them for one row of parts and one order of the stops. */
const TRIES = 8;
const ALIKE = 2;
const TOP_GAPS = [3, 4, 5, 6, 8, 10] as const;
const PART_GAPS = [4, 6, 9] as const;
const ROW_GAP = 6;
/** Tiles between the parts and a stop on the upright leg of the siding. */
const BESIDE = 5;
const SHIFTS = 2;
const BEND = 2;
const DEPTH = 8;
const WIDTH = 0.5;
const ACROSS = 6;
/** A tile beyond the half of the block in which the parts should stay. */
const OVER_HALF = 4;

type Port = Pick<BlockPort, 'tx' | 'ty' | 'side' | 'resourceId' | 'direction' | 'kind'>;
interface Area { readonly left: number; readonly right: number; readonly bottom: number; readonly half?: Pick<Area, 'left' | 'right'> }
interface Unit { readonly id: string; readonly turns: readonly SpatialBlueprintIR[] }
interface Choice { turn: number; low: boolean }
interface Spot { readonly unit: number; readonly turn: number; readonly spatial: SpatialBlueprintIR; readonly tx: number; readonly ty: number }
/** Parts as they stand to each other: the belts and pipes between them, and their openings by the stops that these need. */
interface Group { readonly cost: number; readonly open: ReadonlyMap<string, readonly Port[]> }
interface Bank { readonly left: number; readonly right: number; readonly isUpright: boolean; readonly bottom: number; readonly ports: readonly Port[] }

export function tidyPlacements(
  catalog: IGameDataCatalog, cell: CityBlockCell, layouts: readonly Layout[], parts: readonly TidyPart[], links: readonly BlockLink[], origin: { readonly tx: number; readonly ty: number },
  stand: ModuleStand = 'middle'
): TidyPlacement[] {
  const units = parts.map(({ id, spatial }): Unit => ({ id, turns: turnsOf(catalog, id, spatial) }));
  const stops = new Stops(layouts, origin);
  const area = areaOf(cell, origin, stops.beside, stand);
  const { half } = area;
  const middle = half ? (half.left + half.right) / 2 : stops.middle;
  const inside = new Set(links.map((link) => `${link.fromBlockId}>${link.toBlockId}:${link.itemId}`));
  const rate = (spots: readonly Spot[]) => stops.rate(spots, (from, to, itemId) => inside.has(`${units[from]!.id}>${units[to]!.id}:${itemId}`));

  const found: Array<{ cost: number; layout: Layout; spots: readonly Spot[]; key: string }> = [];
  for (const rows of arrangements(units.length)) {
    const choices: Choice[] = units.map(() => ({ turn: 0, low: false }));
    const build = (gap: number, top: number, shift: number) => arrange(units, choices, rows, gap, stops.below + top, middle + shift, area);
    const rated = (gap: number, top: number, shift: number) => {
      const spots = build(gap, top, shift);
      if (!spots) return undefined;
      const rating = rate(spots);
      return { ...rating, cost: rating.cost + (half ? OVER_HALF * outside(spots, half) : 0), spots };
    };
    let best = rated(PART_GAPS[0], TOP_GAPS[2], 0);
    // One part after another in its best turn and at the better side of its row, until nothing changes.
    for (let round = 0; round < 3; round++) {
      let changed = false;
      for (const [index, unit] of units.entries()) for (let turn = 0; turn < unit.turns.length; turn++) for (const low of units.length > 1 ? [false, true] : [false]) {
        const before = { ...choices[index]! };
        if (before.turn === turn && before.low === low) continue;
        Object.assign(choices[index]!, { turn, low });
        const next = rated(PART_GAPS[0], TOP_GAPS[2], 0);
        if (next && (!best || next.cost < best.cost - 1e-9)) {
          best = next;
          changed = true;
        } else Object.assign(choices[index]!, before);
      }
      if (!changed) break;
    }
    const near: typeof found = [];
    // Another turn of a single part may route better than its estimate says.
    for (const turn of units.length === 1 ? units[0]!.turns.keys() : [undefined]) {
      if (turn !== undefined) choices[0]!.turn = turn;
      for (const gap of units.length > 1 ? PART_GAPS : [0]) for (const top of TOP_GAPS) for (let shift = -40; shift <= 40; shift += SHIFTS) {
        const next = rated(gap, top, shift);
        if (next) near.push({ ...next, key: `${rows.map((row) => row.join()).join('/')}|${turn}` });
      }
    }
    near.sort((a, b) => a.cost - b.cost);
    const kept: typeof found = [];
    for (const item of near) {
      const alike = kept.filter(({ key, layout }) => key === item.key && layout === item.layout);
      if (alike.length >= ALIKE || kept.length >= 8) continue;
      if (alike.every(({ spots }) => Math.abs(spots[0]!.tx - item.spots[0]!.tx) + Math.abs(spots[0]!.ty - item.spots[0]!.ty) >= 3)) kept.push(item);
    }
    found.push(...kept);
  }
  return found.sort((a, b) => a.cost - b.cost).slice(0, TRIES).map(({ cost, layout, spots }) => {
    const bottom = Math.max(...spots.map(({ ty, spatial }) => ty + spatial.height));
    return { cost, layout, bottom, room: area.bottom - bottom, parts: spots.map(({ unit, spatial, tx, ty }) => ({ id: units[unit]!.id, spatial, tx, ty })) };
  });
}

/** The turns of a part whose rows run along the stops; all four where it is nearly square. */
function turnsOf(catalog: IGameDataCatalog, id: string, spatial: SpatialBlueprintIR): SpatialBlueprintIR[] {
  const all = [spatial];
  while (all.length < 4) all.push(rotateBlock({ spec: { id, label: id, tags: [], nodes: [], inputs: [], outputs: [] }, spatial: all[all.length - 1]! }, catalog).spatial);
  const flat = all.filter(({ width, height }) => width >= 1.25 * height);
  return flat.length ? flat : all;
}

/** Orders of the parts in one row, and in two rows with at least one part in each. */
function arrangements(count: number): number[][][] {
  const orders = permutations(Array.from({ length: count }, (_, index) => index));
  const two = orders.flatMap((order) => Array.from({ length: count - 1 }, (_, index) => [order.slice(0, index + 1), order.slice(index + 1)]));
  return [...orders.map((order) => [order]), ...two];
}

/** Tiles of the parts beyond their half of the block. */
function outside(spots: readonly Spot[], { left, right }: Pick<Area, 'left' | 'right'>): number {
  return Math.max(0, left - Math.min(...spots.map(({ tx }) => tx))) + Math.max(0, Math.max(...spots.map(({ tx, spatial }) => tx + spatial.width)) - right);
}

/** Where the parts may stand: beside a second workshop not on its siding. `half`: where they should stay beside another factory. */
function areaOf({ inner, options }: CityBlockCell, origin: { readonly tx: number; readonly ty: number }, beside: number, stand: ModuleStand): Area {
  const [left, top] = [inner.tx - origin.tx, inner.ty - origin.ty];
  const { pitch, height } = options;
  const centre = Math.floor(pitch / 2);
  const second = stand === 'middle' ? { right: 0, below: 0 } : secondSiding(options);
  const [first, last] = [Math.max(left + 2, beside + BESIDE), Math.min(left + inner.width - 2, pitch - second.right - 2)];
  return {
    left: first, right: last, bottom: Math.min(top + inner.height - 1, height - second.below - 1),
    ...(stand === 'left' && { half: { left: first, right: centre - 1 } }), ...(stand === 'right' && { half: { left: centre + 1, right: last } })
  };
}

function permutations(items: readonly number[]): number[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

/** The parts in their rows, each row in the middle; nothing where they do not fit. */
function arrange(
  units: readonly Unit[], choices: readonly Choice[], rows: readonly (readonly number[])[], gap: number, top: number, middle: number,
  area: Area
): Spot[] | undefined {
  const spots: Spot[] = [];
  let ty = top;
  for (const row of rows) {
    const of = (unit: number) => units[unit]!.turns[choices[unit]!.turn]!;
    const width = row.reduce((sum, unit) => sum + of(unit).width + gap, -gap);
    const height = Math.max(...row.map((unit) => of(unit).height));
    let tx = Math.round(middle - width / 2);
    if (area.half) tx = Math.max(area.left, Math.min(tx, area.right - width));
    if (tx < area.left || tx + width > area.right || ty + height > area.bottom) return undefined;
    for (const unit of row) {
      const spatial = of(unit);
      spots.push({ unit, turn: choices[unit]!.turn, spatial, tx, ty: choices[unit]!.low ? ty + height - spatial.height : ty });
      tx += spatial.width + gap;
    }
    ty += height + ROW_GAP;
  }
  return spots;
}

/** The stops of all their orders: what stands at which place. */
class Stops {
  /** Under the stops of the leg along the block; right of those on its upright leg. */
  readonly below: number;
  readonly beside: number;
  readonly middle: number;
  private readonly banks = new Map<string, Bank>();
  private readonly groups = new Map<string, Group>();
  private readonly orders: ReadonlyArray<{ layout: Layout; keys: ReadonlyArray<{ flow: string; key: string }> }>;
  private readonly span: readonly [number, number];

  constructor(layouts: readonly Layout[], origin: { readonly tx: number; readonly ty: number }) {
    this.orders = layouts.map((layout) => ({
      layout,
      keys: layout.stations.map(({ mode, itemId, place, tx, ty, bank, stop }) => {
        const flow = `${mode} ${itemId}`;
        const key = `${flow} ${place}`;
        if (!this.banks.has(key)) {
          const [x, y] = [tx - origin.tx, ty - origin.ty];
          this.banks.set(key, { left: x, right: x + bank.width, isUpright: directionStep[stop.dir][0] === 0, bottom: y + bank.height, ports: bank.ports!.map((port) => ({ ...port, tx: port.tx + x, ty: port.ty + y })) });
        }
        return { flow, key };
      })
    }));
    const banks = [...this.banks.values()];
    const all = banks.filter(({ isUpright }) => !isUpright);
    this.beside = Math.max(-Infinity, ...banks.filter(({ isUpright }) => isUpright).map(({ right }) => right));
    this.below = Math.max(...all.map(({ bottom }) => bottom));
    this.span = [Math.min(...all.map(({ left }) => left)), Math.max(...all.map(({ right }) => right))];
    this.middle = (this.span[0] + this.span[1]) / 2;
  }

  /** The best order of the stops for these places of the parts, and what the belts and pipes come to. */
  rate(spots: readonly Spot[], linked: (from: number, to: number, itemId: string) => boolean): { cost: number; layout: Layout } {
    // Most of the places tried are the same group of parts a few tiles further on.
    const { tx: x0, ty: y0 } = spots[0]!;
    const name = spots.map(({ unit, turn, tx, ty }) => `${unit} ${turn} ${tx - x0} ${ty - y0}`).join();
    const group = this.groups.get(name) ?? groupOf(spots, linked);
    this.groups.set(name, group);
    const { open } = group;
    let own = group.cost;
    const [left, right] = [Math.min(...spots.map(({ tx }) => tx)), Math.max(...spots.map(({ tx, spatial }) => tx + spatial.width))];
    const bottom = Math.max(...spots.map(({ ty, spatial }) => ty + spatial.height));
    own += DEPTH * bottom + WIDTH * (Math.max(0, this.span[0] - left) + Math.max(0, right - this.span[1])) + Math.abs(left + right - this.span[0] - this.span[1]) / 8;
    const costs = new Map<string, { cost: number; from: number; to: number } | undefined>();
    const costOf = (flow: string, key: string) => {
      if (!costs.has(key)) {
        const bank = this.banks.get(key)!;
        const targets = open.get(flow) ?? [];
        let [cost, across] = [0, 0];
        for (const { tx, ty, side } of targets) {
          const port = { tx: tx + x0, ty: ty + y0, side };
          let way = Infinity;
          for (const from of bank.ports) way = Math.min(way, estimate(from, port));
          cost += way;
          across += port.tx + directionStep[side][0];
        }
        costs.set(key, targets.length ? { cost, from: bank.ports[0]!.tx, to: across / targets.length } : undefined);
      }
      return costs.get(key);
    };
    let best = Infinity;
    let layout = this.orders[0]!.layout;
    for (const order of this.orders) {
      let cost = 0;
      const ways = order.keys.map(({ flow, key }) => costOf(flow, key));
      for (const [index, way] of ways.entries()) {
        if (!way) continue;
        cost += way.cost;
        for (let next = index + 1; next < ways.length; next++) {
          const other = ways[next];
          if (other && (way.from - other.from) * (way.to - other.to) < 0) cost += ACROSS;
        }
      }
      if (cost < best) [best, layout] = [cost, order.layout];
    }
    return { cost: own + best, layout };
  }
}

/** The openings are counted from the first part. */
function groupOf(spots: readonly Spot[], linked: (from: number, to: number, itemId: string) => boolean): Group {
  const { tx: x0, ty: y0 } = spots[0]!;
  const ports = spots.flatMap(({ unit, spatial, tx, ty }) => spatial.ports!.map((port) => ({ unit, port: { ...port, tx: port.tx + tx - x0, ty: port.ty + ty - y0 } })));
  let cost = 0;
  const open = new Map<string, Port[]>();
  for (const { unit, port } of ports) {
    const isIn = port.direction === 'in';
    const others = ports.filter((other) => other.unit !== unit && other.port.resourceId === port.resourceId && other.port.direction !== port.direction
      && linked(isIn ? other.unit : unit, isIn ? unit : other.unit, port.resourceId));
    if (others.length) cost += Math.min(...others.map((other) => estimate(port, other.port))) / 2;
    const flow = `${isIn ? 'unload' : 'load'} ${port.resourceId}`;
    if (!others.length || isIn) open.set(flow, [...open.get(flow) ?? [], port]);
  }
  return { cost, open };
}

/** Tiles and bends between two openings that both look out of their blocks. */
function estimate(a: Pick<Port, 'tx' | 'ty' | 'side'>, b: Pick<Port, 'tx' | 'ty' | 'side'>): number {
  const [stepAx, stepAy] = directionStep[a.side];
  const [stepBx, stepBy] = directionStep[b.side];
  const [dx, dy] = [b.tx + stepBx - a.tx - stepAx, b.ty + stepBy - a.ty - stepAy];
  const [ahead, back] = [stepAx * dx + stepAy * dy, -stepBx * dx - stepBy * dy];
  // One bend where the openings look around one corner, two between parallel lines, more where one of them looks away.
  const bends = (stepAx === 0) === (stepBx === 0) ? ((dx === 0 || dy === 0) && ahead >= 0 && back >= 0 ? 0 : 2) : 1;
  return Math.abs(dx) + Math.abs(dy) + BEND * bends + (ahead < 0 ? 2 * BEND + 4 : 0) + (back < 0 ? 2 * BEND + 4 : 0);
}
