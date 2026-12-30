import type { CardinalDir } from '@fbs/ir';
import { vectors } from './types';
import type { DrawEntity } from './types';

/**
 * How the game picks a sprite by neighbors: belt turn and pipe connection shape.
 * Pure functions over entity lookup by tile; they do not depend on the skin.
 */

export type TileLookup = (tx: number, ty: number) => DrawEntity | undefined;

/** Whether an entity unloads items from any of its tiles onto tile `(tx, ty)`. */
export function feedsInto(entity: DrawEntity | undefined, tx: number, ty: number): boolean {
  if (!entity) return false;
  const isOutput = entity.category === 'belt' || entity.category === 'splitter'
    || (entity.category === 'underground-belt' && entity.undergroundType === 'output');
  if (!isOutput) return false;
  const [dx, dy] = vectors[entity.dir];
  const fx = tx - dx;
  const fy = ty - dy;
  return fx >= entity.tx && fx < entity.tx + entity.width && fy >= entity.ty && fy < entity.ty + entity.height;
}

/**
 * The belt variant: straight (`N`) or a turn (`W>N`: enters from the west, exits north).
 * The game turns a belt only when nobody feeds it from behind and exactly one neighbor feeds it from the side.
 */
export function beltVariant(belt: DrawEntity, at: TileLookup): string {
  const [dx, dy] = vectors[belt.dir];
  if (feedsInto(at(belt.tx - dx, belt.ty - dy), belt.tx, belt.ty)) return belt.dir;
  const left = at(belt.tx + dy, belt.ty - dx);
  const right = at(belt.tx - dy, belt.ty + dx);
  const fromLeft = feedsInto(left, belt.tx, belt.ty);
  const fromRight = feedsInto(right, belt.tx, belt.ty);
  if (fromLeft === fromRight) return belt.dir;
  // The game names a turn by the input side: `east_to_north` means the belt enters from the east and exits north.
  return `${opposite((fromLeft ? left : right)!.dir)}>${belt.dir}`;
}

/** Whether the belt on a tile has an input from behind or the side (otherwise the game draws the belt start). */
export function beltHasInput(belt: DrawEntity, at: TileLookup): boolean {
  const [dx, dy] = vectors[belt.dir];
  return [[-dx, -dy], [dy, -dx], [-dy, dx]].some(([ox, oy]) => feedsInto(at(belt.tx + ox!, belt.ty + oy!), belt.tx, belt.ty));
}

/** Whether something accepts items from the belt's output (otherwise the game draws the belt end). */
export function beltHasOutput(belt: DrawEntity, at: TileLookup): boolean {
  const [dx, dy] = vectors[belt.dir];
  const next = at(belt.tx + dx, belt.ty + dy);
  if (!next) return false;
  if (next.category === 'belt') return next.dir !== opposite(belt.dir);
  if (next.category === 'splitter') return next.dir === belt.dir;
  if (next.category === 'underground-belt') return next.dir === belt.dir && next.undergroundType === 'input';
  return false;
}

function opposite(dir: CardinalDir): CardinalDir {
  return ({ N: 'S', S: 'N', E: 'W', W: 'E' } as const)[dir];
}

/** Whether an entity has a fluid connection on tile `(tx, ty)`. */
function fluidConnects(entity: DrawEntity, tx: number, ty: number): boolean {
  if (entity.category === 'pipe') return true;
  if (entity.category === 'underground-pipe') {
    const [dx, dy] = vectors[entity.dir];
    return entity.tx + dx === tx && entity.ty + dy === ty;
  }
  return !!entity.fluidConnections?.some(([cx, cy]) => entity.tx + cx === tx && entity.ty + cy === ty);
}

/** The name of the heat pipe sprite by connected heat neighbors (other pipes, reactors, heat exchangers). */
const heatEntities = new Set(['heat-pipe', 'nuclear-reactor', 'heating-tower', 'heat-exchanger', 'fusion-reactor']);

export function heatPipeVariant(pipe: DrawEntity, at: TileLookup): string {
  const linked = (Object.entries(vectors) as Array<[CardinalDir, readonly [number, number]]>)
    .filter(([, [dx, dy]]) => {
      const neighbour = at(pipe.tx + dx, pipe.ty + dy);
      return !!neighbour && neighbour !== pipe && heatEntities.has(neighbour.prototypeId);
    })
    .map(([dir]) => dir);
  const has = (dir: CardinalDir) => linked.includes(dir);
  switch (linked.length) {
    case 0: return 'straight_vertical_single';
    case 1: return { N: 'ending_up', S: 'ending_down', E: 'ending_right', W: 'ending_left' }[linked[0]!];
    case 2:
      if (has('N') && has('S')) return 'straight_vertical';
      if (has('E') && has('W')) return 'straight_horizontal';
      return `corner_${has('N') ? 'up' : 'down'}_${has('E') ? 'right' : 'left'}`;
    case 3:
      if (!has('S')) return 't_up';
      if (!has('N')) return 't_down';
      if (!has('W')) return 't_right';
      return 't_left';
    default: return 'cross';
  }
}

/** The name of the pipe sprite from `PipePictures` by connected sides. */
export function pipeVariant(pipe: DrawEntity, at: TileLookup): string {
  const linked = (Object.entries(vectors) as Array<[CardinalDir, readonly [number, number]]>)
    .filter(([, [dx, dy]]) => {
      const neighbour = at(pipe.tx + dx, pipe.ty + dy);
      return !!neighbour && neighbour !== pipe && fluidConnects(neighbour, pipe.tx, pipe.ty);
    })
    .map(([dir]) => dir);
  const has = (dir: CardinalDir) => linked.includes(dir);
  switch (linked.length) {
    case 0: return 'straight_vertical_single';
    case 1: return { N: 'ending_up', S: 'ending_down', E: 'ending_right', W: 'ending_left' }[linked[0]!];
    case 2:
      if (has('N') && has('S')) return 'straight_vertical';
      if (has('E') && has('W')) return 'straight_horizontal';
      return `corner_${has('N') ? 'up' : 'down'}_${has('E') ? 'right' : 'left'}`;
    case 3:
      if (!has('S')) return 't_up';
      if (!has('N')) return 't_down';
      if (!has('W')) return 't_right';
      return 't_left';
    default: return 'cross';
  }
}
