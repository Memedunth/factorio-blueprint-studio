import type { EntityPrototype, IGameDataCatalog } from '@fbs/ir';
import { EntityRole, isBelt, isSplitter, isUndergroundBelt } from '../grid/entityRoles.js';
import { isInserter } from '../grid/inserterGeometry.js';

/** What stands in place of a building after one raise, by prototype (`next_upgrade` of the game). */
export type UpgradeLadder = Readonly<Record<string, string>>;

/** From the least work to replace to the most: a search gives back belts before it gives back inserters. */
export const upgradeGroups = ['inserters', 'assemblers', 'furnaces', 'belts', 'others'] as const;
/** `belts`: belts, undergrounds and splitters together, because a line is as fast as its slowest piece. */
export type UpgradeGroup = typeof upgradeGroups[number];

/** A building on its ladder. */
export interface UpgradeRung {
  readonly prototypeId: string;
  readonly group: UpgradeGroup;
  /** Raises from the first building of the ladder. */
  readonly level: number;
  /** The first building of the ladder. */
  readonly ladder: string;
  readonly next?: string;
}
export type UpgradeRungs = ReadonlyMap<string, UpgradeRung>;

export interface UpgradeOption {
  readonly group: UpgradeGroup;
  /** Buildings of the blueprint that have a next step. */
  readonly count: number;
  /** What the group can be raised to, named by its plain belt or its first building. */
  readonly levels: ReadonlyArray<{ readonly level: number; readonly prototypeId: string; readonly isResearched: boolean }>;
}

function groupOf(prototype: EntityPrototype): UpgradeGroup {
  if (isBelt(prototype) || isUndergroundBelt(prototype) || isSplitter(prototype)) return 'belts';
  if (isInserter(prototype)) return 'inserters';
  if (prototype.category === EntityRole.assembler) return 'assemblers';
  return prototype.category === EntityRole.furnace ? 'furnaces' : 'others';
}

/** Every building of the ladders that the catalog knows. */
export function upgradeRungs(ladder: UpgradeLadder, catalog: IGameDataCatalog): UpgradeRungs {
  const rungs = new Map<string, UpgradeRung>();
  const later = new Set(Object.values(ladder));
  for (const first of Object.keys(ladder)) {
    if (later.has(first)) continue;
    let level = 0;
    for (let id: string | undefined = first; id !== undefined && !rungs.has(id); id = ladder[id]) {
      let prototype: EntityPrototype;
      try {
        prototype = catalog.getEntity(id);
      } catch {
        break;
      }
      const next: string | undefined = ladder[id];
      rungs.set(id, { prototypeId: id, group: groupOf(prototype), level: level++, ladder: first, ...(next !== undefined && { next }) });
    }
  }
  return rungs;
}

/** The building at `level` of the same ladder, or the last one below it. */
export function raisedTo(rungs: UpgradeRungs, prototypeId: string, level: number): string {
  let rung = rungs.get(prototypeId);
  while (rung && rung.level < level && rung.next !== undefined && rungs.has(rung.next)) rung = rungs.get(rung.next);
  return rung?.prototypeId ?? prototypeId;
}

/** What a player can choose for each group of the blueprint. */
export function upgradeOptions(
  prototypeIds: Iterable<string>, rungs: UpgradeRungs, catalog: IGameDataCatalog, isResearched: (prototypeId: string) => boolean
): UpgradeOption[] {
  const counts = new Map<string, number>();
  for (const id of prototypeIds) if (rungs.get(id)?.next !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  return upgradeGroups.flatMap((group) => {
    const present = [...counts.keys()].map((id) => rungs.get(id)!).filter((rung) => rung.group === group);
    if (!present.length) return [];
    const top = Math.max(...[...rungs.values()].filter(({ ladder }) => present.some((rung) => rung.ladder === ladder)).map(({ level }) => level));
    const levels: Array<UpgradeOption['levels'][number]> = [];
    for (let level = Math.min(...present.map((rung) => rung.level)) + 1; level <= top; level++) {
      const ids = [...new Set(present.map(({ prototypeId }) => raisedTo(rungs, prototypeId, level)))].filter((id) => rungs.get(id)!.level === level);
      // A blueprint may have splitters of this tier and no plain belts.
      const prototypeId = ids.find((id) => isBelt(catalog.getEntity(id))) ?? ids[0];
      if (prototypeId !== undefined) levels.push({ level, prototypeId, isResearched: isResearched(prototypeId) });
    }
    return levels.length ? [{ group, count: present.reduce((sum, { prototypeId }) => sum + counts.get(prototypeId)!, 0), levels }] : [];
  });
}
