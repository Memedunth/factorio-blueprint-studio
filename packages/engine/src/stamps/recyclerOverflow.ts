import type { BlockSpec, BuildContext, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec } from '@fbs/ir';
import { beltTransferRate, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, type TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';

interface Work { seconds: number; transfers: number }

/** Expected work until an item and all its descendants disappear. Self-returns form a geometric series. */
export function recyclingWork(catalog: IGameDataCatalog, speed: number) {
  const cache = new Map<string, Work>();
  const visiting = new Set<string>();
  function work(item: string): Work {
    const known = cache.get(item);
    if (known) return known;
    const recipe = catalog.getRecyclingRecipe?.(item);
    if (!recipe || visiting.has(item)) throw new Error(`No terminating recycling chain for ${item}`);
    visiting.add(item);
    let consumed = recipe.ingredients[0]!.amount;
    let transfers = consumed;
    let seconds = recipe.craftTimeSec / speed;
    for (const product of recipe.results) {
      if (product.itemId === item) consumed -= product.amount;
      else {
        const next = work(product.itemId);
        seconds += product.amount * next.seconds;
        transfers += product.amount * next.transfers;
      }
    }
    if (!(consumed > 0)) throw new Error(`Recycling does not consume ${item}`);
    visiting.delete(item);
    const result = { seconds: seconds / consumed, transfers: transfers / consumed };
    cache.set(item, result);
    return result;
  }
  return work;
}

/** The largest ordinary one-tile chest: it holds what a recycler returns. */
export function storageChest(catalog: IGameDataCatalog): EntityPrototype {
  const chest = catalog.listEntities?.().filter((entity) => {
    if (!entity.container || entity.container.logisticMode) return false;
    const footprint = getEntityFootprint(entity, 'N');
    return footprint.width === 1 && footprint.height === 1;
  }).sort((a, b) => b.container!.inventorySize - a.container!.inventorySize)[0];
  if (!chest) throw new Error('No single-tile storage container for recycling');
  return chest;
}

/** What the overflow recyclers of a block are made of, or `undefined` for a block that needs none. */
export function overflowParts(block: BlockSpec, ctx: BuildContext) {
  const { intent, catalog } = ctx;
  const node = block.nodes[0]!;
  if (!intent.options.surfaceId || block.outputs.length < 2
    || catalog.getRecyclingRecipe?.(block.inputs[0]!.itemId)?.id !== node.recipeId) return;
  const machine = catalog.getEntity(node.machineId);
  const chest = storageChest(catalog);
  const laneRate = catalog.getBeltThroughput(intent.options.beltTier) / 2;
  const arm = shortInserters(catalog, laneRate, 1, true).prototype;
  const transfer = Math.min(laneRate, beltTransferRate(arm) * mixedInserterEfficiency);
  const work = recyclingWork(catalog, machine.craftingSpeed!);
  // Each line must be able to discard even its busiest fraction in full.
  const rowsNeeded = Math.max(...block.outputs.map(({ itemId, ratePerSec }) => {
    const { transfers, seconds } = work(itemId);
    return ratePerSec * Math.max(seconds, transfers / transfer);
  }));
  return { machine, chestId: chest.id, arm, rowsNeeded };
}

/**
 * Sorted products leave east. An unfiltered priority splitter passes the entire stream to the port
 * unless it backs up. Its spare outlet feeds an isolated recycler. A chest receives its products
 * and feeds them back with input priority so that intermediate products cannot be crowded out.
 */
export function recyclerOverflow(block: BlockSpec, ctx: BuildContext) {
  const parts = overflowParts(block, ctx);
  if (!parts) return;
  const { intent, catalog } = ctx;
  const { machine, chestId, arm, rowsNeeded } = parts;
  const size = getEntityFootprint(machine, 'W');
  const tier = intent.options.beltTier;
  const belt = catalog.getBeltEntityId(tier);
  const splitter = catalog.getSplitterEntityId(tier);
  const pole = logisticPalette(catalog).pole;
  const pitch = 3 + size.height;
  const width = 6 + size.width;
  const height = 2 + pitch * block.outputs.length;

  function build(grid: TileGrid, x: number, top: number, fraction: number, anchor: PlacedEntity,
    wires: Array<[number, number]>, outputs: PortSpec[], previous: PlacedEntity | undefined) {
    const put = (tx: number, ty: number, dir: PlacedEntity['dir']) => grid.place({ prototypeId: belt, tx, ty, dir });
    const fork = x + 3;
    put(x, top, 'S');
    // Two vertical chains meet at the production row. Reserve the relay tiles here, before routing the next row.
    let last = grid.place({ prototypeId: pole.id, tx: x + 1, ty: top, dir: 'N' });
    wires.push([anchor.id, last.id]);
    if (previous) {
      const relay = grid.place({ prototypeId: pole.id, tx: fork, ty: anchor.ty, dir: 'N' });
      wires.push([previous.id, relay.id], [relay.id, last.id]);
    }
    for (const [index, port] of block.outputs.entries()) {
      const y = top + 2 + index * pitch;
      if (index < block.outputs.length - 1) {
        grid.place({ prototypeId: splitter, tx: x, ty: y - 1, dir: 'S',
          splitterOutputPriority: 'left', splitterFilterItemId: port.itemId });
        for (let dy = 0; dy < pitch - 1; dy++) put(x, y + dy, 'S');
      } else {
        put(x, y - 1, 'S');
        put(x, y, 'E');
      }
      for (let tx = x + 1; tx < x + width; tx++) {
        if (tx === fork) grid.place({ prototypeId: splitter, tx, ty: y, dir: 'E', splitterOutputPriority: 'left' });
        else put(tx, y, 'E');
      }
      outputs.push({ ...port, id: `${port.id}-${y}`, side: 'right', offsetTile: y, laneCount: 1, ratePerSec: port.ratePerSec * fraction });
      put(fork + 1, y + 1, 'E');
      put(fork + 2, y + 1, 'E');
      grid.place({ prototypeId: splitter, tx: fork + 3, ty: y + 1, dir: 'E', splitterInputPriority: 'right' });
      put(fork + 4, y + 1, 'E');
      grid.place({ prototypeId: arm.id, tx: fork + 4, ty: y + 2, dir: 'N' });
      grid.place({ prototypeId: machine.id, tx: fork + 3, ty: y + 3, dir: 'W', overflowRecycler: true });
      // W ejects just west of the bottom-left tile (recycler-probe-2.1.25.json).
      // A single batch can yield several different items. A short full belt can
      // prevent a recipe change, even while the intake arm is waiting with material in reach.
      grid.place({ prototypeId: chestId, tx: fork + 2, ty: y + pitch - 1, dir: 'N' });
      grid.place({ prototypeId: arm.id, tx: fork + 2, ty: y + pitch - 2, dir: 'S' });
      put(fork + 2, y + 2, 'E');
      const next = grid.place({ prototypeId: pole.id, tx: fork + 5, ty: y + 2, dir: 'N' });
      wires.push([last.id, next.id]);
      last = next;
    }
    return last;
  }
  return { rowsNeeded, width, height, build };
}
