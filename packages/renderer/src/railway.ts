import type { PlacedRail, PlacedRollingStock } from '@fbs/ir';
import type { DrawEntity } from './types';

/**
 * Railway on a blueprint: rails, signals and rolling stock are in `SpatialBlueprintIR.rails` and `rollingStock`,
 * not in `entities`. The renderer does not know the game geometry: the application passes the shape of every rail and
 * the sizes of the rolling stock as ready data (`RailwayGraphics`), collected once from the engine geometry.
 */

export type RailPieceKind = 'rail' | 'rail-signal' | 'rail-chain-signal';

export type Point = readonly [number, number];

/** A rail or signal of one direction. */
export interface RailPieceShape {
  /** Footprint in tiles: from the top-left tile `(tx, ty)`. */
  width: number;
  height: number;
  /** Centre line of the track in tiles relative to `(tx, ty)`; rails only. Without it the rail is drawn as its footprint. */
  path?: readonly Point[];
}

/** A rail above ground: a ramp or a span between ramps. It is drawn over the ordinary tracks. */
export type RailLevel = 'ramp' | 'bridge';

export interface RailPieceGraphics {
  kind: RailPieceKind;
  /** Only for elevated rails. */
  level?: RailLevel;
  /** By direction in 16 steps (`PlacedRail.direction`). */
  directions: Readonly<Partial<Record<number, RailPieceShape>>>;
}

export interface RollingStockGraphics {
  /** Game prototype type: `locomotive`, `cargo-wagon`, `fluid-wagon`, `artillery-wagon`. */
  kind: string;
  /** Body length and width in tiles. */
  length: number;
  width: number;
}

/** Railway data for the renderer; the application builds it from the catalog and the engine geometry. */
export interface RailwayGraphics {
  pieces: Readonly<Record<string, RailPieceGraphics>>;
  stock: Readonly<Record<string, RollingStockGraphics>>;
  /** Track width in tiles for the schematic. */
  trackWidth: number;
}

export interface RailwayDrawInfo {
  /** `rail`, `rail-signal`, `rail-chain-signal` or a rolling stock type. */
  kind: string;
  /** Direction of a rail or signal in 16 steps. */
  direction?: number;
  /** Footprint from the data (for a rail without a centre line). */
  footprint?: { tx: number; ty: number; width: number; height: number };
  /** Centre line in absolute tiles. */
  path?: readonly Point[];
  /** Track width used to compute the drawing footprint. */
  trackWidth?: number;
  /** An elevated rail; a ramp's direction points uphill. */
  level?: RailLevel;
  /** Rolling stock: centre, rotation (0 is north, 0.25 is east), body length and width. */
  stock?: { x: number; y: number; orientation: number; length: number; width: number };
}

const unknownSize = { width: 1, height: 1 };

/**
 * Rails, signals and rolling stock as `DrawEntity`: the entity footprint is the rectangle that holds the drawing,
 * so chunk culling and hit testing work without separate branches.
 */
export function railwayDrawEntities(
  rails: readonly PlacedRail[], stock: readonly PlacedRollingStock[], graphics: RailwayGraphics | undefined
): DrawEntity[] {
  const result: DrawEntity[] = [];
  const trackWidth = graphics?.trackWidth ?? 1;
  for (const rail of rails) {
    const piece = graphics?.pieces[rail.prototypeId];
    const shape = piece?.directions[rail.direction];
    // Without data the renderer does not know whether it is a rail or a signal: it draws a tile as the footprint.
    const kind = piece?.kind ?? 'rail';
    const { width, height } = shape ?? unknownSize;
    const footprint = { tx: rail.tx, ty: rail.ty, width, height };
    const path = shape?.path?.map(([x, y]) => [rail.tx + x, rail.ty + y] as const);
    let box = { x0: rail.tx, y0: rail.ty, x1: rail.tx + width, y1: rail.ty + height };
    if (path) {
      const half = trackWidth / 2;
      for (const [x, y] of path) {
        box = { x0: Math.min(box.x0, x - half), y0: Math.min(box.y0, y - half), x1: Math.max(box.x1, x + half), y1: Math.max(box.y1, y + half) };
      }
    }
    result.push({
      id: rail.id, prototypeId: rail.prototypeId, tx: box.x0, ty: box.y0, dir: 'N',
      width: box.x1 - box.x0, height: box.y1 - box.y0, category: kind,
      railway: { kind, direction: rail.direction, footprint, ...(path ? { path, trackWidth, ...(piece?.level && { level: piece.level }) } : {}) }
    });
  }
  for (const wagon of stock) {
    const style = graphics?.stock[wagon.prototypeId];
    const length = style?.length ?? 1;
    const width = style?.width ?? 1;
    const kind = style?.kind ?? wagon.prototypeId;
    const angle = wagon.orientation * 2 * Math.PI;
    // Body axis: orientation 0 faces north (−y), 0.25 faces east (+x).
    const ax = Math.sin(angle);
    const ay = -Math.cos(angle);
    const halfX = (Math.abs(ax) * length + Math.abs(ay) * width) / 2;
    const halfY = (Math.abs(ay) * length + Math.abs(ax) * width) / 2;
    const { x, y } = wagon.center;
    result.push({
      id: wagon.id, prototypeId: wagon.prototypeId, tx: x - halfX, ty: y - halfY, dir: 'N',
      width: 2 * halfX, height: 2 * halfY, category: kind,
      ...(wagon.items ? { items: wagon.items } : {}),
      railway: { kind, stock: { x, y, orientation: wagon.orientation, length, width } }
    });
  }
  return result;
}

const trackColors = { ballast: '#5d5448', ties: '#3e372f', metal: '#c3c1b8', map: '#a2978a' } as const;
const deckColors = { low: '#4b4f52', high: '#8a8f92', edge: '#b4b8ba', shadow: 'rgba(0, 0, 0, 0.32)', map: '#d9c27a' } as const;
/** Deck width in tiles: a ramp is four tiles across (`elevated-rails.json`), a span is narrower. */
const deckWidth: Readonly<Record<RailLevel, number>> = { ramp: 3.6, bridge: 2.6 };
const signalColors = { 'rail-signal': '#f2cf5b', 'rail-chain-signal': '#62c8f2' } as const;
const stockColors: Readonly<Record<string, string>> = {
  locomotive: '#d35a45', 'cargo-wagon': '#b98d4e', 'fluid-wagon': '#4f97bf', 'artillery-wagon': '#8d949b'
};
const unknownStockColor = '#a0a6ad';

/** Colour of a railway entity for the map and the legend. */
export function railwayColor(kind: string): string {
  if (kind === 'rail') return trackColors.map;
  if (kind === 'rail-signal' || kind === 'rail-chain-signal') return signalColors[kind];
  return stockColors[kind] ?? unknownStockColor;
}

function strokePath(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, path: readonly Point[]): void {
  ctx.beginPath();
  ctx.moveTo(path[0]![0], path[0]![1]);
  for (let i = 1; i < path.length; i++) ctx.lineTo(path[i]![0], path[i]![1]);
  ctx.stroke();
}

/** A line offset from the axis by `offset` tiles along the normal at every vertex. */
function offsetPath(path: readonly Point[], offset: number): Point[] {
  return path.map(([x, y], i) => {
    const [px, py] = path[Math.max(0, i - 1)]!;
    const [nx, ny] = path[Math.min(path.length - 1, i + 1)]!;
    const dx = nx - px;
    const dy = ny - py;
    const length = Math.hypot(dx, dy) || 1;
    return [x - (dy / length) * offset, y + (dx / length) * offset] as const;
  });
}

/** Tile in which a rail without shape data is still visible. */
function fillFootprint(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, entity: DrawEntity, color: string): void {
  const { tx, ty, width, height } = entity.railway?.footprint ?? entity;
  ctx.fillStyle = color;
  ctx.fillRect(tx + 0.1, ty + 0.1, width - 0.2, height - 0.2);
}

/** Track in the far view: one thick centre line, so the network reads as a map. */
export function drawRailwayMap(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, entity: DrawEntity): void {
  const info = entity.railway!;
  if (info.kind === 'rail') {
    if (!info.path) {
      fillFootprint(ctx, entity, trackColors.map);
      return;
    }
    ctx.strokeStyle = info.level ? deckColors.map : trackColors.map;
    ctx.lineWidth = info.level ? deckWidth[info.level] : info.trackWidth!;
    ctx.lineCap = 'butt';
    strokePath(ctx, info.path);
    return;
  }
  if (info.stock) {
    drawStockBody(ctx, info.stock, railwayColor(info.kind));
    return;
  }
  ctx.fillStyle = railwayColor(info.kind);
  ctx.fillRect(entity.tx, entity.ty, entity.width, entity.height);
}

/** Track closer up: ballast, sleepers (up close) and two rails. */
export function drawRailTrack(ctx: CanvasRenderingContext2D, entity: DrawEntity, pxPerTile: number): void {
  const info = entity.railway!;
  if (info.kind !== 'rail' || info.level) return;
  if (!info.path) {
    fillFootprint(ctx, entity, trackColors.ballast);
    return;
  }
  paintTrack(ctx, info, info.path, pxPerTile);
}

function paintTrack(ctx: CanvasRenderingContext2D, info: RailwayDrawInfo, path: readonly Point[], pxPerTile: number): void {
  const width = info.trackWidth!;
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = trackColors.ballast;
  ctx.lineWidth = width;
  strokePath(ctx, path);
  if (pxPerTile >= 12) {
    // Sleepers every half tile along the axis.
    ctx.strokeStyle = trackColors.ties;
    ctx.lineWidth = Math.min(0.16, width / 6);
    ctx.beginPath();
    let carry = 0.25;
    for (let i = 1; i < path.length; i++) {
      const [x0, y0] = path[i - 1]!;
      const [x1, y1] = path[i]!;
      const length = Math.hypot(x1 - x0, y1 - y0);
      if (!length) continue;
      const ux = (x1 - x0) / length;
      const uy = (y1 - y0) / length;
      for (let s = carry; s < length; s += 0.5) {
        const x = x0 + ux * s;
        const y = y0 + uy * s;
        ctx.moveTo(x + uy * width * 0.42, y - ux * width * 0.42);
        ctx.lineTo(x - uy * width * 0.42, y + ux * width * 0.42);
      }
      carry = (carry - length) % 0.5;
      if (carry < 0) carry += 0.5;
    }
    ctx.stroke();
  }
  ctx.strokeStyle = trackColors.metal;
  ctx.lineWidth = Math.max(width / 12, 1 / pxPerTile);
  strokePath(ctx, offsetPath(path, width * 0.3));
  strokePath(ctx, offsetPath(path, -width * 0.3));
  ctx.lineJoin = 'miter';
}

/** Uphill direction of a ramp as a screen vector. */
const upwards: Readonly<Record<number, Point>> = { 0: [0, -1], 4: [1, 0], 8: [0, 1], 12: [-1, 0] };

/** A ramp or span: shadow on the ground, a concrete deck with side walls and the track. A ramp gets lighter uphill. */
function drawElevatedRail(ctx: CanvasRenderingContext2D, info: RailwayDrawInfo, path: readonly Point[], pxPerTile: number): void {
  const level = info.level!;
  const width = deckWidth[level];
  const [[x0, y0], [x1, y1]] = [path[0]!, path[path.length - 1]!];
  ctx.lineCap = 'butt';
  ctx.strokeStyle = deckColors.shadow;
  ctx.lineWidth = width;
  const [dx, dy] = level === 'bridge' ? [0.5, 0.8] : [0.25, 0.4];
  strokePath(ctx, path.map(([x, y]) => [x + dx, y + dy] as const));
  const up = upwards[info.direction ?? 0];
  if (level === 'ramp' && up) {
    const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
    const half = Math.hypot(x1 - x0, y1 - y0) / 2;
    const slope = ctx.createLinearGradient(cx - up[0] * half, cy - up[1] * half, cx + up[0] * half, cy + up[1] * half);
    slope.addColorStop(0, deckColors.low);
    slope.addColorStop(1, deckColors.high);
    ctx.strokeStyle = slope;
  } else ctx.strokeStyle = deckColors.high;
  strokePath(ctx, path);
  paintTrack(ctx, info, path, pxPerTile);
  ctx.strokeStyle = deckColors.edge;
  ctx.lineWidth = Math.max(0.16, 1 / pxPerTile);
  for (const side of [width / 2, -width / 2]) strokePath(ctx, offsetPath(path, side));
}

/** Points every half tile along the axis with the unit track direction at each. */
function sleepers(path: readonly Point[]): Array<readonly [x: number, y: number, ux: number, uy: number]> {
  const result: Array<readonly [number, number, number, number]> = [];
  let carry = 0.25;
  for (let i = 1; i < path.length; i++) {
    const [x0, y0] = path[i - 1]!;
    const [x1, y1] = path[i]!;
    const length = Math.hypot(x1 - x0, y1 - y0);
    if (!length) continue;
    const ux = (x1 - x0) / length;
    const uy = (y1 - y0) / length;
    let s = carry;
    for (; s < length; s += 0.5) result.push([x0 + ux * s, y0 + uy * s, ux, uy]);
    carry = s - length;
  }
  return result;
}

const gravel = [['#7a6f60', 0.62, [0.07, 0.29]], ['#3c352c', 0.5, [0.06, 0.23]], ['#867a69', 0.12, [0.08, 0.37]],
  ['#3f382f', -0.08, [0.07, 0.31]], ['#74695a', -0.46, [0.06, 0.27]], ['#40392f', -0.6, [0.08, 0.33]]] as const;

/** Gravel under the track in the sprite skin: a soft edge on the ground and pebbles up close. */
export function drawRailBed(ctx: CanvasRenderingContext2D, entity: DrawEntity, pxPerTile: number): void {
  const info = entity.railway!;
  if (info.kind !== 'rail' || info.level) return;
  if (!info.path) {
    fillFootprint(ctx, entity, trackColors.ballast);
    return;
  }
  const width = info.trackWidth!;
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(70, 61, 50, 0.45)';
  ctx.lineWidth = width * 1.42;
  strokePath(ctx, info.path);
  ctx.strokeStyle = '#544a3e';
  ctx.lineWidth = width * 1.2;
  strokePath(ctx, info.path);
  if (pxPerTile >= 14) {
    ctx.lineWidth = 0.07;
    for (const [color, offset, dash] of gravel) {
      ctx.strokeStyle = color;
      ctx.setLineDash([...dash]);
      strokePath(ctx, offsetPath(info.path, width * offset * 0.92));
    }
    ctx.setLineDash([]);
  }
  ctx.lineJoin = 'miter';
}

/** Sleepers and rails over the gravel: a separate pass so that a neighbour's gravel does not cover rails at a crossing. */
export function drawRailMetal(ctx: CanvasRenderingContext2D, entity: DrawEntity, pxPerTile: number): void {
  const info = entity.railway!;
  if (info.kind !== 'rail' || !info.path || info.level) return;
  const width = info.trackWidth!;
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';
  if (pxPerTile >= 8) {
    const ties = sleepers(info.path);
    const reach = width * 0.52;
    for (const [color, thickness, shift] of [['#231a12', 0.27, 0.035], ['#5b4330', 0.21, 0], ['#735741', 0.06, -0.05]] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = thickness;
      ctx.beginPath();
      for (const [x, y, ux, uy] of ties) {
        ctx.moveTo(x + uy * reach, y - ux * reach + shift);
        ctx.lineTo(x - uy * reach, y + ux * reach + shift);
      }
      ctx.stroke();
    }
  }
  const rail = Math.max(width / 11, 1 / pxPerTile);
  for (const side of [width * 0.3, -width * 0.3]) {
    const line = offsetPath(info.path, side);
    ctx.strokeStyle = 'rgba(18, 14, 10, 0.7)';
    ctx.lineWidth = rail * 1.7;
    strokePath(ctx, line);
    ctx.strokeStyle = '#8d8a84';
    ctx.lineWidth = rail;
    strokePath(ctx, line);
    if (pxPerTile >= 14) {
      ctx.strokeStyle = '#d6d2c8';
      ctx.lineWidth = rail * 0.38;
      strokePath(ctx, line);
    }
  }
  ctx.lineJoin = 'miter';
}

function drawStockBody(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  stock: NonNullable<RailwayDrawInfo['stock']>, color: string
): void {
  ctx.save();
  ctx.translate(stock.x, stock.y);
  ctx.rotate(stock.orientation * 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fillRect(-stock.width / 2, -stock.length / 2, stock.width, stock.length);
  ctx.restore();
}

/** Signals and rolling stock. A signal is a circle, a chain signal is a diamond, so they are not confused. */
export function drawRailwayObject(ctx: CanvasRenderingContext2D, entity: DrawEntity, pxPerTile: number): void {
  const info = entity.railway!;
  if (info.kind === 'rail') {
    if (info.level && info.path) drawElevatedRail(ctx, info, info.path, pxPerTile);
    return;
  }
  if (info.stock) {
    drawRollingStock(ctx, info.kind, info.stock, pxPerTile);
    return;
  }
  const { tx, ty, width, height } = info.footprint ?? entity;
  const cx = tx + width / 2;
  const cy = ty + height / 2;
  const radius = Math.min(width, height) * 0.4;
  ctx.fillStyle = railwayColor(info.kind);
  ctx.strokeStyle = '#1b2026';
  ctx.lineWidth = Math.min(0.1, Math.max(1 / pxPerTile, radius / 5));
  ctx.beginPath();
  if (info.kind === 'rail-chain-signal') {
    ctx.moveTo(cx, cy - radius);
    ctx.lineTo(cx + radius, cy);
    ctx.lineTo(cx, cy + radius);
    ctx.lineTo(cx - radius, cy);
    ctx.closePath();
  } else {
    ctx.arc(cx, cy, radius * 0.85, 0, 2 * Math.PI);
  }
  ctx.fill();
  ctx.stroke();
}

function drawRollingStock(ctx: CanvasRenderingContext2D, kind: string, stock: NonNullable<RailwayDrawInfo['stock']>, pxPerTile: number): void {
  const { length, width } = stock;
  const color = railwayColor(kind);
  ctx.save();
  try {
    ctx.translate(stock.x, stock.y);
    // After the rotation the front faces −y.
    ctx.rotate(stock.orientation * 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fillRect(-width / 2, -length / 2, width, length);
    ctx.strokeStyle = '#1b2026';
    ctx.lineWidth = Math.max(1 / pxPerTile, width / 16);
    ctx.strokeRect(-width / 2, -length / 2, width, length);
    ctx.fillStyle = '#1b2026';
    if (kind === 'locomotive') {
      // The cab and the wedge at the front show where the locomotive is heading.
      ctx.beginPath();
      ctx.moveTo(-width * 0.4, -length / 2 + width * 0.55);
      ctx.lineTo(0, -length / 2 + width * 0.1);
      ctx.lineTo(width * 0.4, -length / 2 + width * 0.55);
      ctx.closePath();
      ctx.fill();
      ctx.fillRect(-width * 0.3, -length / 2 + width * 0.75, width * 0.6, width * 0.6);
    } else if (kind === 'fluid-wagon') {
      // Tanks along the body.
      const tanks = Math.max(1, Math.round(length / (width * 1.6)));
      const step = length / tanks;
      ctx.strokeStyle = '#1b2026';
      ctx.lineWidth = width / 10;
      for (let i = 0; i < tanks; i++) {
        ctx.beginPath();
        ctx.arc(0, -length / 2 + step * (i + 0.5), Math.min(width, step) * 0.34, 0, 2 * Math.PI);
        ctx.stroke();
      }
    } else {
      // Cargo wagon: hatch covers.
      const hatches = Math.max(1, Math.round(length / width) - 1);
      const step = length / (hatches + 1);
      for (let i = 1; i <= hatches; i++) ctx.fillRect(-width * 0.3, -length / 2 + step * i - width * 0.12, width * 0.6, width * 0.24);
    }
  } finally {
    ctx.restore();
  }
}
