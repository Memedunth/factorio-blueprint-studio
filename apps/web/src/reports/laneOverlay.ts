import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import type { LaneOverlay, LaneOverlayCell } from '@fbs/renderer';
import type { LaneLoads } from '../analysis/types';

type EntitySource = Pick<IGameDataCatalog, 'getEntity'>;

const beltCategories = new Set<string>(['belt', 'underground-belt', 'splitter']);

/**
 * Capacity of one lane as the engine's lane model counts it: a belt lane carries half the throughput,
 * and a splitter lane is that lane of both its belts together. `undefined` — the entity is not a belt.
 */
export function laneCapacity(prototype: EntityPrototype): number | undefined {
  if (!beltCategories.has(prototype.category) || !prototype.beltCapacity) return undefined;
  return prototype.category === 'splitter' ? prototype.beltCapacity : prototype.beltCapacity / 2;
}

/** Entity tiles taking rotation into account: a 2×1 splitter rotated east occupies 1×2. */
function footprint(entity: PlacedEntity, prototype: EntityPrototype): Array<[number, number]> {
  const turned = entity.dir === 'E' || entity.dir === 'W';
  const width = turned ? prototype.baseHeight : prototype.baseWidth;
  const height = turned ? prototype.baseWidth : prototype.baseHeight;
  const tiles: Array<[number, number]> = [];
  for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.push([entity.tx + dx, entity.ty + dy]);
  return tiles;
}

/** Overlay cells: the share of each lane's flow of its capacity for all belt tiles of the blueprint. */
export function buildLaneOverlay(blueprint: SpatialBlueprintIR, loads: LaneLoads, source: EntitySource): LaneOverlay {
  const cells: LaneOverlayCell[] = [];
  for (const entity of blueprint.entities) {
    const prototype = source.getEntity(entity.prototypeId);
    const capacity = laneCapacity(prototype);
    if (!capacity) continue;
    for (const [tx, ty] of footprint(entity, prototype)) {
      const [right, left] = loads.get(`${tx},${ty}`) ?? [0, 0];
      cells.push({ tx, ty, dir: entity.dir, lanes: [right / capacity, left / capacity] });
    }
  }
  return { cells };
}

export interface LaneTileInfo {
  /** Flow of the right and left lane, items per second. */
  loads: readonly [number, number];
  /** Capacity of one lane. */
  capacity: number;
  /** Splitter lanes span both its belts. */
  splitter: boolean;
}

/** What to show in the tooltip over a belt; for a splitter, its lanes, the same for both tiles. */
export function laneTileInfo(entity: { prototypeId: string; tx: number; ty: number; dir: CardinalDir }, loads: LaneLoads,
  source: EntitySource): LaneTileInfo | undefined {
  const prototype = source.getEntity(entity.prototypeId);
  const capacity = laneCapacity(prototype);
  if (!capacity) return undefined;
  return { loads: loads.get(`${entity.tx},${entity.ty}`) ?? [0, 0], capacity, splitter: prototype.category === 'splitter' };
}
