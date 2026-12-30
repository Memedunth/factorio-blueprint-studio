import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { buildBeltNetwork } from '../grid/beltNetwork.js';
import { buildFluidNetwork } from '../grid/fluidNetwork.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { isPipe, isUndergroundPipe } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import { PowerCoverageRule } from '../validators/powerCoverageRule.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import type { Floorplan, Point } from './compactFloorplan.js';

type Axis = 'tx' | 'ty';
type Rectangle = Point & { width: number; height: number };
type Entity = { entity: PlacedEntity; prototype: EntityPrototype };
const sizeOf = (axis: Axis) => axis === 'tx' ? 'width' : 'height';

/** Prefix sum of removed tiles. Rectangles travel as a unit because no removed tile crosses them. */
function collapse(size: number, remove: (coordinate: number) => boolean): Int32Array {
  const shifts = new Int32Array(size + 1);
  for (let i = 0; i < size; i++) shifts[i + 1] = shifts[i]! + Number(remove(i));
  return shifts;
}

function usedStrips(rectangles: readonly Rectangle[], axis: Axis, size: number): Uint8Array {
  const used = new Uint8Array(size);
  for (const rect of rectangles) used.fill(1, Math.max(0, rect[axis]), Math.max(0, rect[axis] + rect[sizeOf(axis)]));
  return used;
}

/** Pulls opposing block banks closer for one bounded full reroute. Leaves at least two tiles at the edge. */
export function tightenFloorplan(layout: Floorplan, minimum: number): Floorplan {
  let result = layout;
  for (const axis of ['tx', 'ty'] as const) {
    const dimension = sizeOf(axis);
    const size = result[dimension];
    const rectangles = result.blocks.map(({ tx, ty, spatial }) => ({ tx, ty, width: spatial.width, height: spatial.height }));
    const used = usedStrips(rectangles, axis, size);
    const first = used.indexOf(1);
    const last = used.lastIndexOf(1);
    const removable = new Uint8Array(size);
    for (let start = first + 1; start < last; start++) {
      if (used[start]) continue;
      let end = start + 1;
      while (!used[end]) end++;
      const count = Math.min(2, end - start - minimum);
      if (count > 0) removable.fill(1, end - count, end);
      start = end;
    }
    const shifts = collapse(size, (coordinate) => {
      if (coordinate < first) return coordinate < Math.min(1, first - minimum - 1);
      if (coordinate > last) return coordinate >= Math.max(size - 1, last + minimum + 2);
      return removable[coordinate] === 1;
    });
    const removed = shifts[size]!;
    if (removed) result = { ...result, [dimension]: size - removed,
      blocks: result.blocks.map((block) => ({ ...block, [axis]: block[axis] - shifts[block[axis]]! })) };
  }
  return result;
}

function pipeFace({ entity, prototype }: Entity, side: CardinalDir): boolean {
  if (isUndergroundPipe(prototype)) return entity.dir === side;
  return isPipe(prototype) || Boolean(prototype.fluidBoxes?.length);
}

function feeds({ entity, prototype }: Entity, to: Entity, side: CardinalDir): boolean {
  return Boolean(prototype.beltCapacity && to.prototype.beltCapacity && entity.dir === side
    && entity.undergroundType !== 'input' && to.entity.dir !== oppositeDirection[side]
    && (to.entity.undergroundType !== 'output' || to.entity.dir !== side));
}

/** Keep a buffer wherever a new contact could join pipes or cause a belt side-load. */
function crossesBuffer(first: Entity | undefined, second: Entity | undefined, side: CardinalDir): boolean {
  if (!first || !second) return false;
  const opposite = oppositeDirection[side];
  return (pipeFace(first, side) && pipeFace(second, opposite)) || feeds(first, second, side) || feeds(second, first, opposite);
}

function compressAxis(bp: CompactBlueprint, catalog: IGameDataCatalog, axis: Axis): CompactBlueprint {
  const dimension = sizeOf(axis);
  const size = bp[dimension];
  const across = axis === 'tx' ? bp.height : bp.width;
  const forward = axis === 'tx' ? 'E' : 'S';
  const footprints = bp.entities.map((entity) => {
    const prototype = catalog.getEntity(entity.prototypeId);
    return { entity, prototype, ...getEntityFootprint(prototype, entity.dir) };
  });
  const used = usedStrips([...bp.composition.blocks, ...footprints.map(({ entity, width, height }) =>
    ({ tx: entity.tx, ty: entity.ty, width, height }))], axis, size);
  if (used.indexOf(0) === -1) return bp;
  const tiles = new Map<number, Entity>();
  for (const entry of footprints) {
    const { entity, width, height, prototype } = entry;
    if (!prototype.beltCapacity && !pipeFace(entry, entity.dir)) continue;
    for (let y = entity.ty; y < entity.ty + height; y++) for (let x = entity.tx; x < entity.tx + width; x++) {
      tiles.set(axis === 'tx' ? x * across + y : y * across + x, entry);
    }
  }
  const removals = new Uint8Array(size);
  for (let start = 1; start < size - 1; start++) {
    if (used[start]) continue;
    let end = start + 1;
    while (end < size && !used[end]) end++;
    // Keep the outside boundary and one tile at a seam that could create a new connection.
    if (end === size) break;
    let buffer = false;
    for (let i = 0; i < across; i++) {
      if (!crossesBuffer(tiles.get((start - 1) * across + i), tiles.get(end * across + i), forward)) continue;
      buffer = true;
      break;
    }
    removals.fill(1, start + Number(buffer), end);
    start = end;
  }
  const shifts = collapse(size, (coordinate) => removals[coordinate] === 1);
  const removed = shifts[size]!;
  if (!removed) return bp;
  const move = <T extends Point>(point: T): T => ({ ...point, [axis]: point[axis] - shifts[point[axis]]! });
  const ports = bp.ports.map(move);
  return { ...bp, [dimension]: size - removed, entities: bp.entities.map(move), ports,
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec),
    composition: {
      blocks: bp.composition.blocks.map((block) => ({ ...move(block), ports: block.ports.map(move) })),
      beltFlows: bp.composition.beltFlows.map(({ source, target, rate }) => ({ source: move(source), target: move(target), rate })),
      fluidGroups: bp.composition.fluidGroups.map((group) => group.map(move))
    } };
}

function keepsTunnels(before: CompactBlueprint, after: CompactBlueprint, catalog: IGameDataCatalog): boolean {
  const belts = buildBeltNetwork(after, catalog);
  const fluids = buildFluidNetwork(after, catalog);
  if (belts.issues.some(({ code }) => code === 'UNDERGROUND_BELT_PAIR')
    || fluids.issues.some(({ code }) => code === 'UNDERGROUND_PIPE_PAIR')) return false;
  const previousBelts = buildBeltNetwork(before, catalog).next;
  for (const { id, undergroundType } of before.entities) {
    if (undergroundType === 'input' && previousBelts.get(id)?.id !== belts.next.get(id)?.id) return false;
  }
  const pipePartners = new Map([...fluids.partners].map(([a, b]) => [a.entity.id, b.entity.id]));
  return [...buildFluidNetwork(before, catalog).partners]
    .every(([a, b]) => pipePartners.get(a.entity.id) === b.entity.id);
}

/** A strictly monotone shift of occupied strips preserves the order of every collinear tunnel's endpoints. */
export function compactEmptyStrips(bp: CompactBlueprint, catalog: IGameDataCatalog): CompactBlueprint {
  const candidate = compressAxis(compressAxis(bp, catalog, 'tx'), catalog, 'ty');
  if (candidate === bp || !keepsTunnels(bp, candidate, catalog)) return bp;
  return new PowerCoverageRule().validate(candidate, catalog).length ? bp : candidate;
}
