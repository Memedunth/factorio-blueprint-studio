import type { ProductionIntent, SnapToGridConfig, SpatialBlueprintIR } from '@fbs/ir';

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return value;
}

function alignToChunk(size: number, chunk: number): number {
  return Math.max(chunk, Math.ceil(Math.max(0, size) / chunk) * chunk);
}

export function resolveSnapToGrid(
  bp: Pick<SpatialBlueprintIR, 'width' | 'height' | 'snapToGrid'>,
  option?: ProductionIntent['options']['snapToGrid'],
  defaultChunk = 32
): SnapToGridConfig | undefined {
  if (option === false) return undefined;
  if (!option) return bp.snapToGrid;
  const chunk = assertPositiveInt(defaultChunk, 'snap-to-grid chunk size');
  if (option === true) {
    return {
      width: alignToChunk(bp.width, chunk),
      height: alignToChunk(bp.height, chunk),
      absolute: true
    };
  }
  const width = assertPositiveInt(option.width ?? alignToChunk(bp.width, chunk), 'snap-to-grid width');
  const height = assertPositiveInt(option.height ?? alignToChunk(bp.height, chunk), 'snap-to-grid height');
  const position = option.positionRelativeToGrid;
  if (position && (!Number.isInteger(position.tx) || !Number.isInteger(position.ty))) {
    throw new Error(`Invalid positionRelativeToGrid: (${position.tx}, ${position.ty})`);
  }
  return {
    width,
    height,
    absolute: option.absolute ?? true,
    ...(position && { positionRelativeToGrid: { tx: position.tx, ty: position.ty } })
  };
}

export function applySnapToGrid<T extends SpatialBlueprintIR>(
  bp: T,
  option?: ProductionIntent['options']['snapToGrid'],
  defaultChunk = 32
): T {
  const snapToGrid = resolveSnapToGrid(bp, option, defaultChunk);
  if (snapToGrid === bp.snapToGrid) return bp;
  if (!snapToGrid) {
    const copy = { ...bp };
    delete copy.snapToGrid;
    return copy;
  }
  return { ...bp, snapToGrid };
}
