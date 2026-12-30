import type { IGameDataCatalog } from '@fbs/ir';
import { isJointBlocked, type RailBlocks } from './blocks.js';
import { getRailSignalSlots, refusesForeignSignal, type WorldSignalSlot } from './geometry.js';

/** A place for a signal on the right of the trains that run along the given paths. */
export interface SignalSlot extends WorldSignalSlot {
  /** Smallest distance from the start of a path in 1/256 tile. */
  readonly distance: number;
  /** `entry` and `exit` lie at the border of the module. */
  readonly role: 'entry' | 'inner' | 'exit';
}

/**
 * Every place where a signal can stand for trains on the paths, in a fixed order. Places that
 * the game refuses do not count: too close to a foreign rail, or at a joint that a signal cannot split. Two slots may share a tile; a layout takes at most one of them.
 */
export function listSignalSlots(
  blocks: RailBlocks, paths: readonly (readonly number[])[], catalog: IGameDataCatalog
): SignalSlot[] {
  const slotKey = ({ tx, ty, direction }: WorldSignalSlot) => `${tx},${ty},${direction}`;
  const blockedEnds = new Set(blocks.joints.filter((joint) => isJointBlocked(blocks, joint)).flatMap(({ from, to }) => [from, to]));
  const refused = new Set<string>();
  const served = new Map<string, Set<number>>();
  blocks.graph.nodes.forEach((node, index) => {
    for (const endIndex of [0, 1] as const) {
      const { entering, leaving } = getRailSignalSlots(node.rail, endIndex, catalog);
      for (const slot of [...entering, ...leaving]) {
        const rails = served.get(slotKey(slot)) ?? new Set<number>();
        rails.add(index);
        served.set(slotKey(slot), rails);
        if (blockedEnds.has(2 * index + endIndex)) refused.add(slotKey(slot));
      }
    }
  });
  const rails = blocks.graph.nodes.map(({ rail }) => rail);
  const found = new Map<string, SignalSlot>();
  const offer = (slot: WorldSignalSlot, distance: number, role: SignalSlot['role']) => {
    const key = slotKey(slot);
    if (refused.has(key) || rails.some((rail, index) => refusesForeignSignal(rail, slot, catalog) && !served.get(key)!.has(index))) return;
    const known = found.get(key);
    if (!known || distance < known.distance) found.set(key, { ...slot, distance, role: known?.role ?? role });
  };
  for (const path of paths) {
    let distance = 0;
    path.forEach((state, at) => {
      const node = blocks.graph.nodes[state >> 1]!;
      const end = (state & 1) as 0 | 1;
      const { entering } = getRailSignalSlots(node.rail, (end ^ 1) as 0 | 1, catalog);
      for (const slot of entering) offer(slot, distance, at === 0 ? 'entry' : 'inner');
      distance += blocks.lengthUnits[state >> 1]!;
      const { leaving } = getRailSignalSlots(node.rail, end, catalog);
      for (const slot of leaving) offer(slot, distance, at === path.length - 1 ? 'exit' : 'inner');
    });
  }
  return [...found.values()].sort((a, b) => a.ty - b.ty || a.tx - b.tx || a.direction - b.direction);
}

