import type { CardinalDir, PlacedEntity, PortSpec, SpatialBlueprintIR } from '@fbs/ir';
import type { LogisticPalette } from '../logisticPalette.js';

type Side = 'left' | 'right';
type Put = (id: string, tx: number, ty: number, dir: CardinalDir) => PlacedEntity;
type PutBeltTunnel = (tx: number, ty: number, dir: CardinalDir, type: 'input' | 'output') => PlacedEntity;

export interface ControlledFluidInput {
  port: PortSpec;
  trunkStartY: number;
  segmentStartY?: number;
  boundaryX: number;
}

interface TapEntry {
  y: number;
  weight: number;
  extentTop: number;
  extentBottom: number;
}

/** Vertical trunks stay outside the machine field. Feed belts and outer fluid branches cross them underground. */
export class RowFluidManifold {
  private readonly taps = new Map<string, TapEntry[]>();

  constructor(
    private readonly fluidInputs: readonly PortSpec[],
    private readonly fluidOutputs: readonly PortSpec[],
    private readonly pipes: LogisticPalette
  ) {}

  padding(side: Side): number {
    const count = this.flows(side).length;
    return count ? count * 2 + 1 : 0;
  }

  tap(port: PortSpec, y: number, weight = 1, extentTop = y, extentBottom = y + 1): void {
    const rows = this.taps.get(port.id) ?? [];
    rows.push({ y, weight, extentTop: Math.min(y, extentTop), extentBottom: Math.max(y + 1, extentBottom) });
    this.taps.set(port.id, rows);
  }

  crossBelt(side: Side, y: number, width: number, putTunnel: PutBeltTunnel): void {
    const padding = this.padding(side);
    if (!padding) return;
    const [start, end] = side === 'left' ? [0, padding - 1] : [width - padding, width - 1];
    putTunnel(start, y, 'E', 'input');
    putTunnel(end, y, 'E', 'output');
  }

  finish(
    bp: Pick<SpatialBlueprintIR, 'width' | 'height' | 'inputs' | 'outputs'>,
    put: Put,
    control?: ControlledFluidInput,
    segmentLimit?: number
  ): void {
    for (const side of ['left', 'right'] as const) {
      const direction = side === 'left' ? 'W' : 'E';
      const inward = side === 'left' ? 'E' : 'W';
      const x = (distance: number) => side === 'left' ? distance : bp.width - 1 - distance;
      const flows = this.flows(side);
      const ports = side === 'left' ? bp.inputs : bp.outputs;

      for (const [index, port] of flows.entries()) {
        const controlled = control?.port.id === port.id ? control : undefined;
        const defaultBoundary = side === 'left' ? (controlled?.trunkStartY ?? 0) : bp.height - 1;
        const trunk = 2 * index + 1;
        const tapped = this.taps.get(port.id);
        // A port the layout routed to no header (a side port it cannot reach) has no trunk to join.
        if (!tapped?.length) throw new Error(`Fluid port ${port.id} of ${port.itemId} reaches no header`);
        const rawTaps = [...tapped].sort((a, b) => a.y - b.y);
        const topStart = side === 'left'
          ? Math.min(defaultBoundary, controlled?.segmentStartY ?? defaultBoundary)
          : rawTaps[0]!.extentTop;
        const overallTop = Math.min(topStart, ...rawTaps.map((t) => t.extentTop));
        const overallBottom = Math.max(defaultBoundary + 1, ...rawTaps.map((t) => t.extentBottom));

        if (!segmentLimit || overallBottom - overallTop <= segmentLimit) {
          const minY = Math.min(defaultBoundary, rawTaps[0]!.y);
          const maxY = Math.max(defaultBoundary, rawTaps.at(-1)!.y);
          for (let y = minY; y <= maxY; y++) {
            put(this.pipes.pipe.id, x(trunk), y, 'N');
          }
          for (const { y } of rawTaps) {
            if (index === flows.length - 1) {
              put(this.pipes.pipe.id, x(trunk + 1), y, 'N');
            } else {
              put(this.pipes.pipeToGround.id, x(trunk + 1), y, direction);
              put(this.pipes.pipeToGround.id, x(this.padding(side) - 1), y, inward);
            }
          }
          ports.push({ ...port, side: side === 'left' ? 'top' : 'bottom', offsetTile: controlled?.boundaryX ?? x(trunk), laneCount: 1 });
          continue;
        }

        const chunks: Array<{ taps: TapEntry[]; extentTop: number; extentBottom: number }> = [];
        let current: TapEntry[] = [];
        let chunkTop = side === 'left' ? topStart : rawTaps[0]!.extentTop;
        let chunkBottom = side === 'left' ? topStart + 1 : rawTaps[0]!.extentBottom;
        for (const tap of rawTaps) {
          const nextTop = Math.min(chunkTop, tap.extentTop);
          const nextBottom = Math.max(chunkBottom, tap.extentBottom);
          if (current.length > 0 && nextBottom - nextTop > segmentLimit) {
            chunks.push({ taps: current, extentTop: chunkTop, extentBottom: chunkBottom });
            current = [tap];
            chunkTop = tap.extentTop;
            chunkBottom = tap.extentBottom;
          } else {
            current.push(tap);
            chunkTop = nextTop;
            chunkBottom = nextBottom;
          }
        }
        if (current.length > 0) chunks.push({ taps: current, extentTop: chunkTop, extentBottom: chunkBottom });

        const totalWeight = rawTaps.reduce((sum, tap) => sum + tap.weight, 0);
        for (const [chunkIdx, chunk] of chunks.entries()) {
          const isTopChunk = side === 'left' && chunkIdx === 0;
          const isBottomChunk = side === 'right' && chunkIdx === chunks.length - 1
            && (Math.max(bp.height, chunk.extentBottom) - chunk.extentTop) <= segmentLimit;
          const minY = isTopChunk ? defaultBoundary : chunk.taps[0]!.y;
          const maxY = isBottomChunk ? bp.height - 1 : chunk.taps.at(-1)!.y;
          for (let y = minY; y <= maxY; y++) {
            put(this.pipes.pipe.id, x(trunk), y, 'N');
          }
          for (const { y } of chunk.taps) {
            if (index === flows.length - 1) {
              put(this.pipes.pipe.id, x(trunk + 1), y, 'N');
            } else {
              put(this.pipes.pipeToGround.id, x(trunk + 1), y, direction);
              put(this.pipes.pipeToGround.id, x(this.padding(side) - 1), y, inward);
            }
          }
          const chunkWeight = chunk.taps.reduce((sum, tap) => sum + tap.weight, 0);
          const ratePerSec = totalWeight > 0 ? port.ratePerSec * (chunkWeight / totalWeight) : port.ratePerSec / chunks.length;
          if (isTopChunk) {
            ports.push({
              ...port, id: `${port.id}-c${chunkIdx}`, side: 'top',
              offsetTile: controlled?.boundaryX ?? x(trunk), laneCount: 1, ratePerSec
            });
          } else if (isBottomChunk) {
            ports.push({
              ...port, id: `${port.id}-c${chunkIdx}`, side: 'bottom',
              offsetTile: x(trunk), laneCount: 1, ratePerSec
            });
          } else {
            const exitY = chunk.taps[0]!.y;
            if (index === 0) {
              put(this.pipes.pipe.id, x(0), exitY, 'N');
            } else {
              put(this.pipes.pipeToGround.id, x(0), exitY, direction);
              put(this.pipes.pipeToGround.id, x(trunk - 1), exitY, inward);
            }
            ports.push({
              ...port, id: `${port.id}-c${chunkIdx}`, side,
              offsetTile: exitY, laneCount: 1, ratePerSec
            });
          }
        }
      }
    }
  }

  private flows(side: Side): readonly PortSpec[] {
    return side === 'left' ? this.fluidInputs : this.fluidOutputs;
  }
}
