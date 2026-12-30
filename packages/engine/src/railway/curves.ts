import type {
  BlueprintWire,
  IGameDataCatalog,
  PlacedEntity,
  PlacedRail,
  PlacedRollingStock,
  PortSpec,
  RailDirection,
  RailwayPrototype,
  SignalDirection,
  SpatialBlueprintIR,
  TrainSchedule,
} from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import {
  canRailsOverlap,
  getRailEnds,
  getRailExtensions,
  getRailPrototypeType,
  getRailShapeSpec,
  isRailType,
  type GroundRailType,
  type RailConnectionDirection,
  type RailType,
  type WorldRailEnd,
} from './geometry.js';

export type RailTurnSide = 'left' | 'right';

export interface RailCursor {
  readonly rail: PlacedRail;
  readonly endIndex: 0 | 1;
  readonly end: WorldRailEnd;
}

export interface RailChainStart {
  readonly type?: RailType;
  readonly prototypeId?: string;
  readonly direction: RailDirection;
  readonly tx?: number;
  readonly ty?: number;
  /** Which end of the starting rail to extend from (`0` = front, `1` = back; defaults to `0`). */
  readonly endIndex?: 0 | 1;
}

export type RailChainStep =
  | RailConnectionDirection
  | {
    readonly connectionDirection?: RailConnectionDirection;
    readonly type?: RailType;
    readonly direction?: RailDirection;
  };

export interface RailBlueprintOptions {
  readonly id?: string;
  readonly label?: string;
  /** Shift all rails by an even offset so minimum `(tx, ty)` starts at `(0, 0)` (default `true`). */
  readonly normalize?: boolean;
}

export interface StraightTrackOptions extends RailBlueprintOptions {
  /** Travel direction: even `0..14` for straight/45° diagonal, odd `1..15` (or `0/2/4/6` with `type: 'half-diagonal-rail'`) for 22.5°. */
  readonly direction: SignalDirection;
  /** Number of rail segments (>= 1). */
  readonly length: number;
  readonly type?: 'straight-rail' | 'half-diagonal-rail';
}

export interface RailTurnOptions extends RailBlueprintOptions {
  readonly fromDirection: RailDirection;
  readonly turn: RailTurnSide;
  /** Straight/diagonal segments before the curve (default `1`, must be integer >= 0). */
  readonly leadIn?: number;
  /** Straight/diagonal segments after the curve (default `1`, must be integer >= 0). */
  readonly leadOut?: number;
}

export interface RailSBendOptions extends RailBlueprintOptions {
  readonly fromDirection: RailDirection;
  /** Positive even integer >= 2. Cardinal: perpendicular shift in tiles; diagonal: grid-lane shift (`|dx ± dy|`). */
  readonly shiftTiles: number;
  readonly side: RailTurnSide;
  /** Straight/diagonal segments before the S-bend (default `1`, must be integer >= 0). */
  readonly leadIn?: number;
  /** Straight/diagonal segments after the S-bend (default `1`, must be integer >= 0). */
  readonly leadOut?: number;
}

export interface RailComposePart {
  readonly blueprint: SpatialBlueprintIR | WiredBlueprint;
  /** Even-aligned X offset in tiles (default `0`). */
  readonly dx?: number;
  /** Even-aligned Y offset in tiles (default `0`). */
  readonly dy?: number;
}

export interface ComposeRailBlueprintsOptions {
  readonly id?: string;
  readonly label?: string;
  /** Shift merged coordinates by an even offset so minimum `(tx, ty)` is non-negative and tight (default `true`). */
  readonly normalize?: boolean;
  /** Set `snapToGrid` to even merged bounds with `absolute: true` (default `true`). */
  readonly snapToGrid?: boolean;
}

export type RailPalette = Readonly<Record<GroundRailType, RailwayPrototype>>;

const VALID_RAIL_DIRECTIONS = new Set<number>([0, 2, 4, 6, 8, 10, 12, 14]);
const RAIL_TYPES: readonly GroundRailType[] = ['straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b'];

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertEvenInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value % 2 !== 0) {
    throw new Error(`${label} must be an even integer, got ${value}`);
  }
  return value;
}

function assertNonNegativeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer, got ${value}`);
  }
  return value;
}

function assertRailDirection(direction: number, label = 'direction'): RailDirection {
  if (!VALID_RAIL_DIRECTIONS.has(direction)) {
    throw new Error(`Invalid rail ${label}: ${direction} (expected even 0..14)`);
  }
  return direction as RailDirection;
}

function assertTurnSide(side: string, label: string): RailTurnSide {
  if (side !== 'left' && side !== 'right') {
    throw new Error(`Invalid ${label}: ${side} (expected 'left' or 'right')`);
  }
  return side;
}

function lookupRailwayPrototype(prototypeId: string, catalog: IGameDataCatalog): RailwayPrototype | undefined {
  return catalog.getRailway?.(prototypeId) ?? catalog.listRailways?.().find((proto) => proto.id === prototypeId);
}

/** Resolves a rail prototype by its canonical `RailType` via `catalog.listRailways` / `catalog.getRailway`. */
export function requireRailPrototype(catalog: IGameDataCatalog, type: RailType): RailwayPrototype {
  const listed = (catalog.listRailways?.() ?? [])
    .filter((proto) => proto.kind === 'rail' && proto.type === type)
    .sort((a, b) => compareStrings(a.id, b.id));
  if (listed.length > 0) return listed[0]!;

  const fallback = catalog.getRailway?.(type);
  if (fallback?.kind === 'rail' && fallback.type === type) return fallback;

  throw new Error(`Catalog does not provide a rail prototype for type "${type}"`);
}

/** Resolves all four Factorio 2.0 rail prototype types from `catalog`. */
export function resolveRailPalette(catalog: IGameDataCatalog): RailPalette {
  return {
    'straight-rail': requireRailPrototype(catalog, 'straight-rail'),
    'half-diagonal-rail': requireRailPrototype(catalog, 'half-diagonal-rail'),
    'curved-rail-a': requireRailPrototype(catalog, 'curved-rail-a'),
    'curved-rail-b': requireRailPrototype(catalog, 'curved-rail-b'),
  };
}

function requireFootprint(proto: RailwayPrototype, direction: SignalDirection): { width: number; height: number } {
  const size = proto.footprints?.[direction];
  if (!size) {
    throw new Error(`Prototype "${proto.id}" is missing footprint for direction ${direction}`);
  }
  return size;
}

/** Creates a `RailCursor` pointing at `endIndex` (`0` = front, `1` = back) of `rail`. */
export function createRailCursor(rail: PlacedRail, endIndex: 0 | 1, catalog: IGameDataCatalog): RailCursor {
  const ends = getRailEnds(rail, catalog);
  return { rail, endIndex, end: ends[endIndex] };
}

/** Advances a `RailCursor` by one step using `geometry.ts` `getRailExtensions`. */
export function advanceRailCursor(
  cursor: RailCursor,
  step: RailChainStep,
  catalog: IGameDataCatalog,
  nextId: number,
): RailCursor {
  const extensions = getRailExtensions(cursor.rail, cursor.endIndex, catalog);
  const matches = extensions.filter((ext) => {
    // A direction alone keeps the level: a ramp has to be named.
    if (typeof step === 'string') return ext.connectionDirection === step && ext.type !== 'rail-ramp';
    if (step.connectionDirection !== undefined && ext.connectionDirection !== step.connectionDirection) return false;
    if (step.type !== undefined && ext.type !== step.type) return false;
    if (step.direction !== undefined && ext.direction !== step.direction) return false;
    return true;
  });

  if (matches.length === 0) {
    throw new Error(
      `No rail extension matching ${JSON.stringify(step)} from ${cursor.rail.prototypeId}:${cursor.rail.direction} `
      + `end ${cursor.endIndex} (dir16=${cursor.end.dir16})`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous rail step ${JSON.stringify(step)} from ${cursor.rail.prototypeId}:${cursor.rail.direction} `
      + `end ${cursor.endIndex} (${matches.length} candidates)`,
    );
  }

  const ext = matches[0]!;
  const nextProto = requireRailPrototype(catalog, ext.type);
  requireFootprint(nextProto, ext.direction);
  const nextRail: PlacedRail = {
    id: nextId,
    prototypeId: nextProto.id,
    tx: ext.tx,
    ty: ext.ty,
    direction: ext.direction,
  };
  const nextEndIndex: 0 | 1 = ext.targetRailEnd === 'front' ? 1 : 0;
  return createRailCursor(nextRail, nextEndIndex, catalog);
}

function finalizeRailBlueprint(
  rails: readonly PlacedRail[],
  catalog: IGameDataCatalog,
  defaultId: string,
  defaultLabel: string,
  options?: RailBlueprintOptions,
): WiredBlueprint {
  if (rails.length === 0) {
    throw new Error('Cannot build an empty rail blueprint');
  }
  let minTx = Infinity;
  let minTy = Infinity;
  for (const rail of rails) {
    assertEvenInt(rail.tx, `rail #${rail.id} tx`);
    assertEvenInt(rail.ty, `rail #${rail.id} ty`);
    minTx = Math.min(minTx, rail.tx);
    minTy = Math.min(minTy, rail.ty);
  }

  const normalize = options?.normalize ?? true;
  const shiftX = normalize ? -minTx : -Math.min(0, minTx);
  const shiftY = normalize ? -minTy : -Math.min(0, minTy);

  let maxX = 0;
  let maxY = 0;
  const placed: PlacedRail[] = rails.map((rail, index) => {
    const proto = lookupRailwayPrototype(rail.prototypeId, catalog);
    if (!proto) {
      throw new Error(`Unknown railway prototype: ${rail.prototypeId}`);
    }
    const size = requireFootprint(proto, rail.direction);
    const tx = rail.tx + shiftX;
    const ty = rail.ty + shiftY;
    maxX = Math.max(maxX, tx + size.width);
    maxY = Math.max(maxY, ty + size.height);
    return {
      id: index + 1,
      prototypeId: rail.prototypeId,
      tx,
      ty,
      direction: rail.direction,
      ...(rail.quality !== undefined && { quality: rail.quality }),
    };
  });

  return {
    id: options?.id ?? defaultId,
    label: options?.label ?? defaultLabel,
    width: maxX,
    height: maxY,
    inputs: [],
    outputs: [],
    snapToGrid: { width: maxX, height: maxY, absolute: true },
    entities: [],
    rails: placed,
  };
}

function resolveStartRail(startRail: RailChainStart, catalog: IGameDataCatalog): { rail: PlacedRail; endIndex: 0 | 1 } {
  const tx = assertEvenInt(startRail.tx ?? 0, 'startRail.tx');
  const ty = assertEvenInt(startRail.ty ?? 0, 'startRail.ty');
  const endIndex = startRail.endIndex ?? 0;
  if (endIndex !== 0 && endIndex !== 1) {
    throw new Error(`Invalid startRail.endIndex: ${String(endIndex)} (expected 0 or 1)`);
  }

  let proto: RailwayPrototype;
  let railType: RailType;
  if (startRail.prototypeId !== undefined) {
    const resolvedType = getRailPrototypeType(startRail.prototypeId, catalog);
    if (!resolvedType) {
      throw new Error(`Unknown or non-rail prototypeId: ${startRail.prototypeId}`);
    }
    if (startRail.type !== undefined && startRail.type !== resolvedType) {
      throw new Error(
        `startRail.type "${startRail.type}" does not match prototype "${startRail.prototypeId}" ("${resolvedType}")`,
      );
    }
    railType = resolvedType;
    proto = lookupRailwayPrototype(startRail.prototypeId, catalog)!;
  } else {
    railType = startRail.type ?? 'straight-rail';
    if (!isRailType(railType)) {
      throw new Error(`Invalid rail type: ${String(railType)}`);
    }
    proto = requireRailPrototype(catalog, railType);
  }

  const direction = assertRailDirection(startRail.direction, 'startRail.direction');
  getRailShapeSpec(railType, direction);
  requireFootprint(proto, direction);

  return {
    rail: { id: 1, prototypeId: proto.id, tx, ty, direction },
    endIndex,
  };
}

/**
 * Builds a connected rail chain by advancing step-by-step via `geometry.ts` `getRailExtensions`,
 * checking `canRailsOverlap`, and normalizing to non-negative even `(tx, ty)` with even `snapToGrid`.
 */
export function buildRailSegmentChain(
  catalog: IGameDataCatalog,
  startRail: RailChainStart,
  steps: readonly RailChainStep[],
  options?: RailBlueprintOptions,
): WiredBlueprint {
  const start = resolveStartRail(startRail, catalog);
  let cursor = createRailCursor(start.rail, start.endIndex, catalog);
  const rails: PlacedRail[] = [cursor.rail];

  for (const step of steps) {
    const nextCursor = advanceRailCursor(cursor, step, catalog, rails.length + 1);
    for (const existing of rails) {
      if (!canRailsOverlap(existing, nextCursor.rail, catalog)) {
        throw new Error(
          `Chain step ${rails.length} creates an illegal duplicate overlap at (${nextCursor.rail.tx}, ${nextCursor.rail.ty})`,
        );
      }
    }
    rails.push(nextCursor.rail);
    cursor = nextCursor;
  }

  return finalizeRailBlueprint(rails, catalog, 'rail-chain', 'Rail Chain', options);
}

function resolveStraightStart(
  direction: SignalDirection,
  explicitType?: 'straight-rail' | 'half-diagonal-rail',
): { type: 'straight-rail' | 'half-diagonal-rail'; direction: RailDirection; endIndex: 0 | 1 } {
  if (!Number.isInteger(direction) || direction < 0 || direction > 15) {
    throw new Error(`Invalid track direction: ${direction}`);
  }
  const type = explicitType ?? (direction % 2 === 0 ? 'straight-rail' : 'half-diagonal-rail');
  if (type === 'straight-rail') {
    const dir16 = assertRailDirection(direction, 'straight-rail direction');
    const railDirection = (dir16 % 8) as RailDirection;
    const spec = getRailShapeSpec('straight-rail', railDirection);
    const endIndex: 0 | 1 = spec.ends[0].dir16 === dir16 ? 0 : 1;
    return { type, direction: railDirection, endIndex };
  }

  if (direction % 2 === 0) {
    if (direction !== 0 && direction !== 2 && direction !== 4 && direction !== 6) {
      throw new Error(`Invalid half-diagonal-rail direction: ${direction} (expected 0, 2, 4, 6 or odd 1..15)`);
    }
    return { type, direction: direction as RailDirection, endIndex: 0 };
  }

  for (const candidate of [0, 2, 4, 6] as const) {
    const spec = getRailShapeSpec('half-diagonal-rail', candidate);
    if (spec.ends[0].dir16 === direction) return { type, direction: candidate, endIndex: 0 };
    if (spec.ends[1].dir16 === direction) return { type, direction: candidate, endIndex: 1 };
  }
  throw new Error(`Unsupported half-diagonal direction: ${direction}`);
}

/**
 * Builds a straight (`0, 4`), 45° diagonal (`2, 6`), or 22.5° half-diagonal (`half-diagonal-rail`)
 * track run of `length` segments using `geometry.ts` extensions.
 */
export function buildStraightTrack(catalog: IGameDataCatalog, options: StraightTrackOptions): WiredBlueprint {
  const { direction, length, type, id, label, normalize } = options;
  if (!Number.isSafeInteger(length) || length < 1) {
    throw new Error(`Track length must be an integer >= 1, got ${length}`);
  }
  const start = resolveStraightStart(direction, type);
  const steps: RailChainStep[] = Array.from({ length: length - 1 }, () => 'straight');
  return buildRailSegmentChain(catalog, start, steps, {
    id: id ?? `rail-${start.type}-${direction}-${length}`,
    label: label ?? `${start.type} dir ${direction} x${length}`,
    normalize,
  });
}

function buildCurveFromStraight(
  catalog: IGameDataCatalog,
  fromDirection: RailDirection,
  leadIn: number,
  curveSteps: readonly RailChainStep[],
  leadOut: number,
  defaultId: string,
  defaultLabel: string,
  options?: RailBlueprintOptions,
): WiredBlueprint {
  const start = resolveStraightStart(assertRailDirection(fromDirection, 'fromDirection'), 'straight-rail');
  assertNonNegativeInt(leadIn, 'leadIn');
  assertNonNegativeInt(leadOut, 'leadOut');

  const leadOutSteps: RailChainStep[] = Array.from({ length: leadOut }, () => 'straight');
  if (leadIn >= 1) {
    const leadInSteps: RailChainStep[] = Array.from({ length: leadIn - 1 }, () => 'straight');
    return buildRailSegmentChain(
      catalog,
      start,
      [...leadInSteps, ...curveSteps, ...leadOutSteps],
      { id: options?.id ?? defaultId, label: options?.label ?? defaultLabel, normalize: options?.normalize },
    );
  }

  // leadIn === 0: advance virtually off the entry straight onto the first curve segment.
  const virtualProto = requireRailPrototype(catalog, start.type);
  const virtualStart = createRailCursor(
    { id: 1, prototypeId: virtualProto.id, tx: 0, ty: 0, direction: start.direction },
    start.endIndex,
    catalog,
  );
  const firstCurve = advanceRailCursor(virtualStart, curveSteps[0]!, catalog, 1);
  const firstType = getRailPrototypeType(firstCurve.rail.prototypeId, catalog)!;
  return buildRailSegmentChain(
    catalog,
    {
      type: firstType,
      direction: firstCurve.rail.direction as RailDirection,
      tx: firstCurve.rail.tx,
      ty: firstCurve.rail.ty,
      endIndex: firstCurve.endIndex,
    },
    [...curveSteps.slice(1), ...leadOutSteps],
    { id: options?.id ?? defaultId, label: options?.label ?? defaultLabel, normalize: options?.normalize },
  );
}

/**
 * Builds a 45° turn starting from any of the 8 `RailDirection`s (`0, 2, 4, 6, 8, 10, 12, 14`),
 * using `curved-rail-a` + `curved-rail-b` (or `b + a` from diagonals) with optional straight lead-in/lead-out.
 */
export function buildRailTurn45(catalog: IGameDataCatalog, options: RailTurnOptions): WiredBlueprint {
  const fromDirection = assertRailDirection(options.fromDirection, 'fromDirection');
  const turn = assertTurnSide(options.turn, 'turn');
  const leadIn = options.leadIn ?? 1;
  const leadOut = options.leadOut ?? 1;
  return buildCurveFromStraight(
    catalog,
    fromDirection,
    leadIn,
    [turn, turn],
    leadOut,
    `rail-turn45-${fromDirection}-${turn}`,
    `45° ${turn} turn from ${fromDirection}`,
    options,
  );
}

/**
 * Builds a 90° turn starting from any of the 8 `RailDirection`s (`0, 2, 4, 6, 8, 10, 12, 14`),
 * using 4 curve segments (`a -> b -> b -> a` from cardinal, `b -> a -> a -> b` from diagonal).
 */
export function buildRailTurn90(catalog: IGameDataCatalog, options: RailTurnOptions): WiredBlueprint {
  const fromDirection = assertRailDirection(options.fromDirection, 'fromDirection');
  const turn = assertTurnSide(options.turn, 'turn');
  const leadIn = options.leadIn ?? 1;
  const leadOut = options.leadOut ?? 1;
  return buildCurveFromStraight(
    catalog,
    fromDirection,
    leadIn,
    [turn, turn, turn, turn],
    leadOut,
    `rail-turn90-${fromDirection}-${turn}`,
    `90° ${turn} turn from ${fromDirection}`,
    options,
  );
}

/**
 * Builds an S-shaped lateral shift starting from any of the 8 `RailDirection`s (`0, 2, 4, 6, 8, 10, 12, 14`).
 * `shiftTiles` must be a positive even integer >= 2 (`2 + 2k`), realized via `curve + k * half-diagonal + curve`.
 */
export function buildRailSBend(catalog: IGameDataCatalog, options: RailSBendOptions): WiredBlueprint {
  const fromDirection = assertRailDirection(options.fromDirection, 'fromDirection');
  const side = assertTurnSide(options.side, 'side');
  const { shiftTiles, leadIn = 1, leadOut = 1 } = options;
  if (!Number.isSafeInteger(shiftTiles) || shiftTiles < 2 || shiftTiles % 2 !== 0) {
    throw new Error(`Invalid shiftTiles: ${shiftTiles} (expected a positive even integer >= 2)`);
  }
  const halfDiagCount = (shiftTiles - 2) / 2;
  const opposite: RailTurnSide = side === 'left' ? 'right' : 'left';
  const curveSteps: RailChainStep[] = [
    side,
    ...Array.from({ length: halfDiagCount }, () => 'straight' as const),
    opposite,
  ];
  return buildCurveFromStraight(
    catalog,
    fromDirection,
    leadIn,
    curveSteps,
    leadOut,
    `rail-sbend-${fromDirection}-${side}-${shiftTiles}`,
    `S-bend ${side} ${shiftTiles}t from ${fromDirection}`,
    options,
  );
}

/**
 * Deterministically merges multiple rail/entity blueprints at even-aligned `(dx, dy)` offsets,
 * deduplicating exact overlapping rails and renumbering shared IDs cleanly (`1..N`).
 */
export function composeRailBlueprints(
  parts: readonly RailComposePart[],
  catalog: IGameDataCatalog,
  options?: ComposeRailBlueprintsOptions,
): WiredBlueprint {
  const id = options?.id ?? 'rail-composed';
  const label = options?.label ?? 'Composed Rail Blueprint';
  if (parts.length === 0) {
    return { id, label, width: 0, height: 0, inputs: [], outputs: [], entities: [], rails: [] };
  }

  // Validate offsets and rail prototypes upfront, and assign deterministic sequential IDs.
  let nextId = 1;
  const rawEntities: Array<WiredBlueprint['entities'][number]> = [];
  const rawRails: PlacedRail[] = [];
  const rawStock: PlacedRollingStock[] = [];
  const rawWires: BlueprintWire[] = [];
  const rawPowerConnections: Array<readonly [number, number]> = [];
  const rawStockConnections: Array<{ stockId: number; frontId?: number; backId?: number }> = [];
  const rawSchedules: TrainSchedule[] = [];
  const rawPorts: NonNullable<SpatialBlueprintIR['ports']> = [];
  const rawInputs: PortSpec[] = [];
  const rawOutputs: PortSpec[] = [];
  const railKeys = new Set<string>();
  const signalKeys = new Set<string>();

  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const part = parts[partIndex]!;
    const dx = assertEvenInt(part.dx ?? 0, `parts[${partIndex}].dx`);
    const dy = assertEvenInt(part.dy ?? 0, `parts[${partIndex}].dy`);
    const bp = part.blueprint as WiredBlueprint;
    const entityIdMap = new Map<number, number>();
    const stockIdMap = new Map<number, number>();

    for (const entity of bp.entities) {
      if (!Number.isSafeInteger(entity.tx) || !Number.isSafeInteger(entity.ty)) {
        throw new Error(`Entity #${entity.id} in part ${partIndex} has non-integer coordinates`);
      }
      const mappedId = nextId++;
      entityIdMap.set(entity.id, mappedId);
      rawEntities.push({ ...entity, id: mappedId, tx: entity.tx + dx, ty: entity.ty + dy });
    }

    for (const rail of bp.rails ?? []) {
      const tx = rail.tx + dx;
      const ty = rail.ty + dy;
      const proto = lookupRailwayPrototype(rail.prototypeId, catalog);
      if (!proto || (proto.kind !== 'rail' && proto.kind !== 'signal')) {
        throw new Error(`Unknown rail or signal prototype "${rail.prototypeId}" in part ${partIndex}`);
      }
      requireFootprint(proto, rail.direction);

      if (proto.kind === 'rail') {
        assertEvenInt(tx, `rail #${rail.id} tx in part ${partIndex}`);
        assertEvenInt(ty, `rail #${rail.id} ty in part ${partIndex}`);
        const type = isRailType(proto.type) ? proto.type : proto.id;
        const key = `${type}:${rail.direction}:${tx}:${ty}`;
        if (railKeys.has(key)) continue;
        railKeys.add(key);
      } else {
        if (!Number.isSafeInteger(tx) || !Number.isSafeInteger(ty)) {
          throw new Error(`Signal #${rail.id} in part ${partIndex} has non-integer coordinates`);
        }
        const key = `${proto.type}:${rail.direction}:${tx}:${ty}`;
        if (signalKeys.has(key)) continue;
        signalKeys.add(key);
      }

      rawRails.push({
        id: nextId++,
        prototypeId: rail.prototypeId,
        tx,
        ty,
        direction: rail.direction,
        ...(rail.quality !== undefined && { quality: rail.quality }),
      });
    }

    for (const stock of bp.rollingStock ?? []) {
      const mappedId = nextId++;
      stockIdMap.set(stock.id, mappedId);
      rawStock.push({
        ...stock,
        id: mappedId,
        center: { x: stock.center.x + dx, y: stock.center.y + dy },
      });
    }

    for (const [fromId, fromConn, toId, toConn] of bp.wires ?? []) {
      const mappedFrom = entityIdMap.get(fromId);
      const mappedTo = entityIdMap.get(toId);
      if (mappedFrom === undefined || mappedTo === undefined) {
        throw new Error(`Part ${partIndex} has wire referencing unknown entity (${fromId} -> ${toId})`);
      }
      rawWires.push([mappedFrom, fromConn, mappedTo, toConn]);
    }

    for (const [fromId, toId] of bp.powerConnections ?? []) {
      const mappedFrom = entityIdMap.get(fromId);
      const mappedTo = entityIdMap.get(toId);
      if (mappedFrom === undefined || mappedTo === undefined) {
        throw new Error(`Part ${partIndex} has powerConnection referencing unknown entity (${fromId} -> ${toId})`);
      }
      rawPowerConnections.push([mappedFrom, mappedTo]);
    }

    for (const link of bp.stockConnections ?? []) {
      const stockId = stockIdMap.get(link.stockId);
      if (stockId === undefined) {
        throw new Error(`Part ${partIndex} has stockConnection referencing unknown stock #${link.stockId}`);
      }
      const frontId = link.frontId !== undefined ? stockIdMap.get(link.frontId) : undefined;
      const backId = link.backId !== undefined ? stockIdMap.get(link.backId) : undefined;
      rawStockConnections.push({
        stockId,
        ...(frontId !== undefined && { frontId }),
        ...(backId !== undefined && { backId }),
      });
    }

    for (const schedule of bp.trainSchedules ?? []) {
      rawSchedules.push({
        locomotiveIds: schedule.locomotiveIds.map((locoId) => {
          const mapped = stockIdMap.get(locoId);
          if (mapped === undefined) {
            throw new Error(`Part ${partIndex} has trainSchedule referencing unknown locomotive #${locoId}`);
          }
          return mapped;
        }),
        records: schedule.records,
      });
    }

    for (const port of bp.ports ?? []) {
      rawPorts.push({ ...port, tx: port.tx + dx, ty: port.ty + dy });
    }
    for (const input of bp.inputs) {
      rawInputs.push(
        input.offsetTile !== undefined
          ? { ...input, offsetTile: input.offsetTile + (input.side === 'top' || input.side === 'bottom' ? dx : dy) }
          : input,
      );
    }
    for (const output of bp.outputs) {
      rawOutputs.push(
        output.offsetTile !== undefined
          ? { ...output, offsetTile: output.offsetTile + (output.side === 'top' || output.side === 'bottom' ? dx : dy) }
          : output,
      );
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  for (const e of rawEntities) {
    minX = Math.min(minX, e.tx);
    minY = Math.min(minY, e.ty);
  }
  for (const r of rawRails) {
    minX = Math.min(minX, r.tx);
    minY = Math.min(minY, r.ty);
  }
  for (const s of rawStock) {
    minX = Math.min(minX, Math.floor(s.center.x));
    minY = Math.min(minY, Math.floor(s.center.y));
  }

  if (minX === Infinity) {
    return { id, label, width: 0, height: 0, inputs: [], outputs: [], entities: [], rails: [] };
  }

  const normalize = options?.normalize ?? true;
  // Shift by an even integer so 2-tile rail parity is preserved while moving all items to >= 0.
  const shiftX = normalize ? -2 * Math.floor(minX / 2) : -2 * Math.floor(Math.min(0, minX) / 2);
  const shiftY = normalize ? -2 * Math.floor(minY / 2) : -2 * Math.floor(Math.min(0, minY) / 2);

  let maxX = 0;
  let maxY = 0;

  const entities: PlacedEntity[] = rawEntities.map((e) => {
    const size = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
    const tx = e.tx + shiftX;
    const ty = e.ty + shiftY;
    maxX = Math.max(maxX, tx + size.width);
    maxY = Math.max(maxY, ty + size.height);
    return { ...e, tx, ty };
  });

  const rails: PlacedRail[] = rawRails.map((r) => {
    const proto = lookupRailwayPrototype(r.prototypeId, catalog)!;
    const size = requireFootprint(proto, r.direction);
    const tx = r.tx + shiftX;
    const ty = r.ty + shiftY;
    maxX = Math.max(maxX, tx + size.width);
    maxY = Math.max(maxY, ty + size.height);
    return { ...r, tx, ty };
  });

  const rollingStock: PlacedRollingStock[] = rawStock.map((s) => {
    const x = s.center.x + shiftX;
    const y = s.center.y + shiftY;
    maxX = Math.max(maxX, Math.ceil(x));
    maxY = Math.max(maxY, Math.ceil(y));
    return { ...s, center: { x, y } };
  });

  const ports = rawPorts.length
    ? rawPorts.map((p) => ({ ...p, tx: p.tx + shiftX, ty: p.ty + shiftY }))
    : undefined;
  const inputs = rawInputs.map((p) =>
    p.offsetTile !== undefined
      ? { ...p, offsetTile: p.offsetTile + (p.side === 'top' || p.side === 'bottom' ? shiftX : shiftY) }
      : p);
  const outputs = rawOutputs.map((p) =>
    p.offsetTile !== undefined
      ? { ...p, offsetTile: p.offsetTile + (p.side === 'top' || p.side === 'bottom' ? shiftX : shiftY) }
      : p);

  const width = Math.ceil(maxX / 2) * 2;
  const height = Math.ceil(maxY / 2) * 2;
  const useSnap = (options?.snapToGrid ?? true) && width > 0 && height > 0;

  return {
    id,
    label,
    width,
    height,
    inputs,
    outputs,
    ...(ports && { ports }),
    ...(useSnap && { snapToGrid: { width, height, absolute: true } }),
    entities,
    rails,
    ...(rollingStock.length && { rollingStock }),
    ...(rawWires.length && { wires: rawWires }),
    ...(rawPowerConnections.length && { powerConnections: rawPowerConnections }),
    ...(rawStockConnections.length && { stockConnections: rawStockConnections }),
    ...(rawSchedules.length && { trainSchedules: rawSchedules }),
  };
}

export { RAIL_TYPES };
