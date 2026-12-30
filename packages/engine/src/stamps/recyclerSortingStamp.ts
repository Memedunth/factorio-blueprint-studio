import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { laneOutputInserters, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { withBlockPorts } from './blockPorts.js';
import { machineKind } from './machineCapabilities.js';
import { connectPowerRows } from './rowPower.js';
import { overflowParts, recyclerOverflow } from './recyclerOverflow.js';

const epsilon = 1e-9;
const maxMachinesPerRow = 12;
/**
 * At most this many times the block's whole machines (and 12 more), when the arms of fewer cannot carry its flow: recycling
 * takes 1/16 or less of the item's own craft time, so the arms of a recycler, not its speed, set the machine count.
 */
const maxMachineFactor = 8;

type Arms = ReturnType<typeof shortInserters>;

/**
 * Machines, rows and arms of the block. Rates are the block's planned rates shared evenly by its machines (a recycler
 * at full speed would take far more than the plan sends it). When the arms of `ceilMachineCount` machines cannot carry
 * a machine's share, the block takes more machines, each making its part of the block.
 */
function planMachines(ceil: number, inputRate: number, outputRate: number, slots: number, beltRate: number, laneRate: number,
  catalog: BuildContext['catalog'], blockId: string, disposalRows = 0): { machines: number; rowCount: number; rowSize: number; inArms: Arms; outArms: Arms } {
  let reason = `Belt throughput cannot support block ${blockId}`;
  const minimum = Math.max(ceil, Math.ceil(disposalRows - epsilon));
  for (let machines = minimum; machines <= minimum * maxMachineFactor + 12; machines++) {
    const inShare = inputRate / machines;
    const outShare = outputRate / machines;
    // The input belt carries both lanes; every product rides the far lane of the collecting belt until it is sorted.
    const rowLimit = Math.floor(Math.min(maxMachinesPerRow, beltRate / inShare, laneRate / outShare,
      disposalRows > 0 ? machines / disposalRows : Infinity) + epsilon);
    if (rowLimit < 1) continue;
    const rowCount = Math.ceil(machines / rowLimit);
    const rowSize = Math.ceil(machines / rowCount);
    const inArms = shortInserters(catalog, inShare, slots);
    if (inArms.count > slots) {
      reason = `Ingredient inserters cannot keep up in ${blockId}`;
      continue;
    }
    const outArms = laneOutputInserters(catalog, outShare, slots, rowSize * outShare, laneRate);
    if (outArms.count > slots) {
      reason = `Output inserters cannot keep up in ${blockId}`;
      continue;
    }
    return { machines, rowCount, rowSize, inArms, outArms };
  }
  throw new Error(reason);
}

/**
 * A row of recyclers with product sorting (Space Age `recycler` and `scrap-recycling`: 1 input -> up to 12 products).
 *
 * The machine is a furnace (prototype type `furnace`, the recipe is chosen by the input item) without fluid boxes with
 * one solid input and several solid products, or a furnace with a non-square footprint. The machine row stands under one
 * input belt; output inserters put all products onto the far lane of a collecting belt under the row, and a chain of
 * filtered splitters at its end takes each product to a separate row and a separate output port. The mixed lane gives
 * nothing to a consumer before sorting, so `LANE_MIX` does not affect it.
 *
 * There are no belts or chests next to the main machines, so inserters take the output. In a request with a surface each
 * fraction has a priority output and its own loop for recycling the surplus again (recyclerOverflow).
 *
 * The footprints of machine, belt, splitter and pole, rates and throughput come from the catalog; the row knows no
 * prototype IDs.
 */
export class RecyclerSortingStamp implements IStampStrategy {
  readonly id = 'recycler-sorting';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const [node, ...rest] = block.nodes;
    if (!node || rest.length || (node.beaconCount ?? 0) > 0) return 0;
    const machine = catalog.getEntity(node.machineId);
    if (machineKind(machine, catalog) !== 'furnace' || machine.fluidBoxes?.length) return 0;
    if ([...block.inputs, ...block.outputs].some((port) => port.isFluid)) return 0;
    if (block.inputs.length !== 1 || block.outputs.length < 1) return 0;
    // Vanilla furnaces are square and have one product: `SmelterStamp` builds them.
    if (block.outputs.length < 2 && machine.baseWidth === machine.baseHeight) return 0;
    return 1;
  }

  /** Rows of machines, each with its own overflow recyclers, that this block takes. */
  rows(block: BlockSpec, ctx: BuildContext): number {
    return this.plan(block, ctx, overflowParts(block, ctx)?.rowsNeeded).rowCount;
  }

  private plan(block: BlockSpec, { catalog, intent }: BuildContext, disposalRows?: number) {
    const node = block.nodes[0]!;
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    return planMachines(node.ceilMachineCount, block.inputs[0]!.ratePerSec, block.outputs.reduce((sum, port) => sum + port.ratePerSec, 0),
      getEntityFootprint(catalog.getEntity(node.machineId), 'N').width, beltRate, beltRate / 2, catalog, block.id, disposalRows);
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    const input = block.inputs[0]!;
    const products = [...block.outputs];
    const machine = getEntityFootprint(catalog.getEntity(node.machineId), 'N');

    const { beltTier } = intent.options;
    const belt = catalog.getBeltEntityId(beltTier);
    const splitterId = catalog.getSplitterEntityId(beltTier);
    const splitter = getEntityFootprint(catalog.getEntity(splitterId), 'E');
    const pole = logisticPalette(catalog).pole;
    const poleRadius = Math.floor(pole.powerSupplyRadius ?? 0);
    const wireReach = Math.floor(pole.wireReach ?? 0);

    const overflow = recyclerOverflow(block, { catalog, intent });
    const { machines, rowCount, rowSize, inArms, outArms } = this.plan(block, { catalog, intent }, overflow?.rowsNeeded);

    // Row: input belt, input arms, machines, output arms, collecting belt. The sorted rows continue east of the row.
    const machineTop = 2;
    const outArmY = machineTop + machine.height;
    const collectY = outArmY + 1;
    const rowPitch = overflow ? collectY + overflow.height : Math.max(collectY + 1, products.length);
    // A pole in a gap column between machines feeds both arm rows of its neighbours.
    const poleY = Math.max(machineTop, outArmY - poleRadius);
    if (poleY - poleRadius > machineTop - 1 || poleY > outArmY - 1) {
      throw new Error(`Poles cannot cover the arms of ${block.id}`);
    }
    const pitch = machine.width + 1;
    const machineX = (index: number) => index * pitch;
    const sorterX = (index: number) => machineX(rowSize - 1) + machine.width + 1 + index * (splitter.width + 1);
    const sorters = products.length - 1;
    const width = overflow ? sorterX(0) + overflow.width : sorterX(Math.max(0, sorters)) + (sorters > 0 ? 0 : 1);
    const height = (rowCount - 1) * rowPitch + collectY + (overflow?.height ?? products.length);

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) => grid.place({ prototypeId, tx, ty, dir });

    let overflowPole: PlacedEntity | undefined;
    for (let row = 0; row < rowCount; row++) {
      const count = Math.floor(machines / rowCount) + Number(row < machines % rowCount);
      const fraction = count / machines;
      const top = row * rowPitch;
      const xs = Array.from({ length: count }, (_, index) => machineX(index));

      let lastPole: PlacedEntity | undefined;
      let covered = -Infinity;
      for (const [index, tx] of xs.entries()) {
        grid.place({ prototypeId: node.machineId, tx, ty: top + machineTop, dir: 'N', ...(node.items && { items: node.items }) });
        for (let dx = 0; dx < inArms.count; dx++) put(inArms.prototype.id, tx + dx, top + machineTop - 1, 'N');
        for (let dx = 0; dx < outArms.count; dx++) put(outArms.prototype.id, tx + dx, top + outArmY, 'N');
        if (tx + machine.width - 1 <= covered) continue;
        // The farthest gap column east of this machine whose pole still reaches the machine's first column.
        const gap = xs.slice(index).map((x) => x + machine.width).filter((column) => column - poleRadius <= tx).at(-1);
        if (gap === undefined) throw new Error(`Poles cannot cover the machines of ${block.id}`);
        const placed = put(pole.id, gap, top + poleY, 'N');
        if (lastPole) {
          if (placed.tx - lastPole.tx > wireReach) throw new Error(`Poles of ${block.id} are out of wire reach`);
          powerConnections.push([lastPole.id, placed.id]);
        } else {
          rowPoles.push(placed);
        }
        lastPole = placed;
        covered = gap + poleRadius;
      }

      const inY = top;
      for (let x = 0; x <= xs.at(-1)! + inArms.count - 1; x++) put(belt, x, inY, 'E');
      inputs.push({ ...input, id: `${input.id}-${inY}`, side: 'left', offsetTile: inY, laneCount: 1, ratePerSec: input.ratePerSec * fraction });

      // Sorter n (an east-facing splitter spans two belt rows) sends product n north onto its own row and the rest one
      // row south into sorter n + 1.
      const outY = top + collectY;
      for (let x = 0; x < sorterX(0); x++) put(belt, x, outY, 'E');
      if (overflow) {
        overflowPole = overflow.build(grid, sorterX(0), outY, fraction, lastPole!, powerConnections, outputs, overflowPole);
        continue;
      }
      for (let index = 0; index < sorters; index++) {
        grid.place({
          prototypeId: splitterId, tx: sorterX(index), ty: outY + index, dir: 'E',
          splitterOutputPriority: 'left', splitterFilterItemId: products[index]!.itemId
        });
      }
      for (const [index, port] of products.entries()) {
        const y = outY + index;
        const from = index === 0 ? sorterX(0) : sorterX(index - 1) + splitter.width;
        for (let x = from; x < width; x++) {
          if (index < sorters && x >= sorterX(index) && x < sorterX(index) + splitter.width) continue;
          if (grid.canPlace(belt, x, y, 'E')) put(belt, x, y, 'E');
        }
        outputs.push({ ...port, id: `${port.id}-${y}`, side: 'right', offsetTile: y, laneCount: 1, ratePerSec: port.ratePerSec * fraction });
      }
    }

    if (!overflow) connectPowerRows(grid, rowPoles, wireReach, powerConnections);
    return withBlockPorts({
      id: block.id, label: block.label, width, height, entities: [...grid.getEntities()], inputs, outputs, powerConnections,
      ...(overflow && { description: 'Outputs have priority. Blocked products are recycled until consumed.' })
    }, catalog);
  }
}
