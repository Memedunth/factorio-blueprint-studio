import type { IGameDataCatalog } from '@fbs/ir';
import type { SignalPlace } from './junction.js';
import { listVerifiedJunctions } from './junctionLibrary.js';
import { DEFAULT_TRACK_GAP, buildJunctionTrack, type FarTurn, type JunctionTrack, type RailDriveSide } from './junctionTrack.js';
import { OVERPASS_SIGNALS, OVERPASS_WAITING, buildOverpassTrack, overpassHalf } from './overpass.js';

/**
 * The kinds of roads and crossings that a field of blocks can have. Each one brings its own track, its signals and the sizes of a block
 * that go with it; everything else of a field is the same for all.
 */
export type CrossingKind = 'compact' | 'overpass' | 'wide' | 'wide-tight' | 'boulevard' | 'plaza' | 'overpass-wide';

/**
 * Tiles from the middle of a crossing to where its roads begin, along the row (`across`) and along the column (`up`), and from the axis
 * of a road to each of its two tracks (`lane`).
 */
export interface CrossingHalf { readonly across: number; readonly up: number; readonly lane: number }

export interface CrossingSpec {
  readonly half: CrossingHalf;
  /** Half-diagonal rails between the lane and the track that comes back from a block along the row. */
  readonly joinHalves: number;
  /** Only for right-hand running without the turns to the east. */
  readonly isRingless: boolean;
  /** Needs the elevated rails of Space Age. */
  readonly isElevated: boolean;
  readonly track: (catalog: IGameDataCatalog, drive: RailDriveSide) => JunctionTrack;
  readonly signals: (drive: RailDriveSide) => readonly SignalPlace[];
  /** Signals that stay plain although others follow inside the crossing: a train may wait behind them. */
  readonly waiting: readonly SignalPlace[];
}

const TURN_RADIUS = 13;
const halfOfGap = (trackGap: number): CrossingHalf => {
  const lane = trackGap / 2 + 1;
  return { across: lane + TURN_RADIUS, up: lane + TURN_RADIUS, lane };
};

/** The verified four-way junction of the library. */
const libraryDesign = (drive: RailDriveSide) => {
  const entry = listVerifiedJunctions().find(({ design }) => design.kind === 'cross' && design.drive === drive);
  if (!entry) throw new Error(`No verified four-way junction for ${drive}-hand running`);
  return entry.design;
};

/**
 * A crossing on the ground of roads whose tracks lie `trackGap` tiles apart. The rails stand on a grid of two tiles, so only a multiple of
 * four keeps the middle of the crossing on it.
 */
export const groundCrossing = (trackGap: number, farTurn: FarTurn, signals: readonly SignalPlace[]): CrossingSpec => ({
  half: halfOfGap(trackGap), joinHalves: 1, isRingless: true, isElevated: false, track: (catalog, drive) => buildJunctionTrack(catalog, 'cross', drive, { trackGap, farTurn }), signals: () => signals, waiting: []
});
const WIDE_GAP = 8;

/** The straight way from west to east and back goes over the other road (Space Age, `overpass.ts`). */
export const bridgeCrossing = (trackGap: number, signals: readonly SignalPlace[], waiting: readonly SignalPlace[]): CrossingSpec => ({
  half: overpassHalf(trackGap), joinHalves: 3, isRingless: true, isElevated: true, track: (catalog) => buildOverpassTrack(catalog, trackGap), signals: () => signals, waiting
});

/** Both found by `searchRailSignals` and measured in Factorio (`tools/rail-junctions/src/crossings.ts`, `results/crossings.json`). */
const WIDE_SIGNALS: readonly SignalPlace[] = [
  [-7, -15, 1], [9, -11, 6], [-7, -8, 0], [6, -8, 8], [-7, -7, 4], [2, -7, 10], [3, -7, 4], [6, -7, 4], [-7, -4, 0], [6, -4, 8], [-7, -3, 6], [-2, -3, 10], [6, -3, 2], [-3, 1, 6],
  [-7, 2, 10], [-15, 6, 13], [-8, 6, 12], [-4, 6, 12], [-3, 6, 2], [2, 6, 6], [6, 6, 12], [-7, 8, 0], [6, 8, 8]
];
const WIDE_TIGHT_SIGNALS: readonly SignalPlace[] = [
  [-8, -13, 1], [6, -8, 8], [12, -8, 5], [-9, -7, 4], [-7, -7, 0], [0, -7, 4], [7, -7, 4], [-1, -4, 5], [-7, -2, 0], [-3, -2, 2], [3, 0, 7], [6, 1, 8], [-1, 3, 11], [-9, 6, 12],
  [-3, 6, 12], [17, 6, 12], [6, 7, 8], [-7, 8, 0], [-8, 12, 15]
];

const BOULEVARD_GAP = 12;
const BOULEVARD_SIGNALS: readonly SignalPlace[] = [
  [-10, -15, 1], [-9, -10, 0], [-11, -9, 4], [-2, -9, 4], [4, -9, 10], [8, -9, 8], [9, -9, 4], [16, -9, 5], [-9, -6, 0], [10, -6, 3], [-9, -5, 6],
  [8, -5, 8], [-4, -1, 10], [-1, 3, 6], [-9, 4, 10], [-11, 8, 12], [-6, 8, 12], [-5, 8, 2], [8, 8, 8], [15, 8, 12], [-15, 9, 13], [5, 10, 7],
  [-9, 12, 0]
];
const PLAZA_GAP = 16;
const PLAZA_SIGNALS: readonly SignalPlace[] = [
  [-11, -13, 0], [-17, -12, 3], [10, -12, 8], [16, -12, 5], [-11, -11, 4], [7, -11, 4], [10, -11, 4], [-11, -8, 0], [-7, -6, 2], [6, -6, 6],
  [3, 7, 11], [10, 7, 8], [-11, 10, 12], [-8, 10, 12], [10, 10, 8], [19, 10, 12], [-11, 12, 0], [-11, 18, 15]
];
/** The same places in front of the ramps as `OVERPASS_WAITING`, for a road twice as wide, and the signals of the bridge as there. */
const OVERPASS_WIDE_WAITING: readonly SignalPlace[] = [[22, -7, 4], [-23, 6, 12]];
const OVERPASS_WIDE_SIGNALS: readonly SignalPlace[] = [
  [-8, -17, 1], [-7, -13, 0], [-10, -11, 4], [6, -11, 8], [10, -11, 4], [14, -11, 5], [0, -8, 3], [-3, -6, 2], [2, -6, 6], [-7, -3, 0], [6, 7, 8],
  [-4, 9, 11], [-8, 10, 12], [-7, 10, 0], [-8, 16, 15],
  ...OVERPASS_WIDE_WAITING, [-23, -7, 4], [-32, -7, 4], [22, 6, 12]
];

const CROSSINGS: Readonly<Record<CrossingKind, CrossingSpec>> = {
  /** Two tracks four tiles apart and the junction of the library: the smallest field. */
  compact: {
    half: halfOfGap(DEFAULT_TRACK_GAP), joinHalves: 1, isRingless: false, isElevated: false, waiting: [],
    track: (catalog, drive) => buildJunctionTrack(catalog, 'cross', drive, libraryDesign(drive).track), signals: (drive) => libraryDesign(drive).signals
  },
  overpass: bridgeCrossing(DEFAULT_TRACK_GAP, OVERPASS_SIGNALS, OVERPASS_WAITING),
  /** Tracks eight tiles apart, with long diagonal turns across the opposite track. */
  wide: groundCrossing(WIDE_GAP, { early: 0, diagonal: 4, late: 0 }, WIDE_SIGNALS),
  /** The same road with the tightest turns, which meet in the middle. */
  'wide-tight': groundCrossing(WIDE_GAP, { early: 0, diagonal: 0, late: 0 }, WIDE_TIGHT_SIGNALS),
  /** Tracks twelve tiles apart, with turns that run far on the diagonal: the crossing looks like a star. */
  boulevard: groundCrossing(BOULEVARD_GAP, { early: 0, diagonal: 6, late: 0 }, BOULEVARD_SIGNALS),
  /** Tracks sixteen tiles apart: four small crossings around an open square, where opposite turns never meet. */
  plaza: groundCrossing(PLAZA_GAP, { early: 0, diagonal: 0, late: 0 }, PLAZA_SIGNALS),
  /** The bridge over a road with tracks eight tiles apart. */
  'overpass-wide': bridgeCrossing(WIDE_GAP, OVERPASS_WIDE_SIGNALS, OVERPASS_WIDE_WAITING)
};

export const CROSSING_KINDS = Object.keys(CROSSINGS) as readonly CrossingKind[];
export const crossingSpec = (kind: CrossingKind = 'compact'): CrossingSpec => CROSSINGS[kind];
/** Whether a field with these crossings needs the elevated rails of Space Age. */
export const isElevatedCrossing = (kind?: CrossingKind): boolean => crossingSpec(kind).isElevated;
