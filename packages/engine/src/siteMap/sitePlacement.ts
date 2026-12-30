import { siteCell } from './siteLayout.js';
import type { SiteBody, SiteLayout } from './siteLayout.js';

/** What the map has on a tile, as bits. A well is a separate spot of oil, brine or gas; ore covers its patch. */
export const SITE_TERRAIN = { wet: 1, cliff: 2, trees: 4, ore: 8, well: 16 } as const;

/** Bits of a tile of the map; `undefined` while that part of the map is not generated yet. */
export type SiteTerrain = (x: number, y: number) => number | undefined;

/** A layout with its corner on a tile of the map. */
export interface SitePiece {
  readonly layout: SiteLayout;
  readonly x: number;
  readonly y: number;
}

export type SiteProblem = 'on-water' | 'on-cliff' | 'occupied' | 'needs-water';

export interface SiteReport {
  readonly blocked: ReadonlyArray<{ readonly x: number; readonly y: number; readonly problem: SiteProblem }>;
  /** Tiles with trees to fell. */
  readonly trees: number;
  /** Tiles where the very same building already stands: blocks of a grid share the poles and rails of their border. */
  readonly shared: number;
  /** Tiles of ore and wells that end up under a building, not counting drills. */
  readonly ore: number;
  /** Tiles the map did not know yet. */
  readonly unchecked: number;
}

const sameBody = (a: SiteBody, at: SitePiece, b: SiteBody, bt: SitePiece) => a.name === b.name && a.direction === b.direction
  && a.tx + at.x === b.tx + bt.x && a.ty + at.y === b.ty + bt.y;

const overlaps = (a: SitePiece, b: SitePiece) => a.x < b.x + b.layout.spatial.width && b.x < a.x + a.layout.spatial.width
  && a.y < b.y + b.layout.spatial.height && b.y < a.y + a.layout.spatial.height;

/**
 * Whether the game would build `piece` where it is. `others` are the base and the other pieces; a building that stands
 * there already, the same and turned the same way, is no obstacle. `landfill` names the tiles that go on water.
 */
export function checkSitePlacement(piece: SitePiece, others: readonly SitePiece[], terrain: SiteTerrain, landfill: ReadonlySet<string>): SiteReport {
  const blocked: Array<{ x: number; y: number; problem: SiteProblem }> = [];
  let trees = 0;
  let ore = 0;
  let unchecked = 0;
  let shared = 0;
  const near = others.filter((other) => overlaps(piece, other));
  const { layout } = piece;
  const filled = (x: number, y: number) => landfill.has(layout.floor.get(siteCell(x - piece.x, y - piece.y)) ?? '')
    || near.some((other) => other.layout.floor.has(siteCell(x - other.x, y - other.y)));

  const visit = (tx: number, ty: number, body?: SiteBody) => {
    const x = tx + piece.x;
    const y = ty + piece.y;
    for (const other of near) {
      const cell = siteCell(x - other.x, y - other.y);
      const there = other.layout.solid.get(cell);
      if ((there && !(body && sameBody(body, piece, there, other))) || (body && other.layout.track.has(cell))) {
        blocked.push({ x, y, problem: 'occupied' });
        return;
      }
      if (there) shared++;
    }
    const bits = terrain(x, y);
    if (bits === undefined) {
      unchecked++;
      return;
    }
    if (bits & SITE_TERRAIN.wet && !body?.intake && !filled(x, y)) blocked.push({ x, y, problem: 'on-water' });
    else if (bits & SITE_TERRAIN.cliff) blocked.push({ x, y, problem: 'on-cliff' });
    if (bits & SITE_TERRAIN.trees) trees++;
    if (bits & (SITE_TERRAIN.ore | SITE_TERRAIN.well) && !body?.mining) ore++;
  };

  const taken = new Set<number>();
  for (const body of layout.bodies) {
    for (let dy = 0; dy < body.height; dy++) {
      for (let dx = 0; dx < body.width; dx++) {
        const cell = siteCell(body.tx + dx, body.ty + dy);
        if (taken.has(cell)) continue;
        taken.add(cell);
        visit(body.tx + dx, body.ty + dy, body);
      }
    }
    if (body.intake) {
      const x = body.intake.x + piece.x;
      const y = body.intake.y + piece.y;
      const bits = terrain(x, y);
      if (bits !== undefined && (!(bits & SITE_TERRAIN.wet) || filled(x, y))) blocked.push({ x: body.tx + piece.x, y: body.ty + piece.y, problem: 'needs-water' });
    }
  }
  for (const cell of layout.track) {
    if (taken.has(cell)) continue;
    taken.add(cell);
    const [x, y] = cellTile(cell);
    visit(x, y);
  }
  // Concrete alone still needs land below it.
  for (const [cell, name] of layout.floor) {
    if (taken.has(cell) || landfill.has(name)) continue;
    const [x, y] = [cellTile(cell)[0] + piece.x, cellTile(cell)[1] + piece.y];
    if ((terrain(x, y) ?? 0) & SITE_TERRAIN.wet && !filled(x, y)) blocked.push({ x, y, problem: 'on-water' });
  }
  return { blocked, trees, ore, unchecked, shared };
}

const SPAN = 2 ** 26;
const cellTile = (cell: number): [number, number] => [Math.floor(cell / SPAN) - SPAN / 2, cell % SPAN - SPAN / 2];

/** A grid of the map: its lines pass through `at`. */
export interface SiteGrid {
  readonly width: number;
  readonly height: number;
  readonly at: { readonly x: number; readonly y: number };
}

function nearest(value: number, size: number, at: number, parity: number | undefined): number {
  const first = Math.round((value - at) / size);
  for (let step = 0; step <= 2; step++) {
    for (const k of step ? [first + step, first - step] : [first]) {
      const found = at + k * size;
      if (parity === undefined || (((found - parity) % 2) + 2) % 2 === 0) return found;
    }
  }
  // The grid never meets the track: keep the rails on theirs.
  return 2 * Math.round((value - parity!) / 2) + parity!;
}

/** The nearest corner on the grid that also keeps track on its grid of two tiles. */
export function snapSiteCorner(x: number, y: number, { parity }: Pick<SiteLayout, 'parity'>, grid?: SiteGrid): { x: number; y: number } {
  const { width, height, at } = grid ?? { width: 1, height: 1, at: { x: 0, y: 0 } };
  return { x: nearest(x, width, at.x, parity?.x), y: nearest(y, height, at.y, parity?.y) };
}
