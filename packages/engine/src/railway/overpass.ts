import type { IGameDataCatalog } from '@fbs/ir';
import type { RailPort } from './blocks.js';
import type { RailChainStep } from './curves.js';
import { BRIDGE_TILES, RAMP_TILES } from './elevatedShapes.js';
import type { SignalPlace } from './junction.js';
import { TrackBuilder, type JunctionRoute, type JunctionTrack, type RailMovement } from './junctionTrack.js';

/**
 * Crossing of two double tracks with the way from west to east and back on a bridge. Players put the straight way of the busier
 * road on ramps and leave the turns on the ground (FFF-378): a train that turns leaves its road in front of the ramp, passes below the
 * bridge and joins the other road, so straight trains of the two roads never wait for one another. Right-hand running without the
 * turns to the east (`ringless`), as every field of blocks drives.
 */

/** From the track on the ramp to the one for the turns beside it. */
const ASIDE = 4;
/** Forward tiles of the points and the bend that move a track `ASIDE` tiles. */
const ASIDE_FORWARD = 14;
const TURN_RADIUS = 13;
/** Tiles of the ramp that the end of the bend to the lane of the turns already runs beside. */
const BESIDE_RAMP = 4;

/**
 * Tiles from the middle to where the roads begin, along the road with the bridge and along the one below it, for tracks `trackGap`
 * tiles apart. The bridge spans the tracks below it, and the ramps begin right behind them.
 */
export function overpassHalf(trackGap: number) {
  const lane = trackGap / 2 + 1;
  const bridge = lane + 1;
  return { across: bridge + RAMP_TILES + ASIDE_FORWARD - BESIDE_RAMP, up: lane + ASIDE + TURN_RADIUS, lane, bridge } as const;
}

const straight = (tiles: number): RailChainStep[] => Array.from({ length: tiles / 2 }, () => 'straight');
const quarter = (side: 'left' | 'right'): RailChainStep[] => [side, side, side, side];

/**
 * In front of the ramps: plain signals, for behind them lies nothing but the bridge, which is long enough for a train that waits
 * on it for the track ahead. The others follow the rule of every crossing (`placeJunctionSignals`).
 */
export const OVERPASS_WAITING: readonly SignalPlace[] = [[20, -5, 4], [-21, 4, 12]];
/**
 * Found by `searchRailSignals`, with the signals of the bridge added, and measured in Factorio (`tools/rail-junctions/src/crossings.ts`,
 * `results/crossings.json`).
 */
export const OVERPASS_SIGNALS: readonly SignalPlace[] = [
  [-5, -13, 0], [7, -13, 6], [-11, -10, 3], [-16, -9, 4], [4, -9, 8], [5, -8, 3], [-1, -5, 6], [-2, -2, 1], [-5, 0, 0], [-1, 4, 10], [4, 5, 8],
  [-6, 7, 11], [-5, 8, 0], [-5, 16, 15], ...OVERPASS_WAITING, [-21, -5, 4], [-30, -5, 4], [20, 4, 12]
];

/** The track around (0, 0) with the names of `buildJunctionTrack`. */
export function buildOverpassTrack(catalog: IGameDataCatalog, trackGap: number): JunctionTrack {
  const { across, up, lane, bridge } = overpassHalf(trackGap);
  if (2 * bridge > BRIDGE_TILES) throw new Error('The bridge needs a support');
  const builder = new TrackBuilder(catalog);
  const ports: readonly RailPort[] = ([
    ['S-in', 'in', lane, up, 0], ['S-out', 'out', -lane, up, 8], ['W-in', 'in', -across, lane, 4], ['W-out', 'out', -across, -lane, 12],
    ['N-in', 'in', -lane, -up, 8], ['N-out', 'out', lane, -up, 0], ['E-in', 'in', across, -lane, 12], ['E-out', 'out', across, lane, 4]
  ] as const).map(([id, role, x, y, dir16]) => ({ id, role, x2: 2 * x, y2: 2 * y, dir16 }));
  const portOf = (id: string) => ports.find((port) => port.id === id)!;
  const routes: JunctionRoute[] = [];
  const route = (from: string, to: string, movement: RailMovement, steps: readonly RailChainStep[]) => {
    const [start, goal] = [portOf(from), portOf(to)];
    const { point: [x, y], dir16 } = builder.add([start.x2 / 2, start.y2 / 2], start.dir16, steps);
    if (2 * x !== goal.x2 || 2 * y !== goal.y2 || dir16 !== goal.dir16) throw new Error(`Track ${from} -> ${to} ends at ${x},${y}`);
    routes.push({ from, to, movement });
  };
  const ramp: RailChainStep = { type: 'rail-ramp' };
  const over = [...straight(ASIDE_FORWARD - BESIDE_RAMP), ramp, ...straight(2 * bridge), ramp, ...straight(ASIDE_FORWARD - BESIDE_RAMP)];
  const [leave, join]: readonly RailChainStep[][] = [['right', 'straight', 'left'], ['left', 'straight', 'right']];
  // The turn across the road below ends as far behind its middle as the lane of the turn lies in front of it.
  const beforeNear = across - ASIDE_FORWARD - lane - TURN_RADIUS;
  const beforeFar = across - ASIDE_FORWARD - (TURN_RADIUS - lane);
  const behindFar = up - (TURN_RADIUS - lane - ASIDE);
  route('S-in', 'W-out', 'far', [...straight(behindFar), ...quarter('left'), ...straight(beforeFar), ...join!]);
  route('S-in', 'N-out', 'straight', straight(2 * up));
  route('W-in', 'N-out', 'far', [...leave!, ...straight(beforeFar), ...quarter('left'), ...straight(behindFar)]);
  route('W-in', 'E-out', 'straight', over);
  route('W-in', 'S-out', 'near', [...leave!, ...straight(beforeNear), ...quarter('right')]);
  route('N-in', 'S-out', 'straight', straight(2 * up));
  route('N-in', 'W-out', 'near', [...quarter('right'), ...straight(beforeNear), ...join!]);
  route('E-in', 'S-out', 'far', [...leave!, ...straight(beforeFar), ...quarter('left'), ...straight(behindFar)]);
  route('E-in', 'W-out', 'straight', over);
  route('E-in', 'N-out', 'near', [...leave!, ...straight(beforeNear), ...quarter('right')]);
  return { rails: builder.finish(), ports, routes };
}
