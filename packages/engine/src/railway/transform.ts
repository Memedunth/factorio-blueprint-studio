import type {
  BlueprintInsertPlan,
  BlueprintWire,
  BlockPort,
  CardinalDir,
  ControlBehavior,
  IGameDataCatalog,
  PlacedEntity,
  PlacedRail,
  PlacedRollingStock,
  PortSpec,
  RailDirection,
  RailwayPrototype,
  SignalDirection,
  SnapToGridConfig,
  SpatialBlueprintIR,
  TrainSchedule,
} from '@fbs/ir';
import { isSplitter } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import {
  getRailPrototypeType,
  getRailShapeSpec,
  transformRailSpec,
  type RailTransformKind,
  type RailType,
} from './geometry.js';

const CW_CARDINAL: Record<CardinalDir, CardinalDir> = { N: 'E', E: 'S', S: 'W', W: 'N' };
const MIRROR_X_CARDINAL: Record<CardinalDir, CardinalDir> = { N: 'N', E: 'W', S: 'S', W: 'E' };
const MIRROR_Y_CARDINAL: Record<CardinalDir, CardinalDir> = { N: 'S', E: 'E', S: 'N', W: 'W' };

const CW_PORT_SIDE: Record<PortSpec['side'], PortSpec['side']> = {
  top: 'right',
  right: 'bottom',
  bottom: 'left',
  left: 'top',
};
const MIRROR_X_PORT_SIDE: Record<PortSpec['side'], PortSpec['side']> = {
  top: 'top',
  right: 'left',
  bottom: 'bottom',
  left: 'right',
};
const MIRROR_Y_PORT_SIDE: Record<PortSpec['side'], PortSpec['side']> = {
  top: 'bottom',
  right: 'right',
  bottom: 'top',
  left: 'left',
};

function zeroFix(value: number): number {
  return value === 0 ? 0 : value;
}

function positiveMod(value: number, modulus: number): number {
  return zeroFix(((value % modulus) + modulus) % modulus);
}

function normalizeOrientation(orientation: number): number {
  const norm = positiveMod(orientation, 1);
  return norm >= 1 ? 0 : norm;
}

function cloneData<V>(value: V): V {
  if (Array.isArray(value)) {
    return value.map((item) => cloneData(item)) as unknown as V;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = cloneData(entry);
      }
    }
    return out as V;
  }
  return value;
}

function lookupRailway(prototypeId: string, catalog: IGameDataCatalog): RailwayPrototype | undefined {
  return catalog.getRailway?.(prototypeId) ?? catalog.listRailways?.().find((proto) => proto.id === prototypeId);
}

function isTrainStop(entity: PlacedEntity, catalog: IGameDataCatalog): boolean {
  const proto = catalog.getEntity(entity.prototypeId);
  return proto.category === 'train-stop' || lookupRailway(entity.prototypeId, catalog)?.kind === 'stop';
}

function hasAnyTrackRails(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
  return (bp.rails ?? []).some((rail) => lookupRailway(rail.prototypeId, catalog)?.kind === 'rail');
}

function assertValidDimensions(bp: SpatialBlueprintIR): void {
  if (!Number.isSafeInteger(bp.width) || bp.width < 0 || !Number.isSafeInteger(bp.height) || bp.height < 0) {
    throw new Error(`Invalid blueprint dimensions: ${bp.width}x${bp.height}`);
  }
}

function assertEvenTrackParity(rails: readonly PlacedRail[] | undefined, catalog: IGameDataCatalog, phase: string): void {
  for (const rail of rails ?? []) {
    if (lookupRailway(rail.prototypeId, catalog)?.kind !== 'rail') continue;
    if (!Number.isSafeInteger(rail.tx) || !Number.isSafeInteger(rail.ty) || rail.tx % 2 !== 0 || rail.ty % 2 !== 0) {
      throw new Error(
        `Track rail #${rail.id} at (${rail.tx}, ${rail.ty}) violates 2-tile grid parity (${phase})`,
      );
    }
  }
}

function transformCardinal(dir: CardinalDir, kind: RailTransformKind): CardinalDir {
  if (kind === 'rot90cw') return CW_CARDINAL[dir];
  if (kind === 'mirrorX') return MIRROR_X_CARDINAL[dir];
  return MIRROR_Y_CARDINAL[dir];
}

function transformPortSide(side: PortSpec['side'], kind: RailTransformKind): PortSpec['side'] {
  if (kind === 'rot90cw') return CW_PORT_SIDE[side];
  if (kind === 'mirrorX') return MIRROR_X_PORT_SIDE[side];
  return MIRROR_Y_PORT_SIDE[side];
}

function swapSplitterPriority(priority: 'left' | 'right' | undefined): 'left' | 'right' | undefined {
  if (priority === 'left') return 'right';
  if (priority === 'right') return 'left';
  return undefined;
}

function transformBox(
  tx: number,
  ty: number,
  boxWidth: number,
  boxHeight: number,
  bpWidth: number,
  bpHeight: number,
  kind: RailTransformKind,
): { tx: number; ty: number } {
  if (kind === 'rot90cw') {
    return { tx: zeroFix(bpHeight - ty - boxHeight), ty: zeroFix(tx) };
  }
  if (kind === 'mirrorX') {
    return { tx: zeroFix(bpWidth - tx - boxWidth), ty: zeroFix(ty) };
  }
  return { tx: zeroFix(tx), ty: zeroFix(bpHeight - ty - boxHeight) };
}

function transformEntity(
  entity: PlacedEntity,
  bpWidth: number,
  bpHeight: number,
  catalog: IGameDataCatalog,
  kind: RailTransformKind,
): PlacedEntity {
  const proto = catalog.getEntity(entity.prototypeId);
  const { width, height } = getEntityFootprint(proto, entity.dir);
  const pos = transformBox(entity.tx, entity.ty, width, height, bpWidth, bpHeight, kind);
  const dir = proto.rotatable ? transformCardinal(entity.dir, kind) : entity.dir;
  const mirroredSplitter = (kind === 'mirrorX' || kind === 'mirrorY') && isSplitter(proto);

  const cloned = cloneData(entity);
  cloned.tx = pos.tx;
  cloned.ty = pos.ty;
  cloned.dir = dir;
  if (mirroredSplitter) {
    const inputPriority = swapSplitterPriority(cloned.splitterInputPriority);
    const outputPriority = swapSplitterPriority(cloned.splitterOutputPriority);
    if (inputPriority !== undefined) cloned.splitterInputPriority = inputPriority;
    if (outputPriority !== undefined) cloned.splitterOutputPriority = outputPriority;
  }
  return cloned;
}

function resolveRailPrototypeId(
  currentId: string,
  currentType: RailType,
  targetType: RailType,
  catalog: IGameDataCatalog,
): string {
  if (currentType === targetType) return currentId;
  const match = catalog.listRailways?.().find((proto) => proto.kind === 'rail' && proto.type === targetType)
    ?? catalog.getRailway?.(targetType);
  if (!match || match.kind !== 'rail') {
    throw new Error(`Missing railway prototype for rail type: ${targetType}`);
  }
  return match.id;
}

function transformSignalDirection(dir: SignalDirection, kind: RailTransformKind): SignalDirection {
  if (kind === 'rot90cw') return ((dir + 4) % 16) as SignalDirection;
  if (kind === 'mirrorX') return ((24 - dir) % 16) as SignalDirection;
  return ((16 - dir) % 16) as SignalDirection;
}

function transformRail(
  rail: PlacedRail,
  bpWidth: number,
  bpHeight: number,
  catalog: IGameDataCatalog,
  kind: RailTransformKind,
): PlacedRail {
  const proto = lookupRailway(rail.prototypeId, catalog);
  if (!proto || (proto.kind !== 'rail' && proto.kind !== 'signal')) {
    throw new Error(`Unknown or non-rail/signal railway prototype: ${rail.prototypeId}`);
  }
  if (proto.kind === 'rail') {
    const railType = getRailPrototypeType(rail.prototypeId, catalog);
    if (!railType) {
      throw new Error(`Unsupported rail type for prototype: ${rail.prototypeId}`);
    }
    const spec = getRailShapeSpec(railType, rail.direction as RailDirection);
    const step = transformRailSpec(railType, rail.direction as RailDirection, kind);
    const box = transformBox(
      rail.tx,
      rail.ty,
      spec.footprint.width,
      spec.footprint.height,
      bpWidth,
      bpHeight,
      kind,
    );
    const tx = zeroFix(box.tx + step.dtx);
    const ty = zeroFix(box.ty + step.dty);
    if (!Number.isSafeInteger(tx) || !Number.isSafeInteger(ty) || tx % 2 !== 0 || ty % 2 !== 0) {
      throw new Error(
        `Transformed rail #${rail.id} at (${tx}, ${ty}) violates 2-tile grid parity`,
      );
    }
    const prototypeId = resolveRailPrototypeId(rail.prototypeId, railType, step.type, catalog);
    return {
      ...cloneData(rail),
      prototypeId,
      tx,
      ty,
      direction: step.direction,
    };
  }

  const size = proto.footprints?.[rail.direction] ?? { width: 1, height: 1 };
  const box = transformBox(rail.tx, rail.ty, size.width, size.height, bpWidth, bpHeight, kind);
  return {
    ...cloneData(rail),
    tx: box.tx,
    ty: box.ty,
    direction: transformSignalDirection(rail.direction, kind),
  };
}

function transformRollingStock(
  stock: PlacedRollingStock,
  bpWidth: number,
  bpHeight: number,
  kind: RailTransformKind,
): PlacedRollingStock {
  const { x, y } = stock.center;
  const center = kind === 'rot90cw'
    ? { x: zeroFix(bpHeight - y), y: zeroFix(x) }
    : kind === 'mirrorX'
      ? { x: zeroFix(bpWidth - x), y: zeroFix(y) }
      : { x: zeroFix(x), y: zeroFix(bpHeight - y) };
  const orientation = kind === 'rot90cw'
    ? normalizeOrientation(stock.orientation + 0.25)
    : kind === 'mirrorX'
      ? normalizeOrientation(1 - stock.orientation)
      : normalizeOrientation(1.5 - stock.orientation);
  return {
    ...cloneData(stock),
    center,
    orientation,
  };
}

function transformBlockPort(
  port: BlockPort,
  bpWidth: number,
  bpHeight: number,
  kind: RailTransformKind,
): BlockPort {
  const pos = transformBox(port.tx, port.ty, 1, 1, bpWidth, bpHeight, kind);
  return {
    ...port,
    tx: pos.tx,
    ty: pos.ty,
    side: transformCardinal(port.side, kind),
  };
}

function transformPortSpec(
  spec: PortSpec,
  bpWidth: number,
  bpHeight: number,
  kind: RailTransformKind,
): PortSpec {
  const side = transformPortSide(spec.side, kind);
  if (spec.offsetTile === undefined) {
    return { ...spec, side };
  }
  let offsetTile = spec.offsetTile;
  if (kind === 'rot90cw') {
    if (spec.side === 'right' || spec.side === 'left') {
      offsetTile = zeroFix(bpHeight - spec.offsetTile - 1);
    }
  } else if (kind === 'mirrorX') {
    if (spec.side === 'top' || spec.side === 'bottom') {
      offsetTile = zeroFix(bpWidth - spec.offsetTile - 1);
    }
  } else if (spec.side === 'left' || spec.side === 'right') {
    offsetTile = zeroFix(bpHeight - spec.offsetTile - 1);
  }
  return { ...spec, side, offsetTile };
}

/**
 * Turns the blueprint together with the grid that it tiles, so modules of one plan keep their places relative to each
 * other. In the game the corner of the blueprint lands at `positionRelativeToGrid` modulo the cell, therefore the new
 * offset depends on the size of the blueprint as well, not on the cell alone; without an offset the corner stands at 0.
 * The rotate key of Factorio 2.1.25 does something else: it turns the contents inside the cell and leaves the grid as it is.
 */
function transformSnapToGrid(
  snap: SnapToGridConfig,
  bpWidth: number,
  bpHeight: number,
  kind: RailTransformKind,
  hasTrackRails: boolean,
): SnapToGridConfig {
  const width = kind === 'rot90cw' ? snap.height : snap.width;
  const height = kind === 'rot90cw' ? snap.width : snap.height;
  if (hasTrackRails && (width % 2 !== 0 || height % 2 !== 0)) {
    throw new Error(
      `Cannot transform rail blueprint with odd snapToGrid dimensions (${snap.width}x${snap.height})`,
    );
  }
  let positionRelativeToGrid: { tx: number; ty: number } | undefined;
  const moves = (kind !== 'mirrorX' && positiveMod(snap.height - bpHeight, snap.height) !== 0)
    || (kind === 'mirrorX' && positiveMod(snap.width - bpWidth, snap.width) !== 0);
  if (snap.positionRelativeToGrid || (snap.absolute && moves)) {
    const { tx, ty } = snap.positionRelativeToGrid ?? { tx: 0, ty: 0 };
    if (!Number.isSafeInteger(tx) || !Number.isSafeInteger(ty)) {
      throw new Error(`Invalid positionRelativeToGrid: (${tx}, ${ty})`);
    }
    if (hasTrackRails && (tx % 2 !== 0 || ty % 2 !== 0)) {
      throw new Error(`Snap-to-grid offset (${tx}, ${ty}) violates 2-tile rail parity`);
    }
    if (kind === 'rot90cw') {
      positionRelativeToGrid = {
        tx: positiveMod(snap.height - ty - bpHeight, snap.height),
        ty: positiveMod(tx, snap.width),
      };
    } else if (kind === 'mirrorX') {
      positionRelativeToGrid = {
        tx: positiveMod(snap.width - tx - bpWidth, snap.width),
        ty: positiveMod(ty, snap.height),
      };
    } else {
      positionRelativeToGrid = {
        tx: positiveMod(tx, snap.width),
        ty: positiveMod(snap.height - ty - bpHeight, snap.height),
      };
    }
    if (hasTrackRails && (positionRelativeToGrid.tx % 2 !== 0 || positionRelativeToGrid.ty % 2 !== 0)) {
      throw new Error(
        `Transformed snap-to-grid offset (${positionRelativeToGrid.tx}, ${positionRelativeToGrid.ty}) violates 2-tile rail parity`,
      );
    }
  }
  return {
    width,
    height,
    ...(snap.absolute !== undefined && { absolute: snap.absolute }),
    ...(positionRelativeToGrid !== undefined && { positionRelativeToGrid }),
  };
}

function cloneBlueprintFields<T extends SpatialBlueprintIR>(bp: T): T {
  const cloned = cloneData(bp) as T & {
    entities: PlacedEntity[];
    wires?: readonly BlueprintWire[];
    trainSchedules?: readonly TrainSchedule[];
    controlBehavior?: ControlBehavior;
    items?: BlueprintInsertPlan[];
  };
  return cloned;
}

function stepTransform<T extends SpatialBlueprintIR>(
  bp: T,
  catalog: IGameDataCatalog,
  kind: RailTransformKind,
  hasTrackRails: boolean,
): T {
  const curW = bp.width;
  const curH = bp.height;
  const nextWidth = kind === 'rot90cw' ? curH : curW;
  const nextHeight = kind === 'rot90cw' ? curW : curH;

  const base = cloneBlueprintFields(bp);
  const entities = bp.entities.map((entity) => transformEntity(entity, curW, curH, catalog, kind));
  const rails = bp.rails?.map((rail) => transformRail(rail, curW, curH, catalog, kind));
  const rollingStock = bp.rollingStock?.map((stock) => transformRollingStock(stock, curW, curH, kind));
  const ports = bp.ports?.map((port) => transformBlockPort(port, curW, curH, kind));
  const inputs = bp.inputs.map((spec) => transformPortSpec(spec, curW, curH, kind));
  const outputs = bp.outputs.map((spec) => transformPortSpec(spec, curW, curH, kind));
  const snapToGrid = bp.snapToGrid ? transformSnapToGrid(bp.snapToGrid, curW, curH, kind, hasTrackRails) : undefined;

  return {
    ...base,
    width: nextWidth,
    height: nextHeight,
    entities,
    inputs,
    outputs,
    ...(rails !== undefined && { rails }),
    ...(rollingStock !== undefined && { rollingStock }),
    ...(ports !== undefined && { ports }),
    ...(snapToGrid !== undefined && { snapToGrid }),
  };
}

/**
 * Purely and deterministically rotates a railway blueprint clockwise by `turnsCW * 90°`.
 * Preserves 2-tile rail grid parity, entity/rail IDs, wires, couplings, schedules, and ports.
 */
export function rotateRailBlueprint<T extends SpatialBlueprintIR>(
  bp: T,
  catalog: IGameDataCatalog,
  turnsCW: 0 | 1 | 2 | 3,
): T {
  if (!Number.isInteger(turnsCW) || turnsCW < 0 || turnsCW > 3) {
    throw new Error(`Invalid clockwise rotation count: ${String(turnsCW)}`);
  }
  assertValidDimensions(bp);
  const hasTrackRails = hasAnyTrackRails(bp, catalog);
  if (hasTrackRails) {
    assertEvenTrackParity(bp.rails, catalog, 'before rotation');
    if (turnsCW !== 0 && (bp.width % 2 !== 0 || bp.height % 2 !== 0)) {
      throw new Error(
        `Cannot rotate rail blueprint with odd dimensions (${bp.width}x${bp.height}): 2-tile rail grid alignment requires even width and height`,
      );
    }
    if (bp.snapToGrid?.positionRelativeToGrid) {
      const { tx, ty } = bp.snapToGrid.positionRelativeToGrid;
      if (tx % 2 !== 0 || ty % 2 !== 0) {
        throw new Error(`Snap-to-grid offset (${tx}, ${ty}) violates 2-tile rail parity`);
      }
    }
    if (turnsCW !== 0 && bp.snapToGrid && (bp.snapToGrid.width % 2 !== 0 || bp.snapToGrid.height % 2 !== 0)) {
      throw new Error(
        `Cannot rotate rail blueprint with odd snapToGrid dimensions (${bp.snapToGrid.width}x${bp.snapToGrid.height})`,
      );
    }
  }

  let current = cloneBlueprintFields(bp);
  for (let turn = 0; turn < turnsCW; turn++) {
    current = stepTransform(current, catalog, 'rot90cw', hasTrackRails);
  }
  return current;
}

/**
 * Purely and deterministically mirrors a track/signal blueprint across `'x'` (left-right, `x -> width - x`)
 * or `'y'` (top-bottom, `y -> height - y`). Rejects blueprints containing a `train-stop`.
 */
export function mirrorRailBlueprint<T extends SpatialBlueprintIR>(
  bp: T,
  catalog: IGameDataCatalog,
  axis: 'x' | 'y',
): T {
  if (axis !== 'x' && axis !== 'y') {
    throw new Error(`Invalid mirror axis: ${String(axis)}`);
  }
  assertValidDimensions(bp);
  if (bp.entities.some((entity) => isTrainStop(entity, catalog))) {
    throw new Error(
      'Cannot mirror a railway blueprint containing a train-stop: Factorio stops require right-hand-side track alignment',
    );
  }
  const hasTrackRails = hasAnyTrackRails(bp, catalog);
  if (hasTrackRails) {
    assertEvenTrackParity(bp.rails, catalog, 'before mirroring');
    if (axis === 'x' && bp.width % 2 !== 0) {
      throw new Error(
        `Cannot mirror rail blueprint across X with odd width (${bp.width}): 2-tile rail grid alignment requires even width`,
      );
    }
    if (axis === 'y' && bp.height % 2 !== 0) {
      throw new Error(
        `Cannot mirror rail blueprint across Y with odd height (${bp.height}): 2-tile rail grid alignment requires even height`,
      );
    }
  }

  return stepTransform(bp, catalog, axis === 'x' ? 'mirrorX' : 'mirrorY', hasTrackRails);
}
