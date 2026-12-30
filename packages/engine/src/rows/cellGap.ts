import type { IGameDataCatalog } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { Instance } from './factory.js';

/**
 * A cheap gap between neighbours in a column: most seams are visible from the outer rows, without building the nets of
 * both workshops. The answer is the same as in `seamGap`; where the outer rows do not prove it, `undefined`, and the
 * caller asks further.
 */

type Edge = 'N' | 'S';

interface EdgeProfile {
  /** Beacons and machines with modules: width bounds and the number of rows to the edge. */
  beacons: Array<{ left: number; right: number; radius: number; depth: number }>;
  machines: Array<{ left: number; right: number; depth: number }>;
  /** An inserter or underground line facing past the edge. */
  crosses: boolean;
  /** Columns of the outer row: belt towards the edge, any belt, pipe, machine with fluid. */
  leaving: Set<number>;
  belts: Set<number>;
  pipes: Set<number>;
  makers: Set<number>;
  /** An east-face port in the very outer row: in a narrower workshop the line from it runs along the seam. */
  port?: 'item' | 'fluid';
}

const profiles = new WeakMap<WiredBlueprint, Record<Edge, EdgeProfile>>();

function profileOf(instance: Instance, catalog: IGameDataCatalog): Record<Edge, EdgeProfile> {
  const { blueprint, ports, problem: { prototypes } } = instance;
  let known = profiles.get(blueprint);
  if (known) return known;
  const { height } = blueprint;
  const empty = (row: number): EdgeProfile => ({
    beacons: [], machines: [], crosses: false, leaving: new Set(), belts: new Set(), pipes: new Set(), makers: new Set(), port: ports.find(({ side, y }) => side === 'E' && y === row)?.port.kind
  });
  known = { N: empty(0), S: empty(height - 1) };
  const wet = (recipeId: string | undefined) => {
    if (recipeId === undefined) return true;
    const { ingredients, results } = catalog.getRecipe(recipeId);
    return [...ingredients, ...results].some(({ isFluid }) => isFluid);
  };
  /** Tunnels by prototype and column: rows. */
  const tunnels = new Map<string, number[]>();
  const tunnelKey = (id: string, x: number) => `${id}:${x}`;
  for (const { prototypeId, tx, ty } of blueprint.entities) if (catalog.getEntity(prototypeId).maxUndergroundDistance) {
    const key = tunnelKey(prototypeId, tx);
    tunnels.set(key, [...tunnels.get(key) ?? [], ty]);
  }
  for (const entity of blueprint.entities) {
    const { prototypeId, tx, ty, dir, undergroundType } = entity;
    const prototype = catalog.getEntity(prototypeId);
    if (prototype.category === 'power-pole') continue;
    const size = getEntityFootprint(prototype, dir);
    const beltish = prototype.beltCapacity !== undefined || prototype.category === 'belt' || undergroundType !== undefined;
    for (const edge of ['N', 'S'] as const) {
      const own = known[edge];
      const depth = edge === 'N' ? ty : height - ty - size.height;
      const box = { left: tx, right: tx + size.width, depth };
      if (prototype.beaconProfile) own.beacons.push({ ...box, radius: prototype.beaconProfile.supplyRadius });
      else if (prototype.moduleSlots) own.machines.push(box);
      if (isInserter(prototype)) {
        const reach = inserterReach(prototypeId) * directionStep[dir][1];
        own.crosses ||= [ty + reach, ty - reach].some((row) => (edge === 'N' ? row < 0 : row >= height));
      } else if (prototype.maxUndergroundDistance) {
        const way = undergroundType === 'input' ? dir : oppositeDirection[dir];
        own.crosses ||= way === edge && !tunnels.get(tunnelKey(prototypeId, tx))!.some((row) => (edge === 'N' ? row < ty : row > ty));
      }
      if (depth > 0) continue;
      for (let x = tx; x < tx + size.width; x++) {
        if (beltish) {
          own.belts.add(x);
          if (dir === edge) own.leaving.add(x);
        } else if (prototypeId === prototypes.pipe || prototypeId === prototypes.pipeToGround) own.pipes.add(x);
        else if (!isInserter(prototype) && !prototype.beaconProfile && wet(entity.recipeId)) own.makers.add(x);
      }
    }
  }
  profiles.set(blueprint, known);
  return known;
}

const meets = (a: ReadonlySet<number>, b: ReadonlySet<number>) => {
  for (const x of a) if (b.has(x)) return true;
  return false;
};

export function quickGap(upper: Instance, lower: Instance, catalog: IGameDataCatalog): number | undefined {
  const [above, below] = [profileOf(upper, catalog).S, profileOf(lower, catalog).N];
  let gap = 0;
  for (const [from, to, tolerant] of [[above, below, !!lower.problem.beaconRows], [below, above, !!upper.problem.beaconRows]] as const) {
    if (!tolerant) for (const beacon of from.beacons) for (const machine of to.machines) {
      if (machine.left < beacon.right + beacon.radius && machine.right > beacon.left - beacon.radius) gap = Math.max(gap, beacon.radius - beacon.depth - machine.depth);
    }
  }
  if (above.crosses || below.crosses) return undefined;
  if (gap) return gap;
  if (meets(above.leaving, below.belts) || meets(below.leaving, above.belts)) return undefined;
  if (meets(above.pipes, below.pipes) || meets(above.pipes, below.makers) || meets(above.makers, below.pipes) || meets(above.makers, below.makers)) return undefined;
  // The extension of a narrower workshop touches the other row only to the right of itself.
  for (const [own, other, from, to] of [[above, below, upper, lower], [below, above, lower, upper]] as const) {
    const start = from.blueprint.width;
    if (!own.port || start >= to.blueprint.width) continue;
    for (const list of own.port === 'fluid' ? [other.pipes, other.makers] : [other.leaving]) for (const x of list) if (x >= start - 1) return undefined;
  }
  return gap;
}
