import type { BlueprintWire, CardinalDir, ControlBehavior, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import {
  COMBINATOR_INPUT_GREEN, COMBINATOR_INPUT_RED, COMBINATOR_OUTPUT_GREEN, COMBINATOR_OUTPUT_RED, GREEN_CIRCUIT_CONNECTOR, RED_CIRCUIT_CONNECTOR
} from '../codec/blueprintCodec.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { DEFAULT_CIRCUIT_REACH } from '../validators/circuitRule.js';

/**
 * A shared train limit for the stops of one siding ("block cap").
 *
 * The stops of a siding stand one behind another on its single track. A train that comes for a stop behind an occupied one
 * waits in front of the first stop; one more waits on the main line. So the block holds, without a train on the main line,
 * the trains that can wait in front of its first stop plus one train standing at a stop: at worst that one stands at the first
 * stop and every other train for the block must wait in front of it. Free places in front of the first stop have no signal
 * between them (only stations have entry signals), so however many there are they make one block and hold one train
 * (`site-plastic-blue-siding-max`, two free places and three stops with one train each, had a train waiting
 * 223.5 s at the entry of the siding). Nothing else counts: a place between two stops is behind the first one, and a train at
 * any stop but the last holds the way to the stops behind it. Measured with the limit emulated by the stand (one
 * free place, cap 2): 0 s on the main line at plan output on `ec-yellow-left` and on the control book, where the plain siding
 * had 349 s and 221 s per hour.
 */
export interface BlockCap {
  /** Trains that can wait in front of the first stop: one if there is any free place there (one block), else none. */
  readonly waitingPlaces: number;
  readonly stops: number;
  /** Most trains that may head for the stops of the block at once: `waitingPlaces + 1`. */
  readonly cap: number;
  /**
   * `stops > cap`: the stops take turns to admit one more train while fewer than `cap` head for the block (an arithmetic and a
   * decider combinator per stop and a clock). Otherwise a manual limit of one train on every stop never lets more than `cap`
   * trains come.
   */
  readonly circuit: boolean;
  /** Ticks in which one stop may admit a train, and the ticks of a full turn of all stops. */
  readonly windowTicks: number;
  readonly periodTicks: number;
}

/**
 * How the circuit keeps the cap, tick by tick (`N(k)`: the networks in tick `k`, which every entity reads in tick `k` and
 * writes for tick `k + 1`):
 *
 * - The count of a stop (trains heading for it or standing at it, `LuaEntity.trains_count`) is on the red network of the block
 *   and on the green wire of the stop one tick after a train reserves it. The red network sums them: `signal-C` = trains
 *   heading for the block.
 * - The arithmetic combinator of the stop reads its count from the green wire and writes count + 1 as `signal-L`; its
 *   decider copies that to the stop as its limit while the clock is in a turn of the stop and `signal-C < cap`, otherwise
 *   it writes nothing (limit 0). So a stop admits one train more than it has, and only in its turns.
 * - Every stop has two turns in a period: first the turns in which only a stop without a train admits one (`signal-L < 2`),
 *   then those in which any stop admits one more. A route with more trains than its stop needs does not take the place of a
 *   stop that has none (2026-12-20: with one turn each, the second copper train of `ec-yellow-left` kept the cap full and the
 *   circuits train delivered 9.626/s of 10/s).
 * - After a train reserves a stop in tick `t`, the limit stays the old count + 1 = the new count up to tick `t + 2` (no
 *   second train), and from `t + 3` it is the new count + 1 only if the decider saw, in `N(t + 2)`, a sum that already
 *   holds the train (it does from `N(t + 1)`) below the cap. A stop in its turn never admits a train beyond the cap.
 * - Two stops never admit in the same tick: turns do not overlap, and a stop opens at least `CAP_GAP_TICKS + 1` ticks after
 *   the last tick in which the one before it could admit, when the sum already holds that train.
 * - Not covered: a train that leaves a stop one tick before its decider reads the sum lowers the sum a tick before the limit
 *   path learns it, so in that tick the stop may admit two trains at once; that needs two more trains of the route waiting
 *   for that stop at the same moment (no siding route of the measured modules has more than two trains).
 */
/** Ticks of one turn; a train that waits for a full block gets its turn within `2 × stops × 33` ticks. */
export const CAP_WINDOW_TICKS = 30;
/** Ticks between two turns: one is needed (see above), three keep two to spare. */
export const CAP_GAP_TICKS = 3;

/** Virtual signals of the circuit: trains heading for a stop, the limit of a stop and the clock of the turns. */
export const CAP_COUNT_SIGNAL = { type: 'virtual', name: 'signal-C' } as const;
export const CAP_LIMIT_SIGNAL = { type: 'virtual', name: 'signal-L' } as const;
export const CAP_CLOCK_SIGNAL = { type: 'virtual', name: 'signal-K' } as const;

/** The cap of a siding whose places, in the order a train passes them, hold these stops (`undefined`: a free place). */
export function sidingBlockCap(order: ReadonlyArray<unknown>): BlockCap {
  const stops = order.filter((place) => place !== undefined).length;
  const first = order.findIndex((place) => place !== undefined);
  const waitingPlaces = (first < 0 ? order.length : first) > 0 ? 1 : 0;
  const cap = waitingPlaces + 1;
  const windowTicks = CAP_WINDOW_TICKS;
  return { waitingPlaces, stops, cap, circuit: stops > cap, windowTicks, periodTicks: 2 * stops * (windowTicks + CAP_GAP_TICKS) };
}

/**
 * The stop reads its limit from `signal-L` and puts the number of trains heading for it or standing at it on `signal-C`
 * (keys from a Factorio 2.1.25 export, `tests/fixtures/train-limit.txt`).
 */
export function capStopBehavior(): ControlBehavior {
  return {
    set_trains_limit: true, trains_limit_signal: { ...CAP_LIMIT_SIGNAL }, read_trains_count: true, trains_count_signal: { ...CAP_COUNT_SIGNAL }
  };
}

/** Arithmetic combinator of a stop: its count + 1 as `signal-L`, from the green wire of the stop to the input of its decider. */
export function capCounterBehavior(): ControlBehavior {
  return {
    arithmetic_conditions: { first_signal: { ...CAP_COUNT_SIGNAL }, second_constant: 1, operation: '+', output_signal: { ...CAP_LIMIT_SIGNAL } }
  };
}

/**
 * Decider of stop `turn`: copies `signal-L` (count + 1 from its arithmetic combinator) to the stop while fewer than `cap`
 * trains head for the block and the clock is in the first turn of this stop with no train at it (`signal-L < 2`), or in its
 * second turn, otherwise nothing (limit 0). The two groups of conditions are joined by `or` (no `compare_type`, the default). Reads the red network of the
 * block and the output of its arithmetic combinator; writes on the green wire of its stop.
 *
 * Written as Factorio 2.1.25 exports it (`tests/fixtures/block-cap.txt`): without the defaults `comparator: '<'`,
 * `constant: 0` of a condition and `constant: 1` of an output, and with an empty `else_outputs`.
 */
export function capDeciderBehavior(cap: BlockCap, turn: number): ControlBehavior {
  const step = cap.windowTicks + CAP_GAP_TICKS;
  const [empty, any] = [turn * step, (cap.stops + turn) * step];
  return {
    decider_conditions: {
      conditions: [
        { first_signal: { ...CAP_CLOCK_SIGNAL }, ...(empty !== 0 && { constant: empty }), comparator: '≥' },
        { first_signal: { ...CAP_CLOCK_SIGNAL }, constant: empty + cap.windowTicks, compare_type: 'and' },
        { first_signal: { ...CAP_COUNT_SIGNAL }, constant: cap.cap, compare_type: 'and' },
        { first_signal: { ...CAP_LIMIT_SIGNAL }, constant: 2, compare_type: 'and' },
        { first_signal: { ...CAP_CLOCK_SIGNAL }, constant: any, comparator: '≥' },
        { first_signal: { ...CAP_CLOCK_SIGNAL }, constant: any + cap.windowTicks, compare_type: 'and' },
        { first_signal: { ...CAP_COUNT_SIGNAL }, constant: cap.cap, compare_type: 'and' }
      ],
      outputs: [{ signal: { ...CAP_LIMIT_SIGNAL } }],
      else_outputs: []
    }
  };
}

/** Clock of the turns: `signal-K` counts 0, 1, … `periodTicks − 1` and starts again, on the red network of the block. */
export function capClockBehavior(cap: BlockCap): ControlBehavior {
  return {
    decider_conditions: {
      conditions: [{ first_signal: { ...CAP_CLOCK_SIGNAL }, constant: cap.periodTicks - 1 }],
      outputs: [{ signal: { ...CAP_CLOCK_SIGNAL } }, { signal: { ...CAP_CLOCK_SIGNAL }, copy_count_from_input: false }],
      else_outputs: []
    }
  };
}

const RIGHT_OF: Record<CardinalDir, CardinalDir> = { N: 'E', E: 'S', S: 'W', W: 'N' };

type Spot = { tx: number; ty: number; dir: CardinalDir };

/**
 * Where the combinators of a stop stand: the decider on the two tiles right behind the pole of the stop along the track,
 * beside the locomotive, where no bank stands, the arithmetic combinator next to it one tile farther from the track, and the
 * clock of the block next to that at the first stop. All get power from the pole of the stop.
 */
export function capCircuitPlaces(
  stop: Pick<PlacedEntity, 'dir'>, pole: Pick<PlacedEntity, 'tx' | 'ty'>, drive: 'right' | 'left'
): { decider: Spot; counter: Spot; clock: Spot } {
  const [bx, by] = directionStep[oppositeDirection[stop.dir]];
  const tiles = [1, 2].map((k) => ({ tx: pole.tx + k * bx, ty: pole.ty + k * by }));
  const decider = { tx: Math.min(tiles[0]!.tx, tiles[1]!.tx), ty: Math.min(tiles[0]!.ty, tiles[1]!.ty), dir: stop.dir };
  const side = drive === 'right' ? RIGHT_OF[stop.dir] : oppositeDirection[RIGHT_OF[stop.dir]];
  const [sx, sy] = directionStep[side];
  return {
    decider, counter: { tx: decider.tx + sx, ty: decider.ty + sy, dir: stop.dir }, clock: { tx: decider.tx + 2 * sx, ty: decider.ty + 2 * sy, dir: stop.dir }
  };
}

/** One stop of the block in the assembled blueprint: ids of its stop, pole, arithmetic and decider; the first one has the clock. */
export interface CapStop {
  readonly stopId: number;
  readonly poleId: number;
  readonly counterId: number;
  readonly deciderId: number;
  readonly clockId?: number;
}

/**
 * Wires of the circuit and the poles that carry the red network of the block between the poles of its stops.
 *
 * Red network of the block: every stop (its count), the input of every decider, the clock and the poles between them.
 * Green network of each stop: the stop, the input of its arithmetic combinator (the count) and the output of its decider (the
 * limit); a green wire from the output of the arithmetic combinator to the input of the decider. The red network goes over `relays`
 * (poles of the stations and of the grid, which carry no other circuit) and, where they leave a gap, over new poles of the
 * prototype of `relayPrototypeId` on `room` tiles (one byte per tile of a blueprint of `rows` rows of `size` tiles): fewest new poles,
 * each joined by copper to a pole before it, so that the block stays one electric network.
 */
export function wireBlockCap(
  catalog: IGameDataCatalog, entities: PlacedEntity[], powerConnections: Array<readonly [number, number]>, stops: readonly CapStop[],
  relays: readonly number[], room: Uint8Array, size: number, rows: number, relayPrototypeId: string
): BlueprintWire[] {
  const wires: BlueprintWire[] = [];
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  for (const { stopId, poleId, counterId, deciderId, clockId } of stops) {
    wires.push([stopId, RED_CIRCUIT_CONNECTOR, poleId, RED_CIRCUIT_CONNECTOR], [deciderId, COMBINATOR_INPUT_RED, poleId, RED_CIRCUIT_CONNECTOR],
      [counterId, COMBINATOR_INPUT_GREEN, stopId, GREEN_CIRCUIT_CONNECTOR], [counterId, COMBINATOR_OUTPUT_GREEN, deciderId, COMBINATOR_INPUT_GREEN],
      [deciderId, COMBINATOR_OUTPUT_GREEN, stopId, GREEN_CIRCUIT_CONNECTOR]);
    if (clockId !== undefined) {
      wires.push([clockId, COMBINATOR_INPUT_RED, deciderId, COMBINATOR_INPUT_RED], [clockId, COMBINATOR_OUTPUT_RED, clockId, COMBINATOR_INPUT_RED]);
    }
  }
  // Tiles that something stands on.
  const taken = new Uint8Array(size * rows);
  for (const { prototypeId, dir, tx, ty } of entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    for (let y = ty; y < ty + height; y++) for (let x = tx; x < tx + width; x++) if (x >= 0 && y >= 0 && x < size && y < rows) taken[y * size + x] = 1;
  }
  const relayPrototype = catalog.getEntity(relayPrototypeId);
  const relayReach = relayPrototype.wireReach ?? DEFAULT_CIRCUIT_REACH;
  // Nodes: the poles that may carry the network (centres doubled), then every free tile as a place for a new pole.
  interface Node { x2: number; y2: number; reach: number; id?: number; tile?: number }
  const nodes: Node[] = [...new Set([...relays, ...stops.map(({ poleId }) => poleId)])].sort((a, b) => a - b).map((id) => {
    const pole = byId.get(id)!;
    const prototype = catalog.getEntity(pole.prototypeId);
    const { width, height } = getEntityFootprint(prototype, pole.dir);
    return { x2: 2 * pole.tx + width, y2: 2 * pole.ty + height, reach: prototype.wireReach ?? 0, id };
  });
  const poleNodes = nodes.length;
  const tileNode = new Int32Array(size * rows).fill(-1);
  for (let tile = 0; tile < size * rows; tile++) {
    if (!room[tile] || taken[tile]) continue;
    tileNode[tile] = nodes.length;
    nodes.push({ x2: 2 * (tile % size) + 1, y2: 2 * Math.floor(tile / size) + 1, reach: relayReach, tile });
  }
  const nodeOfPole = new Map(nodes.slice(0, poleNodes).map((node, index) => [node.id!, index]));
  const reaches = (a: Node, b: Node) => {
    const reach = Math.min(a.reach, b.reach);
    return (a.x2 - b.x2) ** 2 + (a.y2 - b.y2) ** 2 <= 4 * reach * reach;
  };
  const span = Math.floor(relayReach);
  const neighbours = (index: number): number[] => {
    const node = nodes[index]!;
    const list: number[] = [];
    for (let other = 0; other < poleNodes; other++) if (other !== index && reaches(node, nodes[other]!)) list.push(other);
    const [cx, cy] = [(node.x2 - 1) >> 1, (node.y2 - 1) >> 1];
    for (let y = Math.max(0, cy - span - 1); y <= Math.min(rows - 1, cy + span + 1); y++) {
      for (let x = Math.max(0, cx - span - 1); x <= Math.min(size - 1, cx + span + 1); x++) {
        const other = tileNode[y * size + x]!;
        if (other >= 0 && other !== index && reaches(node, nodes[other]!)) list.push(other);
      }
    }
    return list;
  };
  const degree = new Map<number, number>();
  for (const [a, b] of powerConnections) for (const id of [a, b]) degree.set(id, (degree.get(id) ?? 0) + 1);
  let nextId = Math.max(...entities.map(({ id }) => id)) + 1;
  const joined = new Set<number>([nodeOfPole.get(stops[0]!.poleId)!]);
  const placedRelay = new Map<number, number>();
  for (const { poleId } of stops.slice(1)) {
    const target = nodeOfPole.get(poleId)!;
    if (joined.has(target)) continue;
    // Fewest new poles from any node of the network so far; ties go to the lower node, so the answer is the same every time.
    const cost = new Float64Array(nodes.length).fill(Infinity);
    const from = new Int32Array(nodes.length).fill(-1);
    const done = new Uint8Array(nodes.length);
    const heap: Array<[number, number]> = [];
    const push = (entry: [number, number]) => {
      heap.push(entry);
      for (let i = heap.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;
        if (heap[parent]![0] < entry[0] || (heap[parent]![0] === entry[0] && heap[parent]![1] <= entry[1])) break;
        [heap[i], heap[parent]] = [heap[parent]!, heap[i]!];
        i = parent;
      }
    };
    const pop = (): [number, number] => {
      const top = heap[0]!;
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ;) {
          const [l, r] = [2 * i + 1, 2 * i + 2];
          let least = i;
          for (const child of [l, r]) {
            if (child < heap.length && (heap[child]![0] < heap[least]![0] || (heap[child]![0] === heap[least]![0] && heap[child]![1] < heap[least]![1]))) least = child;
          }
          if (least === i) break;
          [heap[i], heap[least]] = [heap[least]!, heap[i]!];
          i = least;
        }
      }
      return top;
    };
    for (const start of [...joined].sort((a, b) => a - b)) {
      cost[start] = 0;
      push([0, start]);
    }
    while (heap.length) {
      const [value, index] = pop();
      if (done[index]) continue;
      done[index] = 1;
      if (index === target) break;
      for (const next of neighbours(index)) {
        if (done[next]) continue;
        const step = value + (nodes[next]!.tile !== undefined && !placedRelay.has(next) ? 1 : 0);
        if (step < cost[next]! || (step === cost[next]! && index < from[next]!)) {
          cost[next] = step;
          from[next] = index;
          push([step, next]);
        }
      }
    }
    if (!done[target]) throw new Error('No way for the red wire of the block cap between two stops of the siding');
    const path: number[] = [];
    for (let at = target; at >= 0 && !joined.has(at); at = from[at]!) path.unshift(at);
    path.unshift(from[path[0]!]!);
    const idOf = (index: number): number => {
      const node = nodes[index]!;
      if (node.id !== undefined) return node.id;
      const known = placedRelay.get(index);
      if (known !== undefined) return known;
      const id = nextId++;
      entities.push({ id, prototypeId: relayPrototypeId, tx: (node.x2 - 1) >> 1, ty: (node.y2 - 1) >> 1, dir: 'N' });
      placedRelay.set(index, id);
      return id;
    };
    const ids = path.map(idOf);
    for (let i = 1; i < ids.length; i++) {
      wires.push([ids[i - 1]!, RED_CIRCUIT_CONNECTOR, ids[i]!, RED_CIRCUIT_CONNECTOR]);
      // A new pole takes copper from the pole before it, or else from the one after it.
      const fresh = (id: number) => [...placedRelay.values()].includes(id) && !(degree.get(id) ?? 0);
      for (const [pole, other] of [[ids[i]!, ids[i - 1]!], [ids[i - 1]!, ids[i]!]] as const) {
        if (!fresh(pole) || (degree.get(other) ?? 0) >= MAX_POLE_CONNECTIONS) continue;
        powerConnections.push([other, pole]);
        for (const id of [pole, other]) degree.set(id, (degree.get(id) ?? 0) + 1);
      }
    }
    for (const index of path) joined.add(index);
  }
  if ([...placedRelay.values()].some((id) => !(degree.get(id) ?? 0))) throw new Error('A pole of the block cap has no copper wire within reach');
  return wires;
}

/** Copper wires of one pole in Factorio 2.0. */
const MAX_POLE_CONNECTIONS = 5;
