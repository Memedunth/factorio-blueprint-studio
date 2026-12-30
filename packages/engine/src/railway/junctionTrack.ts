import type { IGameDataCatalog, PlacedRail, RailDirection } from '@fbs/ir';
import type { RailPort } from './blocks.js';
import { advanceRailCursor, createRailCursor, requireRailPrototype, type RailChainStep, type RailCursor } from './curves.js';
import { getRailShapeSpec, type RailConnectionDirection } from './geometry.js';

export type RailJunctionKind = 'fork' | 'merge' | 'tee' | 'cross' | 'roundabout';
/** Right-hand or left-hand running: the side of the line on which trains drive. */
export type RailDriveSide = 'right' | 'left';

/** A turn seen from the train. `near` does not cross the opposite track, `far` does. */
export type RailMovement = 'straight' | 'near' | 'far';

export interface JunctionRoute {
  readonly from: string;
  readonly to: string;
  readonly movement: RailMovement;
}

/**
 * Shape of a turn across the opposite track: straight, 22.5 degrees, `early` half-diagonal rails, 45 degrees,
 * `diagonal` rails, then the same in reverse with `late` half-diagonal rails. The straight ends fill the rest.
 */
export interface FarTurn {
  readonly early: number;
  readonly diagonal: number;
  readonly late: number;
}

/** Choices that change the track inside the same border. */
export interface JunctionTrackOptions {
  /**
   * Shape of the turns across the opposite track; see `listFarTurns` for the possible ones. It decides where the
   * tracks cross and whether signals find room between the crossings. Four values set it separately for trains from
   * the south, west, north and east.
   */
  readonly farTurn?: FarTurn | readonly [FarTurn, FarTurn, FarTurn, FarTurn];
  /** Free tiles between the two tracks of a line, even. 4 by default. */
  readonly trackGap?: number;
}

/** Track of a junction around its centre at (0, 0), before signals and normalisation. */
export interface JunctionTrack {
  readonly rails: readonly PlacedRail[];
  readonly ports: readonly RailPort[];
  readonly routes: readonly JunctionRoute[];
}

/** Arms clockwise from the south. A train that enters by arm `k` drives in direction `4 * k`. */
export const JUNCTION_ARMS = ['S', 'W', 'N', 'E'] as const;

export const DEFAULT_TRACK_GAP = 4;
/** A 90-degree turn of the 2.0 rails moves the track by 13 tiles along both axes, a 45-degree turn by 9 and 4. */
const TURN_RADIUS = 13;
const HALF_TURN_FORWARD = 9;
/** A half-diagonal rail moves the track by 4 tiles along the straight axis and by 2 across it. */
const HALF_DIAGONAL_FORWARD = 4;
const HALF_DIAGONAL_SIDE = 2;

type Point = readonly [number, number];

/** Quarter turns clockwise about the centre. */
function rotate([x, y]: Point, quarters: number): Point {
  let point: Point = [x, y];
  for (let i = 0; i < quarters % 4; i++) point = [-point[1], point[0]];
  return point;
}

/** Cursor of a train that stands right before `point` and drives in a cardinal direction. */
export function cursorBefore(catalog: IGameDataCatalog, [x, y]: Point, dir16: number): RailCursor {
  const direction = (dir16 % 8) as RailDirection;
  const spec = getRailShapeSpec('straight-rail', direction);
  const endIndex = spec.ends[0].dir16 === dir16 ? 0 : 1;
  const end = spec.ends[endIndex];
  const proto = requireRailPrototype(catalog, 'straight-rail');
  return createRailCursor(
    { id: 0, prototypeId: proto.id, tx: x - end.dx2 / 2, ty: y - end.dy2 / 2, direction }, endIndex, catalog
  );
}

const straight = (tiles: number): RailChainStep[] => {
  if (tiles < 0 || tiles % 2) throw new Error(`Straight track of ${tiles} tiles is impossible`);
  return Array.from({ length: tiles / 2 }, () => 'straight');
};
const turn = (side: RailConnectionDirection, pieces: 2 | 4): RailChainStep[] => Array.from({ length: pieces }, () => side);

/** Distance from the axis of a line to the centre line of either track. */
const trackOffsetOf = (trackGap: number) => trackGap / 2 + 1;

/** Straight track before and after a far turn of the given shape, or `undefined` when it does not fit the border. */
function farTurnLeads({ early, diagonal, late }: FarTurn, trackOffset: number): readonly [number, number] | undefined {
  // Both ends lie `border = radius + offset` from the centre, and the turn ends `offset` behind it.
  const room = 2 * trackOffset - 2 * diagonal;
  const before = room - HALF_DIAGONAL_FORWARD * early - HALF_DIAGONAL_SIDE * late;
  const after = room - HALF_DIAGONAL_SIDE * early - HALF_DIAGONAL_FORWARD * late;
  return before >= 0 && after >= 0 ? [before, after] : undefined;
}

/** Every shape of a far turn that fits between the borders, in a fixed order. */
export function listFarTurns(trackGap: number = DEFAULT_TRACK_GAP): FarTurn[] {
  const offset = trackOffsetOf(trackGap);
  const found: FarTurn[] = [];
  for (let early = 0; early <= offset; early++) {
    for (let late = 0; late <= offset; late++) {
      for (let diagonal = 0; diagonal <= offset; diagonal++) {
        if (farTurnLeads({ early, diagonal, late }, offset)) found.push({ early, diagonal, late });
      }
    }
  }
  return found;
}

export class TrackBuilder {
  private readonly rails = new Map<string, PlacedRail>();

  constructor(private readonly catalog: IGameDataCatalog) {}

  /** Adds the rails of one path and returns where it ends. */
  add(start: Point, dir16: number, steps: readonly RailChainStep[]): { point: Point; dir16: number } {
    let cursor = cursorBefore(this.catalog, start, dir16);
    for (const step of steps) {
      cursor = advanceRailCursor(cursor, step, this.catalog, 0);
      const { prototypeId, direction, tx, ty } = cursor.rail;
      const key = `${prototypeId}:${direction}:${tx}:${ty}`;
      if (!this.rails.has(key)) this.rails.set(key, cursor.rail);
    }
    return { point: [cursor.end.x2 / 2, cursor.end.y2 / 2], dir16: cursor.end.dir16 };
  }

  finish(): PlacedRail[] {
    return [...this.rails.values()]
      .sort((a, b) => a.ty - b.ty || a.tx - b.tx || a.direction - b.direction || (a.prototypeId < b.prototypeId ? -1 : 1))
      .map((rail, index) => ({ ...rail, id: index + 1 }));
  }
}

const inPort = (arm: string) => `${arm}-in`;
const outPort = (arm: string) => `${arm}-out`;

/**
 * Builds the track. Left-hand running is the mirror image of the track; signals must not be mirrored (a
 * signal works for trains that have it on their right), so they are placed after this step.
 */
export function buildJunctionTrack(
  catalog: IGameDataCatalog, kind: RailJunctionKind, drive: RailDriveSide, options: JunctionTrackOptions = {}
): JunctionTrack {
  const near: RailConnectionDirection = drive === 'right' ? 'right' : 'left';
  const far: RailConnectionDirection = drive === 'right' ? 'left' : 'right';
  const sign = drive === 'right' ? 1 : -1;
  const builder = new TrackBuilder(catalog);

  if (kind === 'fork' || kind === 'merge') {
    // One single-track line from the south, a branch on the near side.
    const length = TURN_RADIUS + 1;
    const start: Point = [1, length];
    const through = builder.add(start, 0, straight(length));
    const side = builder.add(start, 0, turn(near, 4));
    const ends = [{ id: 'main', ...through }, { id: 'branch', ...side }];
    const back = (dir16: number) => (dir16 + 8) % 16;
    const port = (id: string, role: 'in' | 'out', [x, y]: Point, dir16: number): RailPort => ({
      id, role, x2: 2 * x, y2: 2 * y, dir16: dir16 as RailPort['dir16']
    });
    const movements = { main: 'straight', branch: 'near' } as const;
    if (kind === 'fork') {
      return {
        rails: builder.finish(),
        ports: [port('stem', 'in', start, 0), ...ends.map((end) => port(end.id, 'out', end.point, end.dir16))],
        routes: ends.map(({ id }) => ({ from: 'stem', to: id, movement: movements[id as 'main' | 'branch'] }))
      };
    }
    return {
      rails: builder.finish(),
      ports: [...ends.map((end) => port(end.id, 'in', end.point, back(end.dir16))), port('stem', 'out', start, back(0))],
      routes: ends.map(({ id }) => ({ from: id, to: 'stem', movement: movements[id as 'main' | 'branch'] }))
    };
  }

  const trackGap = options.trackGap ?? DEFAULT_TRACK_GAP;
  if (!Number.isSafeInteger(trackGap) || trackGap < 0 || trackGap % 2) throw new Error('Track gap must be an even number of tiles');
  // Rails stand on the even grid, so for
  // even distances the centre of the junction moves by one tile.
  const trackOffset = trackOffsetOf(trackGap);
  const centre = trackOffset % 2 ? 0 : 1;
  const shifted = ([x, y]: Point): Point => [x + centre, y + centre];
  const arms = kind === 'tee' ? [0, 1, 3] : [0, 1, 2, 3];
  const border = kind === 'roundabout' ? TURN_RADIUS + HALF_TURN_FORWARD + 1 - trackOffset : trackOffset + TURN_RADIUS;
  const offset = sign * trackOffset;
  const { farTurn = { early: 0, diagonal: 0, late: 0 } } = options;
  const farSteps = JUNCTION_ARMS.map((_, arm) => {
    const shape = 'early' in farTurn ? farTurn : farTurn[arm]!;
    const leads = farTurnLeads(shape, trackOffset);
    if (!leads) throw new Error(`Turn ${JSON.stringify(shape)} does not fit between tracks ${trackGap} tiles apart`);
    const rails = (count: number): RailChainStep[] => Array.from({ length: count }, () => 'straight');
    return [
      ...straight(leads[0]), far, ...rails(shape.early), far, ...rails(shape.diagonal), far, ...rails(shape.late), far, ...straight(leads[1])
    ] satisfies RailChainStep[];
  });
  const ports: RailPort[] = [];
  const routes: JunctionRoute[] = [];
  const movementTo = (from: number, to: number): RailMovement => {
    const quarters = (to - from + 4) % 4;
    if (quarters === 2) return 'straight';
    // Arms go clockwise: the next arm lies to the left of the train, the previous one to the right.
    return (quarters === 1 ? 'left' : 'right') === near ? 'near' : 'far';
  };
  const ringQuarters: Record<RailMovement, number> = { near: 0, straight: 1, far: 2 };
  const steps: Record<RailMovement, RailChainStep[]> = kind === 'roundabout'
    ? (Object.fromEntries((['near', 'straight', 'far'] as const).map((movement) => [movement, [
      ...turn(near, 2), ...straight(2),
      ...Array.from({ length: ringQuarters[movement] }, () => turn(far, 4)).flat(),
      ...straight(2), ...turn(near, 2)
    ]])) as Record<RailMovement, RailChainStep[]>)
    : {
      straight: straight(2 * border),
      near: turn(near, 4),
      far: farSteps[0]!
    };
  for (const from of arms) {
    const start = shifted(rotate([offset, border], from));
    ports.push({ id: inPort(JUNCTION_ARMS[from]!), role: 'in', x2: 2 * start[0], y2: 2 * start[1], dir16: (4 * from) as RailPort['dir16'] });
    const exit = shifted(rotate([-offset, border], from));
    ports.push({ id: outPort(JUNCTION_ARMS[from]!), role: 'out', x2: 2 * exit[0], y2: 2 * exit[1], dir16: ((4 * from + 8) % 16) as RailPort['dir16'] });
    for (const to of arms) {
      if (to === from) continue;
      const movement = movementTo(from, to);
      const end = builder.add(start, 4 * from, movement === 'far' && kind !== 'roundabout' ? farSteps[from]! : steps[movement]);
      const goal = shifted(rotate([-offset, border], to));
      if (end.point[0] !== goal[0] || end.point[1] !== goal[1] || end.dir16 !== (4 * to + 8) % 16) {
        throw new Error(`Track ${kind} ${JUNCTION_ARMS[from]} -> ${JUNCTION_ARMS[to]} ends at ${end.point.join(',')} instead of ${goal.join(',')}`);
      }
      routes.push({ from: inPort(JUNCTION_ARMS[from]!), to: outPort(JUNCTION_ARMS[to]!), movement });
    }
  }
  return { rails: builder.finish(), ports, routes };
}

