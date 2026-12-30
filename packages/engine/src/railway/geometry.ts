import type { IGameDataCatalog, PlacedRail, RailDirection, RailwayPrototype, SignalDirection } from '@fbs/ir';
import { ELEVATED_SHAPE_SPECS, RAMP_TILES, rampsBehind } from './elevatedShapes.js';
import { RAIL_SIGNAL_CONFLICTS, RAIL_UNUSABLE_SIGNAL_SLOTS } from './railOverlaps.js';

export type GroundRailType = 'straight-rail' | 'half-diagonal-rail' | 'curved-rail-a' | 'curved-rail-b';
/** Also the ramp and the straight rail of the elevated level (Space Age, `elevatedShapes.ts`). */
export type RailType = GroundRailType | 'rail-ramp' | 'elevated-straight-rail';
export type RailEndName = 'front' | 'back';
export type RailConnectionDirection = 'straight' | 'left' | 'right';
export type RailTransformKind = 'rot90cw' | 'mirrorX' | 'mirrorY';
export type RailSignalSlotName = 'in' | 'out' | 'alt_in' | 'alt_out';

export interface RailEndpointLocation {
  readonly dx2: number;
  readonly dy2: number;
  readonly dir16: SignalDirection;
}

export interface RailSignalSlotSpec {
  readonly dtx: number;
  readonly dty: number;
  readonly direction: SignalDirection;
}

export interface RailExtensionSpec {
  readonly type: RailType;
  readonly direction: RailDirection;
  readonly dtx: number;
  readonly dty: number;
  readonly connectionDirection: RailConnectionDirection;
  readonly targetRailEnd: RailEndName;
  readonly goal: RailEndpointLocation;
}

export interface RailEndSpec {
  readonly end: RailEndName;
  readonly dx2: number;
  readonly dy2: number;
  readonly dir16: SignalDirection;
  readonly location: RailEndpointLocation;
  readonly inSignal: RailSignalSlotSpec;
  readonly outSignal: RailSignalSlotSpec;
  readonly altInSignal?: RailSignalSlotSpec;
  readonly altOutSignal?: RailSignalSlotSpec;
  readonly extensions: readonly RailExtensionSpec[];
}

export interface RailTransformSpec {
  readonly type: RailType;
  readonly direction: RailDirection;
  readonly dtx: number;
  readonly dty: number;
}

export interface RailShapeSpec {
  readonly type: RailType;
  readonly direction: RailDirection;
  readonly footprint: { readonly width: number; readonly height: number };
  readonly ends: readonly [RailEndSpec, RailEndSpec];
  readonly blockedBuildingTiles: readonly (readonly [number, number])[];
  readonly blockedSignalTiles: readonly (readonly [number, number])[];
  readonly transforms: {
    readonly rotate90CW: RailTransformSpec;
    readonly mirrorX: RailTransformSpec;
    readonly mirrorY: RailTransformSpec;
  };
}

export interface WorldSignalSlot {
  readonly tx: number;
  readonly ty: number;
  readonly direction: SignalDirection;
}

export interface WorldRailEnd {
  readonly end: RailEndName;
  readonly x2: number;
  readonly y2: number;
  readonly dir16: SignalDirection;
  readonly inSignal: WorldSignalSlot;
  readonly outSignal: WorldSignalSlot;
  readonly altInSignal?: WorldSignalSlot;
  readonly altOutSignal?: WorldSignalSlot;
}

export interface WorldRailExtension {
  readonly type: RailType;
  readonly direction: RailDirection;
  readonly tx: number;
  readonly ty: number;
  readonly connectionDirection: RailConnectionDirection;
  readonly targetRailEnd: RailEndName;
  readonly goal: {
    readonly x2: number;
    readonly y2: number;
    readonly dir16: SignalDirection;
  };
}

export interface RailGraphNode {
  readonly rail: PlacedRail;
  readonly type: RailType;
  readonly ends: readonly [WorldRailEnd, WorldRailEnd];
}

export interface RailGraphEdge {
  readonly fromId: number;
  readonly fromEnd: 0 | 1;
  readonly toId: number;
  readonly toEnd: 0 | 1;
  /** Turn direction when traversing from `fromId` (`fromEnd`) onto `toId` (`toEnd`). */
  readonly connectionDirection: RailConnectionDirection;
}

export interface RailGraphComponent {
  readonly nodeIds: readonly number[];
}

export interface RailOpenEnd {
  readonly railId: number;
  readonly endIndex: 0 | 1;
  readonly end: WorldRailEnd;
}

export interface RailSignalAttachmentMatch {
  readonly railId: number;
  readonly endIndex: 0 | 1;
  readonly slot: RailSignalSlotName;
}

export interface RailSignalAttachment {
  readonly signalId: number;
  readonly signal: PlacedRail;
  readonly railIds: readonly number[];
  readonly matches: readonly RailSignalAttachmentMatch[];
}

export interface RailOverlapConflict {
  readonly aId: number;
  readonly bId: number;
  readonly type: RailType;
  readonly direction: RailDirection;
  readonly tx: number;
  readonly ty: number;
}

export interface RailGraph {
  readonly nodes: readonly RailGraphNode[];
  readonly edges: readonly RailGraphEdge[];
  readonly components: readonly RailGraphComponent[];
  readonly openEnds: readonly RailOpenEnd[];
  readonly signalAttachments: readonly RailSignalAttachment[];
  readonly unattachedSignals: readonly PlacedRail[];
  readonly conflictingOverlaps: readonly RailOverlapConflict[];
}

/**
 * Exact Factorio 2.1.25 geometry tables for all 24 canonical rail shapes,
 * extracted from `tests/fixtures/rail-geometry.json`.
 */
export const RAIL_SHAPE_SPECS: readonly RailShapeSpec[] = [
  {
    type: 'straight-rail',
    direction: 0,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 2,
        dy2: 0,
        dir16: 0,
        location: { dx2: 2, dy2: 0, dir16: 0 },
        inSignal: { dtx: -1, dty: 0, direction: 0 },
        outSignal: { dtx: 2, dty: 0, direction: 8 },
        extensions: [
          { type: 'straight-rail', direction: 0, dtx: 0, dty: -2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 2, dy2: -4, dir16: 0 } },
          { type: 'curved-rail-a', direction: 0, dtx: 0, dty: -4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 0, dy2: -10, dir16: 15 } },
          { type: 'curved-rail-a', direction: 2, dtx: 0, dty: -4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 4, dy2: -10, dir16: 1 } },
        ],
      },
      {
        end: 'back',
        dx2: 2,
        dy2: 4,
        dir16: 8,
        location: { dx2: 2, dy2: 4, dir16: 8 },
        inSignal: { dtx: 2, dty: 1, direction: 8 },
        outSignal: { dtx: -1, dty: 1, direction: 0 },
        extensions: [
          { type: 'straight-rail', direction: 0, dtx: 0, dty: 2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 2, dy2: 8, dir16: 8 } },
          { type: 'curved-rail-a', direction: 8, dtx: 0, dty: 2, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 4, dy2: 14, dir16: 7 } },
          { type: 'curved-rail-a', direction: 10, dtx: 0, dty: 2, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 0, dy2: 14, dir16: 9 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, 0], [1, 0], [0, 1], [1, 1]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [0, 1], [1, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'straight-rail', direction: 4, dtx: 0, dty: 0 },
      mirrorX: { type: 'straight-rail', direction: 0, dtx: 0, dty: 0 },
      mirrorY: { type: 'straight-rail', direction: 0, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'straight-rail',
    direction: 2,
    footprint: { width: 4, height: 4 },
    ends: [
      {
        end: 'front',
        dx2: 2,
        dy2: 6,
        dir16: 10,
        location: { dx2: 2, dy2: 6, dir16: 10 },
        inSignal: { dtx: 2, dty: 3, direction: 10 },
        outSignal: { dtx: 0, dty: 1, direction: 2 },
        extensions: [
          { type: 'straight-rail', direction: 2, dtx: -2, dty: 2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -2, dy2: 10, dir16: 10 } },
          { type: 'curved-rail-b', direction: 2, dtx: -2, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -4, dy2: 14, dir16: 9 } },
          { type: 'curved-rail-b', direction: 4, dtx: -2, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -6, dy2: 12, dir16: 11 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: 2,
        dir16: 2,
        location: { dx2: 6, dy2: 2, dir16: 2 },
        inSignal: { dtx: 1, dty: 0, direction: 2 },
        outSignal: { dtx: 3, dty: 2, direction: 10 },
        extensions: [
          { type: 'straight-rail', direction: 2, dtx: 2, dty: -2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 10, dy2: -2, dir16: 2 } },
          { type: 'curved-rail-b', direction: 10, dtx: 4, dty: -2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 12, dy2: -6, dir16: 1 } },
          { type: 'curved-rail-b', direction: 12, dtx: 4, dty: -2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 14, dy2: -4, dir16: 3 } },
        ],
      },
    ],
    blockedBuildingTiles: [[2, 0], [1, 1], [2, 1], [3, 1], [0, 2], [1, 2], [2, 2], [1, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [5, -3], [6, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [5, -2], [6, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [5, -1], [6, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [-3, 1], [-2, 1], [-1, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [4, 2], [5, 2], [6, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [3, 3], [4, 3], [5, 3], [6, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [5, 4], [6, 4], [-3, 5], [-2, 5], [-1, 5], [0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [5, 5], [6, 5], [-3, 6], [-2, 6], [-1, 6], [0, 6], [1, 6], [2, 6], [3, 6], [4, 6], [5, 6], [6, 6]],
    transforms: {
      rotate90CW: { type: 'straight-rail', direction: 6, dtx: 0, dty: 0 },
      mirrorX: { type: 'straight-rail', direction: 6, dtx: 0, dty: 0 },
      mirrorY: { type: 'straight-rail', direction: 6, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'straight-rail',
    direction: 4,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 4,
        dy2: 2,
        dir16: 4,
        location: { dx2: 4, dy2: 2, dir16: 4 },
        inSignal: { dtx: 1, dty: -1, direction: 4 },
        outSignal: { dtx: 1, dty: 2, direction: 12 },
        extensions: [
          { type: 'straight-rail', direction: 4, dtx: 2, dty: 0, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 8, dy2: 2, dir16: 4 } },
          { type: 'curved-rail-a', direction: 4, dtx: 2, dty: 0, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 14, dy2: 0, dir16: 3 } },
          { type: 'curved-rail-a', direction: 6, dtx: 2, dty: 0, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 14, dy2: 4, dir16: 5 } },
        ],
      },
      {
        end: 'back',
        dx2: 0,
        dy2: 2,
        dir16: 12,
        location: { dx2: 0, dy2: 2, dir16: 12 },
        inSignal: { dtx: 0, dty: 2, direction: 12 },
        outSignal: { dtx: 0, dty: -1, direction: 4 },
        extensions: [
          { type: 'straight-rail', direction: 4, dtx: -2, dty: 0, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: -4, dy2: 2, dir16: 12 } },
          { type: 'curved-rail-a', direction: 12, dtx: -4, dty: 0, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -10, dy2: 4, dir16: 11 } },
          { type: 'curved-rail-a', direction: 14, dtx: -4, dty: 0, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -10, dy2: 0, dir16: 13 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, 0], [1, 0], [0, 1], [1, 1]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'straight-rail', direction: 0, dtx: 0, dty: 0 },
      mirrorX: { type: 'straight-rail', direction: 4, dtx: 0, dty: 0 },
      mirrorY: { type: 'straight-rail', direction: 4, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'straight-rail',
    direction: 6,
    footprint: { width: 4, height: 4 },
    ends: [
      {
        end: 'front',
        dx2: 2,
        dy2: 2,
        dir16: 14,
        location: { dx2: 2, dy2: 2, dir16: 14 },
        inSignal: { dtx: 0, dty: 2, direction: 14 },
        outSignal: { dtx: 2, dty: 0, direction: 6 },
        extensions: [
          { type: 'straight-rail', direction: 6, dtx: -2, dty: -2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -2, dy2: -2, dir16: 14 } },
          { type: 'curved-rail-b', direction: 6, dtx: -2, dty: -2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -6, dy2: -4, dir16: 13 } },
          { type: 'curved-rail-b', direction: 8, dtx: -2, dty: -2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -4, dy2: -6, dir16: 15 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: 6,
        dir16: 6,
        location: { dx2: 6, dy2: 6, dir16: 6 },
        inSignal: { dtx: 3, dty: 1, direction: 6 },
        outSignal: { dtx: 1, dty: 3, direction: 14 },
        extensions: [
          { type: 'straight-rail', direction: 6, dtx: 2, dty: 2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 10, dy2: 10, dir16: 6 } },
          { type: 'curved-rail-b', direction: 0, dtx: 4, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 12, dy2: 14, dir16: 7 } },
          { type: 'curved-rail-b', direction: 14, dtx: 4, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 14, dy2: 12, dir16: 5 } },
        ],
      },
    ],
    blockedBuildingTiles: [[1, 0], [0, 1], [1, 1], [2, 1], [1, 2], [2, 2], [3, 2], [2, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [5, -3], [6, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [5, -2], [6, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [5, -1], [6, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [3, 0], [4, 0], [5, 0], [6, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [4, 1], [5, 1], [6, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [3, 2], [4, 2], [5, 2], [6, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [2, 3], [3, 3], [4, 3], [5, 3], [6, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [5, 4], [6, 4], [-3, 5], [-2, 5], [-1, 5], [0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [5, 5], [6, 5], [-3, 6], [-2, 6], [-1, 6], [0, 6], [1, 6], [2, 6], [3, 6], [4, 6], [5, 6], [6, 6]],
    transforms: {
      rotate90CW: { type: 'straight-rail', direction: 2, dtx: 0, dty: 0 },
      mirrorX: { type: 'straight-rail', direction: 2, dtx: 0, dty: 0 },
      mirrorY: { type: 'straight-rail', direction: 2, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'half-diagonal-rail',
    direction: 0,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 4,
        dy2: 6,
        dir16: 7,
        location: { dx2: 4, dy2: 6, dir16: 7 },
        inSignal: { dtx: 2, dty: 1, direction: 7 },
        outSignal: { dtx: 0, dty: 2, direction: 15 },
        altInSignal: { dtx: 1, dty: 0, direction: 7 },
        extensions: [
          { type: 'curved-rail-a', direction: 0, dtx: 2, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 6, dy2: 16, dir16: 8 } },
          { type: 'curved-rail-b', direction: 8, dtx: 2, dty: 4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 10, dy2: 14, dir16: 6 } },
          { type: 'half-diagonal-rail', direction: 0, dtx: 2, dty: 4, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 8, dy2: 14, dir16: 7 } },
        ],
      },
      {
        end: 'back',
        dx2: 0,
        dy2: -2,
        dir16: 15,
        location: { dx2: 0, dy2: -2, dir16: 15 },
        inSignal: { dtx: -1, dty: 0, direction: 15 },
        outSignal: { dtx: 1, dty: -1, direction: 7 },
        altInSignal: { dtx: 0, dty: 1, direction: 15 },
        extensions: [
          { type: 'curved-rail-a', direction: 8, dtx: -2, dty: -6, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -2, dy2: -12, dir16: 0 } },
          { type: 'curved-rail-b', direction: 0, dtx: -2, dty: -4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -6, dy2: -10, dir16: 14 } },
          { type: 'half-diagonal-rail', direction: 0, dtx: -2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: -4, dy2: -10, dir16: 15 } },
        ],
      },
    ],
    blockedBuildingTiles: [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'half-diagonal-rail', direction: 4, dtx: 0, dty: 0 },
      mirrorX: { type: 'half-diagonal-rail', direction: 2, dtx: 0, dty: 0 },
      mirrorY: { type: 'half-diagonal-rail', direction: 2, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'half-diagonal-rail',
    direction: 2,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 0,
        dy2: 6,
        dir16: 9,
        location: { dx2: 0, dy2: 6, dir16: 9 },
        inSignal: { dtx: 1, dty: 2, direction: 9 },
        outSignal: { dtx: -1, dty: 1, direction: 1 },
        altOutSignal: { dtx: 0, dty: 0, direction: 1 },
        extensions: [
          { type: 'curved-rail-a', direction: 2, dtx: -2, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -2, dy2: 16, dir16: 8 } },
          { type: 'curved-rail-b', direction: 10, dtx: -2, dty: 4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -6, dy2: 14, dir16: 10 } },
          { type: 'half-diagonal-rail', direction: 2, dtx: -2, dty: 4, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -4, dy2: 14, dir16: 9 } },
        ],
      },
      {
        end: 'back',
        dx2: 4,
        dy2: -2,
        dir16: 1,
        location: { dx2: 4, dy2: -2, dir16: 1 },
        inSignal: { dtx: 0, dty: -1, direction: 1 },
        outSignal: { dtx: 2, dty: 0, direction: 9 },
        altOutSignal: { dtx: 1, dty: 1, direction: 9 },
        extensions: [
          { type: 'curved-rail-a', direction: 10, dtx: 2, dty: -6, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 6, dy2: -12, dir16: 0 } },
          { type: 'curved-rail-b', direction: 2, dtx: 2, dty: -4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 10, dy2: -10, dir16: 2 } },
          { type: 'half-diagonal-rail', direction: 2, dtx: 2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 8, dy2: -10, dir16: 1 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, -1], [1, -1], [2, -1], [0, 0], [1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [-1, 2], [0, 2], [1, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'half-diagonal-rail', direction: 6, dtx: 0, dty: 0 },
      mirrorX: { type: 'half-diagonal-rail', direction: 0, dtx: 0, dty: 0 },
      mirrorY: { type: 'half-diagonal-rail', direction: 0, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'half-diagonal-rail',
    direction: 4,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: -2,
        dy2: 4,
        dir16: 11,
        location: { dx2: -2, dy2: 4, dir16: 11 },
        inSignal: { dtx: 0, dty: 2, direction: 11 },
        outSignal: { dtx: -1, dty: 0, direction: 3 },
        altInSignal: { dtx: 1, dty: 1, direction: 11 },
        extensions: [
          { type: 'curved-rail-a', direction: 4, dtx: -6, dty: 2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -12, dy2: 6, dir16: 12 } },
          { type: 'curved-rail-b', direction: 12, dtx: -4, dty: 2, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -10, dy2: 10, dir16: 10 } },
          { type: 'half-diagonal-rail', direction: 4, dtx: -4, dty: 2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -10, dy2: 8, dir16: 11 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: 0,
        dir16: 3,
        location: { dx2: 6, dy2: 0, dir16: 3 },
        inSignal: { dtx: 1, dty: -1, direction: 3 },
        outSignal: { dtx: 2, dty: 1, direction: 11 },
        altInSignal: { dtx: 0, dty: 0, direction: 3 },
        extensions: [
          { type: 'curved-rail-a', direction: 12, dtx: 4, dty: -2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 16, dy2: -2, dir16: 4 } },
          { type: 'curved-rail-b', direction: 4, dtx: 4, dty: -2, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 14, dy2: -6, dir16: 2 } },
          { type: 'half-diagonal-rail', direction: 4, dtx: 4, dty: -2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 14, dy2: -4, dir16: 3 } },
        ],
      },
    ],
    blockedBuildingTiles: [[1, -1], [2, -1], [-1, 0], [0, 0], [1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [2, 1], [-1, 2], [0, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'half-diagonal-rail', direction: 0, dtx: 0, dty: 0 },
      mirrorX: { type: 'half-diagonal-rail', direction: 6, dtx: 0, dty: 0 },
      mirrorY: { type: 'half-diagonal-rail', direction: 6, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'half-diagonal-rail',
    direction: 6,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: -2,
        dy2: 0,
        dir16: 13,
        location: { dx2: -2, dy2: 0, dir16: 13 },
        inSignal: { dtx: -1, dty: 1, direction: 13 },
        outSignal: { dtx: 0, dty: -1, direction: 5 },
        altOutSignal: { dtx: 1, dty: 0, direction: 5 },
        extensions: [
          { type: 'curved-rail-a', direction: 6, dtx: -6, dty: -2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -12, dy2: -2, dir16: 12 } },
          { type: 'curved-rail-b', direction: 14, dtx: -4, dty: -2, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -10, dy2: -6, dir16: 14 } },
          { type: 'half-diagonal-rail', direction: 6, dtx: -4, dty: -2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -10, dy2: -4, dir16: 13 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: 4,
        dir16: 5,
        location: { dx2: 6, dy2: 4, dir16: 5 },
        inSignal: { dtx: 2, dty: 0, direction: 5 },
        outSignal: { dtx: 1, dty: 2, direction: 13 },
        altOutSignal: { dtx: 0, dty: 1, direction: 13 },
        extensions: [
          { type: 'curved-rail-a', direction: 14, dtx: 4, dty: 2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 16, dy2: 6, dir16: 4 } },
          { type: 'curved-rail-b', direction: 6, dtx: 4, dty: 2, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 14, dy2: 10, dir16: 6 } },
          { type: 'half-diagonal-rail', direction: 6, dtx: 4, dty: 2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 14, dy2: 8, dir16: 5 } },
        ],
      },
    ],
    blockedBuildingTiles: [[-1, -1], [0, -1], [-1, 0], [0, 0], [1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [2, 1], [1, 2], [2, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'half-diagonal-rail', direction: 2, dtx: 0, dty: 0 },
      mirrorX: { type: 'half-diagonal-rail', direction: 4, dtx: 0, dty: 0 },
      mirrorY: { type: 'half-diagonal-rail', direction: 4, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 0,
    footprint: { width: 2, height: 4 },
    ends: [
      {
        end: 'front',
        dx2: 2,
        dy2: 8,
        dir16: 8,
        location: { dx2: 2, dy2: 8, dir16: 8 },
        inSignal: { dtx: 2, dty: 3, direction: 8 },
        outSignal: { dtx: -1, dty: 3, direction: 0 },
        extensions: [
          { type: 'straight-rail', direction: 0, dtx: 0, dty: 4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 2, dy2: 12, dir16: 8 } },
          { type: 'curved-rail-a', direction: 8, dtx: 0, dty: 4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 4, dy2: 18, dir16: 7 } },
          { type: 'curved-rail-a', direction: 10, dtx: 0, dty: 4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 0, dy2: 18, dir16: 9 } },
        ],
      },
      {
        end: 'back',
        dx2: 0,
        dy2: -2,
        dir16: 15,
        location: { dx2: 0, dy2: -2, dir16: 15 },
        inSignal: { dtx: -1, dty: 0, direction: 15 },
        outSignal: { dtx: 1, dty: -1, direction: 7 },
        altInSignal: { dtx: 0, dty: 1, direction: 15 },
        extensions: [
          { type: 'curved-rail-a', direction: 8, dtx: -2, dty: -6, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -2, dy2: -12, dir16: 0 } },
          { type: 'curved-rail-b', direction: 0, dtx: -2, dty: -4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -6, dy2: -10, dir16: 14 } },
          { type: 'half-diagonal-rail', direction: 0, dtx: -2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: -4, dy2: -10, dir16: 15 } },
        ],
      },
    ],
    blockedBuildingTiles: [[-1, -1], [0, -1], [-1, 0], [0, 0], [1, 0], [0, 1], [1, 1], [0, 2], [1, 2], [0, 3], [1, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [0, 3], [1, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [-3, 5], [-2, 5], [-1, 5], [0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [-3, 6], [-2, 6], [-1, 6], [0, 6], [1, 6], [2, 6], [3, 6], [4, 6]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 4, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 2, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 10, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 2,
    footprint: { width: 2, height: 4 },
    ends: [
      {
        end: 'front',
        dx2: 2,
        dy2: 8,
        dir16: 8,
        location: { dx2: 2, dy2: 8, dir16: 8 },
        inSignal: { dtx: 2, dty: 3, direction: 8 },
        outSignal: { dtx: -1, dty: 3, direction: 0 },
        extensions: [
          { type: 'straight-rail', direction: 0, dtx: 0, dty: 4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 2, dy2: 12, dir16: 8 } },
          { type: 'curved-rail-a', direction: 8, dtx: 0, dty: 4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 4, dy2: 18, dir16: 7 } },
          { type: 'curved-rail-a', direction: 10, dtx: 0, dty: 4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 0, dy2: 18, dir16: 9 } },
        ],
      },
      {
        end: 'back',
        dx2: 4,
        dy2: -2,
        dir16: 1,
        location: { dx2: 4, dy2: -2, dir16: 1 },
        inSignal: { dtx: 0, dty: -1, direction: 1 },
        outSignal: { dtx: 2, dty: 0, direction: 9 },
        altOutSignal: { dtx: 1, dty: 1, direction: 9 },
        extensions: [
          { type: 'curved-rail-a', direction: 10, dtx: 2, dty: -6, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 6, dy2: -12, dir16: 0 } },
          { type: 'curved-rail-b', direction: 2, dtx: 2, dty: -4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 10, dy2: -10, dir16: 2 } },
          { type: 'half-diagonal-rail', direction: 2, dtx: 2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 8, dy2: -10, dir16: 1 } },
        ],
      },
    ],
    blockedBuildingTiles: [[1, -1], [2, -1], [0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [0, 2], [1, 2], [0, 3], [1, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [0, 3], [1, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [-3, 5], [-2, 5], [-1, 5], [0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [-3, 6], [-2, 6], [-1, 6], [0, 6], [1, 6], [2, 6], [3, 6], [4, 6]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 6, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 0, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 8, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 4,
    footprint: { width: 4, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 0,
        dy2: 2,
        dir16: 12,
        location: { dx2: 0, dy2: 2, dir16: 12 },
        inSignal: { dtx: 0, dty: 2, direction: 12 },
        outSignal: { dtx: 0, dty: -1, direction: 4 },
        extensions: [
          { type: 'straight-rail', direction: 4, dtx: -2, dty: 0, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: -4, dy2: 2, dir16: 12 } },
          { type: 'curved-rail-a', direction: 12, dtx: -4, dty: 0, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -10, dy2: 4, dir16: 11 } },
          { type: 'curved-rail-a', direction: 14, dtx: -4, dty: 0, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -10, dy2: 0, dir16: 13 } },
        ],
      },
      {
        end: 'back',
        dx2: 10,
        dy2: 0,
        dir16: 3,
        location: { dx2: 10, dy2: 0, dir16: 3 },
        inSignal: { dtx: 3, dty: -1, direction: 3 },
        outSignal: { dtx: 4, dty: 1, direction: 11 },
        altInSignal: { dtx: 2, dty: 0, direction: 3 },
        extensions: [
          { type: 'curved-rail-a', direction: 12, dtx: 6, dty: -2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 20, dy2: -2, dir16: 4 } },
          { type: 'curved-rail-b', direction: 4, dtx: 6, dty: -2, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 18, dy2: -6, dir16: 2 } },
          { type: 'half-diagonal-rail', direction: 4, dtx: 6, dty: -2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 18, dy2: -4, dir16: 3 } },
        ],
      },
    ],
    blockedBuildingTiles: [[3, -1], [4, -1], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [0, 1], [1, 1], [2, 1], [3, 1]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [5, -3], [6, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [5, -2], [6, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [4, -1], [5, -1], [6, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [5, 1], [6, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [3, 2], [4, 2], [5, 2], [6, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [5, 3], [6, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [5, 4], [6, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 8, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 14, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 6, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 6,
    footprint: { width: 4, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 0,
        dy2: 2,
        dir16: 12,
        location: { dx2: 0, dy2: 2, dir16: 12 },
        inSignal: { dtx: 0, dty: 2, direction: 12 },
        outSignal: { dtx: 0, dty: -1, direction: 4 },
        extensions: [
          { type: 'straight-rail', direction: 4, dtx: -2, dty: 0, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: -4, dy2: 2, dir16: 12 } },
          { type: 'curved-rail-a', direction: 12, dtx: -4, dty: 0, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -10, dy2: 4, dir16: 11 } },
          { type: 'curved-rail-a', direction: 14, dtx: -4, dty: 0, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -10, dy2: 0, dir16: 13 } },
        ],
      },
      {
        end: 'back',
        dx2: 10,
        dy2: 4,
        dir16: 5,
        location: { dx2: 10, dy2: 4, dir16: 5 },
        inSignal: { dtx: 4, dty: 0, direction: 5 },
        outSignal: { dtx: 3, dty: 2, direction: 13 },
        altOutSignal: { dtx: 2, dty: 1, direction: 13 },
        extensions: [
          { type: 'curved-rail-a', direction: 14, dtx: 6, dty: 2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 20, dy2: 6, dir16: 4 } },
          { type: 'curved-rail-b', direction: 6, dtx: 6, dty: 2, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 18, dy2: 10, dir16: 6 } },
          { type: 'half-diagonal-rail', direction: 6, dtx: 6, dty: 2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 18, dy2: 8, dir16: 5 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, 0], [1, 0], [2, 0], [3, 0], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [3, 2], [4, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [5, -3], [6, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [5, -2], [6, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [3, -1], [4, -1], [5, -1], [6, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [2, 0], [3, 0], [5, 0], [6, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [4, 2], [5, 2], [6, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [5, 3], [6, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [5, 4], [6, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 10, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 12, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 4, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 8,
    footprint: { width: 2, height: 4 },
    ends: [
      {
        end: 'front',
        dx2: 2,
        dy2: 0,
        dir16: 0,
        location: { dx2: 2, dy2: 0, dir16: 0 },
        inSignal: { dtx: -1, dty: 0, direction: 0 },
        outSignal: { dtx: 2, dty: 0, direction: 8 },
        extensions: [
          { type: 'straight-rail', direction: 0, dtx: 0, dty: -2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 2, dy2: -4, dir16: 0 } },
          { type: 'curved-rail-a', direction: 0, dtx: 0, dty: -4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 0, dy2: -10, dir16: 15 } },
          { type: 'curved-rail-a', direction: 2, dtx: 0, dty: -4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 4, dy2: -10, dir16: 1 } },
        ],
      },
      {
        end: 'back',
        dx2: 4,
        dy2: 10,
        dir16: 7,
        location: { dx2: 4, dy2: 10, dir16: 7 },
        inSignal: { dtx: 2, dty: 3, direction: 7 },
        outSignal: { dtx: 0, dty: 4, direction: 15 },
        altInSignal: { dtx: 1, dty: 2, direction: 7 },
        extensions: [
          { type: 'curved-rail-a', direction: 0, dtx: 2, dty: 6, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 6, dy2: 20, dir16: 8 } },
          { type: 'curved-rail-b', direction: 8, dtx: 2, dty: 6, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 10, dy2: 18, dir16: 6 } },
          { type: 'half-diagonal-rail', direction: 0, dtx: 2, dty: 6, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 8, dy2: 18, dir16: 7 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2], [1, 2], [0, 3], [1, 3], [2, 3], [1, 4], [2, 4]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [1, 4], [2, 4], [3, 4], [4, 4], [-3, 5], [-2, 5], [-1, 5], [0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [-3, 6], [-2, 6], [-1, 6], [0, 6], [1, 6], [2, 6], [3, 6], [4, 6]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 12, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 10, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 2, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 10,
    footprint: { width: 2, height: 4 },
    ends: [
      {
        end: 'front',
        dx2: 2,
        dy2: 0,
        dir16: 0,
        location: { dx2: 2, dy2: 0, dir16: 0 },
        inSignal: { dtx: -1, dty: 0, direction: 0 },
        outSignal: { dtx: 2, dty: 0, direction: 8 },
        extensions: [
          { type: 'straight-rail', direction: 0, dtx: 0, dty: -2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 2, dy2: -4, dir16: 0 } },
          { type: 'curved-rail-a', direction: 0, dtx: 0, dty: -4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 0, dy2: -10, dir16: 15 } },
          { type: 'curved-rail-a', direction: 2, dtx: 0, dty: -4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 4, dy2: -10, dir16: 1 } },
        ],
      },
      {
        end: 'back',
        dx2: 0,
        dy2: 10,
        dir16: 9,
        location: { dx2: 0, dy2: 10, dir16: 9 },
        inSignal: { dtx: 1, dty: 4, direction: 9 },
        outSignal: { dtx: -1, dty: 3, direction: 1 },
        altOutSignal: { dtx: 0, dty: 2, direction: 1 },
        extensions: [
          { type: 'curved-rail-a', direction: 2, dtx: -2, dty: 6, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -2, dy2: 20, dir16: 8 } },
          { type: 'curved-rail-b', direction: 10, dtx: -2, dty: 6, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -6, dy2: 18, dir16: 10 } },
          { type: 'half-diagonal-rail', direction: 2, dtx: -2, dty: 6, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -4, dy2: 18, dir16: 9 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2], [1, 2], [-1, 3], [0, 3], [1, 3], [-1, 4], [0, 4]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [2, 4], [3, 4], [4, 4], [-3, 5], [-2, 5], [-1, 5], [0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [-3, 6], [-2, 6], [-1, 6], [0, 6], [1, 6], [2, 6], [3, 6], [4, 6]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 14, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 8, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 0, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 12,
    footprint: { width: 4, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 8,
        dy2: 2,
        dir16: 4,
        location: { dx2: 8, dy2: 2, dir16: 4 },
        inSignal: { dtx: 3, dty: -1, direction: 4 },
        outSignal: { dtx: 3, dty: 2, direction: 12 },
        extensions: [
          { type: 'straight-rail', direction: 4, dtx: 4, dty: 0, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 12, dy2: 2, dir16: 4 } },
          { type: 'curved-rail-a', direction: 4, dtx: 4, dty: 0, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 18, dy2: 0, dir16: 3 } },
          { type: 'curved-rail-a', direction: 6, dtx: 4, dty: 0, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 18, dy2: 4, dir16: 5 } },
        ],
      },
      {
        end: 'back',
        dx2: -2,
        dy2: 4,
        dir16: 11,
        location: { dx2: -2, dy2: 4, dir16: 11 },
        inSignal: { dtx: 0, dty: 2, direction: 11 },
        outSignal: { dtx: -1, dty: 0, direction: 3 },
        altInSignal: { dtx: 1, dty: 1, direction: 11 },
        extensions: [
          { type: 'curved-rail-a', direction: 4, dtx: -6, dty: 2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -12, dy2: 6, dir16: 12 } },
          { type: 'curved-rail-b', direction: 12, dtx: -4, dty: 2, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -10, dy2: 10, dir16: 10 } },
          { type: 'half-diagonal-rail', direction: 4, dtx: -4, dty: 2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -10, dy2: 8, dir16: 11 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, 0], [1, 0], [2, 0], [3, 0], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [-1, 2], [0, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [5, -3], [6, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [5, -2], [6, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [4, -1], [5, -1], [6, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [4, 2], [5, 2], [6, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [5, 3], [6, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [5, 4], [6, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 0, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 6, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 14, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-a',
    direction: 14,
    footprint: { width: 4, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 8,
        dy2: 2,
        dir16: 4,
        location: { dx2: 8, dy2: 2, dir16: 4 },
        inSignal: { dtx: 3, dty: -1, direction: 4 },
        outSignal: { dtx: 3, dty: 2, direction: 12 },
        extensions: [
          { type: 'straight-rail', direction: 4, dtx: 4, dty: 0, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 12, dy2: 2, dir16: 4 } },
          { type: 'curved-rail-a', direction: 4, dtx: 4, dty: 0, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 18, dy2: 0, dir16: 3 } },
          { type: 'curved-rail-a', direction: 6, dtx: 4, dty: 0, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 18, dy2: 4, dir16: 5 } },
        ],
      },
      {
        end: 'back',
        dx2: -2,
        dy2: 0,
        dir16: 13,
        location: { dx2: -2, dy2: 0, dir16: 13 },
        inSignal: { dtx: -1, dty: 1, direction: 13 },
        outSignal: { dtx: 0, dty: -1, direction: 5 },
        altOutSignal: { dtx: 1, dty: 0, direction: 5 },
        extensions: [
          { type: 'curved-rail-a', direction: 6, dtx: -6, dty: -2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -12, dy2: -2, dir16: 12 } },
          { type: 'curved-rail-b', direction: 14, dtx: -4, dty: -2, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -10, dy2: -6, dir16: 14 } },
          { type: 'half-diagonal-rail', direction: 6, dtx: -4, dty: -2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -10, dy2: -4, dir16: 13 } },
        ],
      },
    ],
    blockedBuildingTiles: [[-1, -1], [0, -1], [-1, 0], [0, 0], [1, 0], [2, 0], [3, 0], [0, 1], [1, 1], [2, 1], [3, 1]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [5, -3], [6, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [5, -2], [6, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [4, -1], [5, -1], [6, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [-3, 1], [-2, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [4, 2], [5, 2], [6, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [5, 3], [6, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4], [5, 4], [6, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-a', direction: 2, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-a', direction: 4, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-a', direction: 12, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 0,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 4,
        dy2: 6,
        dir16: 7,
        location: { dx2: 4, dy2: 6, dir16: 7 },
        inSignal: { dtx: 2, dty: 1, direction: 7 },
        outSignal: { dtx: 0, dty: 2, direction: 15 },
        altInSignal: { dtx: 1, dty: 0, direction: 7 },
        extensions: [
          { type: 'curved-rail-a', direction: 0, dtx: 2, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 6, dy2: 16, dir16: 8 } },
          { type: 'curved-rail-b', direction: 8, dtx: 2, dty: 4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 10, dy2: 14, dir16: 6 } },
          { type: 'half-diagonal-rail', direction: 0, dtx: 2, dty: 4, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: 8, dy2: 14, dir16: 7 } },
        ],
      },
      {
        end: 'back',
        dx2: -2,
        dy2: -2,
        dir16: 14,
        location: { dx2: -2, dy2: -2, dir16: 14 },
        inSignal: { dtx: -2, dty: 0, direction: 14 },
        outSignal: { dtx: 0, dty: -2, direction: 6 },
        extensions: [
          { type: 'straight-rail', direction: 6, dtx: -4, dty: -4, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -6, dy2: -6, dir16: 14 } },
          { type: 'curved-rail-b', direction: 6, dtx: -4, dty: -4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -10, dy2: -8, dir16: 13 } },
          { type: 'curved-rail-b', direction: 8, dtx: -4, dty: -4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -8, dy2: -10, dir16: 15 } },
        ],
      },
    ],
    blockedBuildingTiles: [[-1, -2], [-2, -1], [-1, -1], [0, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1], [0, 2], [1, 2], [2, 2], [1, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-1, 0], [0, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [1, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 4, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 2, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 10, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 2,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 0,
        dy2: 6,
        dir16: 9,
        location: { dx2: 0, dy2: 6, dir16: 9 },
        inSignal: { dtx: 1, dty: 2, direction: 9 },
        outSignal: { dtx: -1, dty: 1, direction: 1 },
        altOutSignal: { dtx: 0, dty: 0, direction: 1 },
        extensions: [
          { type: 'curved-rail-a', direction: 2, dtx: -2, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -2, dy2: 16, dir16: 8 } },
          { type: 'curved-rail-b', direction: 10, dtx: -2, dty: 4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -6, dy2: 14, dir16: 10 } },
          { type: 'half-diagonal-rail', direction: 2, dtx: -2, dty: 4, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -4, dy2: 14, dir16: 9 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: -2,
        dir16: 2,
        location: { dx2: 6, dy2: -2, dir16: 2 },
        inSignal: { dtx: 1, dty: -2, direction: 2 },
        outSignal: { dtx: 3, dty: 0, direction: 10 },
        extensions: [
          { type: 'straight-rail', direction: 2, dtx: 2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 10, dy2: -6, dir16: 2 } },
          { type: 'curved-rail-b', direction: 10, dtx: 4, dty: -4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 12, dy2: -10, dir16: 1 } },
          { type: 'curved-rail-b', direction: 12, dtx: 4, dty: -4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 14, dy2: -8, dir16: 3 } },
        ],
      },
    ],
    blockedBuildingTiles: [[2, -2], [1, -1], [2, -1], [3, -1], [0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1], [-1, 2], [0, 2], [1, 2], [0, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [1, 0], [2, 0], [4, 0], [-3, 1], [-2, 1], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 6, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 0, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 8, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 4,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: -2,
        dy2: 4,
        dir16: 11,
        location: { dx2: -2, dy2: 4, dir16: 11 },
        inSignal: { dtx: 0, dty: 2, direction: 11 },
        outSignal: { dtx: -1, dty: 0, direction: 3 },
        altInSignal: { dtx: 1, dty: 1, direction: 11 },
        extensions: [
          { type: 'curved-rail-a', direction: 4, dtx: -6, dty: 2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -12, dy2: 6, dir16: 12 } },
          { type: 'curved-rail-b', direction: 12, dtx: -4, dty: 2, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -10, dy2: 10, dir16: 10 } },
          { type: 'half-diagonal-rail', direction: 4, dtx: -4, dty: 2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -10, dy2: 8, dir16: 11 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: -2,
        dir16: 2,
        location: { dx2: 6, dy2: -2, dir16: 2 },
        inSignal: { dtx: 1, dty: -2, direction: 2 },
        outSignal: { dtx: 3, dty: 0, direction: 10 },
        extensions: [
          { type: 'straight-rail', direction: 2, dtx: 2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 10, dy2: -6, dir16: 2 } },
          { type: 'curved-rail-b', direction: 10, dtx: 4, dty: -4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 12, dy2: -10, dir16: 1 } },
          { type: 'curved-rail-b', direction: 12, dtx: 4, dty: -4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 14, dy2: -8, dir16: 3 } },
        ],
      },
    ],
    blockedBuildingTiles: [[2, -2], [0, -1], [1, -1], [2, -1], [3, -1], [-1, 0], [0, 0], [1, 0], [2, 0], [-2, 1], [-1, 1], [0, 1], [1, 1], [-1, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [2, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [0, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 8, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 14, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 6, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 6,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: -2,
        dy2: 0,
        dir16: 13,
        location: { dx2: -2, dy2: 0, dir16: 13 },
        inSignal: { dtx: -1, dty: 1, direction: 13 },
        outSignal: { dtx: 0, dty: -1, direction: 5 },
        altOutSignal: { dtx: 1, dty: 0, direction: 5 },
        extensions: [
          { type: 'curved-rail-a', direction: 6, dtx: -6, dty: -2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -12, dy2: -2, dir16: 12 } },
          { type: 'curved-rail-b', direction: 14, dtx: -4, dty: -2, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: -10, dy2: -6, dir16: 14 } },
          { type: 'half-diagonal-rail', direction: 6, dtx: -4, dty: -2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -10, dy2: -4, dir16: 13 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: 6,
        dir16: 6,
        location: { dx2: 6, dy2: 6, dir16: 6 },
        inSignal: { dtx: 3, dty: 1, direction: 6 },
        outSignal: { dtx: 1, dty: 3, direction: 14 },
        extensions: [
          { type: 'straight-rail', direction: 6, dtx: 2, dty: 2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 10, dy2: 10, dir16: 6 } },
          { type: 'curved-rail-b', direction: 0, dtx: 4, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 12, dy2: 14, dir16: 7 } },
          { type: 'curved-rail-b', direction: 14, dtx: 4, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 14, dy2: 12, dir16: 5 } },
        ],
      },
    ],
    blockedBuildingTiles: [[-1, -1], [-2, 0], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2], [3, 2], [2, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [0, 1], [1, 1], [2, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 10, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 12, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 4, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 8,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 0,
        dy2: -2,
        dir16: 15,
        location: { dx2: 0, dy2: -2, dir16: 15 },
        inSignal: { dtx: -1, dty: 0, direction: 15 },
        outSignal: { dtx: 1, dty: -1, direction: 7 },
        altInSignal: { dtx: 0, dty: 1, direction: 15 },
        extensions: [
          { type: 'curved-rail-a', direction: 8, dtx: -2, dty: -6, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -2, dy2: -12, dir16: 0 } },
          { type: 'curved-rail-b', direction: 0, dtx: -2, dty: -4, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: -6, dy2: -10, dir16: 14 } },
          { type: 'half-diagonal-rail', direction: 0, dtx: -2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: -4, dy2: -10, dir16: 15 } },
        ],
      },
      {
        end: 'back',
        dx2: 6,
        dy2: 6,
        dir16: 6,
        location: { dx2: 6, dy2: 6, dir16: 6 },
        inSignal: { dtx: 3, dty: 1, direction: 6 },
        outSignal: { dtx: 1, dty: 3, direction: 14 },
        extensions: [
          { type: 'straight-rail', direction: 6, dtx: 2, dty: 2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 10, dy2: 10, dir16: 6 } },
          { type: 'curved-rail-b', direction: 0, dtx: 4, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 12, dy2: 14, dir16: 7 } },
          { type: 'curved-rail-b', direction: 14, dtx: 4, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 14, dy2: 12, dir16: 5 } },
        ],
      },
    ],
    blockedBuildingTiles: [[0, -2], [-1, -1], [0, -1], [1, -1], [0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1], [1, 2], [2, 2], [3, 2], [2, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [1, 1], [2, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 12, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 10, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 2, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 10,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 4,
        dy2: -2,
        dir16: 1,
        location: { dx2: 4, dy2: -2, dir16: 1 },
        inSignal: { dtx: 0, dty: -1, direction: 1 },
        outSignal: { dtx: 2, dty: 0, direction: 9 },
        altOutSignal: { dtx: 1, dty: 1, direction: 9 },
        extensions: [
          { type: 'curved-rail-a', direction: 10, dtx: 2, dty: -6, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 6, dy2: -12, dir16: 0 } },
          { type: 'curved-rail-b', direction: 2, dtx: 2, dty: -4, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 10, dy2: -10, dir16: 2 } },
          { type: 'half-diagonal-rail', direction: 2, dtx: 2, dty: -4, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 8, dy2: -10, dir16: 1 } },
        ],
      },
      {
        end: 'back',
        dx2: -2,
        dy2: 6,
        dir16: 10,
        location: { dx2: -2, dy2: 6, dir16: 10 },
        inSignal: { dtx: 0, dty: 3, direction: 10 },
        outSignal: { dtx: -2, dty: 1, direction: 2 },
        extensions: [
          { type: 'straight-rail', direction: 2, dtx: -4, dty: 2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -6, dy2: 10, dir16: 10 } },
          { type: 'curved-rail-b', direction: 2, dtx: -4, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -8, dy2: 14, dir16: 9 } },
          { type: 'curved-rail-b', direction: 4, dtx: -4, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -10, dy2: 12, dir16: 11 } },
        ],
      },
    ],
    blockedBuildingTiles: [[1, -2], [0, -1], [1, -1], [2, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1], [-2, 2], [-1, 2], [0, 2], [-1, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-1, 1], [0, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 14, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 8, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 0, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 12,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 6,
        dy2: 0,
        dir16: 3,
        location: { dx2: 6, dy2: 0, dir16: 3 },
        inSignal: { dtx: 1, dty: -1, direction: 3 },
        outSignal: { dtx: 2, dty: 1, direction: 11 },
        altInSignal: { dtx: 0, dty: 0, direction: 3 },
        extensions: [
          { type: 'curved-rail-a', direction: 12, dtx: 4, dty: -2, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: 16, dy2: -2, dir16: 4 } },
          { type: 'curved-rail-b', direction: 4, dtx: 4, dty: -2, connectionDirection: 'left', targetRailEnd: 'front', goal: { dx2: 14, dy2: -6, dir16: 2 } },
          { type: 'half-diagonal-rail', direction: 4, dtx: 4, dty: -2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 14, dy2: -4, dir16: 3 } },
        ],
      },
      {
        end: 'back',
        dx2: -2,
        dy2: 6,
        dir16: 10,
        location: { dx2: -2, dy2: 6, dir16: 10 },
        inSignal: { dtx: 0, dty: 3, direction: 10 },
        outSignal: { dtx: -2, dty: 1, direction: 2 },
        extensions: [
          { type: 'straight-rail', direction: 2, dtx: -4, dty: 2, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -6, dy2: 10, dir16: 10 } },
          { type: 'curved-rail-b', direction: 2, dtx: -4, dty: 4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -8, dy2: 14, dir16: 9 } },
          { type: 'curved-rail-b', direction: 4, dtx: -4, dty: 4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -10, dy2: 12, dir16: 11 } },
        ],
      },
    ],
    blockedBuildingTiles: [[2, -1], [0, 0], [1, 0], [2, 0], [3, 0], [-1, 1], [0, 1], [1, 1], [2, 1], [-2, 2], [-1, 2], [0, 2], [1, 2], [-1, 3]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [0, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-2, 0], [-1, 0], [1, 0], [2, 0], [3, 0], [4, 0], [-3, 1], [-1, 1], [0, 1], [1, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 0, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 6, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 14, dtx: 0, dty: 0 },
    },
  },
  {
    type: 'curved-rail-b',
    direction: 14,
    footprint: { width: 2, height: 2 },
    ends: [
      {
        end: 'front',
        dx2: 6,
        dy2: 4,
        dir16: 5,
        location: { dx2: 6, dy2: 4, dir16: 5 },
        inSignal: { dtx: 2, dty: 0, direction: 5 },
        outSignal: { dtx: 1, dty: 2, direction: 13 },
        altOutSignal: { dtx: 0, dty: 1, direction: 13 },
        extensions: [
          { type: 'curved-rail-a', direction: 14, dtx: 4, dty: 2, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: 16, dy2: 6, dir16: 4 } },
          { type: 'curved-rail-b', direction: 6, dtx: 4, dty: 2, connectionDirection: 'right', targetRailEnd: 'front', goal: { dx2: 14, dy2: 10, dir16: 6 } },
          { type: 'half-diagonal-rail', direction: 6, dtx: 4, dty: 2, connectionDirection: 'straight', targetRailEnd: 'front', goal: { dx2: 14, dy2: 8, dir16: 5 } },
        ],
      },
      {
        end: 'back',
        dx2: -2,
        dy2: -2,
        dir16: 14,
        location: { dx2: -2, dy2: -2, dir16: 14 },
        inSignal: { dtx: -2, dty: 0, direction: 14 },
        outSignal: { dtx: 0, dty: -2, direction: 6 },
        extensions: [
          { type: 'straight-rail', direction: 6, dtx: -4, dty: -4, connectionDirection: 'straight', targetRailEnd: 'back', goal: { dx2: -6, dy2: -6, dir16: 14 } },
          { type: 'curved-rail-b', direction: 6, dtx: -4, dty: -4, connectionDirection: 'left', targetRailEnd: 'back', goal: { dx2: -10, dy2: -8, dir16: 13 } },
          { type: 'curved-rail-b', direction: 8, dtx: -4, dty: -4, connectionDirection: 'right', targetRailEnd: 'back', goal: { dx2: -8, dy2: -10, dir16: 15 } },
        ],
      },
    ],
    blockedBuildingTiles: [[-1, -2], [-2, -1], [-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1], [3, 1], [2, 2]],
    blockedSignalTiles: [[-3, -3], [-2, -3], [-1, -3], [0, -3], [1, -3], [2, -3], [3, -3], [4, -3], [-3, -2], [-2, -2], [-1, -2], [1, -2], [2, -2], [3, -2], [4, -2], [-3, -1], [-2, -1], [-1, -1], [0, -1], [1, -1], [2, -1], [3, -1], [4, -1], [-3, 0], [-1, 0], [0, 0], [1, 0], [3, 0], [4, 0], [-3, 1], [-2, 1], [-1, 1], [1, 1], [2, 1], [3, 1], [4, 1], [-3, 2], [-2, 2], [-1, 2], [0, 2], [2, 2], [3, 2], [4, 2], [-3, 3], [-2, 3], [-1, 3], [0, 3], [1, 3], [2, 3], [3, 3], [4, 3], [-3, 4], [-2, 4], [-1, 4], [0, 4], [1, 4], [2, 4], [3, 4], [4, 4]],
    transforms: {
      rotate90CW: { type: 'curved-rail-b', direction: 2, dtx: 0, dty: 0 },
      mirrorX: { type: 'curved-rail-b', direction: 4, dtx: 0, dty: 0 },
      mirrorY: { type: 'curved-rail-b', direction: 12, dtx: 0, dty: 0 },
    },
  },
];

const RAIL_TYPES: ReadonlySet<string> = new Set<RailType>([
  'straight-rail',
  'half-diagonal-rail',
  'curved-rail-a',
  'curved-rail-b',
  'rail-ramp',
  'elevated-straight-rail',
]);

/** The shapes on the ground first, so their numbers stay. */
const ALL_SHAPE_SPECS: readonly RailShapeSpec[] = [...RAIL_SHAPE_SPECS, ...ELEVATED_SHAPE_SPECS];
/** Extensions of an end with the ramps of Space Age, which `RAIL_SHAPE_SPECS` does not name: it describes the base game. */
const EXTENSIONS_WITH_RAMPS = new Map<RailEndSpec, readonly RailExtensionSpec[]>(RAIL_SHAPE_SPECS.flatMap(({ type, direction, ends }) => (
  type === 'straight-rail' && direction % 4 === 0 ? ends.map((end) => [end, [...end.extensions, ...rampsBehind(direction, end.dir16)]] as const) : [])));
const extensionsOf = (end: RailEndSpec): readonly RailExtensionSpec[] => EXTENSIONS_WITH_RAMPS.get(end) ?? end.extensions;
/** Their own places are on the elevated level, and a ramp takes no signal at all. */
const ENDS_WITHOUT_SIGNAL: ReadonlySet<RailEndSpec> = new Set(ELEVATED_SHAPE_SPECS.flatMap(({ ends }) => ends));

const SHAPE_BY_KEY = new Map<string, RailShapeSpec>(
  ALL_SHAPE_SPECS.map((spec) => [shapeKey(spec.type, spec.direction), spec]),
);

const UNUSABLE_SIGNAL_SLOTS: ReadonlySet<RailSignalSlotSpec> = new Set(RAIL_UNUSABLE_SIGNAL_SLOTS.map((text) => {
  const [type, direction, end, slot] = text.split(':');
  const spec = SHAPE_BY_KEY.get(shapeKey(type!, Number(direction)))!.ends[end === 'front' ? 0 : 1];
  return (slot === 'alt_in' ? spec.altInSignal : spec.altOutSignal)!;
}));

/** Directions (16-bit mask) that a rail refuses to the signals of other tracks, by shape and relative tile. */
const SIGNAL_CONFLICTS = new Map<string, ReadonlyMap<number, number>>(RAIL_SHAPE_SPECS.map((spec, index) => [
  shapeKey(spec.type, spec.direction),
  new Map(RAIL_SIGNAL_CONFLICTS[index]!.split(' ').map((word) => {
    const [tile, mask] = word.split(':');
    const [dtx, dty] = tile!.split(',').map(Number);
    return [tileNumber(dtx!, dty!), parseInt(mask!, 16)] as const;
  })),
]));
/** No rail refuses a signal further away than this, in tiles along either axis. */
const SIGNAL_CONFLICT_TILES = Math.max(...RAIL_SIGNAL_CONFLICTS.flatMap((row) => row.split(' ').flatMap((word) => word.split(':')[0]!.split(',').map((value) => Math.abs(Number(value))))));

function shapeKey(type: string, direction: number): string {
  return `${type}:${direction}`;
}

/** One number per place, for maps with an entry for every rail of a field. Exact up to 2^21 tiles from the origin. */
export function tileNumber(tx: number, ty: number): number {
  return tx * 0x400000 + ty;
}

/** A place with one of up to 32 shapes or directions. */
function placeNumber(tx: number, ty: number, index: number): number {
  return tileNumber(tx, ty) * 32 + index;
}

const SHAPE_NUMBERS = new Map<string, number>(ALL_SHAPE_SPECS.map((spec, index) => [shapeKey(spec.type, spec.direction), index]));
const NUMBER_OF_SPEC = new Map<RailShapeSpec, number>(ALL_SHAPE_SPECS.map((spec, index) => [spec, index]));
/** Number of the shape that an extension leads to. */
const NUMBER_OF_EXTENSION = new Map<RailExtensionSpec, number>(ALL_SHAPE_SPECS.flatMap(({ ends }) => ends.flatMap((end) => (
  extensionsOf(end).map((extension) => [extension, SHAPE_NUMBERS.get(shapeKey(extension.type, extension.direction)) ?? -1] as const)))));

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePlacedRails(a: PlacedRail, b: PlacedRail): number {
  return a.id - b.id || a.tx - b.tx || a.ty - b.ty || a.direction - b.direction
    || compareStrings(a.prototypeId, b.prototypeId);
}

function lookupRailwayPrototype(prototypeId: string, catalog: IGameDataCatalog): RailwayPrototype | undefined {
  return catalog.getRailway?.(prototypeId) ?? catalog.listRailways?.().find((proto) => proto.id === prototypeId);
}

function requireRailSpec(rail: PlacedRail, catalog: IGameDataCatalog): { type: RailType; spec: RailShapeSpec } {
  const type = getRailPrototypeType(rail.prototypeId, catalog);
  if (!type) {
    throw new Error(`Unknown or non-rail railway prototype: ${rail.prototypeId}`);
  }
  const spec = findRailShapeSpec(type, rail.direction);
  if (!spec) {
    throw new Error(`Unsupported direction ${rail.direction} for rail type ${type}`);
  }
  return { type, spec };
}

function toWorldSlot(tx: number, ty: number, slot: RailSignalSlotSpec): WorldSignalSlot {
  return { tx: tx + slot.dtx, ty: ty + slot.dty, direction: slot.direction };
}

function toWorldEnd(tx: number, ty: number, end: RailEndSpec): WorldRailEnd {
  return {
    end: end.end,
    x2: 2 * tx + end.dx2,
    y2: 2 * ty + end.dy2,
    dir16: end.dir16,
    inSignal: toWorldSlot(tx, ty, end.inSignal),
    outSignal: toWorldSlot(tx, ty, end.outSignal),
    ...(end.altInSignal && { altInSignal: toWorldSlot(tx, ty, end.altInSignal) }),
    ...(end.altOutSignal && { altOutSignal: toWorldSlot(tx, ty, end.altOutSignal) }),
  };
}

function endSignalSlots(end: RailEndSpec): ReadonlyArray<readonly [RailSignalSlotName, RailSignalSlotSpec]> {
  if (ENDS_WITHOUT_SIGNAL.has(end)) return [];
  const slots: Array<readonly [RailSignalSlotName, RailSignalSlotSpec]> = [
    ['in', end.inSignal],
    ['out', end.outSignal],
  ];
  // The API names a few alternative places that the game never accepts.
  if (end.altInSignal && !UNUSABLE_SIGNAL_SLOTS.has(end.altInSignal)) slots.push(['alt_in', end.altInSignal]);
  if (end.altOutSignal && !UNUSABLE_SIGNAL_SLOTS.has(end.altOutSignal)) slots.push(['alt_out', end.altOutSignal]);
  return slots;
}

function findMatchingExtension(
  from: PlacedRail,
  fromEnd: RailEndSpec,
  to: PlacedRail,
  toType: RailType,
): RailExtensionSpec | undefined {
  for (const ext of extensionsOf(fromEnd)) {
    if (ext.type === toType && ext.direction === to.direction
      && from.tx + ext.dtx === to.tx && from.ty + ext.dty === to.ty) {
      return ext;
    }
  }
  return undefined;
}

function matchesAnyExtension(from: PlacedRail, fromSpec: RailShapeSpec, to: PlacedRail, toType: RailType): boolean {
  return fromSpec.ends.some((end) => findMatchingExtension(from, end, to, toType) !== undefined);
}

/** Returns true when `value` is a rail prototype type with a known shape. */
export function isRailType(value: string): value is RailType {
  return RAIL_TYPES.has(value);
}

/** Non-throwing lookup for a canonical rail shape by prototype type and direction. */
export function findRailShapeSpec(type: string, direction: number): RailShapeSpec | undefined {
  return SHAPE_BY_KEY.get(shapeKey(type, direction));
}

/** Returns the exact Factorio 2.1.25 geometry spec for a rail type and direction. */
export function getRailShapeSpec(type: RailType, direction: RailDirection): RailShapeSpec {
  const spec = findRailShapeSpec(type, direction);
  if (!spec) {
    throw new Error(`Unsupported rail shape: ${type} direction ${direction}`);
  }
  return spec;
}

/** Resolves a rail prototype ID to its canonical `RailType` via `catalog`, returning `undefined` for non-rails. */
export function getRailPrototypeType(prototypeId: string, catalog: IGameDataCatalog): RailType | undefined {
  const proto = lookupRailwayPrototype(prototypeId, catalog);
  if (proto?.kind !== 'rail' || !isRailType(proto.type)) return undefined;
  return proto.type;
}

/** Returns world-space `[front, back]` endpoints (in doubled integer coords) and attached signal slots for a rail. */
export function getRailEnds(rail: PlacedRail, catalog: IGameDataCatalog): readonly [WorldRailEnd, WorldRailEnd] {
  const { spec } = requireRailSpec(rail, catalog);
  return [toWorldEnd(rail.tx, rail.ty, spec.ends[0]), toWorldEnd(rail.tx, rail.ty, spec.ends[1])];
}

/** Grid vector of a 16-way end heading. Odd headings run at a 1:2 slope in Factorio 2.0 (26.57°, not 22.5°). */
function headingVector(dir16: SignalDirection): readonly [number, number] {
  const angle = (dir16 * Math.PI) / 8;
  return [Math.round(2 * Math.sin(angle)), Math.round(-2 * Math.cos(angle))];
}

/**
 * Nearest point of the rail centre line to `(x, y)` in tiles: the distance to it and the track orientation there
 * (0..1 clockwise from north, towards the back end; the opposite travel direction differs by 0.5).
 *
 * The centre line is the quadratic Bézier curve through both ends whose control point is where the end tangents meet,
 * so it needs no per-shape numbers; parallel tangents give a straight segment. Wagon joints recorded in Factorio
 * 2.1.25 (copies-stock-on-curves) stay within 0.06 tiles of it.
 */
export function projectOnRail(
  rail: PlacedRail,
  x: number,
  y: number,
  catalog: IGameDataCatalog,
): { readonly distance: number; readonly orientation: number } {
  const [front, back] = getRailEnds(rail, catalog);
  const [x0, y0, x2, y2] = [front.x2 / 2, front.y2 / 2, back.x2 / 2, back.y2 / 2];
  const [ux, uy] = headingVector(front.dir16);
  const [vx, vy] = headingVector(back.dir16);
  const cross = ux * vy - uy * vx;
  const reach = cross === 0 ? 0 : ((x2 - x0) * vy - (y2 - y0) * vx) / cross;
  const [x1, y1] = cross === 0 ? [(x0 + x2) / 2, (y0 + y2) / 2] : [x0 + reach * ux, y0 + reach * uy];

  const steps = 16;
  let [ax, ay] = [x0, y0];
  let nearest = Infinity;
  let nearestT = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const bx = (1 - t) ** 2 * x0 + 2 * t * (1 - t) * x1 + t * t * x2;
    const by = (1 - t) ** 2 * y0 + 2 * t * (1 - t) * y1 + t * t * y2;
    const [sx, sy] = [bx - ax, by - ay];
    const part = Math.min(1, Math.max(0, ((x - ax) * sx + (y - ay) * sy) / (sx * sx + sy * sy)));
    const [ox, oy] = [x - ax - part * sx, y - ay - part * sy];
    const distance = Math.sqrt(ox * ox + oy * oy);
    if (distance < nearest) {
      nearest = distance;
      nearestT = (i - 1 + part) / steps;
    }
    [ax, ay] = [bx, by];
  }
  const dx = (1 - nearestT) * (x1 - x0) + nearestT * (x2 - x1);
  const dy = (1 - nearestT) * (y1 - y0) + nearestT * (y2 - y1);
  return { distance: nearest, orientation: (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1 };
}

/** Returns concrete world-space candidate extension placements from `endIndex` (`0` = front, `1` = back). */
export function getRailExtensions(rail: PlacedRail, endIndex: 0 | 1, catalog: IGameDataCatalog): WorldRailExtension[] {
  const { spec } = requireRailSpec(rail, catalog);
  return extensionsOf(spec.ends[endIndex]).map((ext) => ({
    type: ext.type,
    direction: ext.direction,
    tx: rail.tx + ext.dtx,
    ty: rail.ty + ext.dty,
    connectionDirection: ext.connectionDirection,
    targetRailEnd: ext.targetRailEnd,
    goal: {
      x2: 2 * rail.tx + ext.goal.dx2,
      y2: 2 * rail.ty + ext.goal.dy2,
      dir16: ext.goal.dir16,
    },
  }));
}

/** Returns world-space tiles where buildings cannot be placed due to this rail. */
export function getRailBlockedTiles(rail: PlacedRail, catalog: IGameDataCatalog): Array<{ tx: number; ty: number }> {
  const { spec } = requireRailSpec(rail, catalog);
  return spec.blockedBuildingTiles.map(([dx, dy]) => ({ tx: rail.tx + dx, ty: rail.ty + dy }));
}

/** Returns world-space tiles where rail signals cannot be placed due to this rail. */
export function getRailSignalBlockedTiles(rail: PlacedRail, catalog: IGameDataCatalog): Array<{ tx: number; ty: number }> {
  const { spec } = requireRailSpec(rail, catalog);
  return spec.blockedSignalTiles.map(([dx, dy]) => ({ tx: rail.tx + dx, ty: rail.ty + dy }));
}

/** Returns true iff `b` matches a legal extension of an end of `a` and `a` reciprocally matches an end of `b`. */
export function areRailsConnected(a: PlacedRail, b: PlacedRail, catalog: IGameDataCatalog): boolean {
  const typeA = getRailPrototypeType(a.prototypeId, catalog);
  const typeB = getRailPrototypeType(b.prototypeId, catalog);
  if (!typeA || !typeB) return false;
  const specA = findRailShapeSpec(typeA, a.direction);
  const specB = findRailShapeSpec(typeB, b.direction);
  if (!specA || !specB) return false;
  return matchesAnyExtension(a, specA, b, typeB) && matchesAnyExtension(b, specB, a, typeA);
}

/**
 * Exact Factorio 2.1.25 rail-on-rail overlap legality: illegal iff both rails
 * share the exact same `{ type, direction, tx, ty }`, otherwise legal.
 */
export function canRailsOverlap(a: PlacedRail, b: PlacedRail, catalog: IGameDataCatalog): boolean {
  const typeA = getRailPrototypeType(a.prototypeId, catalog);
  const typeB = getRailPrototypeType(b.prototypeId, catalog);
  if (!typeA || !typeB) return false;
  if (!findRailShapeSpec(typeA, a.direction) || !findRailShapeSpec(typeB, b.direction)) return false;
  return !(typeA === typeB && a.direction === b.direction && a.tx === b.tx && a.ty === b.ty);
}

/** Returns true iff `signal` is a signal prototype matching an attachment slot on `rail`. */
export function isSignalAttachedToRail(signal: PlacedRail, rail: PlacedRail, catalog: IGameDataCatalog): boolean {
  const signalProto = lookupRailwayPrototype(signal.prototypeId, catalog);
  if (signalProto?.kind !== 'signal') return false;
  const railType = getRailPrototypeType(rail.prototypeId, catalog);
  if (!railType) return false;
  const spec = findRailShapeSpec(railType, rail.direction);
  if (!spec) return false;
  for (const end of spec.ends) {
    for (const [, slot] of endSignalSlots(end)) {
      if (rail.tx + slot.dtx === signal.tx && rail.ty + slot.dty === signal.ty && slot.direction === signal.direction) {
        return true;
      }
    }
  }
  return false;
}

/** Places at one end of a rail where the game accepts a signal: for trains that enter the rail there and that leave it. */
export function getRailSignalSlots(
  rail: PlacedRail, endIndex: 0 | 1, catalog: IGameDataCatalog,
): { readonly entering: readonly WorldSignalSlot[]; readonly leaving: readonly WorldSignalSlot[] } {
  const { spec } = requireRailSpec(rail, catalog);
  const slots = endSignalSlots(spec.ends[endIndex]);
  const pick = (names: readonly RailSignalSlotName[]) => slots.filter(([name]) => names.includes(name))
    .map(([, slot]) => toWorldSlot(rail.tx, rail.ty, slot));
  return { entering: pick(['in', 'alt_in']), leaving: pick(['out', 'alt_out']) };
}

/**
 * True when the game refuses a signal of another track at this place because of `rail`: the two stand too close.
 * Measured in Factorio 2.1.25 for every rail shape, signal place and offset. Rails that the signal serves do not count.
 */
export function refusesForeignSignal(rail: PlacedRail, signal: WorldSignalSlot, catalog: IGameDataCatalog): boolean {
  const [dtx, dty] = [signal.tx - rail.tx, signal.ty - rail.ty];
  const isNear = Math.abs(dtx) <= SIGNAL_CONFLICT_TILES && Math.abs(dty) <= SIGNAL_CONFLICT_TILES;
  if (!isNear && (dtx < -1 || dty < -1 || dtx > RAMP_TILES || dty > RAMP_TILES)) return false;
  const type = getRailPrototypeType(rail.prototypeId, catalog);
  // Nothing stands on the tiles of a ramp.
  if (type === 'rail-ramp') return findRailShapeSpec(type, rail.direction)!.blockedBuildingTiles.some(([x, y]) => x === dtx && y === dty);
  if (!isNear) return false;
  const mask = type && SIGNAL_CONFLICTS.get(shapeKey(type, rail.direction))?.get(tileNumber(dtx, dty));
  return mask !== undefined && ((mask >> signal.direction) & 1) === 1;
}

/** True when no rail in the list keeps the signal from working. Pass the rails within 6 tiles that it does not serve. */
export function isSignalPlaceFree(signal: WorldSignalSlot, foreignRails: readonly PlacedRail[], catalog: IGameDataCatalog): boolean {
  return !foreignRails.some((rail) => refusesForeignSignal(rail, signal, catalog));
}

/** Returns the transformed rail shape and relative `(dtx, dty)` box offset for a 90° CW rotation or axis mirror. */
export function transformRailSpec(
  type: RailType,
  direction: RailDirection,
  kind: RailTransformKind,
): RailTransformSpec {
  const spec = getRailShapeSpec(type, direction);
  if (kind === 'rot90cw') return spec.transforms.rotate90CW;
  if (kind === 'mirrorX') return spec.transforms.mirrorX;
  return spec.transforms.mirrorY;
}

/** Builds a deterministic rail connectivity, component, signal-attachment, and overlap-conflict graph. */
export function buildRailGraph(rails: readonly PlacedRail[], catalog: IGameDataCatalog): RailGraph {
  const rawNodes: Array<{ node: RailGraphNode; spec: RailShapeSpec }> = [];
  const signals: PlacedRail[] = [];

  for (const item of [...rails].sort(comparePlacedRails)) {
    const proto = lookupRailwayPrototype(item.prototypeId, catalog);
    if (!proto) continue;
    if (proto.kind === 'rail' && isRailType(proto.type)) {
      const spec = findRailShapeSpec(proto.type, item.direction);
      if (!spec) continue;
      rawNodes.push({
        node: {
          rail: item,
          type: proto.type,
          ends: [toWorldEnd(item.tx, item.ty, spec.ends[0]), toWorldEnd(item.tx, item.ty, spec.ends[1])],
        },
        spec,
      });
    } else if (proto.kind === 'signal') {
      signals.push(item);
    }
  }

  const nodes = rawNodes.map((entry) => entry.node);
  const byPlacement = new Map<number, number[]>();
  const signalSlotIndex = new Map<number, RailSignalAttachmentMatch[]>();

  for (let idx = 0; idx < rawNodes.length; idx++) {
    const { node, spec } = rawNodes[idx]!;
    const { rail } = node;
    const pKey = placeNumber(rail.tx, rail.ty, NUMBER_OF_SPEC.get(spec)!);
    const bucket = byPlacement.get(pKey);
    if (bucket) bucket.push(idx);
    else byPlacement.set(pKey, [idx]);

    for (const endIdx of [0, 1] as const) {
      for (const [slotName, slot] of endSignalSlots(spec.ends[endIdx])) {
        const sKey = placeNumber(rail.tx + slot.dtx, rail.ty + slot.dty, slot.direction);
        const matches = signalSlotIndex.get(sKey);
        const match: RailSignalAttachmentMatch = { railId: rail.id, endIndex: endIdx, slot: slotName };
        if (matches) matches.push(match);
        else signalSlotIndex.set(sKey, [match]);
      }
    }
  }

  const conflictingOverlaps: RailOverlapConflict[] = [];
  for (const bucket of byPlacement.values()) {
    if (bucket.length < 2) continue;
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = nodes[bucket[i]!]!;
        const b = nodes[bucket[j]!]!;
        conflictingOverlaps.push({
          aId: a.rail.id,
          bId: b.rail.id,
          type: a.type,
          direction: a.rail.direction as RailDirection,
          tx: a.rail.tx,
          ty: a.rail.ty,
        });
      }
    }
  }
  conflictingOverlaps.sort(
    (a, b) => a.aId - b.aId || a.bId - b.bId || a.tx - b.tx || a.ty - b.ty || a.direction - b.direction
      || compareStrings(a.type, b.type),
  );

  const edges: RailGraphEdge[] = [];
  const adj: number[][] = Array.from({ length: nodes.length }, () => []);
  const connectedEnds = new Uint8Array(2 * nodes.length);

  for (let aIdx = 0; aIdx < rawNodes.length; aIdx++) {
    const { node: aNode, spec: aSpec } = rawNodes[aIdx]!;
    for (const aEndIdx of [0, 1] as const) {
      for (const ext of extensionsOf(aSpec.ends[aEndIdx])) {
        const candidates = byPlacement.get(placeNumber(aNode.rail.tx + ext.dtx, aNode.rail.ty + ext.dty, NUMBER_OF_EXTENSION.get(ext)!));
        if (!candidates) continue;
        const bEndIdx: 0 | 1 = ext.targetRailEnd === 'front' ? 0 : 1;
        for (const bIdx of candidates) {
          if (bIdx <= aIdx) continue;
          const { node: bNode, spec: bSpec } = rawNodes[bIdx]!;
          if (!findMatchingExtension(bNode.rail, bSpec.ends[bEndIdx], aNode.rail, aNode.type)) continue;
          edges.push({
            fromId: aNode.rail.id,
            fromEnd: aEndIdx,
            toId: bNode.rail.id,
            toEnd: bEndIdx,
            connectionDirection: ext.connectionDirection,
          });
          adj[aIdx]!.push(bIdx);
          adj[bIdx]!.push(aIdx);
          connectedEnds[2 * aIdx + aEndIdx] = 1;
          connectedEnds[2 * bIdx + bEndIdx] = 1;
        }
      }
    }
  }
  edges.sort((a, b) => a.fromId - b.fromId || a.fromEnd - b.fromEnd || a.toId - b.toId || a.toEnd - b.toEnd);

  const visited = new Uint8Array(nodes.length);
  const components: RailGraphComponent[] = [];
  for (let start = 0; start < nodes.length; start++) {
    if (visited[start]) continue;
    const queue = [start];
    visited[start] = 1;
    const nodeIds: number[] = [];
    for (let head = 0; head < queue.length; head++) {
      const curr = queue[head]!;
      nodeIds.push(nodes[curr]!.rail.id);
      for (const next of adj[curr]!) {
        if (!visited[next]) {
          visited[next] = 1;
          queue.push(next);
        }
      }
    }
    nodeIds.sort((a, b) => a - b);
    components.push({ nodeIds });
  }
  components.sort((a, b) => (a.nodeIds[0] ?? 0) - (b.nodeIds[0] ?? 0));

  const openEnds: RailOpenEnd[] = [];
  for (let idx = 0; idx < nodes.length; idx++) {
    const node = nodes[idx]!;
    for (const endIdx of [0, 1] as const) {
      if (!connectedEnds[2 * idx + endIdx]) {
        openEnds.push({ railId: node.rail.id, endIndex: endIdx, end: node.ends[endIdx] });
      }
    }
  }
  openEnds.sort((a, b) => a.railId - b.railId || a.endIndex - b.endIndex);

  const signalAttachments: RailSignalAttachment[] = [];
  const unattachedSignals: PlacedRail[] = [];
  for (const signal of signals) {
    const matches = signalSlotIndex.get(placeNumber(signal.tx, signal.ty, signal.direction));
    if (!matches?.length) {
      unattachedSignals.push(signal);
      continue;
    }
    const sortedMatches = [...matches].sort(
      (a, b) => a.railId - b.railId || a.endIndex - b.endIndex || compareStrings(a.slot, b.slot),
    );
    const railIds = [...new Set(sortedMatches.map((m) => m.railId))].sort((a, b) => a - b);
    signalAttachments.push({ signalId: signal.id, signal, railIds, matches: sortedMatches });
  }

  return {
    nodes,
    edges,
    components,
    openEnds,
    signalAttachments,
    unattachedSignals,
    conflictingOverlaps,
  };
}
