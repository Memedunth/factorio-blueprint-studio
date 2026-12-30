import type { Net, RowProblem } from './model.js';
import { Columns, RowRouter, linkRange, maxStep, passingShare, placeRows } from './route.js';
import type { Geometry, Path, Placement, RoutedNet, Routing, UndergroundReach, Visit } from './route.js';

/**
 * Joint search of placement and paths: the router. The annealing itself (`searchJoint`) lives in `search/joint.ts`;
 * replaying a record only needs `evaluate`. The search moves (`vary`, `carry`) receive the random number generator as an
 * argument: there is no randomness of their own here.
 *
 * `RowRouter.route` picks paths greedily, net by net, from the 16 shortest. Measurements on dead runs showed that there
 * is no real choice there: on the found placement even trying all 16 paths removes no conflicts. So here the path is part
 * of the annealing state along with the machine order: a sequence of channel passes, each with its own set of ports. A
 * move changes either the placement or one path, and the cost of both is given by the same exact channel problems.
 *
 * The path vocabulary is wider than in `beltPaths`: machines of one row may output or take on different sides, a pass may
 * be split into two (the belt moves to another track between them), and a crossing through a row may take a column that
 * is not the nearest.
 */

/** A channel pass. Ports are numbers in `pinsByNet[net].solids`; the port side follows from the machine row and channel. */
export interface Leg {
  channel: number;
  dir: 1 | -1;
  pins: number[];
  /** Which free column by proximity the crossing after the pass takes. */
  shift: number;
}

export interface PipeChoice {
  /** Variant of the external input (`fluidNet`). */
  option: number;
  /** Row → which free column by proximity the crossing takes. */
  shifts: number[];
}

/** The choice of all nets; together with the placement it defines the layout uniquely. */
export interface Selection {
  belts: Array<Leg[] | undefined>;
  pipes: Array<PipeChoice | undefined>;
}

const epsilon = 1e-6;
/** The longest path has this many passes. */
const maxLegs = 6;
const pipeOptions = 4;
/**
 * Cost of a path flaw in tracks: a consumer the belt does not deliver the item to, or an overfull or mixed lane. While
 * annealing runs, such a path is allowed; otherwise a net with many producers has none on most placements.
 */
export const FLAW_TRACKS = 5;
const maxFlaws = 3;
/** Cost of a net without a path, in tracks: higher than any flawed path, otherwise annealing cheaply leaves it out of the blueprint. */
export const ABSENT_TRACKS = 60;
/**
 * Cost of an extra channel segment in tracks. At 4 a dense unsolvable state is cheaper than a roomy solvable one and
 * annealing stays in it; 8–14 give solutions.
 */
export const DROPPED_TRACKS = 8;

interface Pin {
  machine: number;
  role: 'in' | 'out';
  flows: readonly number[];
  row: number;
  x: number;
  end: number;
  /** Channel faces an inserter reaches from: `top` is the row above the channel. */
  above: boolean;
  below: boolean;
}

export class JointRouter {
  readonly router: RowRouter;
  private readonly live: readonly number[];

  /**
   * `passing`: how many times more than a consumer takes must flow past it (`StoredPlacement.passing`), `flaw` is the
   * cost of a path flaw, `absent` is the nets without a path, `span` is the stack width (`RowRouter`).
   */
  constructor(readonly problem: RowProblem, reach: UndergroundReach, dropped = DROPPED_TRACKS, private readonly passing = passingShare,
    private readonly flaw = FLAW_TRACKS, absent = ABSENT_TRACKS, span = 0) {
    this.router = new RowRouter(problem, reach, dropped, absent, span);
    this.live = problem.nets.filter(({ id }) => this.router.pinsByNet[id]!.solids.length || this.router.pinsByNet[id]!.fluids.length).map(({ id }) => id);
  }

  /** Net ports on this placement. */
  private pins(net: number, geometry: Geometry): Pin[] {
    return this.router.pinsByNet[net]!.solids.map(({ machine, role }) => {
      const { row, x, dy } = geometry.machines[machine]!;
      const { kind } = this.problem.machines[machine]!;
      const gap = geometry.rowHeights[row]! !== kind.height;
      const { flows } = kind.solids.find((pin) => pin.net === net && pin.role === role)!;
      // A machine lower than its row is reachable only from the side it is pressed against.
      return { machine, role, flows, row, x, end: x + kind.width - 1, above: !gap || !dy, below: !gap || !!dy };
    });
  }

  /**
   * A path of passes and the number of its flaws (`flaws`): consumers short of downstream flow, and overfull or mixed
   * lanes. `undefined`: there is no such path: inserters do not reach or a crossing has no room.
   */
  private pathOf(net: Net, legs: readonly Leg[], pins: readonly Pin[], width: number): (Path & { flaws: number }) | undefined {
    if (!legs.length || legs.length > maxLegs) return undefined;
    const enter = net.side === undefined ? undefined : net.side === 'W' ? 1 : -1;
    if (net.fromOutside && enter !== undefined && legs[0]!.dir !== enter) return undefined;
    if (net.toOutside && enter !== undefined && legs.at(-1)!.dir !== -enter) return undefined;
    const items = net.partner === undefined ? 1 : 2;
    const total = pins.reduce((sum, { role }) => sum + Number(role === 'out'), 0);
    const level = [0, 0];
    const lanes = [[0, 0], [0, 0]] as [[number, number], [number, number]];
    const visits: Visit[] = [];
    let made = 0;
    let flaws = 0;
    for (const { channel, dir, pins: own, shift } of legs) {
      if (!own.length) return undefined;
      const sorted = own.map((index) => pins[index]!);
      for (const { row, above, below } of sorted) {
        if (!(row === channel ? above : row === channel - 1 && below)) return undefined;
      }
      sorted.sort((a, b) => dir * (a.x - b.x) || (a.role === b.role ? a.row - b.row : a.role === 'out' ? -1 : 1));
      const producers = sorted.reduce((sum, { role }) => sum + Number(role === 'out'), 0);
      for (let item = 0; item < items; item++) {
        // A consumer with more producers further down the belt takes from the flow riding past (`passing`).
        let last = -1;
        if (!net.fromOutside) {
          if (made + producers < total) last = sorted.length;
          else sorted.forEach(({ role, flows }, index) => {
            if (role === 'out' && flows[item]!) last = index;
          });
        }
        for (const [index, { role, flows, row }] of sorted.entries()) {
          const flow = flows[item]!;
          if (role === 'out') {
            level[item]! += flow;
            lanes[item]![(row < channel) === (dir === 1) ? 1 : 0]! += flow;
          } else {
            if (!net.fromOutside && level[item]! - (index < last ? this.passing : 1) * flow < -1e-4) flaws++;
            level[item]! -= flow;
          }
        }
      }
      for (const lane of [0, 1] as const) {
        const [a, b] = [lanes[0]![lane], lanes[1]![lane]];
        if ((a > epsilon && b > epsilon) || Math.max(a, b) > this.problem.laneRate + epsilon) flaws++;
      }
      made += producers;
      const visit: Visit = {
        channel, dir, shift, pins: sorted.map(({ machine, row }) => ({ machine, side: row < channel ? 'top' : 'bottom' })),
        lo: Math.min(...sorted.map(({ x }) => x)), hi: Math.max(...sorted.map(({ end }) => end))
      };
      const before = visits.at(-1);
      if (before) {
        const jump = channel - before.channel;
        if (Math.abs(jump) > maxStep) return undefined;
        const step = Math.sign(jump);
        for (let pass = before.channel + step; step && pass !== channel; pass += step) visits.push({ channel: pass, dir: 1, pins: [], lo: Infinity, hi: -Infinity });
        if (!linkRange(visits.at(-1)!, visit, width)) return undefined;
        if (visits.at(-1) !== before && !linkRange(before, visits[visits.indexOf(before) + 1]!, width)) return undefined;
      }
      visits.push(visit);
    }
    return { visits, length: 0, flaws };
  }

  /** The shortest path from the `beltPaths` enumeration, or a random one of them. */
  private listed(net: number, geometry: Geometry, pins: readonly Pin[], random?: () => number): Leg[] | undefined {
    const paths = this.router.paths(net, geometry);
    if (!paths.length) return undefined;
    const { visits } = paths[random ? Math.floor(random() * paths.length) : 0]!;
    return visits.filter((visit) => visit.pins.length).map(({ channel, dir, pins: own }) => ({
      channel, dir, shift: 0, pins: own.map(({ machine, side }) => pins.findIndex((pin, index) => pin.machine === machine
        && (side === 'top' ? pin.row === channel - 1 : pin.row === channel) && index >= 0))
    }));
  }

  /**
   * The path of a neighbouring placement: ports whose machine stayed next to the pass channel stay in place, the rest go
   * into that pass or a new one where the path remains feasible. If this fails, the shortest from the enumeration is taken.
   */
  private adapt(net: Net, legs: readonly Leg[], geometry: Geometry, pins: readonly Pin[], random: () => number): Leg[] | undefined {
    const loose: number[] = [];
    let path: Leg[] = legs.map((leg) => ({
      ...leg, pins: leg.pins.filter((index) => {
        const { row, above, below } = pins[index]!;
        const fits = row === leg.channel ? above : row === leg.channel - 1 && below;
        if (!fits) loose.push(index);
        return fits;
      })
    })).filter((leg) => leg.pins.length);
    if (loose.length > 4) return this.listed(net.id, geometry, pins);
    for (const index of loose) {
      const { row, above, below } = pins[index]!;
      const options: Leg[][] = [];
      for (const channel of [...(above ? [row] : []), ...(below ? [row + 1] : [])]) {
        path.forEach((leg, at) => {
          if (leg.channel === channel) options.push(path.map((other, index2) => (index2 === at ? { ...other, pins: [...other.pins, index] } : other)));
        });
        for (let at = 0; at <= path.length && path.length < maxLegs; at++) {
          const dir: 1 | -1 = random() < 0.5 ? 1 : -1;
          options.push([...path.slice(0, at), { channel, dir, pins: [index], shift: 0 }, ...path.slice(at)]);
        }
      }
      if (!options.length) return this.listed(net.id, geometry, pins);
      // Joining an existing pass more often gives a short path, so it comes first; new passes are tried in random order.
      path = options[random() < 0.7 ? 0 : Math.floor(random() * options.length)]!;
    }
    return this.pathOf(net, path, pins, geometry.width) ? path : this.listed(net.id, geometry, pins) ?? path;
  }

  /** Choice for a placement without a previous one: the shortest path of every net. */
  initial(placement: Placement): Selection {
    const geometry = placeRows(this.problem, placement);
    return {
      belts: this.problem.nets.map(({ id, isFluid }) => (isFluid ? undefined : this.listed(id, geometry, this.pins(id, geometry)))),
      pipes: this.problem.nets.map(({ isFluid }) => (isFluid ? { option: 0, shifts: [] } : undefined))
    };
  }

  /** Choice of a neighbouring placement. */
  carry(selection: Selection, placement: Placement, random: () => number): Selection {
    const geometry = placeRows(this.problem, placement);
    return {
      pipes: selection.pipes, belts: this.problem.nets.map((net) => {
        if (net.isFluid || !this.router.pinsByNet[net.id]!.solids.length) return undefined;
        const pins = this.pins(net.id, geometry);
        const legs = selection.belts[net.id];
        if (!legs) return this.listed(net.id, geometry, pins);
        if (this.holds(legs, pins) && this.pathOf(net, legs, pins, geometry.width)) return legs;
        return this.adapt(net, legs, geometry, pins, random);
      })
    };
  }

  private holds(legs: readonly Leg[], pins: readonly Pin[]): boolean {
    return legs.every(({ channel, pins: own }) => own.every((index) => pins[index]!.row === channel || pins[index]!.row === channel - 1));
  }

  /** Layout from placement and choice: a pure function of both, so recorded data reproduces the same one. */
  evaluate(placement: Placement, selection: Selection): Routing;
  evaluate(placement: Placement, selection: Selection, limit: number): Routing | undefined;
  evaluate(placement: Placement, selection: Selection, limit = Infinity): Routing | undefined {
    this.router.prepare(placement);
    const geometry = placeRows(this.problem, placement);
    const columns = new Columns(geometry, placement.rows.length);
    let missing = 0;
    let flaws = 0;
    const nets = this.problem.nets.map((net): RoutedNet | undefined => {
      const { solids, fluids } = this.router.pinsByNet[net.id]!;
      if (!solids.length && !fluids.length) return undefined;
      let routed: RoutedNet | undefined;
      if (net.isFluid) {
        const { option, shifts } = selection.pipes[net.id]!;
        routed = this.router.fluidNet(net.id, option, geometry, columns, placement.rows.length, shifts)
          ?? (option ? this.router.fluidNet(net.id, 0, geometry, columns, placement.rows.length, shifts) : undefined);
      } else {
        const legs = selection.belts[net.id];
        const path = legs && this.pathOf(net, legs, this.pins(net.id, geometry), geometry.width);
        routed = path && this.router.beltNet(net.id, path, geometry, columns);
        if (path) flaws += Math.min(maxFlaws, path.flaws);
      }
      if (!routed) missing++;
      return routed;
    });
    return this.router.assemble(geometry, nets, missing, limit, flaws * this.flaw);
  }

  /** A choice move: one net, more often from an unsolvable channel, gets another path. */
  vary(placement: Placement, selection: Selection, routing: Routing, random: () => number): Selection | undefined {
    const pick = (size: number) => Math.floor(random() * size);
    const stuck = routing.blocked.length && random() < 0.75 ? routing.channels[routing.blocked[pick(routing.blocked.length)]!]!.segments.map(({ net }) => net) : [];
    // A net that got no path is not visible in the channels: it is picked separately, or it would stay out of the blueprint.
    const absent = routing.nets.length < this.live.length ? this.live.filter((net) => !routing.nets.some((routed) => routed.net === net)) : [];
    const pool = absent.length && random() < 0.5 ? absent : stuck.length ? stuck : this.live;
    const id = pool[pick(pool.length)]!;
    const net = this.problem.nets[id]!;
    if (net.isFluid) {
      const pipes = [...selection.pipes];
      const { option, shifts } = pipes[id]!;
      if ((net.fromOutside || net.toOutside) && random() < 0.4) pipes[id] = { option: pick(pipeOptions), shifts };
      else {
        const row = pick(placement.rows.length);
        const next = Array.from({ length: placement.rows.length }, (_, index) => shifts[index] ?? 0);
        next[row] = pick(5);
        pipes[id] = { option, shifts: next };
      }
      return { ...selection, pipes };
    }
    const geometry = placeRows(this.problem, placement);
    const pins = this.pins(id, geometry);
    for (let attempt = selection.belts[id] ? 8 : 60; attempt > 0; attempt--) {
      const legs = this.tweak(id, selection.belts[id], geometry, pins, random);
      if (!legs || !this.pathOf(net, legs, pins, geometry.width)) continue;
      const belts = [...selection.belts];
      belts[id] = legs;
      return { ...selection, belts };
    }
    return undefined;
  }

  /** A random path for a net the `beltPaths` enumeration gave nothing for (more than seven port groups): producers, then consumers. */
  private drawn(pins: readonly Pin[], random: () => number): Leg[] {
    const legs = new Map<string, Leg>();
    for (const role of ['out', 'in'] as const) {
      const rows = [...new Set(pins.filter((pin) => pin.role === role).map(({ row }) => row))];
      for (let at = rows.length - 1; at > 0; at--) {
        const other = Math.floor(random() * (at + 1));
        [rows[at], rows[other]] = [rows[other]!, rows[at]!];
      }
      for (const row of rows) {
        const own = [...pins.keys()].filter((index) => pins[index]!.row === row && pins[index]!.role === role);
        const below = own.every((index) => pins[index]!.below) && (random() < 0.5 || !own.every((index) => pins[index]!.above));
        const channel = row + Number(below);
        // Producers and consumers of the same channel more often ride one pass.
        const key = `${channel}${random() < 0.7 ? '' : role}`;
        const leg = legs.get(key) ?? { channel, dir: random() < 0.5 ? 1 as const : -1 as const, pins: [], shift: 0 };
        leg.pins.push(...own);
        legs.set(key, leg);
      }
    }
    return [...legs.values()];
  }

  private tweak(net: number, legs: readonly Leg[] | undefined, geometry: Geometry, pins: readonly Pin[], random: () => number): Leg[] | undefined {
    const pick = (size: number) => Math.floor(random() * size);
    const roll = random();
    if (!legs) return this.listed(net, geometry, pins, random) ?? this.drawn(pins, random);
    if (roll < 0.1) return this.listed(net, geometry, pins, random);
    const path = legs.map((leg) => ({ ...leg, pins: [...leg.pins] }));
    const at = pick(path.length);
    const leg = path[at]!;
    const dir: 1 | -1 = random() < 0.5 ? 1 : -1;
    if (roll < 0.35) {
      // Ports of one row (all or a part from the edge) move to the other face.
      const { row } = pins[leg.pins[pick(leg.pins.length)]!]!;
      const own = leg.pins.filter((index) => pins[index]!.row === row).sort((a, b) => pins[a]!.x - pins[b]!.x);
      const cut = random() < 0.6 ? own.length : 1 + pick(own.length);
      const moved = random() < 0.5 ? own.slice(0, cut) : own.slice(own.length - cut);
      leg.pins = leg.pins.filter((index) => !moved.includes(index));
      const channel = leg.channel === row ? row + 1 : row;
      const hosts = path.filter((other) => other.channel === channel);
      if (hosts.length && random() < 0.6) hosts[pick(hosts.length)]!.pins.push(...moved);
      else path.splice(random() < 0.5 ? at + pick(2) : pick(path.length + 1), 0, { channel, dir, pins: moved, shift: 0 });
    } else if (roll < 0.47) leg.dir = leg.dir === 1 ? -1 : 1;
    else if (roll < 0.57) {
      path.splice(at, 1);
      path.splice(pick(path.length + 1), 0, leg);
    } else if (roll < 0.7) {
      // A pass is split: by row or by column. The shared segment for both rows stops taking tracks of both.
      if (leg.pins.length < 2) return undefined;
      const sorted = [...leg.pins].sort((a, b) => pins[a]!.x - pins[b]!.x);
      const { row } = pins[sorted[0]!]!;
      const cut = 1 + pick(sorted.length - 1);
      const byRow = random() < 0.6 && sorted.some((index) => pins[index]!.row !== row);
      const moved = byRow ? sorted.filter((index) => pins[index]!.row === row) : sorted.slice(0, cut);
      leg.pins = sorted.filter((index) => !moved.includes(index));
      path.splice(at + pick(2), 0, { channel: leg.channel, dir: byRow ? dir : leg.dir, pins: moved, shift: 0 });
    } else if (roll < 0.8) {
      const other = path.findIndex((entry, index) => index !== at && entry.channel === leg.channel);
      if (other < 0) return undefined;
      leg.pins.push(...path[other]!.pins);
      path.splice(other, 1);
    } else if (roll < 0.95) leg.shift = pick(5);
    else {
      path.reverse();
      for (const entry of path) entry.dir = entry.dir === 1 ? -1 : 1;
    }
    return path.filter((entry) => entry.pins.length);
  }
}
