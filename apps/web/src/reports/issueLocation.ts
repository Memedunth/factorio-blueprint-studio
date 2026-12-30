import type { CompactBlueprint } from '@fbs/engine';
import type { SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { FocusTarget } from '@fbs/renderer';

export interface DrawingLocation {
  layoutId: string;
  /** Where to point the camera; absent — show the whole blueprint. */
  target?: FocusTarget;
}

function composition(layout: SpatialBlueprintIR): CompactBlueprint['composition'] | undefined {
  return 'composition' in layout ? (layout as CompactBlueprint).composition : undefined;
}

const hasPlace = ({ tile, entityIds }: ValidationIssue) => Boolean(tile || entityIds?.length);

/**
 * Blueprint and place on it for a diagnostic. A check of a modular book block gives that blueprint's coordinates.
 * In a single factory or bus the check runs per block with their local tiles while entity IDs are already shared,
 * so the tile is shifted by the block's position from `composition`, and without a place the whole block is highlighted.
 */
export function issueLocation(issue: ValidationIssue, layouts: readonly SpatialBlueprintIR[]): DrawingLocation | undefined {
  const own = layouts.find(({ id }) => id === issue.blockId) ?? (issue.blockId ? undefined : layouts.length === 1 ? layouts[0] : undefined);
  if (own) {
    return { layoutId: own.id, ...(hasPlace(issue) && { target: {
      ...(issue.tile && { tile: issue.tile }), ...(issue.entityIds?.length && { entityIds: issue.entityIds }) } }) };
  }
  for (const layout of layouts) {
    const block = composition(layout)?.blocks.find(({ id }) => id === issue.blockId);
    if (!block) continue;
    const target: FocusTarget = hasPlace(issue)
      ? { ...(issue.tile && { tile: { tx: issue.tile.tx + block.tx, ty: issue.tile.ty + block.ty } }),
        ...(issue.entityIds?.length && { entityIds: issue.entityIds }) }
      : { area: { tx: block.tx, ty: block.ty, width: block.width, height: block.height } };
    return { layoutId: layout.id, target };
  }
  return undefined;
}

/** Area of a plan block within a single blueprint (for a build order step). */
export function blockArea(blockId: string, layout: SpatialBlueprintIR | undefined): FocusTarget | undefined {
  const block = layout && composition(layout)?.blocks.find(({ id }) => id === blockId);
  return block ? { area: { tx: block.tx, ty: block.ty, width: block.width, height: block.height } } : undefined;
}
