import type { CardinalDir } from '@fbs/ir';

/**
 * Lane load of one belt tile: flow as a fraction of the lane throughput.
 * Index 0 is the right lane relative to the direction of travel, 1 is the left one (as in the engine's lane model).
 */
export interface LaneOverlayCell {
  tx: number;
  ty: number;
  dir: CardinalDir;
  lanes: readonly [number, number];
}

/** Lane load overlay on top of the blueprint. The application prepares the cells, the renderer only draws them. */
export interface LaneOverlay {
  cells: readonly LaneOverlayCell[];
}

/** Bounds of the lane load colour scale (fraction of throughput). */
export const laneLoadBands = [
  { id: 'idle', max: 0, color: '#5f6e7c' },
  { id: 'low', max: 0.5, color: '#3d9be0' },
  { id: 'mid', max: 0.9, color: '#4cc46a' },
  { id: 'full', max: 1.001, color: '#f2c14e' },
  { id: 'over', max: Infinity, color: '#ff4f5e' }
] as const;

export type LaneLoadBand = typeof laneLoadBands[number]['id'];

/** Scale band for a load fraction: empty, up to 50 %, up to 90 %, full, over the limit. */
export function laneLoadBand(ratio: number): LaneLoadBand {
  if (!(ratio > 1e-9)) return 'idle';
  for (const band of laneLoadBands) if (ratio <= band.max) return band.id;
  return 'over';
}

const bandColors: Readonly<Record<LaneLoadBand, string>> = Object.fromEntries(laneLoadBands.map(({ id, color }) => [id, color])) as
  Record<LaneLoadBand, string>;

export function laneLoadColor(ratio: number): string {
  return bandColors[laneLoadBand(ratio)];
}

/** Tile key for a fast lookup without strings: blueprint coordinates are non-negative and below 65,536. */
export const overlayKey = (tx: number, ty: number) => ty * 65536 + tx;

/** Darkening of the blueprint under the overlay, so lane colours are readable in any skin. */
export const overlayShade = 'rgba(10, 14, 18, 0.62)';

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Rectangle of a tile's lane: the right and left halves relative to the direction of travel, in tile coordinates.
 * For N the right lane is the eastern half, for E the southern, for S the western, for W the northern.
 */
export function laneRect(cell: LaneOverlayCell, lane: 0 | 1, inset: number): [number, number, number, number] {
  const { tx, ty, dir } = cell;
  const size = 0.5 - inset;
  const long = 1 - 2 * inset;
  const right = lane === 0;
  switch (dir) {
    case 'N': return [right ? tx + 0.5 : tx + inset, ty + inset, size, long];
    case 'S': return [right ? tx + inset : tx + 0.5, ty + inset, size, long];
    case 'E': return [tx + inset, right ? ty + 0.5 : ty + inset, long, size];
    case 'W': return [tx + inset, right ? ty + inset : ty + 0.5, long, size];
  }
}

/**
 * Draws the cell lanes, gathering rectangles of one colour into one path: on a megabase that is tens of thousands of
 * tiles, and one fill per scale colour instead of a fill per lane keeps the frame rebuild short.
 */
export function drawLaneCells(ctx: Ctx2D, cells: Iterable<LaneOverlayCell>, inset: number): void {
  const byColor = new Map<string, number[]>();
  for (const cell of cells) {
    for (const lane of [0, 1] as const) {
      const color = laneLoadColor(cell.lanes[lane]);
      let rects = byColor.get(color);
      if (!rects) byColor.set(color, rects = []);
      rects.push(...laneRect(cell, lane, inset));
    }
  }
  for (const { color } of laneLoadBands) {
    const rects = byColor.get(color);
    if (!rects) continue;
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < rects.length; i += 4) ctx.rect(rects[i]!, rects[i + 1]!, rects[i + 2]!, rects[i + 3]!);
    ctx.fill();
  }
}
