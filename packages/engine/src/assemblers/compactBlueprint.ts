import type { BlockPort, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { cachedNetwork } from '../grid/networkCache.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import type { Point } from './compactFloorplan.js';

export interface PackedBlock extends Point {
  id: string;
  width: number;
  height: number;
  firstEntityId: number;
  entityCount: number;
  ports: BlockPort[];
  production: readonly ProductionNode[];
}

export interface RoutedFlow {
  source: BlockPort;
  target: BlockPort;
  rate: number;
}

export interface CompactBlueprint extends WiredBlueprint {
  ports: BlockPort[];
  composition: {
    blocks: PackedBlock[];
    beltFlows: RoutedFlow[];
    fluidGroups: BlockPort[][];
  };
}

export function asCompactBlueprint(bp: SpatialBlueprintIR): CompactBlueprint | undefined {
  return 'composition' in bp ? bp as CompactBlueprint : undefined;
}

type EntityRange = Pick<PackedBlock, 'firstEntityId' | 'entityCount'>;

const inRange = (id: number, { firstEntityId, entityCount }: EntityRange) => id >= firstEntityId && id < firstEntityId + entityCount;

/** Indices of the non-empty ranges by their first entity, or `undefined` where two of them overlap. */
function disjointOrder(blocks: readonly EntityRange[]): number[] | undefined {
  const order = blocks.map((_, index) => index).filter((index) => blocks[index]!.entityCount > 0)
    .sort((a, b) => blocks[a]!.firstEntityId - blocks[b]!.firstEntityId || a - b);
  for (let at = 1; at < order.length; at++) {
    const previous = blocks[order[at - 1]!]!;
    if (previous.firstEntityId + previous.entityCount > blocks[order[at]!]!.firstEntityId) return undefined;
  }
  return order;
}

/**
 * Index of the first block, in array order, whose entity range holds `id`, or `-1`: the same block as
 * `blocks.findIndex((block) => id >= block.firstEntityId && id < block.firstEntityId + block.entityCount)`. Composers give
 * blocks disjoint ranges, which a binary search finds in `O(log blocks)`; overlapping ranges keep the linear search.
 */
export function entityBlockIndex(blocks: readonly EntityRange[]): (id: number) => number {
  const order = disjointOrder(blocks);
  if (!order) return (id) => blocks.findIndex((block) => inRange(id, block));
  const starts = order.map((index) => blocks[index]!.firstEntityId);
  return (id) => {
    // The last range that starts at or before `id`.
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle]! <= id) low = middle + 1;
      else high = middle;
    }
    const index = low > 0 ? order[low - 1]! : -1;
    return index >= 0 && inRange(id, blocks[index]!) ? index : -1;
  };
}

/**
 * The entities of each block in their order in `entities`, as filtering `entities` by the block's range gives them, in
 * one pass over the entities. An entity of overlapping ranges belongs to each of them, so then every block filters.
 */
function blockMembers<T extends { id: number }>(blocks: readonly EntityRange[], entities: readonly T[]): T[][] {
  if (!disjointOrder(blocks)) return blocks.map((block) => entities.filter(({ id }) => inRange(id, block)));
  const blockOf = entityBlockIndex(blocks);
  const members = blocks.map((): T[] => []);
  for (const entity of entities) {
    const index = blockOf(entity.id);
    if (index >= 0) members[index]!.push(entity);
  }
  return members;
}

export function validationDomains(bp: SpatialBlueprintIR): SpatialBlueprintIR[] {
  return cachedNetwork('domains', bp, () => validationDomainsOf(bp));
}

function validationDomainsOf(bp: SpatialBlueprintIR): SpatialBlueprintIR[] {
  const compact = asCompactBlueprint(bp);
  if (!compact) return [bp];
  const members = blockMembers(compact.composition.blocks, bp.entities);
  return compact.composition.blocks.map(({ id, tx, ty, width, height, ports, production }, index) => {
    const entities = members[index]!.map((entity) => ({ ...entity, tx: entity.tx - tx, ty: entity.ty - ty }));
    const localPorts = ports.map((port) => ({ ...port, tx: port.tx - tx, ty: port.ty - ty }));
    return { id, label: id, width, height, entities, production, ports: localPorts,
      inputs: localPorts.filter(({ direction }) => direction === 'in').map(toPortSpec),
      outputs: localPorts.filter(({ direction }) => direction === 'out').map(toPortSpec) };
  });
}
