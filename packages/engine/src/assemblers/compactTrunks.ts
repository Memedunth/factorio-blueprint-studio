import type { BlockPort, CardinalDir } from '@fbs/ir';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import type { CompactCorridor, Mouth, NetRequest } from './compactCorridor.js';
import type { Point } from './compactFloorplan.js';
import { directions, distance, move } from './compactSearch.js';

const epsilon = 1e-7;
/** A consumer joins a shared trunk when it needs at most this share of one belt. */
export const trunkShare = 0.25;
const maxTaps = 10;

export interface TrunkConsumer<T> {
  endpoint: T;
  port: BlockPort;
  rate: number;
}

/**
 * Greedy deterministic chaining of low-rate consumers of one raw resource. A chain starts at the consumer closest
 * to the factory edge it faces and grows by nearest neighbour while the summed rate fits one belt of the chosen tier.
 */
export function chainConsumers<T>(consumers: ReadonlyArray<TrunkConsumer<T>>, capacity: number,
  size: { width: number; height: number }): Array<Array<TrunkConsumer<T>>> {
  const edge = ({ tx, ty, side }: BlockPort) =>
    side === 'N' ? ty : side === 'S' ? size.height - 1 - ty : side === 'W' ? tx : size.width - 1 - tx;
  const order = (a: TrunkConsumer<T>, b: TrunkConsumer<T>) => a.port.ty - b.port.ty || a.port.tx - b.port.tx
    || a.port.id.localeCompare(b.port.id);
  const pending = [...consumers].sort(order);
  const chains: Array<Array<TrunkConsumer<T>>> = [];
  while (pending.length) {
    const first = pending.reduce((best, item) => edge(item.port) < edge(best.port) ? item : best);
    pending.splice(pending.indexOf(first), 1);
    const chain = [first];
    let total = first.rate;
    for (;;) {
      const last = chain.at(-1)!;
      const next = pending.filter(({ rate }) => total + rate <= capacity + epsilon)
        .reduce<TrunkConsumer<T> | undefined>((best, item) => !best
          || distance(item.port, last.port) < distance(best.port, last.port) ? item : best, undefined);
      if (!next || chain.length >= maxTaps) break;
      pending.splice(pending.indexOf(next), 1);
      chain.push(next);
      total += next.rate;
    }
    chains.push(chain);
  }
  return chains;
}

export interface Tap {
  /** Mouths of the two splitter input lanes; the incoming trunk segment ends in either of them. */
  inputs: Mouth[];
  /** Splitter output lane that continues the trunk. */
  through: Mouth;
}

const turnLeft = (dir: CardinalDir) => directions[(directions.indexOf(dir) + 3) % 4]!;
const turnRight = (dir: CardinalDir) => directions[(directions.indexOf(dir) + 1) % 4]!;

/**
 * Places a splitter tap in front of a consumer port: one output runs straight into the port, the other continues
 * the shared trunk. The splitter sits 1–4 tiles out from the port mouth so neighbouring port mouths stay free.
 */
export function placeTap(corridor: CompactCorridor, port: BlockPort, consumer: object, trunk: object,
  resource: string, splitter: string, belt: string, flip: boolean, priority = true): Tap | undefined {
  const outward = port.side;
  const inward = oppositeDirection[outward];
  const mouth = move(port, outward);
  const sides = flip ? [turnRight(inward), turnLeft(inward)] : [turnLeft(inward), turnRight(inward)];
  for (const depth of [2, 3, 1, 4]) for (const side of sides) {
    const lane = move(mouth, outward, depth);
    const branch = move(lane, side);
    const stem = Array.from({ length: depth }, (_, index) => move(mouth, outward, index));
    const through = move(branch, inward);
    const inputs = [move(lane, outward), move(branch, outward)].filter((point) => corridor.free(point));
    const tiles: Point[] = [lane, branch, ...stem.slice(1), through];
    if (!inputs.length || !corridor.claimable(mouth, consumer)) continue;
    if (!tiles.every((point) => corridor.inside(point, 1) && corridor.free(point))) continue;
    if ([...tiles, mouth, ...inputs].some((point) => corridor.hasBlockBeltOpening(point))) continue;
    corridor.release(mouth, consumer);
    for (const point of stem) corridor.putBelt({ ...point, prototypeId: belt, dir: inward }, resource);
    // The consumer lane has output priority: it takes exactly what it pulls and the trunk carries the rest on.
    // Without priority (ports of one block) the two outputs share by back pressure.
    corridor.putBelt({ tx: Math.min(lane.tx, branch.tx), ty: Math.min(lane.ty, branch.ty), prototypeId: splitter, dir: inward,
      ...(priority && { splitterOutputPriority: side === turnLeft(inward) ? 'right' : 'left' as const }) }, resource);
    for (const point of [...inputs, through]) corridor.reserve(point, trunk);
    const mouths = (point: Point) => ({ ...point, direction: inward });
    return {
      inputs: inputs.map((point) => mouths(sameLane(point, lane, outward) ? lane : branch)),
      through: mouths(branch)
    };
  }
  return undefined;
}

const sameLane = (input: Point, lane: Point, outward: CardinalDir) => {
  const behind = move(lane, outward);
  return input.tx === behind.tx && input.ty === behind.ty;
};

export interface TrunkPlan {
  owner: object;
  resource: string;
  source: Mouth;
  taps: Tap[];
  /** Owner and mouth of the last consumer, fed directly by the final segment. */
  last: { owner: object; mouth: Mouth };
}

/** Prepares each trunk segment: perimeter → first tap → … → last consumer. Segments are ripable nets. */
export function trunkRequests(trunks: readonly TrunkPlan[], corridor?: CompactCorridor): NetRequest[] {
  const requests: NetRequest[] = [];
  for (const [index, trunk] of trunks.entries()) {
    const first = requests.length;
    let source = trunk.source;
    const group = `trunk:${trunk.resource}:${index}`;
    for (const tap of trunk.taps) {
      requests.push({ order: index, kind: 'item', resource: trunk.resource, sources: [source], targets: tap.inputs,
        owners: [trunk.owner], group, ripable: true });
      source = tap.through;
    }
    requests.push({ order: index, kind: 'item', resource: trunk.resource, sources: [source],
      targets: [trunk.last.mouth], owners: [trunk.owner, trunk.last.owner], group, ripable: true });
    corridor?.reserveEscape(trunk.source, trunk.source.direction, 2, requests[first]!);
  }
  return requests;
}
