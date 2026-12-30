/**
 * Format of the game truth for reference blueprints and a pure conversion of the raw scenario result into it.
 * The module reads no files, so both `cli.ts` and the tests use it.
 */

export const fixtureSets = ['robots', 'rails', 'train', 'mining', 'energy'] as const;
/** The other sets are captured only on request: `npm run fixtures:gen -- --set <set>`. */
export const extraFixtureSets = ['circuit', 'signals', 'rail-geometry', 'train-limit', 'block-cap', 'quality', 'inserter-filter', 'platform', 'heavy'] as const;
export type FixtureSetId = typeof fixtureSets[number] | typeof extraFixtureSets[number];

/** A train heading east in automatic mode after the stop is confirmed with get_stopped_train(). */
export interface StoppedTrain {
  stop: Point;
  locomotive: Point;
  cargoWagon: Point;
  entrySignal: { position: Point; direction: number };
}

/**
 * Set `circuit`: what a pipe sends into the red network. `pipe` is the contents of the pipe itself, `segment` of the
 * whole pipe network, `signal` what was read on the pole. `signal = pipe` confirms `send_contents`
 * (`defines.control_behavior.single_fluid_box`).
 */
export interface CircuitLevel {
  pipe: number;
  segment: number;
  signal: number;
  plantDisabled: boolean;
}

export interface Point {
  x: number;
  y: number;
}

/** A world entity as the game sees it (`LuaEntity`). */
export interface GameEntity {
  name: string;
  type: string;
  position: Point;
  /** `defines.direction` 2.0: 16 directions, `north = 0`, `east = 4`, `south = 8`, `west = 12`. */
  direction: number;
  /** Smooth orientation of rolling stock (0 north, 0.25 east). */
  orientation?: number;
  /** For `signals`: the center of the single attached rail in the world per get_connected_rails(). */
  connectedRail?: Point;
  /** `LuaEntity.tile_width`/`tile_height`: size with direction taken into account. */
  tileWidth: number;
  tileHeight: number;
  prototypeTileWidth: number;
  prototypeTileHeight: number;
  boundingBox: [[number, number], [number, number]];
}

/** A `get_blueprint_entities()` record: what the game put into the blueprint. */
export interface GameBlueprintEntity {
  entity_number: number;
  name: string;
  position: Point;
  direction?: number;
  orientation?: number;
  [field: string]: unknown;
}

export interface GameSetResult {
  exportString: string;
  /** The game serialises an empty Lua table array as `{}`. */
  blueprintEntities: GameBlueprintEntity[] | Record<string, never>;
  entities: GameEntity[] | Record<string, never>;
}

export interface RailPlacement {
  name: string;
  direction: number;
  requested: Point;
  placed: boolean;
  position?: Point;
  actualDirection?: number;
}

export interface RailLocationSpec {
  position: Point;
  direction: number;
  railLayer?: number;
}

export interface RailExtensionGeometry {
  name: string;
  direction: number;
  tileWidth: number;
  tileHeight: number;
  position: Point;
  dtx: number;
  dty: number;
  connectionDirection: 'straight' | 'left' | 'right';
  targetRailEnd: 'front' | 'back';
  goal: RailLocationSpec;
}

export interface RailEndGeometry {
  location: RailLocationSpec;
  inSignalLocation: RailLocationSpec;
  outSignalLocation: RailLocationSpec;
  alternativeInSignalLocation?: RailLocationSpec;
  alternativeOutSignalLocation?: RailLocationSpec;
  extensions: RailExtensionGeometry[];
}

export interface RailTileDelta {
  dx: number;
  dy: number;
}

export interface RailSignalAttachmentProbe {
  railEnd: 'front' | 'back';
  slot: 'in' | 'out' | 'alt_in' | 'alt_out';
  kind: 'rail-signal' | 'rail-chain-signal';
  dx: number;
  dy: number;
  direction: number;
  connectedCount: number;
}

export interface RailSignalTileProbe {
  dx: number;
  dy: number;
  blockedAllDirections: boolean;
  attachingDirections: number[];
}

export interface RailTransformMapping {
  name: string;
  direction: number;
  dtx: number;
  dty: number;
  tileWidth: number;
  tileHeight: number;
  blueprintName?: string;
  blueprintDirection?: number;
  blueprintDtx?: number;
  blueprintDty?: number;
  blueprintMatches?: boolean;
}

export interface RailConflictEntry {
  name: string;
  direction: number;
  dtx: number;
  dty: number;
}

export interface RailShapeGeometry {
  name: string;
  direction: number;
  tileWidth: number;
  tileHeight: number;
  prototypeTileWidth: number;
  prototypeTileHeight: number;
  tx: number;
  ty: number;
  position: Point;
  relativeBoundingBox: [[number, number], [number, number]];
  ends: {
    front: RailEndGeometry;
    back: RailEndGeometry;
  };
  blockedBuildingTiles: RailTileDelta[];
  signalProbe: {
    attachedSlots: RailSignalAttachmentProbe[];
    blockedSignalTiles: RailTileDelta[];
    attachableTiles: RailSignalTileProbe[];
  };
  conflictingOverlaps: RailConflictEntry[];
  transforms: {
    rotated90CW: RailTransformMapping;
    mirroredX: RailTransformMapping;
    mirroredY: RailTransformMapping;
  };
}

export interface RailOverlapProbe {
  id: string;
  category: string;
  base: { name: string; direction: number; tx: number; ty: number };
  other: { name: string; direction: number; tx: number; ty: number };
  canPlace: boolean;
  canBuildBlueprint: boolean;
  note?: string;
}

export interface RailSanitySegment {
  name: string;
  direction: number;
  tx: number;
  ty: number;
  position: Point;
}

export interface RailSanityCurve {
  id: string;
  segments: RailSanitySegment[];
  allCreated: boolean;
  forwardConnected: boolean;
  backwardConnected: boolean;
  note?: string;
}

export interface RailGeometryProbe {
  shapes: RailShapeGeometry[];
  overlapProbes: RailOverlapProbe[];
  sanityCurves: RailSanityCurve[];
  playerFlipAvailable: boolean;
}

export interface GameFixtureResult {
  factorioVersion: string;
  sets: Partial<Record<FixtureSetId, GameSetResult>>;
  errors?: string[] | Record<string, never>;
  railPlacement?: RailPlacement[];
  trainCarriages?: number;
  circuitLevels?: CircuitLevel[];
  stoppedTrain?: StoppedTrain;
  railGeometry?: RailGeometryProbe;
  qualityProbes?: Record<string, unknown>;
  platformProbe?: PlatformProbe;
}

/** Set `platform`: platform mass, foundation tiles in the world, sizes of turrets and walls, collector consumption. */
export interface PlatformProbe {
  weight: number;
  worldTiles: Array<[number, number]>;
  sizes: Record<string, [number, number]>;
  collectorKW: { passive: number; arm: number; max: number };
}

export interface FixtureEntity extends GameEntity {
  entityNumber: number;
  /** Position in the blueprint: world position minus `blueprintOffset`. */
  blueprintPosition: Point;
}

export interface FixtureTruth {
  set: FixtureSetId;
  factorioVersion: string;
  /** The offset the game applied when making the blueprint: world = blueprint + offset. */
  blueprintOffset: Point;
  /** Entities in blueprint `entity_number` order. */
  entities: FixtureEntity[];
  /** Only for the `rails` set: which directions of each rail kind the game accepted. */
  railPlacement?: Array<{ name: string; direction: number; placed: boolean; actualDirection?: number }>;
  /** Only for the `circuit` set. */
  circuitLevels?: CircuitLevel[];
  /** Only for the `signals` set, on a separate straight track. */
  stoppedTrain?: StoppedTrain;
  /** Only for the `rail-geometry` set. */
  railGeometry?: RailGeometryProbe;
  /** Only for the `quality` set. */
  qualityProbes?: Record<string, unknown>;
  /** Only for the `platform` set. */
  platformProbe?: PlatformProbe;
}

const asArray = <T>(value: T[] | Record<string, never> | undefined): T[] => Array.isArray(value) ? value : [];

/**
 * Matches blueprint entities with world entities through a single offset. The offset is searched among the candidates of
 * the first blueprint entity: it has to fit all of them.
 */
export function normalizeSet(
  id: FixtureSetId, factorioVersion: string, set: GameSetResult, railPlacement?: RailPlacement[]
): FixtureTruth {
  const world = asArray(set.entities);
  const blueprint = [...asArray(set.blueprintEntities)].sort((a, b) => a.entity_number - b.entity_number);
  const first = blueprint[0];
  if (!first) throw new Error(`Set ${id}: empty blueprint`);
  const key = (name: string, { x, y }: Point) => `${name}@${x},${y}`;
  const byKey = new Map(world.map((entity) => [key(entity.name, entity.position), entity]));
  for (const candidate of world.filter(({ name }) => name === first.name)) {
    const offset = { x: candidate.position.x - first.position.x, y: candidate.position.y - first.position.y };
    const matched = blueprint.map((entry) =>
      byKey.get(key(entry.name, { x: entry.position.x + offset.x, y: entry.position.y + offset.y })));
    if (matched.every(Boolean)) {
      return {
        set: id, factorioVersion, blueprintOffset: offset,
        entities: blueprint.map((entry, index) => ({
          entityNumber: entry.entity_number, ...matched[index]!, blueprintPosition: { ...entry.position }
        })),
        ...(railPlacement && {
          railPlacement: railPlacement.map(({ name, direction, placed, actualDirection }) => ({
            name, direction, placed, ...(actualDirection !== undefined && { actualDirection })
          }))
        })
      };
    }
  }
  throw new Error(`Set ${id}: no single offset maps blueprint entities onto the world`);
}
