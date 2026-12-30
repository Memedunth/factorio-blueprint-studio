import type { BlockSide } from './sideYard.js';

/** Blocks of a dense field side by side and the lanes of the roads around them, without anything built (`blockField.ts`). */

/** Columns and rows of the blocks, without a gap. */
export interface BlockGrid { readonly columns: number; readonly rows: number; readonly blocks: ReadonlyArray<readonly [number, number]> }

/** Lane between two junctions: `V` between (i, j) and (i, j + 1), `H` between (i, j) and (i + 1, j), and where its trains go. */
export type FieldLane = readonly ['H' | 'V', number, number, 'N' | 'E' | 'S' | 'W'];

export interface LaneNetwork {
  readonly lanes: readonly FieldLane[];
  readonly index: ReadonlyMap<string, number>;
  /** Lanes that a train may take after each lane. */
  readonly next: ReadonlyArray<readonly number[]>;
  /** Tiles from the end of one lane to the start of another, by their numbers. */
  readonly distance: ReadonlyArray<readonly number[]>;
}

/** Longer than all ways of a field together. */
export const UNREACHABLE = 1e9;
/** Largest ratio of the sides of a field: up to this wide, and up to this high. */
const MAX_WIDE = 2.6;
const MAX_HIGH = 1.75;

export const laneKey = (lane: FieldLane): string => lane.join(':');

/** Place of a yard: along a side of a block, or the terminal to the left of a row. */
export interface YardSite {
  readonly column: number;
  readonly row: number;
  /** Side of the block; a terminal has none. */
  readonly side?: BlockSide;
  /** Lanes that its trains come from and go back to. */
  readonly enter: FieldLane;
  readonly exit: FieldLane;
}

export const sideSite = (column: number, row: number, side: BlockSide): YardSite => ({ column, row, side, enter: laneOf(column, row, side), exit: laneOf(column, row, side) });

/**
 * The terminal of a row. A train leaves an upper workshop to the east and every other place to the west, north or south, so no ring of
 * trains closes on the roads alone; the tracks of the terminals are the ways back to the east. Its two lanes are no roads: the way from
 * one to the other leads over the tracks of its stops only.
 */
export const terminalSite = (row: number): YardSite => ({ column: -1, row, enter: laneOf(-1, row, 3), exit: laneOf(-1, row, 1) });

/** Lane that runs inside a side of a block, clockwise around it. */
export const laneOf = (column: number, row: number, side: BlockSide): FieldLane => (
  [['V', column, row, 'N'], ['H', column, row, 'E'], ['V', column + 1, row, 'S'], ['H', column, row + 1, 'W']] as const)[side];

/** Junctions where a lane starts and ends, and its direction. */
export function laneEnds([, i, j, direction]: FieldLane) {
  if (direction === 'N') return { from: [i, j + 1], to: [i, j], dir16: 0 } as const;
  if (direction === 'S') return { from: [i, j], to: [i, j + 1], dir16: 8 } as const;
  if (direction === 'E') return { from: [i, j], to: [i + 1, j], dir16: 4 } as const;
  return { from: [i + 1, j], to: [i, j], dir16: 12 } as const;
}

/** Rows of blocks for `count` of them, first those that are as square as they get in tiles. */
export function blockGrids(count: number, width: number, height: number): BlockGrid[] {
  const grids = Array.from({ length: count }, (_, index) => {
    const columns = index + 1;
    return { columns, rows: Math.ceil(count / columns), blocks: Array.from({ length: count }, (__, at) => [at % columns, Math.floor(at / columns)] as const) };
  }).filter(({ columns, rows }) => columns * rows === count && columns * width <= MAX_WIDE * rows * height && rows * height <= MAX_HIGH * columns * width);
  const spread = ({ columns, rows }: BlockGrid) => Math.max(columns * width, rows * height) / Math.min(columns * width, rows * height);
  return grids.sort((a, b) => spread(a) - spread(b) || a.columns - b.columns);
}

/** Ways between the lanes of a field: no turn to the east (`CityBlockTurns`), the right of the train runs around every block. */
export function laneNetwork(grid: BlockGrid, width: number, height: number, terminals: readonly YardSite[]): LaneNetwork {
  const inner = grid.blocks.flatMap(([column, row]) => ([0, 1, 2, 3] as const).map((side) => laneOf(column, row, side)));
  const stubs = terminals.flatMap(({ enter, exit }) => [enter, exit]);
  const lanes = [...new Map([...inner, ...stubs].map((lane) => [laneKey(lane), lane] as const)).values()];
  const closed = new Set(stubs.map(laneKey));
  const ends = lanes.map(laneEnds);
  const length = lanes.map(([kind]) => kind === 'H' ? width : height);
  const next = ends.map((a) => ends.flatMap((b, at) => {
    const meets = a.to[0] === b.from[0] && a.to[1] === b.from[1];
    return meets && (a.dir16 + 8) % 16 !== b.dir16 && (b.dir16 !== 4 || a.dir16 === 4) ? [at] : [];
  }));
  return { lanes, next, index: new Map(lanes.map((lane, at) => [laneKey(lane), at])), distance: lanes.map((_, start) => distancesFrom(start, next, length, lanes.map((lane) => closed.has(laneKey(lane))))) };
}

/** Junctions that a train passes on the shortest way from the end of one lane to the start of another, by their numbers. */
export function passedJunctions({ lanes, next, distance }: LaneNetwork, from: number, to: number, numberOf: (junction: readonly [number, number]) => number): number[] {
  const passed: number[] = [];
  let lane = from;
  do {
    passed.push(numberOf(laneEnds(lanes[lane]!).to));
    // `distance` counts the lanes between the two: the way goes on where the least of them is left.
    let best: number | undefined;
    for (const after of next[lane]!) if (after === to || best === undefined || (best !== to && distance[after]![to]! < distance[best]![to]!)) best = after;
    if (best === undefined || (best !== to && distance[best]![to]! >= UNREACHABLE)) break;
    lane = best;
  } while (lane !== to);
  return passed;
}

function distancesFrom(start: number, next: ReadonlyArray<readonly number[]>, length: readonly number[], closed: readonly boolean[]): number[] {
  const way = new Array<number>(next.length).fill(UNREACHABLE);
  const open = next[start]!.map((at) => [0, at] as [number, number]);
  while (open.length) {
    open.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const [passed, at] = open.shift()!;
    if (way[at]! <= passed) continue;
    way[at] = passed;
    if (closed[at]) continue;
    for (const after of next[at]!) if (way[after]! > passed + length[at]!) open.push([passed + length[at]!, after]);
  }
  return way;
}
