import type { BuildContext, PlacedEntity } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { connectPoles } from './rowPower.js';

/** With feed and power still available the culture can keep growing through one blocked output window. */
export const reserveSeconds = 600;

export function bufferCatalystOverflow(bp: WiredBlueprint, { catalog, intent }: BuildContext): WiredBlueprint {
  const chest = catalog.listEntities?.().filter((entity) => {
    if (!entity.container || entity.container.logisticMode) return false;
    const size = getEntityFootprint(entity, 'N');
    return size.width === 1 && size.height === 1;
  }).sort((a, b) => b.container!.inventorySize - a.container!.inventorySize)[0];
  if (!chest || !catalog.getStackSize) return bp;
  const slots = chest.container!.inventorySize - 1;
  const tier = intent.options.beltTier;
  const belt = catalog.getBeltEntityId(tier);
  const splitter = catalog.getSplitterEntityId(tier);
  const pole = logisticPalette(catalog).pole;
  const x = bp.width;
  const rows = bp.outputs.map((port) => {
    const result = catalog.getSpoilage?.(port.itemId)?.resultItemId;
    const stack = Math.min(catalog.getStackSize?.(port.itemId) ?? 0, result ? catalog.getStackSize?.(result) ?? 0 : 0);
    const arm = shortInserters(catalog, port.ratePerSec, 1, true);
    const count = Math.max(arm.count, Math.ceil(reserveSeconds * port.ratePerSec / (slots * stack)));
    return { y: port.offsetTile!, arm: arm.prototype.id, count };
  });
  const count = Math.max(...rows.map((row) => row.count));
  if (!(count > 0) || count > 2 * Math.floor(pole.powerSupplyRadius ?? 0)) return bp;
  const grid = new TileGrid(catalog);
  for (const entity of bp.entities) grid.place(entity);
  const wires: Array<[number, number]> = [];
  const anchors = bp.entities.filter(({ prototypeId }) => prototypeId === pole.id);
  if (!anchors.length) return bp;
  const links: [PlacedEntity, PlacedEntity][] = [];
  for (const { y, arm } of rows) {
    const place = (entity: Omit<PlacedEntity, 'id'>) => {
      if (!grid.canPlace(entity.prototypeId, entity.tx, entity.ty, entity.dir)) throw new Error('No room for overflow');
      return grid.place(entity);
    };
    place({ prototypeId: splitter, tx: x, ty: y, dir: 'E', splitterOutputPriority: 'left' });
    for (let i = 0; i <= count; i++) {
      const tx = x + 1 + i;
      place({ prototypeId: belt, tx, ty: y, dir: 'E' });
      place({ prototypeId: belt, tx, ty: y + 1, dir: 'E' });
      if (i === Math.floor(count / 2)) {
        const post = place({ prototypeId: pole.id, tx, ty: y + 2, dir: 'N' });
        const distance = (p: PlacedEntity) => (p.tx - tx) ** 2 + (p.ty - post.ty) ** 2;
        const nearest = anchors.reduce((a, b) => distance(a) <= distance(b) ? a : b);
        links.push([nearest, post]);
      } else {
        place({ prototypeId: arm, tx, ty: y + 2, dir: 'N' });
        place({ prototypeId: chest.id, tx, ty: y + 3, dir: 'N' });
      }
    }
  }
  for (const [from, to] of links) connectPoles(grid, from, to, Math.floor(pole.wireReach ?? 0), wires);
  return {
    ...bp, width: grid.getBounds().width, height: grid.getBounds().height, entities: [...grid.getEntities()],
    powerConnections: [...bp.powerConnections ?? [], ...wires]
  };
}
