import type { EntityCategory, IGameDataCatalog } from '@fbs/ir';
import { EntityRole, isPowerPole, isSplitter, isUndergroundPipe } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import { channelWidth, sidePorts } from './compactClusters.js';
import type { ChannelTier } from './compactClusters.js';
import type { Floorplan, PlacedBlock } from './compactFloorplan.js';

/**
 * Channel and perimeter widths read off the tracks that a routed attempt actually ran,
 * instead of the channel tier's estimate from the number of ports facing a side.
 *
 * The router needs the floorplan before it knows the tracks, so the widths come from a first routing on the tier's
 * floorplan. `routeChannelFloorplan` measures, for every pair of blocks that face each other across a channel (and for
 * every block and the perimeter), the largest number of tracks that run lengthwise through one cross-section of that
 * channel, and builds a floorplan with the same block order and orientation where each gap is that number plus
 * `slack`, never wider than before. Belts and tunnels that only cross a channel get shorter and need no width. The
 * caller reroutes the new floorplan from scratch and keeps the first result when the second one fails or is not
 * smaller.
 *
 * When the narrowed floorplan does not route, `widenAt` adds width only to the channels and margins
 * next to the tiles where routing failed (the ports or the mouths of the net that found no path), and the caller
 * narrows and routes again with that widening.
 */

/** Extra width per channel (`x:a,b` or `y:a,b` by block index) and per margin, on top of the measured tracks. */
export interface ChannelWidening {
  gaps: Map<string, number>;
  lead: { x: number; y: number };
  trail: { x: number; y: number };
}

export const noWidening = (): ChannelWidening => ({ gaps: new Map(), lead: { x: 0, y: 0 }, trail: { x: 0, y: 0 } });

const transport = new Set<EntityCategory>([EntityRole.belt, EntityRole.undergroundBelt, EntityRole.splitter]);
const fluid = new Set<EntityCategory>([EntityRole.pipe, EntityRole.pump, EntityRole.storageTank]);

interface Rect { tx: number; ty: number; width: number; height: number }

/** Tracks per tile outside the blocks: bit 1 runs along a vertical channel, bit 2 along a horizontal one. */
function trackGrid(floorplan: Floorplan, routed: CompactBlueprint, origin: { left: number; top: number }, catalog: IGameDataCatalog): Uint8Array {
  const { width, height } = floorplan;
  const grid = new Uint8Array(width * height);
  const inside = new Uint8Array(width * height);
  for (const { tx, ty, spatial } of floorplan.blocks) {
    for (let y = Math.max(0, ty); y < Math.min(height, ty + spatial.height); y++) inside.fill(1, y * width + Math.max(0, tx), y * width + Math.min(width, tx + spatial.width));
  }
  for (const entity of routed.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    // Poles are placed again after every routing; they need no channel width of their own.
    if (isPowerPole(prototype)) continue;
    const { width: w, height: h } = getEntityFootprint(prototype, entity.dir);
    let bits = 3;
    // A splitter is two tiles wide across its direction: it needs width on both axes.
    if (!isSplitter(prototype) && (transport.has(prototype.category) || isUndergroundPipe(prototype))) {
      bits = entity.dir === 'N' || entity.dir === 'S' ? 1 : 2;
    } else if (fluid.has(prototype.category)) {
      bits = 3;
    }
    for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) {
      const x = entity.tx + dx + origin.left;
      const y = entity.ty + dy + origin.top;
      const index = y * width + x;
      if (x < 0 || y < 0 || x >= width || y >= height || inside[index]) continue;
      grid[index] = grid[index]! | bits;
    }
  }
  return grid;
}

/** Tiles of the block's beacon reach that lie past each edge: a neighbour's machines must stay out of it. */
function beaconOverreach(block: PlacedBlock, catalog: IGameDataCatalog): { N: number; E: number; S: number; W: number } {
  const reach = { N: 0, E: 0, S: 0, W: 0 };
  const { spatial } = block;
  for (const entity of spatial.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    const radius = prototype.beaconProfile?.supplyRadius;
    if (!radius) continue;
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    reach.W = Math.max(reach.W, radius - entity.tx);
    reach.N = Math.max(reach.N, radius - entity.ty);
    reach.E = Math.max(reach.E, entity.tx + width + radius - spatial.width);
    reach.S = Math.max(reach.S, entity.ty + height + radius - spatial.height);
  }
  return reach;
}

type Axis = 'x' | 'y';

interface AxisPlan {
  /** Gap between consecutive blocks on a scan line, keyed `a,b` by block index. */
  gaps: Map<string, number>;
  lead: number;
  trail: number;
}

/**
 * Measures one axis. For `x`, every row is a scan line: consecutive blocks on the row face each other across a vertical
 * channel, and the tracks counted are those running north–south in that channel; the first and last segments of the
 * row are the perimeter.
 */
function measure(axis: Axis, rects: readonly Rect[], grid: Uint8Array, width: number, height: number): AxisPlan {
  const lines = axis === 'x' ? height : width;
  const length = axis === 'x' ? width : height;
  const bit = axis === 'x' ? 1 : 2;
  const at = (line: number, pos: number) => grid[axis === 'x' ? line * width + pos : pos * width + line]!;
  const start = (r: Rect) => axis === 'x' ? r.tx : r.ty;
  const size = (r: Rect) => axis === 'x' ? r.width : r.height;
  const covers = (r: Rect, line: number) => axis === 'x' ? line >= r.ty && line < r.ty + r.height : line >= r.tx && line < r.tx + r.width;
  const gaps = new Map<string, number>();
  let lead = 0;
  let trail = 0;
  const order = rects.map((_, index) => index).sort((a, b) => start(rects[a]!) - start(rects[b]!) || a - b);
  for (let line = 0; line < lines; line++) {
    const row = order.filter((index) => covers(rects[index]!, line));
    if (!row.length) continue;
    const count = (from: number, to: number) => {
      let tracks = 0;
      for (let pos = Math.max(0, from); pos < Math.min(length, to); pos++) if (at(line, pos) & bit) tracks++;
      return tracks;
    };
    lead = Math.max(lead, count(0, start(rects[row[0]!]!)));
    const last = rects[row.at(-1)!]!;
    trail = Math.max(trail, count(start(last) + size(last), length));
    for (let i = 1; i < row.length; i++) {
      const a = rects[row[i - 1]!]!;
      const key = `${row[i - 1]},${row[i]}`;
      gaps.set(key, Math.max(gaps.get(key) ?? 0, count(start(a) + size(a), start(rects[row[i]!]!))));
    }
  }
  return { gaps, lead, trail };
}

/**
 * One-dimensional compaction along `axis` (longest path in block order). Gaps measured between consecutive blocks
 * use the routed tracks plus `slack`; a pair that only becomes adjacent after the other axis moved keeps the tier's
 * channel. No gap or margin grows.
 */
function compactAxis(axis: Axis, rects: Rect[], measured: AxisPlan, original: readonly Rect[], minimum: (a: number, b: number) => number,
  tierGap: (a: number, b: number) => number, slack: number, oldLead: number, oldTrail: number,
  widening: ChannelWidening, apart: (a: number, b: number) => boolean = () => false): { lead: number; length: number } {
  const start = (r: Rect) => axis === 'x' ? r.tx : r.ty;
  const size = (r: Rect) => axis === 'x' ? r.width : r.height;
  const crossStart = (r: Rect) => axis === 'x' ? r.ty : r.tx;
  const crossSize = (r: Rect) => axis === 'x' ? r.height : r.width;
  const set = (r: Rect, value: number) => { if (axis === 'x') r.tx = value; else r.ty = value; };
  const lead = Math.min(oldLead, measured.lead + slack + widening.lead[axis]);
  const trail = Math.min(oldTrail, measured.trail + slack + widening.trail[axis]);
  const order = rects.map((_, index) => index).sort((a, b) => start(original[a]!) - start(original[b]!) || a - b);
  const placed: number[] = [];
  let end = 0;
  for (const b of order) {
    let position = lead;
    for (const a of placed) {
      const ra = rects[a]!;
      const rb = rects[b]!;
      // Blocks that share a scan line constrain each other on this axis; so do blocks too close across it (`apart`),
      // which must not come to share one.
      if (crossStart(ra) >= crossStart(rb) + crossSize(rb) || crossStart(rb) >= crossStart(ra) + crossSize(ra)) {
        if (apart(a, b)) position = Math.max(position, start(ra) + size(ra));
        continue;
      }
      const originalGap = start(original[b]!) - start(original[a]!) - size(original[a]!);
      const key = `${a},${b}`;
      const gap = measured.gaps.has(key)
        ? Math.min(originalGap, Math.max(measured.gaps.get(key)! + slack + (widening.gaps.get(`${axis}:${key}`) ?? 0), minimum(a, b)))
        : Math.max(tierGap(a, b), minimum(a, b));
      position = Math.max(position, start(ra) + size(ra) + gap);
    }
    set(rects[b]!, position);
    placed.push(b);
    end = Math.max(end, position + size(rects[b]!));
  }
  return { lead, length: end + trail };
}

/**
 * The floorplan with channel and perimeter widths from the routed tracks, or `undefined` when it is not smaller.
 * `origin` is the routed blueprint's offset in floorplan coordinates.
 */
export function routeChannelFloorplan(floorplan: Floorplan, routed: CompactBlueprint, origin: { left: number; top: number },
  tier: ChannelTier, catalog: IGameDataCatalog, slack: number, widening = noWidening()): Floorplan | undefined {
  const { width, height, blocks } = floorplan;
  const grid = trackGrid(floorplan, routed, origin, catalog);
  const original: Rect[] = blocks.map(({ tx, ty, spatial }) => ({ tx, ty, width: spatial.width, height: spatial.height }));
  const rects = original.map((rect) => ({ ...rect }));
  const reach = blocks.map((block) => beaconOverreach(block, catalog));
  const sides = blocks.map(({ spatial }) => sidePorts(spatial.ports ?? []));
  const left = Math.min(...original.map(({ tx }) => tx));
  const top = Math.min(...original.map(({ ty }) => ty));
  const right = width - Math.max(...original.map(({ tx, width: w }) => tx + w));
  const bottom = height - Math.max(...original.map(({ ty, height: h }) => ty + h));

  const xPlan = measure('x', original, grid, width, height);
  const yPlan = measure('y', original, grid, width, height);
  // A port opening into a channel needs a tile to leave the face and one to turn.
  const opens = (count: number) => (count > 0 ? 1 : 0);
  const xMinimum = (a: number, b: number) => Math.max(1 + opens(sides[a]!.E) + opens(sides[b]!.W), reach[a]!.E, reach[b]!.W);
  const x = compactAxis('x', rects, xPlan, original, xMinimum, (a, b) => channelWidth(tier, sides[a]!.E, sides[b]!.W), slack, left, right, widening);
  // After the x pass, two blocks closer than their x minimum, with a port or a beacon's reach on the facing sides, must
  // stay in separate rows: the y pass keeps them apart. Facing sides without either may touch.
  const tooClose = (a: number, b: number) => {
    const [l, r] = rects[a]!.tx <= rects[b]!.tx ? [a, b] : [b, a];
    const facing = sides[l]!.E + sides[r]!.W + reach[l]!.E + reach[r]!.W > 0;
    return facing && rects[r]!.tx - rects[l]!.tx - rects[l]!.width < xMinimum(l, r);
  };
  const y = compactAxis('y', rects, yPlan, original, (a, b) => Math.max(1 + opens(sides[a]!.S) + opens(sides[b]!.N), reach[a]!.S, reach[b]!.N),
    (a, b) => channelWidth(tier, sides[a]!.S, sides[b]!.N), slack, top, bottom, widening, tooClose);
  if (x.length * y.length >= width * height) return undefined;
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const a = rects[i]!;
    const b = rects[j]!;
    if (a.tx < b.tx + b.width && b.tx < a.tx + a.width && a.ty < b.ty + b.height && b.ty < a.ty + a.height) return undefined;
  }
  return {
    blocks: blocks.map((block, index) => ({ ...block, tx: rects[index]!.tx, ty: rects[index]!.ty })),
    width: x.length, height: y.length, cost: floorplan.cost
  };
}

/**
 * Mechanism (b'): `step` more tiles for every channel and margin of `narrow` that the box around the failure points
 * (grown by `reach`) touches. Returns whether anything was added. A channel is the strip between two blocks that share
 * rows (x) or columns (y); a margin is the strip between the blocks and the floorplan edge.
 */
export function widenAt(narrow: Floorplan, points: ReadonlyArray<{ tx: number; ty: number }>, widening: ChannelWidening,
  step: number, reach: number): boolean {
  if (!points.length) return false;
  const box = {
    left: Math.min(...points.map(({ tx }) => tx)) - reach, right: Math.max(...points.map(({ tx }) => tx)) + 1 + reach,
    top: Math.min(...points.map(({ ty }) => ty)) - reach, bottom: Math.max(...points.map(({ ty }) => ty)) + 1 + reach
  };
  const rects: Rect[] = narrow.blocks.map(({ tx, ty, spatial }) => ({ tx, ty, width: spatial.width, height: spatial.height }));
  const touches = (left: number, top: number, right: number, bottom: number) =>
    left < box.right && box.left < right && top < box.bottom && box.top < bottom && left < right && top < bottom;
  let added = false;
  const add = (key: string) => {
    widening.gaps.set(key, (widening.gaps.get(key) ?? 0) + step);
    added = true;
  };
  for (let a = 0; a < rects.length; a++) for (let b = 0; b < rects.length; b++) {
    const ra = rects[a]!;
    const rb = rects[b]!;
    if (ra.tx + ra.width <= rb.tx && touches(ra.tx + ra.width, Math.max(ra.ty, rb.ty), rb.tx, Math.min(ra.ty + ra.height, rb.ty + rb.height))) {
      add(`x:${a},${b}`);
    }
    if (ra.ty + ra.height <= rb.ty && touches(Math.max(ra.tx, rb.tx), ra.ty + ra.height, Math.min(ra.tx + ra.width, rb.tx + rb.width), rb.ty)) {
      add(`y:${a},${b}`);
    }
  }
  const hull = {
    left: Math.min(...rects.map(({ tx }) => tx)), top: Math.min(...rects.map(({ ty }) => ty)),
    right: Math.max(...rects.map(({ tx, width }) => tx + width)), bottom: Math.max(...rects.map(({ ty, height }) => ty + height))
  };
  const margin = (side: 'lead' | 'trail', axis: Axis) => {
    widening[side][axis] += step;
    added = true;
  };
  if (box.left < hull.left) margin('lead', 'x');
  if (box.right > hull.right) margin('trail', 'x');
  if (box.top < hull.top) margin('lead', 'y');
  if (box.bottom > hull.bottom) margin('trail', 'y');
  return added;
}
