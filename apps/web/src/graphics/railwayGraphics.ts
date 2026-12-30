import type { DatasetCatalog } from '@fbs/data';
import { ELEVATED_SHAPE_SPECS, RAIL_SHAPE_SPECS } from '@fbs/engine';
import type { RailEndSpec, RailShapeSpec } from '@fbs/engine';
import type { RailPieceGraphics, RailPieceKind, RailwayGraphics, RollingStockGraphics } from '@fbs/renderer';
import { catalog } from '../catalog/gameCatalog';

type Point = readonly [number, number];

/** Points on the centre line of a curve: as in the engine's `projectOnRail`. */
const curveSteps = 16;

/** Direction vector of an end in 16 steps; odd directions have a 1:2 slope, as in the engine's `projectOnRail`. */
function headingVector(dir16: number): Point {
  const angle = (dir16 * Math.PI) / 8;
  return [Math.round(2 * Math.sin(angle)), Math.round(-2 * Math.cos(angle))];
}

/**
 * Centre line of a rail in tiles from the top-left tile. The same model as in the engine's `projectOnRail`:
 * a quadratic Bezier curve through both ends with the control point at the intersection of the tangents; parallel tangents give a segment.
 */
export function railCenterLine(spec: Pick<RailShapeSpec, 'ends'>): Point[] {
  const [front, back]: readonly [RailEndSpec, RailEndSpec] = spec.ends;
  const [x0, y0, x2, y2] = [front.dx2 / 2, front.dy2 / 2, back.dx2 / 2, back.dy2 / 2];
  const [ux, uy] = headingVector(front.dir16);
  const [vx, vy] = headingVector(back.dir16);
  const cross = ux * vy - uy * vx;
  if (cross === 0) return [[x0, y0], [x2, y2]];
  const reach = ((x2 - x0) * vy - (y2 - y0) * vx) / cross;
  const [x1, y1] = [x0 + reach * ux, y0 + reach * uy];
  return Array.from({ length: curveSteps + 1 }, (_, i) => {
    const t = i / curveSteps;
    return [
      (1 - t) ** 2 * x0 + 2 * t * (1 - t) * x1 + t * t * x2,
      (1 - t) ** 2 * y0 + 2 * t * (1 - t) * y1 + t * t * y2
    ] as const;
  });
}

const pieceKinds: Readonly<Record<string, RailPieceKind>> = { 'rail-signal': 'rail-signal', 'rail-chain-signal': 'rail-chain-signal' };

/** Railway data for the renderer from the catalog and the engine's rail geometry; built once. */
export function buildRailwayGraphics(source: Pick<DatasetCatalog, 'dataset' | 'getRailway'>): RailwayGraphics {
  const pieces: Record<string, RailPieceGraphics> = {};
  const stock: Record<string, RollingStockGraphics> = {};
  let trackWidth = Infinity;
  for (const entity of source.dataset.railway) {
    const prototype = source.getRailway(entity.id);
    if (!prototype) continue;
    const [[left, top], [right, bottom]] = entity.collisionBox;
    if (prototype.kind === 'rolling-stock') {
      stock[entity.id] = { kind: entity.type, length: bottom - top, width: right - left };
    } else if (prototype.kind === 'rail') {
      trackWidth = Math.min(trackWidth, right - left);
      const directions: RailPieceGraphics['directions'] = Object.fromEntries(RAIL_SHAPE_SPECS
        .filter(({ type }) => type === prototype.type)
        .map((spec) => {
          const size = prototype.footprints?.[spec.direction] ?? spec.footprint;
          return [spec.direction, { width: size.width, height: size.height, path: railCenterLine(spec) }];
        }));
      pieces[entity.id] = { kind: 'rail', directions };
    } else if (prototype.kind === 'signal' && pieceKinds[prototype.type]) {
      pieces[entity.id] = { kind: pieceKinds[prototype.type]!, directions: { ...prototype.footprints } };
    }
  }
  // Ramps and supports exist only in the Space Age set, which the site loads on demand; their IDs match the prototype type.
  for (const spec of ELEVATED_SHAPE_SPECS) {
    const piece = pieces[spec.type] ??= { kind: 'rail', level: spec.type === 'rail-ramp' ? 'ramp' : 'bridge', directions: {} };
    pieces[spec.type] = { ...piece, directions: { ...piece.directions, [spec.direction]: { width: spec.footprint.width, height: spec.footprint.height, path: railCenterLine(spec) } } };
  }
  return { pieces, stock, trackWidth: Number.isFinite(trackWidth) ? trackWidth : 1 };
}

/** Railway data of the application's catalog. */
export const railwayGraphics: RailwayGraphics = buildRailwayGraphics(catalog);
