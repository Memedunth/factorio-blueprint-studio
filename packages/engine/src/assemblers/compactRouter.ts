import { oppositeDirection } from '../grid/fluidGeometry.js';
import { channelBetween, windowAround } from './compactChannels.js';
import { channelCell } from './compactCorridor.js';
import type { Channel } from './compactChannels.js';
import type { CompactCorridor, Mouth, NetRecord, NetRequest, SearchOptions } from './compactCorridor.js';
import type { Point } from './compactFloorplan.js';
import { CompactRoutingError, distance, move, stepX, stepY } from './compactSearch.js';
import type { SearchBudget } from './compactSearch.js';

export interface RoutingStats {
  nets: number;
  /** Successful placements by stage: channel, wide channel, bounding box, whole floorplan, after rip-up. */
  stages: [number, number, number, number, number];
  ripped: number;
  failed: number;
  /**
   * Diagnostics: how often each net stopped an attempt, keyed by `budget` (the search budget ran out
   * while routing it) or `unroutable`, then the net's group (`producer>consumer:item`) or resource.
   */
  stoppedOn: Record<string, number>;
}

export const emptyStats = (): RoutingStats => ({ nets: 0, stages: [0, 0, 0, 0, 0], ripped: 0, failed: 0, stoppedOn: {} });

const netName = ({ group, resource }: NetRequest) => group ?? resource;

const bundleDiscount = 0.45;
const historyWeight = 1.5;
const maxBlockers = 12;
const deepLimit = 80_000;

type ExtraCost = Pick<SearchOptions, 'cost' | 'costs'>;

/** Ends of a net and the channel between them; holds until the corridor changes. */
interface Guide {
  readonly start: Point;
  readonly goal: Point;
  readonly channel: Channel | undefined;
}

/**
 * Deterministic detailed router: channel-guided windowed A* with widening fallbacks, bundling of parallel lanes
 * and a bounded negotiated rip-up-and-reroute. A net that cannot be placed rips the belt nets on its relaxed path,
 * raises the history cost of the contested tiles and requeues the ripped nets, at most `ripLimit` times per attempt.
 */
export class CompactRouter {
  private rips = 0;
  private readonly bundles = new Map<string, Set<number>>();
  private readonly history = new Map<number, number>();

  constructor(private readonly corridor: CompactCorridor, private readonly budget: SearchBudget,
    readonly stats: RoutingStats = emptyStats(), private readonly ripLimit = 160) {}

  private anchors({ sources, targets }: NetRequest): [Mouth, Mouth] {
    let best: [Mouth, Mouth] = [sources[0]!, targets[0]!];
    let length = Infinity;
    for (const source of sources) for (const target of targets) {
      const value = distance(source, target);
      if (value < length) {
        length = value;
        best = [source, target];
      }
    }
    return best;
  }

  private extra(request: NetRequest): ExtraCost | undefined {
    const bundle = request.group ? this.bundles.get(request.group) : undefined;
    const { history } = this;
    if (!bundle && !history.size) return undefined;
    const cost = (tile: number) => (bundle?.has(tile) ? -bundleDiscount : 0) + historyWeight * (history.get(tile) ?? 0);
    if (!this.corridor.hasRouteKernel) return { cost };
    const capacity = (bundle?.size ?? 0) + history.size;
    const tiles = new Uint32Array(capacity);
    const values = new Float64Array(capacity);
    let count = 0;
    if (bundle) for (const tile of bundle) {
      tiles[count] = tile;
      values[count++] = cost(tile);
    }
    for (const [tile, weight] of history) {
      if (bundle?.has(tile)) continue;
      tiles[count] = tile;
      values[count++] = historyWeight * weight;
    }
    return { cost, costs: { tiles: tiles.subarray(0, count), values: values.subarray(0, count) } };
  }

  private remember(request: NetRequest, record: NetRecord): void {
    if (request.escapeOwner === undefined) this.corridor.releaseEscape(request);
    if (!request.group) return;
    const { width, height } = this.corridor;
    const bundle = this.bundles.get(request.group) ?? new Set<number>();
    for (const tile of record.path) {
      const x = tile % width;
      const y = (tile - x) / width;
      for (let dir = 0; dir < 4; dir++) {
        const nx = x + stepX[dir]!;
        const ny = y + stepY[dir]!;
        if (nx >= 0 && ny >= 0 && nx < width && ny < height) bundle.add(ny * width + nx);
      }
    }
    this.bundles.set(request.group, bundle);
  }

  private guide(request: NetRequest): Guide {
    const [from, to] = this.anchors(request);
    const start = move(from, from.direction);
    const goal = move(to, oppositeDirection[to.direction]);
    return { start, goal, channel: channelBetween(this.corridor, start, goal) };
  }

  /** Windows from the narrowest to the whole floorplan; each is built only when the search gets to it. */
  private* windows(request: NetRequest, { start, goal, channel }: Guide, relaxed: boolean): Generator<SearchOptions> {
    const { corridor } = this;
    const reach = request.kind === 'item' ? corridor.belts.reach : corridor.pipes.reach;
    const span = distance(start, goal);
    if (channel && !relaxed) yield { window: windowAround(corridor, channel, 1), limit: 3000 + 40 * span };
    // Wider channels keep room for tunnel entries and exits across perpendicular lines.
    if (channel) yield { window: windowAround(corridor, channel, 1 + Math.ceil(reach / channelCell)), limit: (relaxed ? 8000 : 6000) + 60 * span };
    if (!relaxed) {
      const margin = reach + 6;
      const window = { left: Math.min(start.tx, goal.tx) - margin, top: Math.min(start.ty, goal.ty) - margin,
        right: Math.max(start.tx, goal.tx) + margin + 1, bottom: Math.max(start.ty, goal.ty) + margin + 1 };
      yield { window, limit: 10_000 + 80 * span };
    }
    yield { limit: 25_000 };
  }

  /** Tries progressively wider search windows; the last stage covers the whole floorplan. */
  private attempt(request: NetRequest, guide: Guide, extra: ExtraCost | undefined): NetRecord | undefined {
    let index = 0;
    for (const options of this.windows(request, guide, false)) {
      const found = this.corridor.search(request, { ...options, ...extra }, this.budget);
      const record = found && this.corridor.commit(request, found);
      if (record) {
        this.stats.stages[Math.min(index, 3)]!++;
        this.remember(request, record);
        return record;
      }
      index++;
    }
    return undefined;
  }

  /** Places a net, negotiating space with ripable belt nets; returns false when the attempt must give up. */
  place(request: NetRequest): boolean {
    let current = request;
    try {
      const placed = this.placeQueue(request, (net) => { current = net; });
      if (!placed) this.stop('unroutable', current);
      return placed;
    } catch (error) {
      if (error instanceof CompactRoutingError && error.code === 'COMPACT_ROUTING_BUDGET') this.stop('budget', current);
      throw error;
    }
  }

  /** The net that stopped the last failed placement, for diagnostics. */
  lastStop: { kind: 'budget' | 'unroutable'; net: NetRequest } | undefined;

  private stop(kind: 'budget' | 'unroutable', net: NetRequest): void {
    this.lastStop = { kind, net };
    const key = `${kind} ${netName(net)}`;
    this.stats.stoppedOn[key] = (this.stats.stoppedOn[key] ?? 0) + 1;
  }

  private placeQueue(request: NetRequest, track: (net: NetRequest) => void): boolean {
    const { corridor } = this;
    const queue = [request];
    while (queue.length) {
      const net = queue.shift()!;
      track(net);
      this.stats.nets++;
      if (!net.sources.length || !net.targets.length) return this.fail();
      // A failed attempt leaves the corridor as it was, so the relaxed search keeps the channel and the costs.
      const guide = this.guide(net);
      const extra = this.extra(net);
      if (this.attempt(net, guide, extra)) continue;
      if (this.rips >= this.ripLimit) return this.fail();
      let relaxed;
      for (const options of this.windows(net, guide, true)) {
        relaxed = corridor.search(net, { ...options, relaxed: true, ...extra }, this.budget);
        if (relaxed) break;
      }
      if (!relaxed) return this.fail();
      const blockers = corridor.blockers(net, relaxed.tiles);
      if (!blockers.length) {
        // Nothing to rip: the plain search only ran out of nodes, so give it one deeper pass.
        const found = corridor.search(net, { limit: deepLimit, ...extra }, this.budget);
        const record = found && corridor.commit(net, found);
        if (!record) return this.fail();
        this.stats.stages[3]++;
        this.remember(net, record);
        continue;
      }
      if (blockers.length > maxBlockers || this.rips + blockers.length > this.ripLimit) return this.fail();
      for (const tile of relaxed.tiles) this.history.set(tile, (this.history.get(tile) ?? 0) + 1);
      const ripped = blockers.map((id) => corridor.rip(id));
      if (!this.attempt(net, this.guide(net), this.extra(net))) {
        for (const record of ripped) corridor.restore(record);
        return this.fail();
      }
      this.stats.stages[4]++;
      this.rips += ripped.length;
      this.stats.ripped += ripped.length;
      queue.push(...ripped.map(({ request: prior }) => prior));
    }
    return true;
  }

  private fail(): false {
    this.stats.failed++;
    return false;
  }
}
