import type { RailDirection, SignalDirection } from '@fbs/ir';
import type { RailConnectionDirection, RailEndName, RailEndSpec, RailExtensionSpec, RailShapeSpec, RailTransformSpec, RailType } from './geometry.js';

/**
 * Ramps and straight elevated rails of Space Age, as Factorio places them (`tests/fixtures/elevated-rails.json`, checked by
 * `railway-elevated.test.ts`). A ramp is 16 tiles long; its direction points up the slope. It takes four tiles across, so nothing
 * stands beside it, while other tracks and ordinary buildings pass below an elevated rail. Only cardinal track, and the curves of
 * the elevated level are left out: no layout uses them.
 */

export const RAMP_TILES = 16;
/** Straight elevated rails that hold between two ramps without a support, in tiles. */
export const BRIDGE_TILES = 16;

type Side = 0 | 4 | 8 | 12;
const VECTORS = { 0: [0, -1], 4: [1, 0], 8: [0, 1], 12: [-1, 0] } as const;
const opposite = (side: Side) => ((side + 8) % 16) as Side;
const straightOf = (side: Side) => (side % 8) as 0 | 4;

interface Shape { readonly type: RailType; readonly direction: Side; readonly length: number }
/** The end of a rail towards a side: at the front of a ramp the train is on the ground. */
const endName = ({ type, direction }: Shape, side: Side): RailEndName => {
  if (type === 'rail-ramp') return side === direction ? 'back' : 'front';
  // As the game names them: the front of a straight rail points north or east.
  return side === 0 || side === 4 ? 'front' : 'back';
};
const isUp = ({ type, direction }: Shape, side: Side) => type === 'elevated-straight-rail' || (type === 'rail-ramp' && side === direction);

const RAMPS = ([0, 4, 8, 12] as const).map((direction): Shape => ({ type: 'rail-ramp', direction, length: RAMP_TILES }));
const BRIDGES = ([0, 4] as const).map((direction): Shape => ({ type: 'elevated-straight-rail', direction, length: 2 }));
const GROUND = ([0, 4] as const).map((direction): Shape => ({ type: 'straight-rail', direction, length: 2 }));
const sizeOf = ({ direction, length }: Shape) => straightOf(direction) === 4 ? { width: length, height: 2 } : { width: 2, height: length };
const sidesOf = ({ direction }: Shape): readonly [Side, Side] => straightOf(direction) === 4 ? [4, 12] : [0, 8];

/** Rails in line with this one behind the end towards `side`, on the same level. */
function extensionsOf(from: Shape, side: Side, others: readonly Shape[]): RailExtensionSpec[] {
  const [vx, vy] = VECTORS[side];
  return others.filter((to) => straightOf(to.direction) === straightOf(side) && isUp(to, opposite(side)) === isUp(from, side)).map((to) => {
    const [dtx, dty] = [vx > 0 ? from.length : vx * to.length, vy > 0 ? from.length : vy * to.length];
    const goal = endAt(to, side);
    return {
      type: to.type, direction: to.direction, dtx, dty, connectionDirection: 'straight' as RailConnectionDirection, targetRailEnd: endName(to, opposite(side)),
      goal: { dx2: 2 * dtx + goal.dx2, dy2: 2 * dty + goal.dy2, dir16: side as SignalDirection }
    };
  });
}

/** Middle of the side of a rail, in doubled tiles from its top left corner. */
function endAt(shape: Shape, side: Side): { readonly dx2: number; readonly dy2: number } {
  const { width, height } = sizeOf(shape);
  const [vx, vy] = VECTORS[side];
  return { dx2: width + vx * width, dy2: height + vy * height };
}

function specOf(shape: Shape): RailShapeSpec {
  const { type, direction, length } = shape;
  const { width, height } = sizeOf(shape);
  const isFlat = straightOf(direction) === 4;
  const ends = sidesOf(shape).map((side): RailEndSpec => {
    const [vx, vy] = VECTORS[side];
    const { dx2, dy2 } = endAt(shape, side);
    // Last tile of the rail before the end, on the right and on the left of a train that leaves by it.
    const place = (right: 1 | -1) => ({
      dtx: vx === 0 ? (right * -vy > 0 ? 2 : -1) : vx > 0 ? width - 1 : 0, dty: vy === 0 ? (right * vx > 0 ? 2 : -1) : vy > 0 ? height - 1 : 0
    });
    return {
      end: endName(shape, side), dx2, dy2, dir16: side, location: { dx2, dy2, dir16: side },
      inSignal: { ...place(-1), direction: side }, outSignal: { ...place(1), direction: opposite(side) },
      extensions: extensionsOf(shape, side, [...BRIDGES, ...RAMPS, ...(type === 'rail-ramp' ? GROUND : [])].filter((to) => to.type !== type || type !== 'rail-ramp'))
    };
  }).sort((a, b) => (a.end === 'front' ? -1 : 1) - (b.end === 'front' ? -1 : 1)) as [RailEndSpec, RailEndSpec];
  const across = [-1, 0, 1, 2];
  const blocked = type === 'rail-ramp' ? across.flatMap((side) => Array.from({ length }, (_, along) => (isFlat ? [along, side] : [side, along]) as readonly [number, number])) : [];
  const turned = (to: number): RailTransformSpec => ({ type, direction: (type === 'rail-ramp' ? to : to % 8) as RailDirection, dtx: 0, dty: 0 });
  return {
    type, direction, footprint: { width, height }, ends, blockedBuildingTiles: blocked, blockedSignalTiles: blocked,
    transforms: { rotate90CW: turned((direction + 4) % 16), mirrorX: turned(isFlat ? (direction + 8) % 16 : direction), mirrorY: turned(isFlat ? direction : (direction + 8) % 16) }
  };
}

export const ELEVATED_SHAPE_SPECS: readonly RailShapeSpec[] = [...RAMPS, ...BRIDGES].map(specOf);

/** Length along the track in 1/256 tile, in the order of `ELEVATED_SHAPE_SPECS`; a slope is longer than its tiles. */
export const ELEVATED_LENGTH_UNITS: readonly number[] = [4291, 4291, 4291, 4291, 512, 512];

/** Ramps behind an end of a cardinal straight rail on the ground, by its direction and the heading of the end. */
export const rampsBehind = (direction: RailDirection, side: number): readonly RailExtensionSpec[] => {
  const shape = GROUND.find((ground) => ground.direction === direction);
  return shape ? extensionsOf(shape, side as Side, RAMPS) : [];
};
