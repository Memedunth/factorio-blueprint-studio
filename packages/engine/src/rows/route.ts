import { channelFrame, channelHeight, placeBeaconRows } from './beaconRows.js';
import { ChannelLimitError, newChannelSolver } from './channel.js';
import type { ArmPin, ChannelBackend, ChannelSolution, Link, Segment, Stub } from './channel.js';
import { fluidPinAt } from './model.js';
import type { MachineKind, RowProblem } from './model.js';

/** Placement: order of units in rows, 180° machine rotation, margins left and right. */
export interface Placement {
  rows: number[][];
  /** `S` by machine ID. */
  flipped: boolean[];
  /** A direct insertion pair is mirrored (consumer on the left). */
  swapped: boolean[];
  padLeft: number;
  padRight: number;
  /**
   * Empty columns before a unit (by its ID), 0–2: room for a pole or a crossing. A beacon reaches three tiles, so the
   * machine stays within it, and a foreign beacon only gets farther from it.
   */
  gaps?: readonly number[];
  /** Numbers of the beacon rows in `rows` (the rows themselves are empty); only for a problem with `RowProblem.beaconRows`. */
  beaconRows?: readonly number[];
}

export interface PlacedMachine {
  machine: number;
  row: number;
  x: number;
  /** Offset from the row top: a machine lower than the row is pressed against one of its sides. */
  dy: number;
}

export interface Geometry {
  width: number;
  machines: PlacedMachine[];
  rowHeights: number[];
  beacons: Array<{ row: number; x: number }>;
  directs: Array<{ row: number; x: number; unit: number }>;
  /** Row columns without machines: underground crossings between channels pass here. */
  free: boolean[][];
  rowEnds: number[];
  /** Row → whether it is a beacon row. Its beacons are placed after the paths (`placeBeaconRows`), so all columns are free in `free`. */
  bands?: readonly boolean[];
}

export interface UndergroundReach {
  belt: number;
  pipe: number;
}

/** A beacon stands between two machines; every machine sees exactly one. A direct insertion pair has a beacon on each side. */
export function placeRows(problem: RowProblem, placement: Placement): Geometry {
  const { width: beaconWidth, height: beaconHeight } = problem.beaconSize;
  const machines: PlacedMachine[] = new Array(problem.machines.length);
  const beacons: Geometry['beacons'] = [];
  const directs: Geometry['directs'] = [];
  const rowHeights: number[] = [];
  const rowEnds: number[] = [];
  const occupied: Array<Array<[number, number]>> = [];
  const bands = problem.beaconRows && placement.rows.map((_, row) => !!placement.beaconRows?.includes(row));
  placement.rows.forEach((units, row) => {
    const inline = bands ? !!problem.beaconRows!.inline && !bands[row - 1] && !bands[row] && !bands[row + 1] : !problem.beaconless;
    // A row is not lower than a beacon: the beacon stands in it between the machines.
    const height = Math.max(inline || bands?.[row] ? beaconHeight : 0, ...units.map((id) => problem.units[id]!.height));
    rowHeights.push(height);
    const spans: Array<[number, number]> = [];
    let x = placement.padLeft;
    let tail: 'start' | 'beaconed' | 'machine' = 'start';
    const beacon = () => {
      if (!inline) return;
      beacons.push({ row, x });
      x += beaconWidth;
      tail = 'beaconed';
    };
    for (const id of units) {
      const unit = problem.units[id]!;
      x += placement.gaps?.[id] ?? 0;
      const served: boolean = (tail as string) === 'beaconed';
      if (unit.direct && !served) {
        if ((tail as string) === 'machine' && inline) x += beaconWidth;
        beacon();
      }
      const ordered = placement.swapped[id] ? [...unit.machines].reverse() : unit.machines;
      for (const [index, machineId] of ordered.entries()) {
        const { kind } = problem.machines[machineId]!;
        if (index) {
          directs.push({ row, x, unit: id });
          x++;
        }
        // In a taller row a machine stands on the side its fluid ports face (or `flipped`).
        machines[machineId] = { machine: machineId, row, x, dy: placement.flipped[machineId] ? height - kind.height : 0 };
        spans.push([x, x + kind.width - 1]);
        x += kind.width;
      }
      tail = 'machine';
      if (unit.direct || !served) beacon();
    }
    rowEnds.push(x);
    occupied.push(spans);
  });
  const width = Math.max(...rowEnds) + placement.padRight;
  const free = occupied.map((spans) => {
    const line = new Array<boolean>(width).fill(true);
    for (const [from, to] of spans) for (let x = from; x <= to; x++) line[x] = false;
    return line;
  });
  return { width, machines, rowHeights, beacons, directs, free, rowEnds, ...(bands && { bands }) };
}

/** Without ports (`lo > hi`): a channel the net only crosses on the way to a farther row. */
export interface Visit {
  channel: number;
  dir: 1 | -1;
  pins: Array<{ machine: number; side: 'top' | 'bottom' }>;
  lo: number;
  hi: number;
  /** Which free column by proximity the crossing after these visits takes (by default the nearest, 0). */
  shift?: number;
}

export interface Path {
  visits: Visit[];
  length: number;
}

interface Cluster {
  row: number;
  role: 'in' | 'out';
  pins: Array<{ machine: number; x: number; end: number; flows: readonly number[] }>;
  /** Faces an inserter reaches from: a machine lower than its row is accessible from one side only. */
  sides: Array<'top' | 'bottom'>;
}

const epsilon = 1e-6;
const keepPaths = 16;
/** This many of them have the same face choice: the rest must take machines from other sides. */
const keepPerFaces = 2;
/** Length of a crossing to another track of the same channel and of a crossing into a neighbouring one. */
const linkLength = 3;
const crossingLength = 6;
/** Cost of a beacon a machine lacks, in tracks: a layout with it is not solvable. In a row with own beacons an extra beacon costs more. */
const shortTracks = 1.5;
const inlineShortTracks = 4;
/** A belt may cross this many channels at once without stopping at ports. */
export const maxStep = 3;

/**
 * A consumer with more producers further down the belt takes from the flow riding past: no queue builds up to it. Stand
 * (`chemical-pack-red-compact`, 36×36): a long-handed inserter catches 0.72 of 1.43 items/s at a nominal 1.18/s. So at
 * least three times what such a consumer takes must flow past it.
 */
export const passingShare = 3;

/** A channel pass with all ports of one or both of its faces; for each direction, whether the downstream flow suffices. */
interface Sweep {
  channel: number;
  pins: Visit['pins'];
  lo: number;
  hi: number;
  /** Largest downstream shortfall and total flow change, for each item of the net. */
  dip: Record<1 | -1, number[]>;
  /** The same when there are more producers further downstream: no queue reaches these consumers (`passingShare`). */
  passing: Record<1 | -1, number[]>;
  /** Number of producer machines in the pass. */
  producers: number;
  net: number[];
  /** Producer flow when moving right: item → [lane 0, lane 1]. */
  lanes: Array<[number, number]>;
}

function sweepOf(channel: number, parts: ReadonlyArray<{ side: 'top' | 'bottom'; clusters: readonly Cluster[] }>, items: number): Sweep {
  const pins = parts.flatMap(({ side, clusters }) => clusters.flatMap((cluster) => cluster.pins.map((pin) => ({ ...pin, side, role: cluster.role }))));
  const every = <T>(read: (item: number) => T) => Array.from({ length: items }, (_, item) => read(item));
  const dip = (dir: 1 | -1, producersAfter: boolean) => {
    const sorted = [...pins].sort((x, y) => dir * (x.x - y.x) || (x.role === y.role ? 0 : x.role === 'out' ? -1 : 1));
    return every((item) => {
      let last = producersAfter ? sorted.length : -1;
      if (!producersAfter) sorted.forEach(({ role, flows }, index) => {
        if (role === 'out' && flows[item]!) last = index;
      });
      let level = 0;
      let low = 0;
      for (const [index, { role, flows }] of sorted.entries()) {
        const flow = flows[item]!;
        if (role === 'out') level += flow;
        else {
          low = Math.min(low, level - (index < last ? passingShare : 1) * flow);
          level -= flow;
        }
      }
      return low;
    });
  };
  return {
    channel, pins: pins.map(({ machine, side }) => ({ machine, side })), lo: Math.min(...pins.map(({ x }) => x)), hi: Math.max(...pins.map(({ end }) => end)),
    dip: { 1: dip(1, false), [-1]: dip(-1, false) } as Sweep['dip'],
    passing: { 1: dip(1, true), [-1]: dip(-1, true) } as Sweep['dip'],
    producers: pins.filter(({ role }) => role === 'out').length,
    net: every((item) => pins.reduce((sum, { role, flows }) => sum + (role === 'out' ? flows[item]! : -flows[item]!), 0)),
    lanes: every((item) => {
      const lanes: [number, number] = [0, 0];
      for (const { side, role, flows } of pins) if (role === 'out') lanes[side === 'top' ? 1 : 0] += flows[item]!;
      return lanes;
    })
  };
}

/** Direction choices (`fitting`) where the pass with this number goes west; a path has at most this many passes. */
const runsWest = [0xaaaaaaaa, 0xcccccccc, 0xf0f0f0f0, 0xff00ff00, 0xffff0000];

/**
 * Paths of a solid net: one belt without splitters goes around the producers, then the consumers. A visit is a pass
 * through one channel in one direction; between channels the belt goes under a row, within one channel to another track.
 * The `keepPaths` shortest remain; ones longer than the worst of them are dropped while still incomplete.
 */
function beltPaths(clusters: readonly Cluster[], net: { fromOutside: boolean; toOutside: boolean; partner?: string; side?: 'W' | 'E' }, width: number, laneRate: number): Path[] {
  // Port side (workshop port plan): an input from outside on `W` goes right, an output on `W` left.
  const enterDir = net.side === undefined ? undefined : net.side === 'W' ? 1 : -1;
  const leaveDir = net.side === undefined ? undefined : net.side === 'W' ? -1 : 1;
  const paths: Path[] = [];
  const items = net.partner === undefined ? 1 : 2;
  const producers = clusters.reduce((sum, { role, pins }) => sum + (role === 'out' ? pins.length : 0), 0);
  const sweeps = new Map<number, Sweep>();
  const faces = new Array<'top' | 'bottom'>(clusters.length);
  // Face variants: those with fewer channels first.
  const choices: number[] = [];
  for (let mask = 0; mask < 1 << clusters.length; mask++) {
    if (clusters.every(({ sides }, index) => sides.includes((mask >> index) & 1 ? 'bottom' : 'top'))) choices.push(mask);
  }
  const channelsOf = (mask: number) => new Set(clusters.map(({ row }, index) => row + ((mask >> index) & 1))).size;
  choices.sort((x, y) => channelsOf(x) - channelsOf(y) || x - y);
  const sweepFor = (channel: number, members: number, mask: number): Sweep => {
    // The key is the set of port groups and their faces; the channel follows from it.
    const key = members * 4096 + (mask & members);
    let known = sweeps.get(key);
    if (!known) {
      const own = clusters.flatMap((cluster, index) => ((members >> index) & 1 ? [{ side: faces[index] === 'bottom' ? 'top' as const : 'bottom' as const, clusters: [cluster] }] : []));
      known = sweepOf(channel, own, items);
      sweeps.set(key, known);
    }
    return known;
  };
  // The shortest paths of the current face choice; they go into the common list after all its orders.
  let own: Path[] = [];
  const worst = () => Math.min(own.length < keepPerFaces ? Infinity : own[own.length - 1]!.length,
    paths.length < keepPaths ? Infinity : paths[paths.length - 1]!.length);
  const insert = (list: Path[], path: Path, limit: number) => {
    const at = list.findIndex((other) => other.length > path.length);
    list.splice(at < 0 ? list.length : at, 0, path);
    if (list.length > limit) list.pop();
  };

  /** From the last port of a pass to the blueprint edge. */
  const east = ({ hi }: Sweep) => width - 1 - hi;
  /**
   * The smallest length of a path that arrives at pass `index` in column `enter` with length `length`: every pass goes
   * past all its ports, every next one costs the way to it, and the last one perhaps also to the edge. Cuts off only what
   * would not make the list.
   */
  const leastLength = (list: readonly Sweep[], used: readonly boolean[], index: number, dir: 1 | -1, length: number, enter: number | undefined) => {
    const sweep = list[index]!;
    let least = length + (enter === undefined ? sweep.hi - sweep.lo : dir === 1 ? sweep.hi - enter : enter - sweep.lo) + 1;
    let out = Infinity;
    for (const [at, other] of list.entries()) {
      if (at === index || used[at]) continue;
      // The first next pass of another channel needs a crossing, the second in the same one perhaps only another track.
      const known = other.channel === sweep.channel || list.some((before, earlier) => earlier < at && earlier !== index && !used[earlier] && before.channel === other.channel);
      least += other.hi - other.lo + 2 + (known ? linkLength : crossingLength);
      if (leaveDir !== -1) out = Math.min(out, east(other));
      if (leaveDir !== 1) out = Math.min(out, other.lo);
    }
    if (!net.toOutside) return least;
    return least + (out < Infinity ? out : dir === 1 ? east(sweep) : sweep.lo);
  };
  const extents = clusters.map(({ pins }) => [Math.min(...pins.map(({ x }) => x)), Math.max(...pins.map(({ end }) => end))] as const);
  /** Smallest length of a pass past the ports of the `members` groups, including the way to it. */
  const spanOf = (members: number) => {
    let [lo, hi] = [Infinity, -Infinity];
    extents.forEach(([from, to], index) => {
      if ((members >> index) & 1) [lo, hi] = [Math.min(lo, from), Math.max(hi, to)];
    });
    return hi - lo + 2;
  };

  /**
   * Pass directions at which the flow of all producers fits the lanes and no lane carries both items: bit `v` is the
   * choice where every pass `i` with bit `i` set goes west. Flow only grows along a belt, so with other directions the
   * order fails anyway.
   */
  const fitting = (list: readonly Sweep[]) => {
    let ways = 0;
    for (let choice = 0; choice < 1 << list.length; choice++) {
      // `a` and `b` are items, `0` and `1` are lanes.
      let [a0, a1, b0, b1] = [0, 0, 0, 0];
      list.forEach(({ lanes }, index) => {
        const west = (choice >> index) & 1;
        a0 += lanes[0]![west]!;
        a1 += lanes[0]![1 - west]!;
        b0 += lanes[1]?.[west] ?? 0;
        b1 += lanes[1]?.[1 - west] ?? 0;
      });
      if (!((a0 > epsilon && b0 > epsilon) || (a1 > epsilon && b1 > epsilon) || Math.max(a0, a1, b0, b1) > laneRate + epsilon)) ways |= 1 << choice;
    }
    return ways;
  };

  const order = (list: readonly Sweep[]) => {
    const fits = fitting(list);
    if (!fits) return;
    const used = new Array<boolean>(list.length).fill(false);
    const extend = (visits: readonly Visit[], s0: number, s1: number, length: number, at: number | undefined, ways: number, done: number, made: number) => {
      if (done === list.length) {
        const last = visits.at(-1)!;
        if (net.toOutside && leaveDir !== undefined && last.dir !== leaveDir) return;
        const leave = net.toOutside ? (last.dir === 1 ? width - 1 : 0) : last.dir === 1 ? last.hi : last.lo;
        const total = length + Math.abs(leave - (at ?? (last.dir === 1 ? last.lo : last.hi))) + 1;
        if (total < worst()) insert(own, { visits: [...visits], length: total }, keepPerFaces);
        return;
      }
      for (const [index, sweep] of list.entries()) {
        if (used[index]) continue;
        const last = visits.at(-1);
        const jump = last ? Math.abs(last.channel - sweep.channel) : 0;
        if (jump > maxStep) continue;
        for (const dir of [1, -1] as const) {
          if (!last && net.fromOutside && enterDir !== undefined && dir !== enterDir) continue;
          // Whether all producers of the net are already behind or in this pass.
          const dip = made + sweep.producers < producers && !net.fromOutside ? sweep.passing[dir] : sweep.dip[dir];
          if (s0 + dip[0]! < -1e-4 || (items === 2 && s1 + dip[1]! < -1e-4)) continue;
          const left = ways & (dir === 1 ? ~runsWest[index]! : runsWest[index]!);
          if (!left) continue;
          if (last && jump <= 1 && !linkRange(last, { dir, pins: sweep.pins, lo: sweep.lo, hi: sweep.hi }, width)) continue;
          const visit: Visit = { channel: sweep.channel, dir, pins: sweep.pins, lo: sweep.lo, hi: sweep.hi };
          let next = length;
          let enter: number | undefined = net.fromOutside ? (dir === 1 ? 0 : width - 1) : undefined;
          const passes: Visit[] = [];
          if (last) {
            const step = Math.sign(sweep.channel - last.channel);
            for (let channel = last.channel + step; step && channel !== sweep.channel; channel += step) {
              passes.push({ channel, dir: 1, pins: [], lo: Infinity, hi: -Infinity });
            }
            enter = at;
            let broken = false;
            let before = last;
            for (const entry of [...passes, visit]) {
              const range = linkRange(before, entry, width);
              if (!range) {
                broken = true;
                break;
              }
              const leave = wish(before, range, enter);
              next += Math.abs(leave - (enter ?? (before.dir === 1 ? before.lo : before.hi))) + (before.channel === entry.channel ? linkLength : crossingLength);
              enter = leave;
              before = entry;
            }
            if (broken) continue;
          }
          if (leastLength(list, used, index, dir, next, enter) >= worst()) continue;
          used[index] = true;
          extend([...visits, ...passes, visit], s0 + sweep.net[0]!, s1 + (sweep.net[1] ?? 0), next, enter, left, done + 1, made + sweep.producers);
          used[index] = false;
        }
      }
    };
    const start = net.fromOutside ? Infinity : 0;
    extend([], start, start, 0, undefined, fits, 0, 0);
  };

  for (const mask of choices) {
    const groups = new Map<number, { channel: number; top: number; bottom: number }>();
    clusters.forEach(({ row }, index) => {
      const below = (mask >> index) & 1;
      faces[index] = below ? 'bottom' : 'top';
      const group = groups.get(row + below) ?? { channel: row + below, top: 0, bottom: 0 };
      if (below) group.top |= 1 << index;
      else group.bottom |= 1 << index;
      groups.set(row + below, group);
    });
    if (groups.size > 4) continue;
    // The same limit for the whole face choice: most do not even need the passes.
    const across = [...groups.values()].reduce((sum, { top, bottom }) => {
      const whole = spanOf(top | bottom);
      return sum + crossingLength + (top && bottom ? Math.min(whole, spanOf(top) + spanOf(bottom) + linkLength) : whole);
    }, 0);
    if (across - 1 - crossingLength >= worst()) continue;
    const doubles = [...groups.values()].filter(({ top, bottom }) => top && bottom).map(({ channel }) => channel);
    // In a channel with ports on both sides the belt makes one pass or a separate pass next to each row.
    for (let split = 0; split < 1 << doubles.length; split++) {
      const list = [...groups.values()].flatMap(({ channel, top, bottom }) => {
        const apart = doubles.includes(channel) && (split >> doubles.indexOf(channel)) & 1;
        return apart ? [sweepFor(channel, top, mask), sweepFor(channel, bottom, mask)] : [sweepFor(channel, top | bottom, mask)];
      });
      if (list.length <= runsWest.length) order(list);
    }
    for (const path of own) insert(paths, path, keepPaths);
    own = [];
  }
  return paths;
}

/** Preferred crossing column: right after the last port, and for a crossed channel where the belt entered it. */
function wish(from: Visit, [low, high]: [number, number], at: number | undefined): number {
  if (!from.pins.length) return Math.max(low, Math.min(high, at!));
  return from.dir === 1 ? low : high;
}

/** Columns where the belt may move from one visit to the next: outside the machines of both. */
export function linkRange(from: Pick<Visit, 'dir' | 'pins' | 'lo' | 'hi'>, to: Pick<Visit, 'dir' | 'pins' | 'lo' | 'hi'>, width: number): [number, number] | undefined {
  let low = 0;
  let high = width - 1;
  if (from.pins.length) {
    if (from.dir === 1) low = from.hi + 1;
    else high = from.lo - 1;
  }
  if (to.pins.length) {
    if (to.dir === 1) high = Math.min(high, to.lo - 1);
    else low = Math.max(low, to.hi + 1);
  }
  return low <= high ? [low, high] : undefined;
}

export interface RoutedNet {
  net: number;
  /** Which path is chosen: channels, directions and faces without columns. A neighbouring placement starts from the same choice. */
  choice: string;
  segments: RoutedSegment[];
}

/** A net segment in a channel together with how it connects to its neighbours (for building entities). */
export interface RoutedSegment extends Segment {
  channel: number;
  dir: 1 | -1;
  entry: 'none' | 'edge' | 'up' | 'down' | 'link';
  exit: 'none' | 'edge' | 'up' | 'down' | 'link';
  /** Number in the channel solver (`ChannelBackend`). */
  id?: number;
}

/** A net crossing through a row: column and the segments above and below the row. */
export interface Crossing {
  row: number;
  x: number;
  net: number;
}

export interface Routing {
  geometry: Geometry;
  nets: RoutedNet[];
  channels: Array<{ segments: RoutedSegment[]; links: Link[]; solution: ChannelSolution }>;
  crossings: Crossing[];
  width: number;
  height: number;
  length: number;
  feasible: boolean;
  /** Channels without a solution. */
  blocked: number[];
  /** How many beacons the machines lack in total (`placeBeaconRows`). */
  short?: number;
  cost: number;
  /** Cost before path repair: the search compares drafts of neighbouring placements with it. */
  draft?: number;
}

export const choiceOf = ({ visits }: Path): string => visits.map(({ channel, dir, pins }) =>
  `${channel}${dir === 1 ? 'E' : 'W'}${pins.some(({ side }) => side === 'top') ? 't' : ''}${pins.some(({ side }) => side === 'bottom') ? 'b' : ''}`).join('|');

export class Columns {
  private readonly taken: Array<Set<string>>;
  constructor(private readonly geometry: Geometry, rows: number) {
    this.taken = Array.from({ length: rows }, () => new Set());
  }

  /** The free row column nearest to `want` within `[low, high]`; `shift` skips that many nearer ones while further ones exist. */
  pick(row: number, low: number, high: number, want: number, fluid: boolean, shift = 0): number | undefined {
    const free = this.geometry.free[row]!;
    let found: number | undefined;
    let left = shift;
    for (let step = 0; step <= high - low; step++) {
      for (const x of step ? [want - step, want + step] : [want]) {
        if (x < low || x > high || !free[x] || this.taken[row]!.has(`${fluid}:${x}`)) continue;
        found = x;
        if (left-- > 0) continue;
        this.taken[row]!.add(`${fluid}:${x}`);
        return x;
      }
    }
    if (found !== undefined) this.taken[row]!.add(`${fluid}:${found}`);
    return found;
  }

  release(row: number, x: number, fluid: boolean) {
    this.taken[row]!.delete(`${fluid}:${x}`);
  }
}

/** How many tracks a segment with no room in a channel costs. */
const droppedTracks = 7;
/** The same for a net that got no path at all. */
const missingTracks = 14;
const repairPasses = 1;
const maxTracks = 9;
/** Node limit per channel during placement search; a cut-off channel counts as unsolvable. */
const nodeLimit = 400;

export class RowRouter {
  private readonly pathCache = new Map<string, Path[]>();
  private solver: ChannelBackend;
  private readonly channelCache = new Map<string, ChannelSolution | null>();
  readonly pinsByNet: Array<{ solids: Array<{ machine: number; role: 'in' | 'out' }>; fluids: Array<{ machine: number; index: number }> }>;
  /** How many channel problems were solved (cache repeats excluded). */
  solved = 0;
  /** How many of them the node limit cut off. */
  abandoned = 0;

  constructor(readonly problem: RowProblem, private readonly reach: UndergroundReach, private readonly dropped = droppedTracks,
    private readonly absent = missingTracks,
    /** Width of the stack the workshop goes into: a workshop narrower than it costs the same (height times this width). */
    private readonly span = 0) {
    this.solver = newChannelSolver(reach.pipe);
    this.pinsByNet = problem.nets.map(() => ({ solids: [], fluids: [] }));
    for (const { id, kind } of problem.machines) {
      for (const { net, role } of kind.solids) this.pinsByNet[net]!.solids.push({ machine: id, role });
      kind.fluids.forEach(({ net }, index) => this.pinsByNet[net]!.fluids.push({ machine: id, index }));
    }
  }

  private clusters(net: number, geometry: Geometry): Cluster[] {
    const byRow = new Map<string, Cluster>();
    for (const { machine, role } of this.pinsByNet[net]!.solids) {
      const { row, x, dy } = geometry.machines[machine]!;
      const { kind } = this.problem.machines[machine]!;
      const gap = geometry.rowHeights[row]! - kind.height;
      const sides: Cluster['sides'] = gap ? (dy ? ['bottom'] : ['top']) : ['top', 'bottom'];
      const { flows } = kind.solids.find((pin) => pin.net === net && pin.role === role)!;
      const key = `${row}${role}${role === 'out' && !flows[0] ? 'b' : ''}${sides.length === 2 ? '' : sides[0]}`;
      const cluster = byRow.get(key) ?? { row, role, pins: [], sides };
      cluster.pins.push({ machine, x, end: x + kind.width - 1, flows });
      byRow.set(key, cluster);
    }
    return [...byRow.values()];
  }

  /** Before every placement: machine rotations and the solver memory limit. */
  prepare(placement: Placement): void {
    if (this.solver.full) {
      this.solver.dispose?.();
      this.solver = newChannelSolver(this.reach.pipe);
      this.channelCache.clear();
      this.shortfalls.clear();
    }
    this.flips = placement.flipped;
  }

  /** Routes all nets: the shortest path taking channel density into account, then exact channel problems. */
  route(placement: Placement, refine = 0, limit = Infinity, hints?: ReadonlyMap<number, string>): Routing {
    this.prepare(placement);
    const geometry = placeRows(this.problem, placement);
    const rows = placement.rows.length;
    const columns = new Columns(geometry, rows);
    const density = Array.from({ length: rows + 1 }, () => ({
      all: new Uint8Array(geometry.width), top: new Uint8Array(geometry.width), bottom: new Uint8Array(geometry.width)
    }));
    const peak = density.map(() => 0);
    const order = this.problem.nets.map(({ id }) => id).filter((id) => this.weight(id) % 100).sort((a, b) => this.weight(b) - this.weight(a) || a - b);
    const nets = this.problem.nets.map((): RoutedNet | undefined => undefined);
    const vacant = this.pinsByNet.filter(({ solids, fluids }) => !solids.length && !fluids.length).length;
    const paths: Path[][] = this.problem.nets.map(({ isFluid }, net) => (isFluid ? [] : this.paths(net, geometry)));
    let missing = 0;

    const load = (routed: RoutedNet, sign: 1 | -1) => {
      for (const segment of routed.segments) {
        const line = density[segment.channel]!;
        const top = segment.arms.some(({ side }) => side === 'top');
        const bottom = segment.arms.some(({ side }) => side === 'bottom');
        for (let x = segment.a; x <= segment.b; x++) {
          line.all[x]! += sign;
          if (top) line.top[x]! += sign;
          if (bottom) line.bottom[x]! += sign;
        }
      }
    };
    const estimate = (channel: number) => {
      const { all, top, bottom } = density[channel]!;
      let best = 0;
      let excess = 0;
      for (let x = 0; x < geometry.width; x++) {
        if (all[x]! > best) best = all[x]!;
        if (top[x]! > 2) excess++;
        if (bottom[x]! > 2) excess++;
      }
      return best + excess;
    };
    const choose = (net: number) => {
      let best: { routed: RoutedNet; score: number } | undefined;
      const options = this.problem.nets[net]!.isFluid ? 4 : paths[net]!.length;
      for (let option = 0; option < options; option++) {
        const routed = this.problem.nets[net]!.isFluid
          ? this.fluidNet(net, option, geometry, columns, rows) : this.beltNet(net, paths[net]![option]!, geometry, columns);
        if (!routed) continue;
        load(routed, 1);
        const touched = [...new Set(routed.segments.map(({ channel }) => channel))];
        const growth = touched.reduce((sum, channel) => sum + Math.max(0, estimate(channel) - peak[channel]!), 0);
        const score = growth * geometry.width + routed.segments.reduce((sum, { a, b }) => sum + b - a + 1, 0);
        load(routed, -1);
        this.release(routed, columns);
        if (!best || score < best.score) best = { routed, score };
      }
      return best?.routed;
    };
    const claim = (routed: RoutedNet) => {
      for (const { row, x, fluid } of crossingsOf(routed)) columns.pick(row, x, x, x, fluid);
      load(routed, 1);
      for (const { channel } of routed.segments) peak[channel] = Math.max(peak[channel]!, estimate(channel));
    };
    const recall = (net: number): RoutedNet | undefined => {
      const hint = hints?.get(net);
      if (hint === undefined) return undefined;
      let routed: RoutedNet | undefined;
      if (this.problem.nets[net]!.isFluid) routed = this.fluidNet(net, Number(hint), geometry, columns, rows);
      else {
        const path = paths[net]!.find((entry) => choiceOf(entry) === hint);
        routed = path && this.beltNet(net, path, geometry, columns);
      }
      if (routed) this.release(routed, columns);
      return routed;
    };
    for (const net of order) {
      const routed = recall(net) ?? choose(net);
      if (!routed) {
        missing++;
        continue;
      }
      nets[net] = routed;
      claim(routed);
    }

    let result = this.assemble(geometry, nets, missing);
    const draft = result.cost;
    if (draft > limit) return { ...result, draft };
    // The greedy choice does not see the exact problem: nets of unsolvable channels try other paths, and with `refine` all do.
    for (let pass = 0; pass < Math.max(refine, repairPasses); pass++) {
      if (pass >= refine && result.feasible) break;
      let improved = false;
      for (const net of order) {
        if (pass >= refine && nets[net] && !nets[net]!.segments.some(({ channel }) => result.blocked.includes(channel))) continue;
        const options = Math.min(refine ? keepPaths : 5, this.problem.nets[net]!.isFluid ? 4 : paths[net]!.length);
        for (let option = 0; option < options; option++) {
          const old = nets[net];
          if (old) this.release(old, columns);
          const routed = this.problem.nets[net]!.isFluid
            ? this.fluidNet(net, option, geometry, columns, rows) : this.beltNet(net, paths[net]![option]!, geometry, columns);
          if (routed) {
            nets[net] = routed;
            const next = this.assemble(geometry, nets, nets.filter((entry) => !entry).length - vacant);
            if (next.cost < result.cost - 1e-9) {
              result = next;
              improved = true;
              continue;
            }
            this.release(routed, columns);
          }
          nets[net] = old;
          if (old) for (const { row, x, fluid } of crossingsOf(old)) columns.pick(row, x, x, x, fluid);
        }
      }
      if (!improved) break;
    }
    return { ...result, draft };
  }

  private weight(net: number): number {
    const { solids, fluids } = this.pinsByNet[net]!;
    return solids.length + fluids.length + (this.problem.nets[net]!.isFluid ? 100 : 0);
  }

  paths(net: number, geometry: Geometry): Path[] {
    const clusters = this.clusters(net, geometry);
    const key = `${net}|${geometry.width}|${clusters.map(({ row, role, pins, sides }) =>
      `${row}${role}${sides.join('')}${pins.map(({ machine, x }) => `${machine}:${x}`).join(',')}`).join(';')}`;
    let known = this.pathCache.get(key);
    if (!known) {
      known = !clusters.length || clusters.length > 7 ? [] : beltPaths(clusters, this.problem.nets[net]!, geometry.width, this.problem.laneRate);
      if (this.pathCache.size > 2_000) this.pathCache.clear();
      this.pathCache.set(key, known);
    }
    return known;
  }

  private release(routed: RoutedNet, columns: Columns) {
    for (const { row, x, fluid } of crossingsOf(routed)) columns.release(row, x, fluid);
  }

  beltNet(net: number, path: Path, geometry: Geometry, columns: Columns): RoutedNet | undefined {
    const { fromOutside, toOutside } = this.problem.nets[net]!;
    const segments: RoutedSegment[] = [];
    const taken: Array<[number, number]> = [];
    const { visits } = path;
    let at: number | undefined = fromOutside ? (visits[0]!.dir === 1 ? 0 : geometry.width - 1) : undefined;
    let entry: RoutedSegment['entry'] = fromOutside ? 'edge' : 'none';
    for (const [index, visit] of visits.entries()) {
      const next = visits[index + 1];
      const start = at ?? (visit.dir === 1 ? visit.lo : visit.hi);
      let end = visit.dir === 1 ? visit.hi : visit.lo;
      let exit: RoutedSegment['exit'] = toOutside ? 'edge' : 'none';
      let row = -1;
      if (next) {
        const [low, high] = linkRange(visit, next, geometry.width)!;
        const want = wish(visit, [low, high], at);
        if (next.channel === visit.channel) {
          end = want;
          exit = 'link';
        } else {
          row = Math.min(visit.channel, next.channel);
          const x = columns.pick(row, low, high, want, false, visit.shift);
          if (x === undefined) {
            for (const [r, c] of taken) columns.release(r, c, false);
            return undefined;
          }
          taken.push([row, x]);
          end = x;
          exit = next.channel > visit.channel ? 'down' : 'up';
        }
      } else if (toOutside) end = visit.dir === 1 ? geometry.width - 1 : 0;
      const dir = visit.pins.length || end >= start ? visit.dir : -1;
      const segment: RoutedSegment = {
        net, fluid: false, channel: visit.channel, dir, a: Math.min(start, end), b: Math.max(start, end), entry, exit,
        arms: visit.pins.map(({ machine, side }) => this.armPin(machine, net, side)), stubs: [], reach: this.reach.belt + 1,
        keep: visit.pins.map(({ machine }) => [geometry.machines[machine]!.x, geometry.machines[machine]!.x + this.problem.machines[machine]!.kind.width - 1])
      };
      if (exit === 'none') segment.leak = end + visit.dir;
      const limit = (over: number) => this.reach.belt - geometry.rowHeights[over]!;
      if (entry === 'up' || entry === 'down') {
        const over = entry === 'down' ? visit.channel - 1 : visit.channel;
        segment.stubs.push({ x: start, side: entry === 'down' ? 'top' : 'bottom', maxDepth: limit(over) });
      }
      if (exit === 'up' || exit === 'down') segment.stubs.push({ x: end, side: exit === 'down' ? 'bottom' : 'top', maxDepth: limit(row) });
      segments.push(segment);
      at = end;
      entry = exit === 'link' || exit === 'up' || exit === 'down' ? exit : 'none';
    }
    return { net, choice: choiceOf(path), segments };
  }

  private armPin(machine: number, net: number, side: 'top' | 'bottom'): ArmPin {
    const { kind } = this.problem.machines[machine]!;
    const pin = kind.solids.find((entry) => entry.net === net)!;
    // Channel face `top` is the bottom face of an upper row machine.
    const free = kind.width - fluidsOnFace(kind, side === 'top' ? 'bottom' : 'top', this.flippedNow(machine));
    return { machine, side, near: pin.near.count, far: pin.far.count, free };
  }

  private flips: readonly boolean[] = [];
  private flippedNow(machine: number): boolean {
    return this.flips[machine] ?? false;
  }

  /** A pipe is a tree: one track with branches in each channel, one crossing between channels. */
  fluidNet(net: number, option: number, geometry: Geometry, columns: Columns, rows: number, shifts: readonly number[] = []): RoutedNet | undefined {
    const { fromOutside, toOutside } = this.problem.nets[net]!;
    const outside = fromOutside || toOutside;
    if (!outside && option > 0) return undefined;
    const byChannel = new Map<number, Array<Stub & { role: 'in' | 'out' }>>();
    for (const { machine, index } of this.pinsByNet[net]!.fluids) {
      const { kind } = this.problem.machines[machine]!;
      const pin = kind.fluids[index]!;
      const flipped = this.flippedNow(machine);
      const { dx, side } = fluidPinAt(kind, pin, flipped ? 'S' : 'N');
      const { row, x, dy } = geometry.machines[machine]!;
      const channel = row + Number(side === 'bottom');
      const spare = side === 'bottom' ? geometry.rowHeights[row]! - kind.height - dy : dy;
      const list = byChannel.get(channel) ?? [];
      list.push({ x: x + dx, side: side === 'bottom' ? 'top' : 'bottom', maxDepth: this.reach.pipe - 1 - spare, pin: spare === 0, role: pin.role });
      byChannel.set(channel, list);
    }
    const low = Math.min(...byChannel.keys());
    const high = Math.max(...byChannel.keys());
    if (high > rows) return undefined;
    const joints = new Map<number, Set<number>>();
    const stubs = new Map<number, Stub[]>();
    for (let channel = low; channel <= high; channel++) {
      const own = byChannel.get(channel) ?? [];
      joints.set(channel, new Set(own.map(({ x }) => x)));
      stubs.set(channel, own.map(({ role: _role, ...stub }) => stub));
    }
    const taken: Array<[number, number]> = [];
    const fail = () => {
      for (const [row, x] of taken) columns.release(row, x, true);
      return undefined;
    };
    // The external input goes to the channel edge with the shortest path to the net; variants are another channel or side.
    const entries: Array<{ channel: number; side: 0 | 1; length: number }> = [];
    if (outside) {
      for (let channel = low; channel <= high; channel++) {
        const xs = [...joints.get(channel)!];
        if (!xs.length) continue;
        entries.push({ channel, side: 0, length: Math.min(...xs) }, { channel, side: 1, length: geometry.width - 1 - Math.max(...xs) });
      }
      entries.sort((a, b) => a.length - b.length || a.channel - b.channel || a.side - b.side);
      const side = this.problem.nets[net]!.side;
      if (side !== undefined) entries.splice(0, entries.length, ...entries.filter((entry) => entry.side === (side === 'W' ? 0 : 1)));
      if (option >= entries.length) return undefined;
    }
    for (let row = low; row < high; row++) {
      const hull = (channel: number) => {
        const xs = [...joints.get(channel)!];
        return xs.length ? [Math.min(...xs), Math.max(...xs)] as const : undefined;
      };
      const above = hull(row);
      const below = hull(row + 1) ?? above!;
      const want = above ? Math.max(above[0], Math.min(above[1], Math.round((Math.max(above[0], below[0]) + Math.min(above[1], below[1])) / 2))) : below[0];
      const x = columns.pick(row, 0, geometry.width - 1, Math.max(0, Math.min(geometry.width - 1, want)), true, shifts[row]);
      if (x === undefined) return fail();
      taken.push([row, x]);
      const maxDepth = this.reach.pipe - 1 - geometry.rowHeights[row]!;
      joints.get(row)!.add(x);
      joints.get(row + 1)!.add(x);
      stubs.get(row)!.push({ x, side: 'bottom', maxDepth });
      stubs.get(row + 1)!.push({ x, side: 'top', maxDepth });
    }
    const entry = entries[option];
    const segments: RoutedSegment[] = [];
    for (let channel = low; channel <= high; channel++) {
      const xs = new Set(joints.get(channel)!);
      if (entry?.channel === channel) xs.add(entry.side ? geometry.width - 1 : 0);
      const sorted = [...xs].sort((a, b) => a - b);
      segments.push({
        net, fluid: true, channel, dir: 1, a: sorted[0]!, b: sorted.at(-1)!, joints: sorted, arms: [], stubs: stubs.get(channel)!,
        entry: entry?.channel === channel && entry.side === 0 ? 'edge' : 'none', exit: entry?.channel === channel && entry.side === 1 ? 'edge' : 'none'
      });
    }
    return { net, choice: String(option), segments };
  }

  /** Channel problems of all channels. `undefined`: the cost of the first channels already exceeds `limit`, the rest are not solved. */
  assemble(geometry: Geometry, nets: ReadonlyArray<RoutedNet | undefined>, missing: number): Routing;
  assemble(geometry: Geometry, nets: ReadonlyArray<RoutedNet | undefined>, missing: number, limit: number, penalty?: number): Routing | undefined;
  assemble(geometry: Geometry, nets: ReadonlyArray<RoutedNet | undefined>, missing: number, limit = Infinity, penalty = 0): Routing | undefined {
    const rows = geometry.rowHeights.length;
    // `penalty` is the cost of flaws of the paths themselves in tracks (`JointRouter`): a layout with it is not solvable.
    const width = Math.max(geometry.width, this.span);
    const absent = (missing * this.absent + penalty) * width;
    const channels: Routing['channels'] = [];
    const routedNets = nets.filter((net): net is RoutedNet => !!net);
    const byChannel = Array.from({ length: rows + 1 }, () => ({ segments: [] as RoutedSegment[], links: [] as Link[] }));
    for (const { segments } of routedNets) for (const segment of segments) {
      const { segments: list, links } = byChannel[segment.channel]!;
      // The next segment of the same channel goes right after this one.
      if (segment.exit === 'link') links.push({ x: segment.dir === 1 ? segment.b : segment.a, from: list.length, to: list.length + 1 });
      list.push(segment);
    }
    // Crossing depth from top to bottom: both channels share the underground length.
    const spent = new Map<string, number>();
    let height = 0;
    const blocked: number[] = [];
    let length = 0;
    for (const { segments } of byChannel) for (const { a, b } of segments) length += b - a + 1;
    // Minimum height of the other channels: an inner one is a track and two inserter rows.
    const least = (channel: number) => (channel === 0 || channel === rows || (geometry.bands && channelFrame(geometry, channel, false).least === 0) ? 0 : 3);
    let rest = geometry.rowHeights.reduce((sum, rowHeight, row) => sum + rowHeight + least(row), 0);
    const rowY: number[] = [];
    for (const [channel, { segments, links }] of byChannel.entries()) {
      if (width * (height + rest) + 0.15 * length + absent > limit) return undefined;
      segments.forEach((segment, index) => {
        const used = (stub: Stub) => (stub.side === 'top' && stub.pin === undefined ? spent.get(`${channel - 1}:${segment.net}:${stub.x}`) ?? 0 : 0);
        if (!segment.stubs.some(used)) return;
        const { id: _id, ...rest } = segment;
        segments[index] = { ...rest, stubs: segment.stubs.map((stub) => ({ ...stub, maxDepth: stub.maxDepth - used(stub) })) };
      });
      const solution = this.solve(segments, links);
      if (!solution) blocked.push(channel);
      const tracks = solution?.tracks ?? this.shortfall(segments);
      channels.push({ segments, links, solution: solution ?? { tracks, track: segments.map(() => 1) } });
      if (solution) {
        segments.forEach((segment, index) => {
          for (const { x, side, pin } of segment.stubs) {
            if (side === 'bottom' && pin === undefined) spent.set(`${channel}:${segment.net}:${x}`, tracks - solution.track[index]!);
          }
        });
      }
      height += channelHeight(geometry, channel, segments.length > 0, tracks);
      rest -= least(channel);
      if (channel < rows) {
        rowY.push(height);
        height += geometry.rowHeights[channel]!;
        rest -= geometry.rowHeights[channel]!;
      }
    }
    const area = width * height;
    if (area + 0.15 * length + absent > limit) return undefined;
    const crossings = routedNets.flatMap((net) => crossingsOf(net).map(({ row, x }) => ({ row, x, net: net.net })));
    const served = geometry.bands && placeBeaconRows(this.problem, geometry, rowY, crossings);
    const short = served?.short ?? 0;
    const cost = area + 0.15 * length + absent + short * (this.problem.beaconRows?.inline ? inlineShortTracks : shortTracks) * width;
    if (cost > limit) return undefined;
    return {
      geometry: served ? { ...geometry, beacons: served.beacons } : geometry, nets: routedNets, channels, width: geometry.width, height, length,
      feasible: !missing && !blocked.length && !penalty && !short, blocked, crossings, cost, ...(short && { short })
    };
  }

  private readonly shortfalls = new Map<string, number>();

  /** Cost of an unsolvable channel: tracks of the largest solvable part and a penalty per extra segment. It only guides the search. */
  private shortfall(segments: readonly RoutedSegment[]): number {
    const key = segments.map((segment) => this.idOf(segment)).join(',');
    let known = this.shortfalls.get(key);
    if (known === undefined) {
      const kept: RoutedSegment[] = [];
      let tracks = 1;
      let dropped = 0;
      for (const segment of segments) {
        const solution = this.solve([...kept, segment], []);
        if (solution) {
          kept.push(segment);
          tracks = solution.tracks;
        } else dropped++;
      }
      known = tracks + this.dropped * Math.max(1, dropped);
      if (this.shortfalls.size > 20_000) this.shortfalls.clear();
      this.shortfalls.set(key, known);
    }
    return known;
  }

  private idOf(segment: RoutedSegment): number {
    return segment.id ??= this.solver.intern(segment);
  }

  private solve(segments: readonly RoutedSegment[], links: readonly Link[]): ChannelSolution | undefined {
    if (!segments.length) return { tracks: 0, track: [] };
    const ids = segments.map((segment) => this.idOf(segment));
    const key = `${ids.join(',')}|${links.map(({ x, from }) => `${x}@${from}`).join(',')}`;
    const known = this.channelCache.get(key);
    if (known !== undefined) return known ?? undefined;
    this.solved++;
    let solution: ChannelSolution | undefined;
    try {
      solution = this.solver.solve(ids, links, maxTracks, nodeLimit);
    } catch (error) {
      if (!(error instanceof ChannelLimitError)) throw error;
      this.abandoned++;
    }
    if (this.channelCache.size > 60_000) this.channelCache.clear();
    this.channelCache.set(key, solution ?? null);
    return solution;
  }
}

export function fluidsOnFace(kind: MachineKind, face: 'top' | 'bottom', flipped: boolean): number {
  return kind.fluids.filter((pin) => fluidPinAt(kind, pin, flipped ? 'S' : 'N').side === face).length;
}

function crossingsOf({ segments }: RoutedNet): Array<{ row: number; x: number; fluid: boolean }> {
  return segments.flatMap((segment) => segment.stubs.filter(({ side, pin }) => side === 'bottom' && pin === undefined)
    .map(({ x }) => ({ row: segment.channel, x, fluid: segment.fluid })));
}
