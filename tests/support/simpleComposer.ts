import type { EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { inserterEndpoints } from '../../packages/engine/src/grid/beltNetwork';
import { computeBeltStackFactors } from '../../packages/engine/src/grid/beltStacks';
import { EntityRole, isBelt, isSplitter, isUndergroundBelt } from '../../packages/engine/src/grid/entityRoles';
import { directionStep, oppositeDirection } from '../../packages/engine/src/grid/fluidGeometry';
import { isInserter } from '../../packages/engine/src/grid/inserterGeometry';
import { laneFromSide } from '../../packages/engine/src/grid/laneNetwork';
import type { LaneEdge, LaneIndex, LaneNode } from '../../packages/engine/src/grid/laneNetwork';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import type { PoleNode } from '../../packages/engine/src/assemblers/bridgeSearch';

/**
 * Simple versions of the algorithms that the composers run through indices, bit grids and caches: string-keyed maps, full
 * scans and object queues. Slow, and the definition of the right answer for `composer-indices.test.ts`.
 */

const key = (tx: number, ty: number) => `${tx},${ty}`;

export function simpleLaneNetwork(bp: SpatialBlueprintIR, catalog: IGameDataCatalog) {
  const nodes: LaneNode[] = [];
  const byTile = new Map<string, LaneNode>();
  const stackFactors = computeBeltStackFactors(bp, catalog);
  for (const entity of [...bp.entities].sort((a, b) => a.id - b.id)) {
    const prototype = catalog.getEntity(entity.prototypeId);
    const capacity = (prototype.beltCapacity ?? 0) * (stackFactors.get(entity.id) ?? 1);
    let kind: LaneNode['kind'];
    if (isBelt(prototype)) kind = 'belt';
    else if (isSplitter(prototype)) kind = EntityRole.splitter;
    else if (isUndergroundBelt(prototype) && entity.undergroundType) {
      kind = entity.undergroundType === 'input' ? 'underground-input' : 'underground-output';
    } else continue;
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const tiles: Array<{ tx: number; ty: number }> = [];
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.push({ tx: entity.tx + dx, ty: entity.ty + dy });
    // Order the halves from left to right of the travel direction.
    const [ax, ay] = directionStep[entity.dir];
    tiles.sort((a, b) => (-ay * a.tx + ax * a.ty) - (-ay * b.tx + ax * b.ty));
    const node: LaneNode = { index: nodes.length, entity, kind, dir: entity.dir, capacity, halves: tiles };
    nodes.push(node);
    for (const tile of tiles) byTile.set(key(tile.tx, tile.ty), node);
  }

  const edges: LaneEdge[] = [];
  const pending: Array<{ from: LaneNode; to: LaneNode; half?: number; toHalf?: 0 | 1 }> = [];
  for (const node of nodes) {
    if (node.kind === 'underground-input') {
      const [dx, dy] = directionStep[node.dir];
      const reach = catalog.getEntity(node.entity.prototypeId).maxUndergroundDistance ?? 0;
      for (let distance = 1; distance <= reach + 1; distance++) {
        const candidate = byTile.get(key(node.entity.tx + dx * distance, node.entity.ty + dy * distance));
        if (candidate?.entity.prototypeId !== node.entity.prototypeId || candidate.dir !== node.dir) continue;
        if (candidate.kind === 'underground-output') edges.push({ from: node, to: candidate, mapping: 'keep' });
        break;
      }
      continue;
    }
    const [dx, dy] = directionStep[node.dir];
    for (const [half, tile] of node.halves.entries()) {
      const tx = tile.tx + dx;
      const ty = tile.ty + dy;
      const to = byTile.get(key(tx, ty));
      if (!to || to === node || to.dir === oppositeDirection[node.dir]) continue;
      if (to.kind === EntityRole.splitter && to.dir !== node.dir) continue;
      if (to.kind === 'underground-output' && to.dir === node.dir) continue;
      const toHalf = to.kind === EntityRole.splitter ? to.halves.findIndex((h) => h.tx === tx && h.ty === ty) : -1;
      pending.push({
        from: node, to, ...(node.kind === EntityRole.splitter && { half }), ...(toHalf >= 0 && { toHalf: toHalf as 0 | 1 })
      });
    }
  }

  const feeders = new Map<LaneNode, typeof pending>();
  for (const link of pending) {
    const list = feeders.get(link.to) ?? [];
    list.push(link);
    feeders.set(link.to, list);
  }
  for (const [to, links] of feeders) {
    const rear = links.some(({ from }) => from.dir === to.dir);
    const sides = links.filter(({ from }) => from.dir !== to.dir);
    for (const link of links) {
      if (link.from.dir === to.dir) {
        edges.push({ ...link, mapping: 'keep' });
        continue;
      }
      // A lone perpendicular feed into a plain belt bends it; anything else is side-loading.
      const curve = to.kind === 'belt' && !rear && sides.length === 1;
      edges.push({
        ...link, mapping: curve ? 'keep' : laneFromSide(link.from.dir, to.dir),
        ...(to.kind !== 'belt' && { unmodeled: true })
      });
    }
  }
  edges.sort((a, b) => a.from.index - b.from.index || a.to.index - b.to.index);
  return { nodes, edges, byTile };
}

export function simplePortNearLane(spatial: SpatialBlueprintIR, local: { tx: number; ty: number }, catalog: IGameDataCatalog): LaneIndex | undefined {
  const { byTile, edges } = simpleLaneNetwork(spatial, catalog);
  const tiles = new Map<string, PlacedEntity>();
  for (const entity of spatial.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(key(entity.tx + dx, entity.ty + dy), entity);
  }
  const near = [0, 0];
  const seen = new Set<LaneNode>();
  for (let node = byTile.get(key(local.tx, local.ty)); node && !seen.has(node) && node.kind !== EntityRole.splitter;) {
    const current: LaneNode = node;
    seen.add(current);
    for (const arm of spatial.entities) {
      if (!isInserter(catalog.getEntity(arm.prototypeId))) continue;
      const [pickup, drop] = inserterEndpoints(arm, tiles);
      if (!pickup || byTile.get(key(pickup.tx, pickup.ty)) !== current || !drop || byTile.has(key(drop.tx, drop.ty))) continue;
      near[laneFromSide(arm.dir, current.dir)]!++;
    }
    const links: LaneEdge[] = edges.filter(({ from }) => from === current);
    node = links.length === 1 && links[0]!.mapping === 'keep' ? links[0]!.to : undefined;
  }
  return near[0] === near[1] ? undefined : near[0]! > near[1]! ? 0 : 1;
}

/** Coarse cells of the cheapest channel, taking the open cell of least cost (then least index) by a full scan. */
export function simpleChannel(grid: { columns: number; rows: number; capacity: Int32Array; usage: Int32Array }, start: number,
  goal: number): number[] | undefined {
  const { columns, rows, capacity, usage } = grid;
  const open = new Map<number, number>([[start, 0]]);
  const best = new Map<number, number>([[start, 0]]);
  const parent = new Map<number, number>();
  const done = new Set<number>();
  while (open.size) {
    let index = -1;
    let score = Infinity;
    for (const [cell, cost] of open) if (cost < score || (cost === score && cell < index)) [index, score] = [cell, cost];
    open.delete(index);
    done.add(index);
    if (index === goal) {
      const channel = [goal];
      while (channel.at(-1) !== start) channel.push(parent.get(channel.at(-1)!)!);
      return channel;
    }
    const x = index % columns;
    const y = (index - x) / columns;
    for (const [nx, ny] of [[x, y - 1], [x + 1, y], [x, y + 1], [x - 1, y]] as const) {
      if (nx < 0 || ny < 0 || nx >= columns || ny >= rows) continue;
      const next = ny * columns + nx;
      const free = capacity[next]!;
      const cost = score + (free ? 1 + 3 * (1 - free / 16) + 4 * Math.min(1, usage[next]! / free) : 25);
      if (done.has(next) || cost >= (best.get(next) ?? Infinity)) continue;
      best.set(next, cost);
      open.set(next, cost);
      parent.set(next, index);
    }
  }
  return undefined;
}

const squared = (a: PoleNode, b: PoleNode) => (2 * (a.tx - b.tx) + a.width - b.width) ** 2 + (2 * (a.ty - b.ty) + a.height - b.height) ** 2;
const inReach = (a: PoleNode, b: PoleNode) => squared(a, b) <= (2 * Math.min(a.reach, b.reach)) ** 2;

export function simpleLinkablePairs(poles: readonly PoleNode[], networkOf: (pole: PoleNode) => number): Array<{ a: PoleNode; b: PoleNode; d: number }> {
  return poles.flatMap((a, index) => poles.slice(index + 1).filter((b) => networkOf(a) !== networkOf(b) && inReach(a, b))
    .map((b) => ({ a, b, d: squared(a, b) })));
}

/** Breadth-first search over every free position; `spent` counts the positions taken from the queue. */
export function simpleBridge(sources: readonly PoleNode[], sinks: readonly PoleNode[], prototypes: readonly EntityPrototype[],
  blocked: Uint8Array, canvasWidth: number, canvasHeight: number, inLineFirst = false):
  { bridge?: { start: PoleNode; chain: PoleNode[]; end: PoleNode }; spent: number } {
  interface State { pole: PoleNode; prior?: State }
  const pending: State[] = sources.map((pole) => ({ pole }));
  /** Per prototype: not zero where no pole can stand or the queue already has one. */
  const visited = prototypes.map(() => new Uint8Array(canvasWidth * canvasHeight));
  let spent = 0;
  for (const state of pending) {
    spent++;
    const { pole } = state;
    const end = state.prior && sinks.find((candidate) => inReach(candidate, pole));
    if (end) {
      const chain: PoleNode[] = [];
      let at = state;
      for (; at.prior; at = at.prior) chain.unshift(at.pole);
      return { bridge: { start: at.pole, chain, end }, spent };
    }
    for (const [kind, { id, baseWidth: width, baseHeight: height, wireReach = 0 }] of prototypes.entries()) {
      const radius = Math.ceil(Math.min(wireReach, pole.reach)) + 1;
      for (const inLine of inLineFirst ? [true, false] : [false]) for (let ty = pole.ty - radius; ty <= pole.ty + radius; ty++) for (let tx = pole.tx - radius; tx <= pole.tx + radius; tx++) {
        if (inLine && Math.abs(2 * (tx - pole.tx) + width - pole.width) > 1 && Math.abs(2 * (ty - pole.ty) + height - pole.height) > 1) continue;
        if (tx < 0 || ty < 0 || tx + width > canvasWidth || ty + height > canvasHeight || visited[kind]![ty * canvasWidth + tx]) continue;
        const candidate: PoleNode = { id: 0, prototypeId: id, width, height, reach: wireReach, degree: 0, tx, ty };
        if (!inReach(pole, candidate)) continue;
        let space = true;
        for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) if (blocked[(ty + dy) * canvasWidth + tx + dx]) space = false;
        if (!space) {
          visited[kind]![ty * canvasWidth + tx] = 1;
          continue;
        }
        for (let at: State | undefined = state; at?.prior; at = at.prior) {
          const other = at.pole;
          if (tx < other.tx + other.width && other.tx < tx + width && ty < other.ty + other.height && other.ty < ty + height) space = false;
        }
        if (!space) continue;
        visited[kind]![ty * canvasWidth + tx] = 1;
        pending.push({ pole: candidate, prior: state });
      }
    }
  }
  return { spent };
}
