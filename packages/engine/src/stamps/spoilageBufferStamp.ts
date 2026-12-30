import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { laneOutputInserters, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { isSpoilageNode } from '../surfaces/spoilage.js';
import { withBlockPorts } from './blockPorts.js';
import { connectPowerRows } from './rowPower.js';

/**
 * One eastbound input and one eastbound output per row. Arms pick up even already-spoiled input,
 * but only finished ore may leave a chest. All output arms drop on the far lane.
 */
export class SpoilageBufferStamp implements IStampStrategy {
  readonly id = 'spoilage-buffer';
  readonly passive = true;

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const [node, other] = block.nodes;
    return node && !other && isSpoilageNode(node, catalog) && block.inputs.length === 1 && block.outputs.length === 1
      && !block.inputs[0]!.isFluid && !block.outputs[0]!.isFluid ? 1 : 0;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const input = block.inputs[0]!;
    const output = block.outputs[0]!;
    const spoilage = catalog.getSpoilage?.(input.itemId);
    const stack = Math.min(catalog.getStackSize?.(input.itemId) ?? 0, catalog.getStackSize?.(output.itemId) ?? 0);
    if (!spoilage || spoilage.resultItemId !== output.itemId || !(stack > 0) || !(spoilage.spoilTimeSec > 0)
      || !(input.ratePerSec > 0) || Math.abs(input.ratePerSec - output.ratePerSec) > 1e-9) {
      throw new Error(`Invalid spoilage data or flow for ${block.id}`);
    }
    const chest = catalog.listEntities?.().filter((entity) => {
      if (!entity.container || entity.container.logisticMode || entity.container.inventorySize < 2) return false;
      const { width, height } = getEntityFootprint(entity, 'N');
      return width === 1 && height === 1;
    }).sort((a, b) => b.container!.inventorySize - a.container!.inventorySize)[0];
    if (!chest) throw new Error('No single-tile storage container for spoilage');

    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const laneRate = catalog.getBeltThroughput(intent.options.beltTier) / 2;
    const rows = Math.max(1, Math.ceil(input.ratePerSec / laneRate - 1e-9));
    const rate = input.ratePerSec / rows;
    // Reserve a slot for a partial stack while a fresh stack matures.
    const inventory = (chest.container!.inventorySize - 1) * stack;
    const storageCount = Math.ceil(rate * spoilage.spoilTimeSec / inventory);
    const feed = shortInserters(catalog, rate, 1);
    const drain = laneOutputInserters(catalog, rate, 1, rate, laneRate);
    const count = Math.max(storageCount, feed.count, drain.count);
    const pole = logisticPalette(catalog).pole;
    const radius = Math.floor(pole.powerSupplyRadius ?? 0);
    const reach = Math.floor(pole.wireReach ?? 0);
    const span = Math.min(2 * radius, reach - 1);
    if (span < 1) throw new Error('Insufficient pole coverage for spoilage');
    const width = count + Math.ceil(count / span);
    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    // Each group leaves one central gap for its pole between the two rows of arms.
    const pitch = 5;
    for (let row = 0; row < rows; row++) {
      const top = row * pitch;
      let previous: PlacedEntity | undefined;
      for (let x = 0; x < width; x++) {
        grid.place({ prototypeId: belt, tx: x, ty: top, dir: 'E' });
        grid.place({ prototypeId: belt, tx: x, ty: top + 4, dir: 'E' });
        const offset = x % (span + 1);
        const groupWidth = Math.min(span + 1, width - x + offset);
        if (offset === Math.floor(groupWidth / 2)) {
          const placed = grid.place({ prototypeId: pole.id, tx: x, ty: top + 2, dir: 'N' });
          if (previous) powerConnections.push([previous.id, placed.id]);
          else rowPoles.push(placed);
          previous = placed;
        } else {
          grid.place({ prototypeId: feed.prototype.id, tx: x, ty: top + 1, dir: 'N' });
          grid.place({ prototypeId: chest.id, tx: x, ty: top + 2, dir: 'N' });
          grid.place({ prototypeId: drain.prototype.id, tx: x, ty: top + 3, dir: 'N', inserterFilterItemId: output.itemId });
        }
      }
      inputs.push({ ...input, id: `${input.id}-${row}`, side: 'left', offsetTile: top, laneCount: 1, ratePerSec: rate });
      outputs.push({ ...output, id: `${output.id}-${row}`, side: 'right', offsetTile: top + 4, laneCount: 1, ratePerSec: rate });
    }
    connectPowerRows(grid, rowPoles, reach, powerConnections);
    return withBlockPorts({
      id: block.id, label: block.label, width, height: rows * pitch, entities: [...grid.getEntities()],
      inputs, outputs, powerConnections,
      description: `${input.itemId} → ${output.itemId}. Allow ${spoilage.spoilTimeSec} s for fresh input to spoil.`
    }, catalog);
  }
}
