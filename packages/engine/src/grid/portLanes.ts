import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { directionStep } from './fluidGeometry.js';
import { buildLaneNetwork, laneFromSide } from './laneNetwork.js';
import type { LaneIndex, LaneNetwork, LaneNode } from './laneNetwork.js';
import { tileIndex } from './tileIndex.js';
import { getEntityFootprint } from './tileGrid.js';
import { EntityRole } from './entityRoles.js';
import { inserterReach, isInserter } from './inserterGeometry.js';

interface PortLanes {
  known: Map<string, LaneIndex | undefined>;
  nodeAt: LaneNetwork['nodeAt'];
  /** Arms that pick up from each node, by the lane next to them. */
  arms: ReadonlyMap<number, readonly [number, number]>;
  /** The node after each one whose only link keeps the lanes. */
  onward: ReadonlyMap<number, LaneNode>;
}

const nearLanes = new WeakMap<SpatialBlueprintIR, PortLanes>();

function portLanesOf(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): PortLanes {
  const { nodeAt, edges } = buildLaneNetwork(spatial, catalog);
  const { entities } = spatial;
  const entityAt = tileIndex(entities.length, (index) => {
    const { prototypeId, tx, ty, dir } = entities[index]!;
    const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    return { tx, ty, width, height };
  });
  const arms = new Map<number, [number, number]>();
  for (const arm of entities) {
    if (!isInserter(catalog.getEntity(arm.prototypeId))) continue;
    const [dx, dy] = directionStep[arm.dir];
    const reach = inserterReach(arm.prototypeId);
    const pickup = entities[entityAt(arm.tx + reach * dx, arm.ty + reach * dy)];
    const drop = entities[entityAt(arm.tx - reach * dx, arm.ty - reach * dy)];
    // The node on the corner of the entity that the arm reaches, as `inserterEndpoints` names it.
    const node = pickup && nodeAt(pickup.tx, pickup.ty);
    if (!node || node.kind === EntityRole.splitter || !drop || nodeAt(drop.tx, drop.ty)) continue;
    const count = arms.get(node.index) ?? [0, 0];
    count[laneFromSide(arm.dir, node.dir)]++;
    arms.set(node.index, count);
  }
  const links = new Map<number, number>();
  for (const { from } of edges) links.set(from.index, (links.get(from.index) ?? 0) + 1);
  const onward = new Map<number, LaneNode>();
  for (const { from, to, mapping } of edges) if (mapping === 'keep' && links.get(from.index) === 1) onward.set(from.index, to);
  return { known: new Map(), nodeAt, arms, onward };
}

/**
 * The lane that the machines behind an input port empty first: the one next to their arms. Read off the arms along
 * the belt run behind the port; `undefined` when the run has none or arms on both sides weigh the same.
 */
export function portNearLane(spatial: SpatialBlueprintIR, local: { tx: number; ty: number }, catalog: IGameDataCatalog): LaneIndex | undefined {
  let lanes = nearLanes.get(spatial);
  if (!lanes) nearLanes.set(spatial, lanes = portLanesOf(spatial, catalog));
  const { known, nodeAt, arms, onward } = lanes;
  const id = `${local.tx},${local.ty}`;
  if (known.has(id)) return known.get(id);
  const near = [0, 0];
  const seen = new Set<number>();
  for (let node = nodeAt(local.tx, local.ty); node && !seen.has(node.index) && node.kind !== EntityRole.splitter;) {
    seen.add(node.index);
    const count = arms.get(node.index);
    if (count) { near[0]! += count[0]; near[1]! += count[1]; }
    node = onward.get(node.index);
  }
  const lane = near[0] === near[1] ? undefined : near[0]! > near[1]! ? 0 : 1;
  known.set(id, lane);
  return lane;
}
