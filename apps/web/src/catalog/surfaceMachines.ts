import { spaceAgePreferredMachines } from '@fbs/data';
import { meetsSurfaceConditions } from '@fbs/engine';
import type { GameData } from './gameData';
import { defaultSurfaceId, isSurfaceId } from './gameDataId';
import type { MachineGroup } from './constraintChoices';

/**
 * Machines of a Space Age request by surface. The Space Age profile sets the machine order of each surface
 * (`spaceAgePreferredMachines`: the biochamber is first only on Gleba); a request in which the player chose no machines
 * carries exactly this order. A choice in advanced mode only puts the chosen machine of a group in the place of the
 * group's first machine in the surface order; the rest of the order stays. The base game does not call these functions.
 */

/** Machine order of the surface; an unknown surface gets the Nauvis order. */
export function surfaceMachineOrder(surfaceId: string | undefined): readonly string[] {
  return spaceAgePreferredMachines[isSurfaceId(surfaceId) ? surfaceId : defaultSurfaceId];
}

/** Categories the machine works in: crafting or research (labs). */
function jobsOf(game: GameData, id: string): readonly string[] {
  const entity = game.catalog.getEntity(id);
  return entity.craftingCategories?.length ? entity.craftingCategories : entity.category === 'lab' ? ['research'] : [];
}

const groupCache = new WeakMap<GameData, Map<string, readonly MachineGroup[]>>();

/**
 * Machine groups the player chooses from in Space Age: a group keeps the machines that share work with another machine of
 * the group (furnaces for smelting, assemblers, labs); a machine whose work is unique in its group (recycler, foundry)
 * displaces nothing, so it has no choice, and a group without such machines is not shown. The default is the first machine
 * of the group in surface order that works there under the surface conditions, otherwise the first in that order. In the
 * base game, the catalog groups.
 */
export function machineGroupsFor(game: GameData, surfaceId: string | undefined): readonly MachineGroup[] {
  if (game.id !== 'space-age') return game.machineGroups;
  const order = surfaceMachineOrder(surfaceId);
  const key = isSurfaceId(surfaceId) ? surfaceId : defaultSurfaceId;
  let bySurface = groupCache.get(game);
  if (!bySurface) groupCache.set(game, bySurface = new Map());
  const cached = bySurface.get(key);
  if (cached) return cached;
  const surface = game.catalog.getSurface(key);
  const rank = (id: string) => {
    const index = order.indexOf(id);
    return index < 0 ? order.length : index;
  };
  const groups: MachineGroup[] = [];
  for (const { role, machines } of game.machineGroups) {
    const options = machines.filter((id) => machines.some((other) => other !== id
      && jobsOf(game, other).some((job) => jobsOf(game, id).includes(job))));
    if (options.length < 2) continue;
    const ranked = [...options].sort((a, b) => rank(a) - rank(b));
    const allowed = ranked.find((id) => !surface || meetsSurfaceConditions(surface.properties, game.catalog.getEntity(id).surfaceConditions));
    groups.push({ role, machines: options, defaultId: allowed ?? ranked[0]! });
  }
  bySurface.set(key, groups);
  return groups;
}

/**
 * `preferredMachines` of a Space Age request: the surface order where the chosen machine of each group takes the place of
 * the group's first machine. Without a choice (or with default machines) it is exactly the surface order. A group's machine
 * that is missing from the surface order takes the place of the group's first machine that is in it.
 */
export function surfacePreferredMachines(
  game: GameData, surfaceId: string | undefined, machines: Readonly<Record<string, string>>
): string[] {
  const order = [...surfaceMachineOrder(surfaceId)];
  for (const { role, machines: options, defaultId } of machineGroupsFor(game, surfaceId)) {
    const chosen = machines[role];
    if (chosen === undefined || chosen === defaultId || !options.includes(chosen)) continue;
    const first = order.findIndex((id) => options.includes(id));
    const without = order.filter((id) => id !== chosen);
    const at = first < 0 ? without.length : without.findIndex((id) => options.includes(id));
    without.splice(at < 0 ? without.length : at, 0, chosen);
    order.splice(0, order.length, ...without);
  }
  return order;
}

/**
 * Form machines from the `preferredMachines` of a Space Age request: the first machine of each group in the list, unless it
 * is the one already first in surface order, or the default (on Gleba the biolab comes before the lab but does not work there).
 */
export function surfaceMachinesFromIntent(
  game: GameData, surfaceId: string | undefined, preferred: readonly string[] | undefined
): Record<string, string> {
  const order = surfaceMachineOrder(surfaceId);
  const machines: Record<string, string> = {};
  for (const { role, machines: options, defaultId } of machineGroupsFor(game, surfaceId)) {
    const first = preferred?.find((id) => options.includes(id));
    const natural = order.find((id) => options.includes(id));
    if (first !== undefined && first !== defaultId && first !== natural) machines[role] = first;
  }
  return machines;
}
