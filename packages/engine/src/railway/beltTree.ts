/**
 * Belts that fan out from a few sources to as many targets or to a power of two more, drawn in a frame of their own:
 * `x` runs across the flow, `row` along it. Order is kept, so no belt ever crosses another and none goes underground.
 */
export interface BeltTreeTile {
  readonly x: number;
  readonly row: number;
  /** Where the belt leads: on along the flow, or to the neighbour with the lower or the higher `x`. */
  readonly turn: 'ahead' | 'lower' | 'higher';
  /** A splitter along the flow on `x` and `x + 1`. */
  readonly splitter?: true;
}

export interface BeltTree {
  readonly tiles: readonly BeltTreeTile[];
  readonly rows: number;
}

/** Rows in which belts change their column. Of two runs that would meet, the one further ahead turns first. */
function shift(from: readonly number[], to: readonly number[], firstRow: number): BeltTree {
  const rowOf = new Array<number>(from.length).fill(-1);
  const place = (index: number, others: readonly number[]) => {
    rowOf[index] = Math.max(-1, ...others.map((other) => rowOf[other]!)) + 1;
  };
  const right = from.flatMap((x, index) => (to[index]! > x ? [index] : []));
  for (const index of [...right].reverse()) place(index, right.filter((other) => other > index && from[other]! <= to[index]!));
  const left = from.flatMap((x, index) => (to[index]! < x ? [index] : []));
  for (const index of left) place(index, left.filter((other) => other < index && from[other]! >= to[index]!));

  const rows = Math.max(-1, ...rowOf) + 1;
  const tiles: BeltTreeTile[] = [];
  for (const [index, start] of from.entries()) {
    const end = to[index]!;
    for (let row = 0; row < rows; row++) {
      if (row === rowOf[index]) {
        const step = Math.sign(end - start);
        for (let x = start; x !== end; x += step) tiles.push({ x, row: firstRow + row, turn: step < 0 ? 'lower' : 'higher' });
      }
      tiles.push({ x: row < rowOf[index]! ? start : end, row: firstRow + row, turn: 'ahead' });
    }
  }
  return { tiles, rows };
}

/** Belts that one source may serve when all get the same share: splitters halve the flow. */
export const isEvenSplit = (sources: number, targets: number): boolean =>
  targets >= sources && targets % sources === 0 && Number.isInteger(Math.log2(targets / sources));

/** `sources` and `targets` go from the lowest `x` up. Every source serves the same number of targets. */
export function layBeltTree(sources: readonly number[], targets: readonly number[]): BeltTree {
  if (!isEvenSplit(sources.length, targets.length)) throw new Error(`${sources.length} belts cannot be split evenly into ${targets.length}`);
  const tiles: BeltTreeTile[] = [];
  let rows = 0;
  let current = sources;
  const move = (to: readonly number[]) => {
    const moved = shift(current, to, rows);
    tiles.push(...moved.tiles);
    rows += moved.rows;
  };
  for (let group = targets.length / sources.length; group > 1; group /= 2) {
    const splitters = current.map((_, index) => Math.floor((targets[index * group]! + targets[(index + 1) * group - 1]!) / 2));
    move(splitters);
    for (const x of splitters) tiles.push({ x, row: rows, turn: 'ahead', splitter: true });
    rows++;
    current = splitters.flatMap((x) => [x, x + 1]);
  }
  move(targets);
  return { tiles, rows };
}
