import type { BlockSpec, BuildContext, CardinalDir, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { busyLaneShare, busyLaneTransferRate, inserterCount } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { withBlockPorts } from './blockPorts.js';
import { findHeatingTower, findHeatPipe, heatingKit } from './heatedRow.js';
import { overflowParts } from './recyclerOverflow.js';
import { RecyclerSortingStamp } from './recyclerSortingStamp.js';
import { connectPoles } from './rowPower.js';

const maxMachinesPerRow = 12;
/** As in `RecyclerSortingStamp`: the arms of a recycler, not its speed, set the machine count. */
const maxMachineFactor = 8;
/** Row of the machines below the top of a row: belt, heat, long arms. */
const machineTop = 3;

/**
 * Scrap recycling on a surface with `requiresHeating` (Aquilo): the flow of `RecyclerSortingStamp` with its overflow
 * recyclers, on tiles that leave room for heat pipes.
 *
 * The row of recyclers follows the heated row: long arms reach over a heat row to the belts on either side. The mixed
 * belt then runs down a column of filter splitters. A heat pipe follows that column on its west side; under the column
 * and under every product belt one pipe passes a short tunnel, so all lines hang on one heat network and no tile is
 * farther than a line's width from it. The heating tower stands in the free corner under the machines.
 *
 * One product line, with the column at x and the splitter that lets the surplus out at x + 3:
 *
 *     +v>>S>+>>>>>     product port; the tunnel passes the heat of the line above
 *     +v.+Sv+++++.     the surplus turns down
 *     +++++>>>S>++     and east into the splitter that lets returned items in first
 *     +v..+++>SIP+     arm into the overflow recycler
 *     +v....+IFFFF     arm out of its chest
 *     +SS...+CFFFF
 */
export class HeatedRecyclerStamp implements IStampStrategy {
  readonly id = 'heated-recycler-sorting';
  private readonly unheated = new RecyclerSortingStamp();

  score(block: BlockSpec, ctx: BuildContext): number {
    const { catalog } = ctx;
    if (!surfaceScopeOf(catalog)?.surface.requiresHeating || !findHeatingTower(catalog) || !findHeatPipe(catalog)) return 0;
    if (!(this.unheated.score(block, ctx) > 0) || !overflowParts(block, ctx)) return 0;
    return getEntityFootprint(catalog.getEntity(block.nodes[0]!.machineId), 'W').width >= 4 ? 2 : 0;
  }

  /** Rows of machines, each with its own overflow recyclers, that this block takes. */
  rows(block: BlockSpec, ctx: BuildContext): number {
    const { machine, rowsNeeded } = overflowParts(block, ctx)!;
    return this.size(block, ctx, rowsNeeded, getEntityFootprint(machine, 'N').width).rowCount;
  }

  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const { catalog, intent } = ctx;
    const { tower, heat, fuel, burn, long, feedArm, primer } = heatingKit(ctx);
    const { machine, chestId, arm, rowsNeeded } = overflowParts(block, ctx)!;
    const node = block.nodes[0]!;
    const input = block.inputs[0]!;
    const body = getEntityFootprint(tower, 'N');
    const upright = getEntityFootprint(machine, 'N');
    const lying = getEntityFootprint(machine, 'W');
    const { beltTier } = intent.options;
    const [belt, tunnel, splitter] = [catalog.getBeltEntityId(beltTier), catalog.getUndergroundBeltEntityId(beltTier), catalog.getSplitterEntityId(beltTier)];
    const { pole } = logisticPalette(catalog);
    const poleReach = Math.floor(pole.powerSupplyRadius ?? 0);

    const { machines, rowCount, rowSize, inArms, outArms } = this.size(block, ctx, rowsNeeded, upright.width);
    // The first column joins the two heat rows of the machines to the tower below them.
    const entry = 1;
    const pitch = upright.width + 1;
    const armY = machineTop + upright.height;
    const collectY = armY + 2;
    const poleY = armY - poleReach;
    if (poleY > machineTop - 1 + poleReach || poleY < machineTop || upright.width > poleReach) throw new Error(`Poles cannot cover the arms of ${block.id}`);
    /** Column of the sorting splitters: past the machines, and with room for the tower, its arm and its fuel belt. */
    const x = Math.max(entry + rowSize * pitch, body.width + 3);
    const fork = x + 3;
    const link = fork + 2;
    const recyclerX = fork + 4;
    const width = recyclerX + lying.width;
    const linePitch = 4 + lying.height;
    const rowHeight = collectY + 2 + linePitch * block.outputs.length;

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const heated = new Set<string>();
    const warm = (tx: number, ty: number) => {
      const key = `${tx},${ty}`;
      if (heated.has(key)) return;
      heated.add(key);
      grid.place({ prototypeId: heat.id, tx, ty, dir: 'N' });
    };
    const warmRow = (from: number, to: number, ty: number) => { for (let tx = from; tx <= to; tx++) warm(tx, ty); };
    const warmColumn = (tx: number, from: number, to: number) => { for (let ty = from; ty <= to; ty++) warm(tx, ty); };
    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir = 'N') => grid.place({ prototypeId, tx, ty, dir });
    const run = (from: number, to: number, ty: number) => { for (let tx = from; tx <= to; tx++) put(belt, tx, ty, 'E'); };
    /** A tunnel of one tile with a heat pipe over it. */
    const pass = (tx: number, ty: number, dir: 'E' | 'S') => {
      const [dx, dy] = dir === 'E' ? [1, 0] : [0, 1];
      grid.place({ prototypeId: tunnel, tx: tx - dx, ty: ty - dy, dir, undergroundType: 'input' });
      grid.place({ prototypeId: tunnel, tx: tx + dx, ty: ty + dy, dir, undergroundType: 'output' });
      warm(tx, ty);
    };
    const wire = (from: PlacedEntity, to: PlacedEntity) => connectPoles(grid, from, to, Math.floor(pole.wireReach ?? 0), powerConnections);

    let previous: PlacedEntity | undefined;
    for (let row = 0; row < rowCount; row++) {
      const count = Math.floor(machines / rowCount) + Number(row < machines % rowCount);
      const fraction = count / machines;
      const top = row * rowHeight;
      const xs = Array.from({ length: count }, (_, index) => entry + index * pitch);
      const last = xs.at(-1)!;

      run(0, last + inArms - 1, top);
      inputs.push({ ...input, id: `${input.id}-${top}`, side: 'left', offsetTile: top, laneCount: 1, ratePerSec: input.ratePerSec * fraction });
      warmRow(0, last + upright.width, top + 1);
      let chain: PlacedEntity | undefined;
      for (const tx of xs) {
        grid.place({ prototypeId: node.machineId, tx, ty: top + machineTop, dir: 'N', ...(node.items && { items: node.items }) });
        for (let dx = 0; dx < inArms; dx++) put(long.id, tx + dx, top + machineTop - 1);
        for (let dx = 0; dx < outArms; dx++) put(long.id, tx + dx, top + armY);
        // The machine is two tiles from the heat row: a tooth beside its corner reaches it.
        warm(tx + upright.width, top + machineTop - 1);
        const next = put(pole.id, tx + upright.width, top + poleY);
        if (chain) wire(chain, next);
        chain = next;
      }
      const machinePole = chain!;

      // The collecting belt turns down into the splitters; heat goes around the turn to the product lines.
      const collect = top + collectY;
      run(entry, x - 1, collect);
      put(belt, x, collect, 'S');
      warmRow(0, x + 2, collect - 1);
      warmColumn(x + 2, collect, collect + 1);
      warmRow(x + 2, link, collect + 1);
      warmColumn(0, top + machineTop - 1, collect + 1);
      warmRow(0, x - 1, collect + 1);

      // The tower stands against the heat column. Its fuel comes from the west over a row of its own heat.
      const towerX = x - 1 - body.width;
      const towerY = collect + 3;
      const middle = towerY + Math.floor(body.height / 2);
      put(tower.id, towerX, towerY);
      put(feedArm.id, towerX - 1, middle + 1, 'W');
      run(0, towerX - 2, middle + 1);
      warmRow(1, towerX - 1, middle);
      inputs.push({ id: `${block.id}-heat-${row}`, side: 'left', offsetTile: middle + 1, laneCount: 1, itemId: fuel, isFluid: false, ratePerSec: burn });
      wire(machinePole, put(pole.id, towerX - 1, towerY - 1));

      const first = put(pole.id, fork + 1, collect);
      wire(machinePole, first);
      if (previous) wire(previous, machinePole);
      let from = first;
      for (const [index, port] of block.outputs.entries()) {
        const y = collect + 2 + index * linePitch;
        const more = index < block.outputs.length - 1;
        if (more) {
          grid.place({ prototypeId: splitter, tx: x, ty: y - 1, dir: 'S', splitterOutputPriority: 'left', splitterFilterItemId: port.itemId });
          put(belt, x, y, 'S');
          pass(x, y + 2, 'S');
          for (let ty = y + 4; ty < y + linePitch - 1; ty++) put(belt, x, ty, 'S');
        } else {
          put(belt, x, y - 1, 'S');
          put(belt, x, y, 'E');
        }
        warmColumn(x - 1, y - 1, more ? y + linePitch - 2 : y + 2);

        // The port has priority: only what it does not take turns down to the recycler.
        run(x + 1, x + 2, y);
        grid.place({ prototypeId: splitter, tx: fork, ty: y, dir: 'E', splitterOutputPriority: 'left' });
        pass(link, y, 'E');
        run(link + 2, width - 1, y);
        outputs.push({ ...port, id: `${port.id}-${y}`, side: 'right', offsetTile: y, laneCount: 1, ratePerSec: port.ratePerSec * fraction });
        put(belt, fork + 1, y + 1, 'S');
        run(fork + 1, fork + 3, y + 2);
        grid.place({ prototypeId: splitter, tx: recyclerX, ty: y + 2, dir: 'E', splitterInputPriority: 'right' });
        put(belt, recyclerX + 1, y + 2, 'E');
        put(arm.id, recyclerX + 1, y + 3);
        // Facing west a recycler ejects just west of its bottom-left tile (recycler-probe-2.1.25.json).
        grid.place({ prototypeId: machine.id, tx: recyclerX, ty: y + 4, dir: 'W', overflowRecycler: true });
        put(chestId, recyclerX - 1, y + 3 + lying.height);
        put(arm.id, recyclerX - 1, y + 2 + lying.height, 'S');
        for (let ty = y + 1 + lying.height; ty > y + 2; ty--) put(belt, recyclerX - 1, ty, ty === y + 3 ? 'E' : 'N');

        // Heat between the column and the return path, then beside the port belt and down to the recycler.
        warmRow(x, fork, y + 2);
        warm(x + 2, y + 1);
        warmRow(fork, link, y + 3);
        warmColumn(link, y + 3, more ? y + linePitch : y + 2 + lying.height);
        warmRow(link, recyclerX + 2, y + 1);
        warmRow(recyclerX + 2, recyclerX + 3, y + 2);
        warm(recyclerX + 3, y + 3);
        const next = put(pole.id, recyclerX + 2, y + 3);
        wire(from, next);
        from = next;
      }
      previous = from;
    }

    return withBlockPorts({
      id: block.id, label: block.label, width, height: rowCount * rowHeight, entities: [...grid.getEntities()], inputs, outputs, powerConnections,
      description: `${primer}\nOutputs have priority. Blocked products are recycled until consumed.`
    }, catalog);
  }

  /** Machines, rows and arms, as `RecyclerSortingStamp` plans them, for long arms. */
  private size(block: BlockSpec, ctx: BuildContext, rowsNeeded: number, slots: number) {
    const { catalog, intent } = ctx;
    const { long } = heatingKit(ctx);
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const products = block.outputs.reduce((sum, port) => sum + port.ratePerSec, 0);
    const minimum = Math.max(block.nodes[0]!.ceilMachineCount, Math.ceil(rowsNeeded - 1e-9));
    for (let machines = minimum; machines <= minimum * maxMachineFactor + 12; machines++) {
      const inShare = block.inputs[0]!.ratePerSec / machines;
      const outShare = products / machines;
      // Every product rides the far lane of the collecting belt until it is sorted.
      const limit = Math.floor(Math.min(maxMachinesPerRow, beltRate / inShare, beltRate / 2 / outShare, machines / rowsNeeded) + 1e-9);
      if (limit < 1) continue;
      const rowCount = Math.ceil(machines / limit);
      const rowSize = Math.ceil(machines / rowCount);
      const busy = rowSize * outShare > busyLaneShare * beltRate / 2;
      const inArms = inserterCount(long, inShare);
      const outArms = Math.max(inserterCount(long, outShare), busy ? Math.ceil(outShare / busyLaneTransferRate(long, catalog) - 1e-9) : 0);
      if (inArms <= slots && outArms <= slots) return { machines, rowCount, rowSize, inArms, outArms };
    }
    throw new Error(`Belts and arms cannot support block ${block.id}`);
  }
}
