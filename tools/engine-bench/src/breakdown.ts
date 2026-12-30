import { getEntityFootprint } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { CardinalDir, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Area breakdown of the single factory. Every tile of the bounding box falls into exactly one row:
 * stamp (occupied or empty), entity between blocks (belt, pipe, pole, other) or empty tile outside stamps.
 *
 * Empty space outside stamps is divided as follows. A "channel" is a tile inside the rectangle of blocks bounded by
 * blocks on two opposite sides (of two pairs, the closer one); the channel cross-section goes across it. A "margin" is a
 * tile outside the rectangle of blocks, the cross-section goes across the side (corners are entirely excess). "Excess" is
 * the empty tiles of a cross-section beyond the largest number of longitudinal routes in any cross-section of the same
 * channel or margin; a belt that only crosses the channel does not count as a route. The rest of an empty channel or
 * margin is "within routes". A "packing hole" is an empty tile in the rectangle of blocks not bounded by blocks on two
 * opposite sides. The excess estimate is optimistic: room for turns and tunnel exits is not part of the needed width, and
 * excess outside the critical chain of blocks does not shrink the bounding box.
 */
export interface AreaBreakdown {
  area: number;
  stampTiles: number;
  stampEmpty: number;
  corridor: { belt: number; pipe: number; pole: number; other: number };
  empty: number;
  channelExcess: number;
  channelUsed: number;
  marginExcess: number;
  marginUsed: number;
  holes: number;
  /** Routes of `composition.beltFlows` in which at least one port faces away from its partner. */
  flowsFacingAway: number;
  flows: number;
}

const step: Record<CardinalDir, readonly [number, number]> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };

function kindOf(category: string): 'belt' | 'pipe' | 'pole' | 'other' {
  if (category === 'belt' || category === 'underground-belt' || category === 'splitter') return 'belt';
  if (category === 'pipe' || category === 'underground-pipe' || category === 'pump' || category === 'storage-tank') return 'pipe';
  return category === 'power-pole' ? 'pole' : 'other';
}

export function areaBreakdown(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): AreaBreakdown | null {
  if (!('composition' in spatial)) return null;
  const bp = spatial as CompactBlueprint;
  const { width: W, height: H } = bp;
  const N = W * H;
  const blockAt = new Int32Array(N).fill(-1);
  const occupied = new Array<'belt' | 'pipe' | 'pole' | 'other' | undefined>(N);
  const beltDir = new Array<CardinalDir | undefined>(N);
  const { blocks } = bp.composition;
  const hull = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  blocks.forEach((block, index) => {
    hull.left = Math.min(hull.left, block.tx);
    hull.top = Math.min(hull.top, block.ty);
    hull.right = Math.max(hull.right, block.tx + block.width);
    hull.bottom = Math.max(hull.bottom, block.ty + block.height);
    for (let y = block.ty; y < block.ty + block.height; y++) blockAt.fill(index, y * W + block.tx, y * W + block.tx + block.width);
  });
  for (const entity of bp.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const kind = kindOf(prototype.category);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) {
      const index = (entity.ty + dy) * W + entity.tx + dx;
      occupied[index] = kind;
      if (kind === 'belt') beltDir[index] = entity.dir;
    }
  }
  const result: AreaBreakdown = {
    area: N, stampTiles: 0, stampEmpty: 0, corridor: { belt: 0, pipe: 0, pole: 0, other: 0 }, empty: 0,
    channelExcess: 0, channelUsed: 0, marginExcess: 0, marginUsed: 0, holes: 0, flowsFacingAway: 0, flows: bp.composition.beltFlows.length
  };
  const scan = (x: number, y: number, dx: number, dy: number) => {
    let n = 0;
    for (;;) {
      x += dx;
      y += dy;
      if (x < hull.left || x >= hull.right || y < hull.top || y >= hull.bottom) return { hit: -1, n };
      const block = blockAt[y * W + x]!;
      if (block >= 0) return { hit: block, n };
      n++;
    }
  };
  // Channel or margin of every tile outside the stamps, with whether its cross-section is a row (vertical channel).
  const sections = new Map<string, Map<number, { tiles: number; tracks: number; empty: number }>>();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const index = y * W + x;
    const kind = occupied[index];
    if (!kind) result.empty++;
    if (blockAt[index]! >= 0) {
      result.stampTiles++;
      if (!kind) result.stampEmpty++;
      continue;
    }
    if (kind) result.corridor[kind]++;
    let key: string;
    const inRows = y >= hull.top && y < hull.bottom;
    const inColumns = x >= hull.left && x < hull.right;
    if (!inRows && !inColumns) key = 'corner';
    else if (!inColumns) key = x < hull.left ? 'margin:W' : 'margin:E';
    else if (!inRows) key = y < hull.top ? 'margin:N' : 'margin:S';
    else {
      const left = scan(x, y, -1, 0);
      const right = scan(x, y, 1, 0);
      const up = scan(x, y, 0, -1);
      const down = scan(x, y, 0, 1);
      const across = left.hit >= 0 && right.hit >= 0;
      const along = up.hit >= 0 && down.hit >= 0;
      if (across && (!along || left.n + right.n <= up.n + down.n)) key = `V:${left.hit}:${right.hit}`;
      else if (along) key = `H:${up.hit}:${down.hit}`;
      else key = 'hole';
    }
    const vertical = key.startsWith('V') || key === 'margin:W' || key === 'margin:E';
    const section = key === 'hole' || key === 'corner' ? 0 : vertical ? y : x;
    const group = sections.get(key) ?? new Map();
    sections.set(key, group);
    const entry = group.get(section) ?? { tiles: 0, tracks: 0, empty: 0 };
    group.set(section, entry);
    entry.tiles++;
    const dir = beltDir[index];
    const crossing = dir !== undefined && (vertical ? dir === 'E' || dir === 'W' : dir === 'N' || dir === 'S');
    if (!kind) entry.empty++;
    else if (!crossing) entry.tracks++;
  }
  for (const [key, group] of sections) {
    let empty = 0;
    let need = 0;
    for (const entry of group.values()) {
      empty += entry.empty;
      need = Math.max(need, entry.tracks);
    }
    if (key === 'hole') {
      result.holes += empty;
      continue;
    }
    if (key === 'corner') {
      result.marginExcess += empty;
      continue;
    }
    let excess = 0;
    for (const entry of group.values()) excess += Math.min(entry.empty, Math.max(0, entry.tiles - need));
    if (key.startsWith('margin')) {
      result.marginExcess += excess;
      result.marginUsed += empty - excess;
    } else {
      result.channelExcess += excess;
      result.channelUsed += empty - excess;
    }
  }
  for (const { source, target } of bp.composition.beltFlows) {
    const dx = target.tx - source.tx;
    const dy = target.ty - source.ty;
    const [ax, ay] = step[source.side];
    const [bx, by] = step[target.side];
    if (dx * ax + dy * ay < 0 || -dx * bx - dy * by < 0) result.flowsFacingAway++;
  }
  return result;
}
