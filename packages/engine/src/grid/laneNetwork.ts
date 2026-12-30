import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { directionStep, oppositeDirection } from './fluidGeometry.js';
import { getEntityFootprint } from './tileGrid.js';
import { cachedNetwork } from './networkCache.js';
import { EntityRole, isBelt, isSplitter, isUndergroundBelt } from './entityRoles.js';
import { computeBeltStackFactors } from './beltStacks.js';
import { tileIndex } from './tileIndex.js';

/** Lane 0 is right of the travel direction and lane 1 is left. */
export type LaneIndex = 0 | 1;

export function laneFromSide(from: CardinalDir, along: CardinalDir): LaneIndex {
  const [dx, dy] = directionStep[from];
  const [ax, ay] = directionStep[along];
  return dx * ay - dy * ax > 0 ? 0 : 1;
}

export interface LaneNode {
  index: number;
  entity: PlacedEntity;
  kind: 'belt' | 'underground-input' | 'underground-output' | typeof EntityRole.splitter;
  dir: CardinalDir;
  /** Items per second for both lanes together. */
  capacity: number;
  /** Splitter halves ordered left, right. */
  halves: Array<{ tx: number; ty: number }>;
}

export interface LaneEdge {
  from: LaneNode;
  to: LaneNode;
  /** `keep` preserves lanes; a lane index loads every item onto that lane of the target. */
  mapping: 'keep' | LaneIndex;
  /** The splitter half that feeds this edge. */
  half?: number;
  /** The half of the target splitter (`to.halves`, 0 = left, 1 = right of `to.dir`) that this edge feeds. */
  toHalf?: 0 | 1;
  unmodeled?: boolean;
}

/**
 * The lanes by which an item passes an edge. Side-loading an underground belt lets only one lane through: half of its tile
 * is closed (the front one of an entrance, the rear one of an exit).
 */
export function laneMoves({ from, to, mapping, unmodeled }: LaneEdge): Array<[LaneIndex, LaneIndex]> {
  if (mapping === 'keep') return [[0, 0], [1, 1]];
  if (!unmodeled) return [[0, mapping], [1, mapping]];
  const [ax, ay] = directionStep[from.dir];
  const [bx, by] = directionStep[to.dir];
  const rightIsFront = -ay * bx + ax * by > 0;
  const open = to.kind === 'underground-output' ? rightIsFront : !rightIsFront;
  return [[open ? 0 : 1, mapping]];
}

/** A splitter with a filter sends the chosen item only to its priority side and everything else to the other. */
export function passesSplitter({ from: { entity, kind }, half }: LaneEdge, itemId: string): boolean {
  if (kind !== EntityRole.splitter || !entity.splitterFilterItemId || half === undefined) return true;
  const side = entity.splitterOutputPriority === 'right' ? 1 : 0;
  return (half === side) === (entity.splitterFilterItemId === itemId);
}

const key = (tx: number, ty: number) => `${tx},${ty}`;

export interface LaneNetwork {
  nodes: LaneNode[];
  edges: LaneEdge[];
  /** The node on a tile: the same answer as `byTile.get(tileKey(tx, ty))`, without a string key. */
  nodeAt(tx: number, ty: number): LaneNode | undefined;
  /** Nodes by `tileKey`; built on the first read, so prefer `nodeAt`. */
  readonly byTile: ReadonlyMap<string, LaneNode>;
  tileKey: typeof key;
}

/** Lane-level transport graph with straight runs, curves, side-loading, underground pairs and splitters. */
export function buildLaneNetwork(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): LaneNetwork {
  return cachedNetwork('lane', bp, () => laneNetworkOf(bp, catalog));
}

/** Entities by ascending ID; almost every blueprint already lists them so. */
function byAscendingId(entities: readonly PlacedEntity[]): readonly PlacedEntity[] {
  for (let index = 1; index < entities.length; index++) {
    if (!(entities[index - 1]!.id <= entities[index]!.id)) return [...entities].sort((a, b) => a.id - b.id);
  }
  return entities;
}

function laneNetworkOf(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): LaneNetwork {
  const nodes: LaneNode[] = [];
  const stackFactors = computeBeltStackFactors(bp, catalog);
  const kinds = new Map<string, { prototype: EntityPrototype; belt: boolean; splitter: boolean; underground: boolean }>();
  for (const entity of byAscendingId(bp.entities)) {
    let role = kinds.get(entity.prototypeId);
    if (!role) {
      const prototype = catalog.getEntity(entity.prototypeId);
      kinds.set(entity.prototypeId, role = {
        prototype, belt: isBelt(prototype), splitter: isSplitter(prototype), underground: isUndergroundBelt(prototype)
      });
    }
    let kind: LaneNode['kind'];
    if (role.belt) kind = 'belt';
    else if (role.splitter) kind = EntityRole.splitter;
    else if (role.underground && entity.undergroundType) {
      kind = entity.undergroundType === 'input' ? 'underground-input' : 'underground-output';
    } else continue;
    const { prototype } = role;
    const capacity = (prototype.beltCapacity ?? 0) * (stackFactors.get(entity.id) ?? 1);
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const tiles: Array<{ tx: number; ty: number }> = [];
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.push({ tx: entity.tx + dx, ty: entity.ty + dy });
    // Order the halves from left to right of the travel direction.
    const [ax, ay] = directionStep[entity.dir];
    if (tiles.length > 1) tiles.sort((a, b) => (-ay * a.tx + ax * a.ty) - (-ay * b.tx + ax * b.ty));
    nodes.push({ index: nodes.length, entity, kind, dir: entity.dir, capacity, halves: tiles });
  }
  const indexAt = tileIndex(nodes.length, (index) => {
    const { entity, halves } = nodes[index]!;
    return halves.length === 1 ? { tx: entity.tx, ty: entity.ty, width: 1, height: 1 }
      : { tx: entity.tx, ty: entity.ty, ...getEntityFootprint(kinds.get(entity.prototypeId)!.prototype, entity.dir) };
  });
  const nodeAt = (tx: number, ty: number): LaneNode | undefined => {
    const index = indexAt(tx, ty);
    return index < 0 ? undefined : nodes[index];
  };

  const edges: LaneEdge[] = [];
  const pending: Array<{ from: LaneNode; to: LaneNode; half?: number; toHalf?: 0 | 1 }> = [];
  for (const node of nodes) {
    if (node.kind === 'underground-input') {
      const [dx, dy] = directionStep[node.dir];
      const reach = catalog.getEntity(node.entity.prototypeId).maxUndergroundDistance ?? 0;
      for (let distance = 1; distance <= reach + 1; distance++) {
        const candidate = nodeAt(node.entity.tx + dx * distance, node.entity.ty + dy * distance);
        if (candidate?.entity.prototypeId !== node.entity.prototypeId || candidate.dir !== node.dir) continue;
        if (candidate.kind === 'underground-output') edges.push({ from: node, to: candidate, mapping: 'keep' });
        break;
      }
      continue;
    }
    const [dx, dy] = directionStep[node.dir];
    for (let half = 0; half < node.halves.length; half++) {
      const tile = node.halves[half]!;
      const tx = tile.tx + dx;
      const ty = tile.ty + dy;
      const to = nodeAt(tx, ty);
      if (!to || to === node || to.dir === oppositeDirection[node.dir]) continue;
      if (to.kind === EntityRole.splitter && to.dir !== node.dir) continue;
      if (to.kind === 'underground-output' && to.dir === node.dir) continue;
      const toHalf = to.kind === EntityRole.splitter ? to.halves.findIndex((h) => h.tx === tx && h.ty === ty) : -1;
      pending.push({
        from: node, to, ...(node.kind === EntityRole.splitter && { half }), ...(toHalf >= 0 && { toHalf: toHalf as 0 | 1 })
      });
    }
  }

  // Nodes in the order of their first feeder, each with its feeders.
  const feeders = new Array<typeof pending | undefined>(nodes.length);
  const fed: LaneNode[] = [];
  for (const link of pending) {
    const list = feeders[link.to.index];
    if (list) {
      list.push(link);
      continue;
    }
    feeders[link.to.index] = [link];
    fed.push(link.to);
  }
  for (const to of fed) {
    const links = feeders[to.index]!;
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
  let byTile: Map<string, LaneNode> | undefined;
  return {
    nodes, edges, nodeAt, tileKey: key,
    get byTile() {
      if (!byTile) {
        byTile = new Map();
        for (const node of nodes) for (const tile of node.halves) byTile.set(key(tile.tx, tile.ty), node);
      }
      return byTile;
    }
  };
}
