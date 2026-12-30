import type { CardinalDir, PlacedEntity, PortSpec } from '@fbs/ir';

/**
 * Port manifolds inside a cell block. A block of several rows or stacks has a port for every row belt; here the
 * identical ports of one side are reduced to the limit `⌈flow / throughput⌉`. New columns grow outwards past the
 * outermost entity of the block, in this order:
 * 1. product: pairs of ports are merged by a T-junction onto one belt (each port lands on its own lane);
 * 2. raw material: a comb, with a vertical feed from the top or bottom edge of the block; before every row (except the
 *    last) a splitter branches part off into the row;
 * 3. fluid: a column of pipes with underground sections between the pipe rows, one port.
 * The connection of a new column to the block edge steps over the inner columns by an underground belt or pipe (one end
 * of the tunnel in a spacer column, the other in place of the outermost tile of the block). Manifolds are part of the
 * block area. What does not fit stays as it was, and the port limit check reports it.
 */

export interface ManifoldBoard {
  entities: PlacedEntity[];
  occupied: Map<string, PlacedEntity>;
  nextId: () => number;
}

export interface ManifoldIds {
  belt: string;
  underground: string;
  undergroundRange: number;
  splitter: string;
  pipe: string;
  undergroundPipe: string;
  undergroundPipeRange: number;
  laneCapacity: number;
  beltCapacity: number;
}

const key = (x: number, y: number) => `${x},${y}`;

/** The port limit of a resource: solids `⌈flow / belt⌉`, the product of a pair of mirrored rows up to 2, fluid 1. */
export function portLimit(port: PortSpec, totalRate: number, beltCapacity: number, mirroredOutputs: boolean, direction: 'in' | 'out'): number {
  if (port.isFluid) return 1;
  const belts = Math.max(1, Math.ceil(totalRate / beltCapacity - 1e-9));
  return direction === 'out' && mirroredOutputs ? Math.max(2, belts) : belts;
}

interface Planned {
  id: string;
  x: number;
  y: number;
  dir: CardinalDir;
  extra?: Partial<PlacedEntity>;
  tiles?: Array<[number, number]>;
  /** Replace the existing entity on this tile (the outermost tile of the block becomes a tunnel end). */
  replace?: boolean;
}

/**
 * Reduces the ports of both sides to the limits. `width`, `height` are the current block dimensions (columns
 * `0…width-1`). Comb ports become ports of the top or bottom edge with `offsetTile` in current coordinates.
 */
export function routePorts(
  board: ManifoldBoard, ids: ManifoldIds, ports: { inputs: PortSpec[]; outputs: PortSpec[] },
  width: number, height: number, limitOf: (port: PortSpec, direction: 'in' | 'out') => number
): { failed: string[] } {
  const failed: string[] = [];
  // A comb may start its feed two rows beyond the block edge (the block then grows, and that counts in the area).
  const free = (x: number, y: number) => y >= -2 && y < height + 2 && !board.occupied.has(key(x, y));
  /** Places all planned entities or none. */
  const commit = (plan: readonly Planned[]): boolean => {
    const seen = new Set<string>();
    for (const item of plan) {
      for (const [x, y] of item.tiles ?? [[item.x, item.y]]) {
        if ((!item.replace && !free(x, y)) || seen.has(key(x, y))) return false;
        seen.add(key(x, y));
      }
    }
    for (const item of plan) {
      if (item.replace) {
        const old = board.occupied.get(key(item.x, item.y));
        if (old) {
          board.entities.splice(board.entities.indexOf(old), 1);
          board.occupied.delete(key(item.x, item.y));
        }
      }
      const entity: PlacedEntity = { id: board.nextId(), prototypeId: item.id, tx: item.x, ty: item.y, dir: item.dir, ...item.extra };
      for (const [x, y] of item.tiles ?? [[item.x, item.y]]) board.occupied.set(key(x, y), entity);
      board.entities.push(entity);
    }
    return true;
  };

  for (const side of ['left', 'right'] as const) {
    const out = side === 'left' ? -1 : 1;
    const inward: CardinalDir = side === 'left' ? 'E' : 'W';
    const outward: CardinalDir = side === 'left' ? 'W' : 'E';
    const edge = side === 'left' ? 0 : width - 1;
    let extreme = edge;
    for (const tile of board.occupied.keys()) {
      const x = Number(tile.slice(0, tile.indexOf(',')));
      if (x * out > extreme * out) extreme = x;
    }
    let next = extreme + out;
    const list = (direction: 'in' | 'out') => (direction === 'in' ? ports.inputs : ports.outputs);
    const groups = (direction: 'in' | 'out', fluid: boolean) => {
      const byResource = new Map<string, PortSpec[]>();
      for (const port of list(direction)) {
        if (port.side !== side || port.offsetTile === undefined || port.isFluid !== fluid) continue;
        byResource.set(port.itemId, [...(byResource.get(port.itemId) ?? []), port]);
      }
      return [...byResource.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, group]) => group.sort((a, b) => a.offsetTile! - b.offsetTile!));
    };
    const total = (direction: 'in' | 'out', port: PortSpec) =>
      list(direction).filter((other) => other.itemId === port.itemId && other.isFluid === port.isFluid).length;
    const swap = (direction: 'in' | 'out', merged: readonly PortSpec[], port: PortSpec) => {
      const target = list(direction);
      for (const old of merged) target.splice(target.indexOf(old), 1);
      target.push(port);
    };

    /**
     * A path along row `y` between column `column` (exclusive) and the outermost block tile `edge` (exclusive). Free tiles
     * are ordinary belts (pipes), each occupied stretch is a separate tunnel: the entrance on the last free tile before
     * it, the exit on the first one after it. If a stretch reaches the block edge, the outermost block tile becomes the
     * tunnel end. `flow`: `in` is flow from the column to the block, `out` from the block to the column.
     */
    const bridge = (y: number, column: number, flow: 'in' | 'out', fluid: boolean): Planned[] | undefined => {
      const xs: number[] = [];
      for (let x = column - out; x !== edge; x -= out) xs.push(x);
      const dir = flow === 'in' ? inward : outward;
      const range = fluid ? ids.undergroundPipeRange : ids.undergroundRange;
      const plan: Planned[] = [];
      const surface = (x: number): Planned => fluid ? { id: ids.pipe, x, y, dir: 'N' } : { id: ids.belt, x, y, dir };
      // Tunnel end on tile `x`; `towardColumn` tells whether it is the end on the column side.
      const end = (x: number, towardColumn: boolean, replace = false): Planned => {
        if (fluid) return { id: ids.undergroundPipe, x, y, dir: towardColumn ? outward : inward, ...(replace && { replace }) };
        const upstream = (flow === 'in') === towardColumn;
        return { id: ids.underground, x, y, dir, extra: { undergroundType: upstream ? 'input' : 'output' }, ...(replace && { replace }) };
      };
      let index = 0;
      while (index < xs.length) {
        if (free(xs[index]!, y)) {
          plan.push(surface(xs[index]!));
          index++;
          continue;
        }
        if (index === 0) return undefined;
        let stop = index;
        while (stop < xs.length && !free(xs[stop]!, y)) stop++;
        // The tile before the stretch is already planned as a surface one: it becomes the tunnel entrance.
        const before = plan.pop()!;
        let after: Planned;
        if (stop < xs.length) {
          after = end(xs[stop]!, false);
        } else {
          const blockTile = board.occupied.get(key(edge, y));
          if (!blockTile || (!fluid && blockTile.dir !== dir)) return undefined;
          after = end(edge, false, true);
        }
        if (Math.abs(after.x - before.x) - 1 > range) return undefined;
        plan.push(end(before.x, true), after);
        index = stop + 1;
      }
      return plan;
    };

    // 1. Product: pairs of adjacent ports by a T-junction in one new column (if needed, after a spacer column).
    for (const group of groups('out', false)) {
      let excess = total('out', group[0]!) - limitOf(group[0]!, 'out');
      if (excess <= 0 || group.length < 2) continue;
      for (const spacer of [0, 1]) {
        const x = next + spacer * out;
        let used = false;
        for (let index = 0; excess > 0 && index + 1 < group.length; index++) {
          const upper = group[index]!, lower = group[index + 1]!;
          if (!list('out').includes(upper) || !list('out').includes(lower)) continue;
          const yu = upper.offsetTile!, yl = lower.offsetTile!;
          const mid = Math.floor((yu + yl) / 2);
          if (mid <= yu || upper.ratePerSec > ids.laneCapacity + 1e-9 || lower.ratePerSec > ids.laneCapacity + 1e-9) continue;
          const upperBridge = bridge(yu, x, 'out', false);
          const lowerBridge = bridge(yl, x, 'out', false);
          // The junction row next to the column cannot run a belt towards the junction: the junction would then have an input from behind.
          const behind = board.occupied.get(key(x - out, mid));
          if (!upperBridge || !lowerBridge || (behind && behind.dir === outward)) continue;
          const plan: Planned[] = [...upperBridge, ...lowerBridge, { id: ids.belt, x, y: yu, dir: 'S' }, { id: ids.belt, x, y: yl, dir: 'N' }];
          for (let y = yu + 1; y < mid; y++) plan.push({ id: ids.belt, x, y, dir: 'S' });
          for (let y = yl - 1; y > mid; y--) plan.push({ id: ids.belt, x, y, dir: 'N' });
          plan.push({ id: ids.belt, x, y: mid, dir: outward });
          if (!commit(plan)) continue;
          swap('out', [upper, lower], { ...upper, id: `${upper.id}-m${mid}`, offsetTile: mid, ratePerSec: upper.ratePerSec + lower.ratePerSec });
          used = true;
          excess--;
          index++;
        }
        if (used) next = x + out;
        if (excess <= 0) break;
      }
      if (excess > 0) failed.push(`output ${group[0]!.itemId} on ${side}`);
    }

    // 2. Raw material: a comb with a port on the top or bottom edge.
    for (const group of groups('in', false)) {
      const limit = limitOf(group[0]!, 'in');
      const excess = total('in', group[0]!) - limit;
      if (excess <= 0 || group.length < 2) continue;
      const chunks = Math.max(1, group.length - excess);
      const size = Math.ceil(group.length / chunks);
      let placedAll = true;
      for (let start = 0; start < group.length; start += size) {
        const members = group.slice(start, start + size);
        if (members.length < 2) continue;
        const sum = members.reduce((acc, port) => acc + port.ratePerSec, 0);
        if (sum > ids.beltCapacity + 1e-9) {
          placedAll = false;
          continue;
        }
        let merged: PortSpec | undefined;
        for (const spacer of [0, 1]) {
          const branch = next + spacer * out;
          const feed = branch + out;
          const plan = comb(ids, members.map(({ offsetTile }) => offsetTile!), branch, feed, inward, height, free,
            (y) => bridge(y, branch, 'in', false));
          if (!plan || !commit(plan.items)) continue;
          merged = { ...members[0]!, id: `${members[0]!.id}-c${feed}`, side: plan.portSide, offsetTile: feed, ratePerSec: sum };
          next = feed + out;
          break;
        }
        if (!merged) {
          placedAll = false;
          continue;
        }
        swap('in', members, merged);
      }
      if (!placedAll) failed.push(`input ${group[0]!.itemId} on ${side}`);
    }

    // 3. Fluids: a column of pipes; the port is on the first pipe row, in the column itself (it is the outermost).
    for (const group of groups('in', true)) {
      if (group.length < 2 || total('in', group[0]!) <= limitOf(group[0]!, 'in')) continue;
      let done = false;
      for (const spacer of [0, 1]) {
        const x = next + spacer * out;
        const ys = group.map(({ offsetTile }) => offsetTile!);
        const plan: Planned[] = [];
        let ok = true;
        for (const y of ys) {
          const link = bridge(y, x, 'in', true);
          if (!link) ok = false;
          else plan.push(...link, { id: ids.pipe, x, y, dir: 'N' });
        }
        for (let index = 0; ok && index + 1 < ys.length; index++) plan.push(...tunnelPipe(ids, x, ys[index]! + 1, ys[index + 1]! - 1));
        if (!ok || !commit(plan)) continue;
        const sum = group.reduce((acc, port) => acc + port.ratePerSec, 0);
        swap('in', group, { ...group[0]!, id: `${group[0]!.id}-m`, ratePerSec: sum });
        next = x + out;
        done = true;
        break;
      }
      if (!done) failed.push(`fluid ${group[0]!.itemId} on ${side}`);
    }

    // 4. Ports of this side left at the block edge are extended to the new edge (with tunnels through the columns).
    const newEdge = next - out;
    if (newEdge * out > extreme * out) {
      for (const direction of ['in', 'out'] as const) {
        for (const port of [...list(direction)]) {
          if (port.side !== side || port.offsetTile === undefined) continue;
          const y = port.offsetTile;
          if (!board.occupied.has(key(edge, y)) || board.occupied.has(key(newEdge, y))) continue;
          // A port is extended from the edge outwards: the flow of an input is towards the block, of an output away from it.
          const plan = bridge(y, newEdge + out, direction, port.isFluid);
          if (!plan || !commit(plan)) failed.push(`extend ${port.id}`);
        }
      }
    }
  }
  return { failed };
}

/** A vertical pipe connection in column `x` across rows `from…to`: underground pairs within reach, a single row is a pipe. */
function tunnelPipe(ids: ManifoldIds, x: number, from: number, to: number): Planned[] {
  const plan: Planned[] = [];
  let cursor = from;
  while (cursor <= to) {
    if (cursor === to) {
      plan.push({ id: ids.pipe, x, y: cursor, dir: 'N' });
      break;
    }
    const end = Math.min(to, cursor + ids.undergroundPipeRange);
    // The upper end connects to the surface in the north, the lower one in the south.
    plan.push({ id: ids.undergroundPipe, x, y: cursor, dir: 'N' }, { id: ids.undergroundPipe, x, y: end, dir: 'S' });
    cursor = end + 1;
  }
  return plan;
}

/**
 * A comb: the feed flows along column `feed` from the top (or bottom) edge of the block; before every row except the
 * last, a splitter in columns `feed` and `branch` branches part off into the row, and the last row gets the rest by a
 * turn. Branches from column `branch` reach the block edge through `link`.
 */
function comb(ids: ManifoldIds, rows: number[], branch: number, feed: number, inward: CardinalDir, height: number,
  free: (x: number, y: number) => boolean, link: (y: number) => Planned[] | undefined
): { items: Planned[]; portSide: PortSpec['side'] } | undefined {
  // First a port on the block edge (the block does not grow), only then beyond the edge.
  for (const [flow, beyond] of [['S', false], ['N', false], ['S', true], ['N', true]] as const) {
    const ordered = flow === 'S' ? rows : [...rows].reverse();
    const step = flow === 'S' ? 1 : -1;
    // Before the first branch a row for the splitter is needed.
    const edge = flow === 'S' ? 0 : height - 1;
    const needed = ordered[0]! - 2 * step;
    const fits = flow === 'S' ? needed >= edge : needed <= edge;
    if (fits === beyond) continue;
    const start = beyond ? needed : edge;
    // A splitter stands on the row before a branch, so branches (except the last) cannot be adjacent.
    if (ordered.slice(0, -1).some((y, index) => index > 0 && Math.abs(y - ordered[index - 1]!) < 2)) return undefined;
    const items: Planned[] = [];
    const last = ordered.at(-1)!;
    for (let y = start; y !== last + step; y += step) {
      const beforeTap = ordered.indexOf(y + step);
      if (y === last) {
        items.push({ id: ids.belt, x: feed, y, dir: inward }, { id: ids.belt, x: branch, y, dir: inward });
      } else if (beforeTap >= 0 && beforeTap < ordered.length - 1) {
        items.push({ id: ids.splitter, x: Math.min(feed, branch), y, dir: flow, tiles: [[feed, y], [branch, y]] });
      } else if (ordered.includes(y)) {
        items.push({ id: ids.belt, x: feed, y, dir: flow }, { id: ids.belt, x: branch, y, dir: inward });
      } else {
        items.push({ id: ids.belt, x: feed, y, dir: flow });
      }
    }
    const links = ordered.map((y) => link(y));
    if (links.some((item) => !item)) continue;
    if (!items.every(({ tiles, x, y }) => (tiles ?? [[x, y]]).every(([tx, ty]) => free(tx, ty)))) continue;
    return { items: [...items, ...links.flat() as Planned[]], portSide: flow === 'S' ? 'top' : 'bottom' };
  }
  return undefined;
}
