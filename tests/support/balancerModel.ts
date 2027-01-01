import type { BalancerDesign } from '@fbs/data';

/**
 * Belt model for the proofs about balancers. It shares no code with the engine and with the search in `tools/foundry`, and it
 * reads only what a player gets: the tiles and the ports of a design. Flow is a fraction of one belt; the two lanes of a belt are
 * the same model twice, because nothing in a design is side-loaded (`readNetwork` refuses it).
 */
export interface BalancerNetwork {
  /** Number of belts: each runs from an input or a splitter to a splitter or an output. */
  readonly belts: number;
  readonly inputs: readonly number[];
  readonly outputs: readonly number[];
  readonly splitters: readonly NetworkSplitter[];
}

interface NetworkSplitter {
  /** Belts by side, left first; `NO_BELT` is a closed side. */
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  /** The side that goes first, or `NO_BELT`. */
  readonly firstFrom: number;
  readonly firstTo: number;
}

const NO_BELT = -1;
const steps = [[0, -1], [1, 0], [0, 1], [-1, 0]] as const;
const isOpposite = (a: number, b: number) => (a + 2) % 4 === b;

interface Part { kind: number; dir: number; exit: boolean; splitter: number }

/** The network of a design; throws if anything leaks, is side-loaded, stands without a feeder or pairs in two ways. */
export function readNetwork(design: BalancerDesign): BalancerNetwork {
  const key = (x: number, y: number) => y * 1000 + x;
  const parts = new Map<number, Part>();
  /** Tiles of every splitter, left side first. */
  const sides: number[][][] = [];
  const first: Array<[number, number]> = [];
  const put = (x: number, y: number, part: Part) => {
    if (parts.has(key(x, y)) || x < 0 || y < 0 || x >= design.width || y >= design.height) throw new Error(`${design.id}: bad tile ${x},${y}`);
    parts.set(key(x, y), part);
  };
  for (const [kind, x, y, dir, a, b] of design.entities as ReadonlyArray<readonly [number, number, number, number, number?, number?]>) {
    if (kind !== 2) {
      put(x, y, { kind, dir, exit: kind === 1 && a === 1, splitter: NO_BELT });
      continue;
    }
    const tiles = dir % 2 ? [[x, y], [x, y + 1]] : [[x, y], [x + 1, y]];
    for (const [tx, ty] of tiles) put(tx!, ty!, { kind, dir, exit: false, splitter: sides.length });
    // Going north or east the left side has the smaller coordinate, going south or west the larger.
    sides.push(dir < 2 ? tiles : tiles.reverse());
    first.push([(a ?? 0) - 1, (b ?? 0) - 1]);
  }

  const inputTiles = design.in.map(([x, y]) => key(x!, y!));
  const outputTiles = design.out.map(([x, y]) => key(x!, y!));
  const fedFrom = new Map<number, number>();
  const from = sides.map((): [number, number] => [NO_BELT, NO_BELT]);
  const to = sides.map((): [number, number] => [NO_BELT, NO_BELT]);
  const outputs = design.out.map(() => NO_BELT);
  let belts = 0;

  /** Whether what moves in direction `dir` enters the tile; into the side of an underground belt it would, and that is an error. */
  const enters = (x: number, y: number, dir: number): boolean => {
    const part = parts.get(key(x, y));
    if (!part) return false;
    if (part.kind === 1 && part.dir % 2 !== dir % 2) throw new Error(`${design.id}: side-loaded underground belt ${x},${y}`);
    return part.kind === 0 ? !isOpposite(part.dir, dir) : part.dir === dir && !part.exit;
  };
  /** Follows a belt from the tile it enters to its end. */
  const follow = (x: number, y: number, dir: number, belt: number): void => {
    for (;;) {
      const tile = key(x, y);
      const part = parts.get(tile)!;
      if (fedFrom.has(tile)) throw new Error(`${design.id}: two belts lead into ${x},${y}`);
      fedFrom.set(tile, belt);
      if (part.kind === 2) {
        const side = sides[part.splitter]!.findIndex(([tx, ty]) => tx === x && ty === y);
        from[part.splitter]![side as 0 | 1] = belt;
        return;
      }
      dir = part.dir;
      let [dx, dy]: readonly [number, number] = steps[dir]!;
      if (part.kind === 1 && !part.exit) {
        // The nearest underground end on this line has to be the exit, whatever the reach of the belt is.
        let end: Part | undefined;
        do {
          x += dx;
          y += dy;
          end = parts.get(key(x, y));
          if (x < 0 || y < 0 || x >= design.width || y >= design.height) throw new Error(`${design.id}: entrance without an exit`);
        } while (!end || end.kind !== 1 || end.dir % 2 !== dir % 2);
        if (!end.exit || end.dir !== dir) throw new Error(`${design.id}: underground ends at ${x},${y} do not pair`);
        fedFrom.set(key(x, y), belt);
        [dx, dy] = steps[dir]!;
      }
      const output = outputTiles.indexOf(key(x, y));
      if (output >= 0 && dir === 0 && y === 0) {
        outputs[output] = belt;
        return;
      }
      if (!enters(x + dx, y + dy, dir)) throw new Error(`${design.id}: the belt at ${x},${y} leads nowhere`);
      x += dx;
      y += dy;
    }
  };

  const inputs = design.in.map(([x, y, side]) => {
    const dir = (side! + 2) % 4;
    if (!enters(x!, y!, dir)) throw new Error(`${design.id}: the input at ${x},${y} is closed`);
    follow(x!, y!, dir, belts);
    return belts++;
  });
  sides.forEach((tiles, splitter) => tiles.forEach(([x, y], side) => {
    const { dir } = parts.get(key(x!, y!))!;
    const [dx, dy] = steps[dir]!;
    const output = outputTiles.indexOf(key(x!, y!));
    if (output >= 0 && dir === 0 && y === 0) outputs[output] = belts;
    else if (enters(x! + dx, y! + dy, dir)) follow(x! + dx, y! + dy, dir, belts);
    else if (x! + dx < 0 || y! + dy < 0 || x! + dx >= design.width || y! + dy >= design.height) throw new Error(`${design.id}: a splitter leaks at ${x},${y}`);
    else return;
    to[splitter]![side as 0 | 1] = belts++;
  }));
  if (outputs.includes(NO_BELT) || new Set(inputTiles).size !== inputTiles.length) throw new Error(`${design.id}: an output without a belt`);
  for (const [tile, part] of parts) if (part.kind !== 2 && !fedFrom.has(tile)) throw new Error(`${design.id}: nothing feeds tile ${tile}`);
  return {
    belts, inputs, outputs,
    splitters: sides.map((_, index) => ({ from: from[index]!, to: to[index]!, firstFrom: first[index]![0], firstTo: first[index]![1] }))
  };
}

/** Every belt holds this many steps of full flow: with one step it could not both take and give in the same step. */
const beltRoom = 2;

/** `amount` shared between two sides that take at most `a` and `b`: equally, and what one cannot take goes to the other. */
function firstShare(amount: number, a: number, b: number, first: number): number {
  if (first === 0) return Math.min(a, amount);
  if (first === 1) return amount - Math.min(b, amount);
  const half = amount / 2;
  return half > a ? a : amount - half > b ? amount - b : half;
}

/** Flows at the ports once they no longer change, from the given state of the belts; reuses its buffers between calls. */
export class BalancerSimulation {
  readonly drawn: Float64Array;
  readonly delivered: Float64Array;
  private readonly held: Float64Array;
  private readonly change: Float64Array;

  constructor(private readonly network: BalancerNetwork) {
    // One more belt stands for a closed side: it has nothing and takes nothing.
    this.held = new Float64Array(network.belts + 1);
    this.change = new Float64Array(network.belts + 1);
    this.drawn = new Float64Array(network.inputs.length);
    this.delivered = new Float64Array(network.outputs.length);
  }

  /** `supply` and `room` by port, in belts. `jammed` starts with full belts, as after all outputs were blocked. */
  run(supply: ArrayLike<number>, room: ArrayLike<number>, jammed: boolean): void {
    const { held, change, drawn, delivered, network: { belts, inputs, outputs, splitters } } = this;
    held.fill(jammed ? beltRoom : 0);
    const has = (belt: number) => belt < 0 ? 0 : Math.min(1, held[belt]!);
    const takes = (belt: number) => belt < 0 ? 0 : Math.min(1, beltRoom - held[belt]!);
    for (let step = 0; step < 20_000; step++) {
      change.fill(0);
      for (const { from, to, firstFrom, firstTo } of splitters) {
        const a = has(from[0]);
        const b = has(from[1]);
        const c = takes(to[0]);
        const d = takes(to[1]);
        const moved = Math.min(a + b, c + d);
        const taken = firstShare(moved, a, b, firstFrom);
        const given = firstShare(moved, c, d, firstTo);
        if (from[0] >= 0) change[from[0]]! -= taken;
        if (from[1] >= 0) change[from[1]]! -= moved - taken;
        if (to[0] >= 0) change[to[0]]! += given;
        if (to[1] >= 0) change[to[1]]! += moved - given;
      }
      for (let port = 0; port < inputs.length; port++) change[inputs[port]!]! += drawn[port] = Math.min(supply[port]!, takes(inputs[port]!));
      for (let port = 0; port < outputs.length; port++) change[outputs[port]!]! -= delivered[port] = Math.min(room[port]!, has(outputs[port]!));
      let largest = 0;
      for (let belt = 0; belt < belts; belt++) {
        held[belt]! += change[belt]!;
        largest = Math.max(largest, Math.abs(change[belt]!));
      }
      if (largest < 1e-10) return;
    }
    throw new Error('The flows of a balancer do not settle');
  }
}

/** The most that belts could carry from the chosen inputs to the chosen outputs, whatever splitters do (augmenting paths). */
export function maximumFlow({ belts, inputs, outputs, splitters }: BalancerNetwork, fromInputs: readonly number[], toOutputs: readonly number[]): number {
  const used = new Uint8Array(belts);
  const source = new Map<number, number>();
  const target = new Map<number, number>();
  splitters.forEach(({ from, to }, index) => {
    for (const belt of from) if (belt >= 0) target.set(belt, index);
    for (const belt of to) if (belt >= 0) source.set(belt, index);
  });
  const ends = new Set(toOutputs.map((port) => outputs[port]!));
  let flow = 0;
  for (const port of fromInputs) {
    const seen = new Set<number>();
    /** Pushes one belt of flow out of a splitter, over a free belt or by taking back one that comes in. */
    const push = (splitter: number): boolean => {
      if (seen.has(splitter)) return false;
      seen.add(splitter);
      const { from, to } = splitters[splitter]!;
      for (const belt of to) {
        if (belt < 0 || used[belt]) continue;
        if (target.has(belt) ? push(target.get(belt)!) : ends.has(belt)) {
          used[belt] = 1;
          return true;
        }
      }
      for (const belt of from) {
        if (belt >= 0 && used[belt] && source.has(belt) && push(source.get(belt)!)) {
          used[belt] = 0;
          return true;
        }
      }
      return false;
    };
    const belt = inputs[port]!;
    if (target.has(belt) ? push(target.get(belt)!) : ends.has(belt)) {
      used[belt] = 1;
      flow++;
    }
  }
  return flow;
}

/** All non-empty sets of `count` ports as lists. */
export const portSets = (count: number): number[][] =>
  Array.from({ length: 2 ** count - 1 }, (_, set) => Array.from({ length: count }, (_unused, port) => port).filter((port) => (set + 1) >> port & 1));
