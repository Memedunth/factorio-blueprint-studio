import { buildingFootprints, landfillTiles } from '@fbs/data';
import { checkSitePlacement, siteLayout, snapSiteCorner, turnSiteBlueprint } from '@fbs/engine';
import type { SiteBlueprintDTO, SiteGrid, SiteLayout, SitePiece, SiteReport, SiteTerrain } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import type { SavedPiece } from './siteStore';

const landfill: ReadonlySet<string> = new Set(landfillTiles);

/** Blueprint layouts: one blueprint is computed once per rotation. */
export class SiteLayouts {
  private readonly known = new WeakMap<SiteBlueprintDTO, Array<{ blueprint: SiteBlueprintDTO; layout: SiteLayout } | undefined>>();

  constructor(private readonly catalog: IGameDataCatalog) {}

  of({ blueprint, turns, id, label }: Pick<SavedPiece, 'blueprint' | 'turns' | 'id' | 'label'>): { blueprint: SiteBlueprintDTO; layout: SiteLayout } {
    let turned = this.known.get(blueprint);
    if (!turned) this.known.set(blueprint, turned = []);
    return turned[turns] ??= (() => {
      const own = turnSiteBlueprint(blueprint, turns);
      return { blueprint: own, layout: siteLayout(own, { catalog: this.catalog, footprints: buildingFootprints }, id, label) };
    })();
  }
}

interface CheckedPiece extends SitePiece { readonly id: string }

const overlap = (a: SitePiece, b: SitePiece) => a.x < b.x + b.layout.spatial.width && b.x < a.x + a.layout.spatial.width
  && a.y < b.y + b.layout.spatial.height && b.y < a.y + a.layout.spatial.height;

/** Block checks: only the block in which something changed is recomputed, so dragging stays smooth. */
export class SiteChecks {
  private known = new Map<string, { piece: SitePiece; near: readonly SitePiece[]; tiles: number; report: SiteReport }>();

  /** `tiles` grows when new map data arrives: a block part of which was unknown is checked again. */
  run(pieces: readonly CheckedPiece[], base: SitePiece | undefined, terrain: SiteTerrain, tiles: number): Map<string, SiteReport> {
    const next: typeof this.known = new Map();
    const same = (a: SitePiece, b: SitePiece) => a.layout === b.layout && a.x === b.x && a.y === b.y;
    for (const piece of pieces) {
      const near = [...(base ? [base] : []), ...pieces.filter(({ id }) => id !== piece.id)].filter((other) => overlap(piece, other));
      const before = this.known.get(piece.id);
      const isFresh = before && same(before.piece, piece) && before.near.length === near.length && before.near.every((other, i) => same(other, near[i]!))
        && (!before.report.unchecked || before.tiles === tiles);
      next.set(piece.id, isFresh ? before : { piece, near, tiles, report: checkSitePlacement(piece, near, terrain, landfill) });
    }
    this.known = next;
    return new Map([...next].map(([id, { report }]) => [id, report]));
  }

  /** The map changed: previous checks are worth nothing. */
  clear(): void {
    this.known.clear();
  }
}

/**
 * The place nearest to the wanted one where the blueprint fits: first neighbouring cells of its grid, then wider circles.
 * Without such a place nearby, the player will move the block: then the nearest free land for one that only lacks its shore,
 * or the wanted place.
 */
export function freeCorner(layout: SiteLayout, wish: { x: number; y: number }, others: readonly SitePiece[], terrain: SiteTerrain): { x: number; y: number } {
  const grid = snapGrid('auto', layout);
  const { width, height } = layout.spatial;
  const [stepX, stepY] = grid ? [grid.width, grid.height] : [Math.max(8, Math.ceil(width / 2)), Math.max(8, Math.ceil(height / 2))];
  const tried = Array.from({ length: 81 }, (_, i) => ({ dx: (i % 9 - 4) * stepX, dy: (Math.floor(i / 9) - 4) * stepY }))
    .sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy));
  let onLand: { x: number; y: number } | undefined;
  for (const { dx, dy } of tried) {
    const at = snapSiteCorner(wish.x + dx, wish.y + dy, layout, grid);
    const piece = { layout, ...at };
    const { blocked, shared } = checkSitePlacement(piece, others.filter((other) => overlap(piece, other)), terrain, landfill);
    // Shared poles on a boundary are good, while an exact copy on its original adds nothing.
    if (shared * 2 >= layout.solid.size) continue;
    if (!blocked.length) return at;
    if (blocked.every(({ problem }) => problem === 'needs-water')) onLand ??= at;
  }
  return onLand ?? snapSiteCorner(wish.x, wish.y, layout, grid);
}

/** `auto` — the blueprint's own grid (city block), and without it a tile. */
export const snapModes = ['auto', 'tile', 'chunk'] as const;
export type SnapMode = typeof snapModes[number];

export function snapGrid(mode: SnapMode, layout: SiteLayout | undefined): SiteGrid | undefined {
  if (mode === 'chunk') return { width: 32, height: 32, at: { x: 0, y: 0 } };
  const grid = mode === 'auto' ? layout?.grid : undefined;
  return grid && { width: grid.width, height: grid.height, at: grid.at ?? { x: 0, y: 0 } };
}
