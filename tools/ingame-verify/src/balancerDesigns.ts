import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { balancerLayout, balancers } from '@fbs/data';
import type { BalancerDesign } from '@fbs/data';
import type { BeltTier, BlockPort, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Optional set of 1…9 → 1…9 balancers in the same format as `BalancerDesign`. Third-party designs without a licence do
 * not go into the repository, so the file exists only locally, under `.gitignore`.
 */
export const localBalancersFile = path.resolve('tools/ingame-verify/.work/balancers.json');

export const hasLocalBalancers = existsSync(localBalancersFile);

/** Designs for the stand: the local set, and without it our own from `packages/data`. */
export const standBalancers: readonly BalancerDesign[] = hasLocalBalancers
  ? JSON.parse(readFileSync(localBalancersFile, 'utf8')) as BalancerDesign[]
  : balancers;

/**
 * The layout for the stand. It feeds and measures a belt of its own at every port, and a splitter on the edge has two ports: such
 * a layout gets one more row of belts at both ends.
 */
export function standBalancerLayout(design: BalancerDesign, tier: BeltTier, catalog: IGameDataCatalog, resourceId: string): SpatialBlueprintIR {
  const layout = balancerLayout(design, tier, catalog, resourceId);
  const splitterId = catalog.getSplitterEntityId(tier);
  const ports = layout.ports!;
  const isBelt = ({ tx, ty }: BlockPort) => layout.entities.some((entity) => entity.tx === tx && entity.ty === ty && entity.prototypeId !== splitterId);
  if (ports.every(isBelt)) return layout;
  const moved = ports.map((port): BlockPort => ({ ...port, ty: port.direction === 'in' ? layout.height + 1 : 0 }));
  const leads = moved.map(({ tx, ty }, index): PlacedEntity => ({
    id: layout.entities.length + index + 1, prototypeId: catalog.getBeltEntityId(tier), tx, ty, dir: 'N'
  }));
  return {
    ...layout, height: layout.height + 2, ports: moved, entities: [...layout.entities.map((entity) => ({ ...entity, ty: entity.ty + 1 })), ...leads]
  };
}
