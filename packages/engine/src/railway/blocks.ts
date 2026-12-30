import type { IGameDataCatalog, PlacedRail, SignalDirection } from '@fbs/ir';
import { ELEVATED_LENGTH_UNITS, ELEVATED_SHAPE_SPECS } from './elevatedShapes.js';
import { RAIL_SHAPE_SPECS, buildRailGraph, tileNumber, type RailGraph } from './geometry.js';
import { RAIL_LENGTH_UNITS, RAIL_OVERLAP_MASKS } from './railOverlaps.js';
import { findCheapest, traceBack } from './railPath.js';

/** Distances of the traffic analysis are integers in 1/256 tile. */
export const RAIL_UNITS_PER_TILE = 256;

const OVERLAP_REACH = 6;
const OVERLAP_SIDE = OVERLAP_REACH + 1;
/** The elevated shapes come after those with a row in the overlap masks: nothing on the ground touches them. */
const shapeIndex = new Map([...RAIL_SHAPE_SPECS, ...ELEVATED_SHAPE_SPECS].map((spec, index) => [`${spec.type}:${spec.direction}`, index]));
const overlapBits: readonly (readonly boolean[])[][] = RAIL_OVERLAP_MASKS.map((row) => row.split(' ').map((word) => {
  const mask = BigInt(`0x${word}`);
  return Array.from({ length: OVERLAP_SIDE * OVERLAP_SIDE }, (_, bit) => ((mask >> BigInt(bit)) & 1n) === 1n);
}));

/** Signals at the joint between two rails, for one direction of travel. */
export interface RailJointSignal {
  readonly signal: PlacedRail;
  readonly kind: 'rail' | 'chain';
}

/**
 * Rails split into blocks the way Factorio does it: connected rails share a block unless a signal
 * stands at their joint, and overlapping rails always share one.
 *
 * Directed states: `2 * railIndex + endIndex` is a train on `graph.nodes[railIndex]` moving towards that end.
 */
export interface RailBlocks {
  readonly graph: RailGraph;
  /** Block number of every rail in `graph.nodes` order. Numbers follow the first rail of each block. */
  readonly blockOf: readonly number[];
  readonly blockCount: number;
  /** Next directed states that the signals allow: a signal for the opposite direction only closes the way. */
  readonly next: readonly (readonly number[])[];
  /** The signal that a train obeys when it moves from one state to the next. */
  signalBetween(from: number, to: number): RailJointSignal | undefined;
  /** The signal at an end that has no next rail inside the blueprint (the border of a module). */
  signalAtOpenEnd(state: number): RailJointSignal | undefined;
  /** The signal for a train that enters the blueprint through an open end and leaves it by `state`. */
  signalAtEntry(state: number): RailJointSignal | undefined;
  /** Touching ends of connected rails, as pairs of `2 * railIndex + endIndex`. */
  readonly joints: ReadonlyArray<{ readonly from: number; readonly to: number }>;
  /** Indices of the rails that overlap a rail. */
  readonly overlaps: readonly (readonly number[])[];
  readonly lengthUnits: readonly number[];
}

/** True when trains on the two rails would collide although the rails are not connected. */
export function doRailsOverlap(a: ShapeAt, b: ShapeAt): boolean {
  const dtx = b.tx - a.tx;
  const dty = b.ty - a.ty;
  if (Math.abs(dtx) > OVERLAP_REACH || Math.abs(dty) > OVERLAP_REACH) return false;
  const row = shapeIndex.get(`${a.type}:${a.direction}`);
  const column = shapeIndex.get(`${b.type}:${b.direction}`);
  if (row === undefined || column === undefined) return false;
  return overlapAt(row, column, dtx, dty);
}

/** The same by the numbers of the two shapes and the offset of the second one, at most `OVERLAP_REACH` tiles each way. */
function overlapAt(row: number, column: number, dtx: number, dty: number): boolean {
  return overlapBits[row]?.[column]?.[OVERLAP_SIDE * (dty / 2 + OVERLAP_REACH / 2) + dtx / 2 + OVERLAP_REACH / 2] ?? false;
}

interface ShapeAt {
  readonly type: string;
  readonly direction: number;
  readonly tx: number;
  readonly ty: number;
}

/** `graph`: the graph of the same rails, if the caller has it already. */
export function buildRailBlocks(rails: readonly PlacedRail[], catalog: IGameDataCatalog, graph: RailGraph = buildRailGraph(rails, catalog)): RailBlocks {
  const { nodes } = graph;
  const indexOf = new Map(nodes.map((node, index) => [node.rail.id, index]));
  const shapes = nodes.map(({ rail, type }) => shapeIndex.get(`${type}:${rail.direction}`)!);

  // A signal in the `out` slot of an end governs trains that leave the rail there, in the `in` slot those that enter.
  const leaving = new Map<number, RailJointSignal>();
  const entering = new Map<number, RailJointSignal>();
  for (const { signal, matches } of graph.signalAttachments) {
    const kind = isChainSignal(signal, catalog) ? 'chain' : 'rail';
    for (const { railId, endIndex, slot } of matches) {
      const end = 2 * indexOf.get(railId)! + endIndex;
      (slot === 'out' || slot === 'alt_out' ? leaving : entering).set(end, { signal, kind });
    }
  }

  const joints: Array<{ from: number; to: number }> = [];
  for (const edge of graph.edges) {
    const a = 2 * indexOf.get(edge.fromId)! + edge.fromEnd;
    const b = 2 * indexOf.get(edge.toId)! + edge.toEnd;
    joints.push({ from: a, to: b });
  }

  const next: number[][] = Array.from({ length: 2 * nodes.length }, () => []);
  const parent = nodes.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[index] !== root) {
      const up = parent[index]!;
      parent[index] = root;
      index = up;
    }
    return root;
  };
  const join = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  // `a` and `b` are the touching ends of two rails. Through `a` a train leaves to the far end of the other rail.
  for (const { from: a, to: b } of joints) {
    const signalled = leaving.has(a) || entering.has(b) || leaving.has(b) || entering.has(a);
    if (!signalled) join(a >> 1, b >> 1);
    const forward = leaving.has(a) || entering.has(b);
    const backward = leaving.has(b) || entering.has(a);
    // Signals for both directions open the joint both ways only when they face each other at the end of one rail.
    const facing = (leaving.has(a) && entering.has(a)) || (leaving.has(b) && entering.has(b));
    if (forward ? !backward || facing : !backward) next[a]!.push(b ^ 1);
    if (backward ? !forward || facing : !forward) next[b]!.push(a ^ 1);
  }
  for (const list of next) list.sort((x, y) => x - y);

  const byTile = new Map<number, number[]>();
  nodes.forEach(({ rail: { tx, ty } }, index) => {
    const key = tileNumber(tx, ty);
    const bucket = byTile.get(key);
    if (bucket) bucket.push(index);
    else byTile.set(key, [index]);
  });
  const overlaps: number[][] = shapes.map(() => []);
  nodes.forEach(({ rail: { tx, ty } }, index) => {
    for (let dty = -OVERLAP_REACH; dty <= OVERLAP_REACH; dty += 2) {
      for (let dtx = -OVERLAP_REACH; dtx <= OVERLAP_REACH; dtx += 2) {
        const others = byTile.get(tileNumber(tx + dtx, ty + dty));
        if (!others) continue;
        for (const other of others) {
          if (other === index || !overlapAt(shapes[index]!, shapes[other]!, dtx, dty)) continue;
          overlaps[index]!.push(other);
          if (other > index) join(index, other);
        }
      }
    }
    overlaps[index]!.sort((x, y) => x - y);
  });

  const numbers = new Map<number, number>();
  const blockOf = nodes.map((_, index) => {
    const root = find(index);
    const known = numbers.get(root);
    if (known !== undefined) return known;
    numbers.set(root, numbers.size);
    return numbers.size - 1;
  });

  return {
    graph,
    blockOf,
    blockCount: numbers.size,
    next,
    joints,
    overlaps,
    lengthUnits: shapes.map((shape) => RAIL_LENGTH_UNITS[shape] ?? ELEVATED_LENGTH_UNITS[shape - RAIL_LENGTH_UNITS.length]!),
    // `to` moves away from the end through which the train entered the rail.
    signalBetween: (from, to) => leaving.get(from) ?? entering.get(to ^ 1),
    signalAtOpenEnd: (state) => leaving.get(state),
    signalAtEntry: (state) => entering.get(state ^ 1)
  };
}

/**
 * True when the game refuses signals at a joint: some third rail overlaps the rails on both sides of it, so a signal
 * there could not split their block. Agrees with Factorio 2.1.25 on every signal place of the junctions in
 * `tests/fixtures/signal-places.json`.
 */
export function isJointBlocked(blocks: RailBlocks, joint: { readonly from: number; readonly to: number }): boolean {
  const a = joint.from >> 1;
  const b = joint.to >> 1;
  return blocks.overlaps[a]!.some((rail) => rail !== b && blocks.overlaps[b]!.includes(rail));
}

export function isChainSignal(rail: PlacedRail, catalog: IGameDataCatalog): boolean {
  return (catalog.getRailway?.(rail.prototypeId)?.type ?? rail.prototypeId) === 'rail-chain-signal';
}

/** A border point of a module: the track centre line in doubled tile coordinates and the direction of travel. */
export interface RailPort {
  readonly id: string;
  readonly role: 'in' | 'out';
  readonly x2: number;
  readonly y2: number;
  readonly dir16: SignalDirection;
}

/** Ends of the rails of a graph as `2 * railIndex + endIndex`, by their place. A network asks for hundreds of ports. */
const railEnds = new WeakMap<RailGraph, ReadonlyMap<number, readonly number[]>>();

function endsOf(graph: RailGraph): ReadonlyMap<number, readonly number[]> {
  const known = railEnds.get(graph);
  if (known) return known;
  const ends = new Map<number, number[]>();
  graph.nodes.forEach((node, index) => node.ends.forEach(({ x2, y2 }, endIndex) => {
    const key = tileNumber(x2, y2);
    const list = ends.get(key);
    if (list) list.push(2 * index + endIndex);
    else ends.set(key, [2 * index + endIndex]);
  }));
  railEnds.set(graph, ends);
  return ends;
}

/** Directed states that start (`in`) or finish (`out`) at a port. A fork at the border gives several. */
export function findPortStates(blocks: RailBlocks, port: RailPort): number[] {
  const wanted = port.role === 'in' ? (port.dir16 + 8) % 16 : port.dir16;
  return (endsOf(blocks.graph).get(tileNumber(port.x2, port.y2)) ?? [])
    .filter((end) => blocks.graph.nodes[end >> 1]!.ends[end & 1]!.dir16 === wanted)
    .map((end) => port.role === 'in' ? end ^ 1 : end);
}

/**
 * Shortest path between two ports along the allowed directions, as directed states. Deterministic: equal
 * lengths keep the path through the smaller state. Returns `undefined` when there is none.
 */
export function findRailPath(blocks: RailBlocks, from: RailPort, to: RailPort): number[] | undefined {
  const targets = new Set(findPortStates(blocks, to));
  const units = (state: number) => blocks.lengthUnits[state >> 1]!;
  const { previous, last } = findCheapest(blocks.next.length, findPortStates(blocks, from), units,
    (state, reach) => { for (const following of blocks.next[state]!) reach(following, units(following)); }, (state) => targets.has(state));
  return last === undefined ? undefined : traceBack(previous, last);
}
