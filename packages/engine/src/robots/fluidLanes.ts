import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, RecipePrototype } from '@fbs/ir';
import { getActiveFluidPorts, productOnOpenFluidBox } from '../grid/fluidGeometry.js';
import { isUndergroundPipe } from '../grid/entityRoles.js';
import { getEntityFootprint, type TileGrid } from '../grid/tileGrid.js';
import { selectFluidPipe } from '../power/steamModel.js';
import { RobotRequestError } from './robotModel.js';

/**
 * Pipes of a robot factory. Robots carry no fluid, so players pipe it to the few machines that need it: here every shelf of such
 * machines has one row of pipe per fluid that starts at the west edge, where the player connects it, and goes underground from
 * machine to machine. Fluid that a recipe gives back leaves through a row of the same kind.
 */

/** A fluid box of a machine that its recipe uses, on the upper or the lower side. */
export interface FluidPin {
  readonly itemId: string;
  readonly role: 'input' | 'output';
  readonly side: 'top' | 'bottom';
  /** Column of the machine. */
  readonly dx: number;
  /** Row of pipe on that side, counted from the machine. */
  readonly lane: number;
}

export interface MachinePins {
  readonly dir: CardinalDir;
  readonly pins: readonly FluidPin[];
}

/** Rows of pipe on one side of a machine: the pipe of the far row passes the near one between the ends of its undergrounds. */
const MOST_LANES = 2;

/** How a machine stands so that all its pipes are above and below it, for the chests are beside it. `undefined`: its recipe has no fluid. */
export function machinePins(machine: EntityPrototype, recipe: RecipePrototype): MachinePins | undefined {
  if (![...recipe.ingredients, ...recipe.results].some(({ isFluid }) => isFluid)) return undefined;
  const refuse = (reason: string) => new RobotRequestError('ROBOTS_FLUID_UNSUPPORTED', `${recipe.id} in ${machine.id}: ${reason}`);
  if (productOnOpenFluidBox(machine, recipe)) throw refuse('no telling which fluid box gives the product');
  const found = (['N', 'E', 'S', 'W'] as const).flatMap((dir) => {
    const ports = getActiveFluidPorts(machine, recipe, dir);
    if (ports.some(({ side }) => side === 'E' || side === 'W')) return [];
    const sides = (['N', 'S'] as const).map((side) => ports.filter((port) => port.side === side)
      .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : a.dx - b.dx)));
    // Each pipe needs a column for the end of its underground beside it.
    if (sides.some((pins) => pins.length > MOST_LANES || pins.some((pin, at) => at > 0 && Math.abs(pin.dx - pins[at - 1]!.dx) < 2))) return [];
    const pins = sides.flatMap((own, index) => own.map(({ itemId, role, dx }, lane): FluidPin => ({ itemId, role, side: index ? 'bottom' : 'top', dx, lane })));
    return [{ dir, pins, below: sides[1]!.length }];
  });
  const [best] = found.sort((a, b) => a.below - b.below);
  if (!best) throw refuse('its fluid boxes are not on two opposite sides');
  return { dir: best.dir, pins: best.pins };
}

/** Machines whose rows of pipe can be the same ones. */
export const lanesKey = (pins: readonly FluidPin[]): string => pins.map(({ itemId, role, side, lane }) => `${side}${lane}:${role}:${itemId}`).sort().join(' ');
export const lanesOn = (pins: readonly FluidPin[], side: FluidPin['side']): number => pins.filter((pin) => pin.side === side).length;

export interface PipeParts {
  readonly pipe: EntityPrototype;
  readonly toGround: EntityPrototype;
}

export function pipeParts(catalog: IGameDataCatalog): PipeParts {
  const pipe = selectFluidPipe(catalog);
  const toGround = (catalog.listEntities?.() ?? []).filter((entity) => {
    const { width, height } = getEntityFootprint(entity, 'N');
    return isUndergroundPipe(entity) && width === 1 && height === 1 && (entity.maxUndergroundDistance ?? 0) > 0;
  })[0];
  if (!pipe || !toGround) throw new RobotRequestError('ROBOTS_FLUID_UNSUPPORTED', 'The catalog has no pipes');
  return { pipe, toGround };
}

/** A row of pipe from the west edge past every column of `at`: plain pipe there, underground between. */
export function layPipeRow(grid: TileGrid, { pipe, toGround }: PipeParts, ty: number, at: readonly number[]): PlacedEntity[] {
  const placed: PlacedEntity[] = [];
  const put = (prototypeId: string, tx: number, dir: CardinalDir) => placed.push(grid.place({ prototypeId, tx, ty, dir }));
  const reach = toGround.maxUndergroundDistance!;
  let from = -1;
  for (const to of [...new Set(at)].sort((a, b) => a - b)) {
    while (to - from > 1) {
      if (to - from === 2) {
        put(pipe.id, ++from, 'N');
        continue;
      }
      put(toGround.id, from + 1, 'W');
      from = Math.min(from + 1 + reach, to - 1);
      put(toGround.id, from, 'E');
    }
    put(pipe.id, to, 'N');
    from = to;
  }
  return placed;
}
