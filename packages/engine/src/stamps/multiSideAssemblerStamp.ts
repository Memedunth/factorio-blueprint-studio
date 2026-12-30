import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beltTransferRate, shortInserters } from '../grid/inserterGeometry.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { logisticPalette } from '../logisticPalette.js';
import { isGeneralMachine } from './machineCapabilities.js';

export class MultiSideAssemblerStamp implements IStampStrategy {
  readonly id = 'multi-side-assembler';

  score({ nodes, inputs, outputs }: BlockSpec, { catalog, intent }: BuildContext): number {
    const [node] = nodes;
    if (nodes.length !== 1 || node?.beaconCount !== 1 || !isGeneralMachine(catalog.getEntity(node.machineId), catalog)
      || inputs.length < 1 || inputs.length > 3 || outputs.length !== 1
      || [...inputs, ...outputs].some(({ isFluid }) => isFluid)) return 0;
    const long = catalog.getEntity('long-handed-inserter');
    const bulk = catalog.getEntity('bulk-inserter');
    const { width, height } = getEntityFootprint(catalog.getEntity(node.machineId), 'N');
    const feedLimit = Math.min(catalog.getBeltThroughput(intent.options.beltTier), Math.min(width, height) * beltTransferRate(bulk));
    const rates = inputs.map(({ ratePerSec }) => ratePerSec / node.exactMachineCount);
    return Math.max(...rates) > feedLimit || (inputs.length === 3 && Math.min(...rates) > (width - 1) * beltTransferRate(long))
      ? 2 : 0;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext) {
    const node = block.nodes[0]!;
    const output = block.outputs[0]!;
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const machine = getEntityFootprint(catalog.getEntity(node.machineId), 'N');
    const beacon = requirePresetBeacon(catalog);
    const beaconSize = getEntityFootprint(beacon, 'N');
    const pole = logisticPalette(catalog).widePole;
    const poleSize = getEntityFootprint(pole, 'N');
    const perMachine = ({ ratePerSec }: PortSpec) => ratePerSec / node.exactMachineCount;
    const arms = (rate: number, slots: number) => {
      const selected = shortInserters(catalog, rate, slots, true);
      if (selected.count > slots) throw new Error(`Insufficient inserter slots in ${block.id}`);
      return selected;
    };
    const bulkRate = beltTransferRate(catalog.getEntity('bulk-inserter'));
    const feedLimit = Math.min(beltRate, Math.min(machine.width, machine.height) * bulkRate);
    const feeds = block.inputs.flatMap((flow) => {
      const count = Math.ceil(perMachine(flow) / feedLimit - 1e-9);
      return Array.from({ length: count }, () => ({
        flow, fraction: 1 / count,
        arms: arms(perMachine(flow) / count, Math.min(machine.width, machine.height))
      }));
    });
    if (feeds.length < 2 || feeds.length > 3) throw new Error(`Insufficient feed faces in ${block.id}`);
    const [north, south, west] = feeds;
    // Drop onto separate belt lanes when one lane cannot carry the whole output.
    const splitOutput = output.ratePerSec / node.ceilMachineCount > beltRate / 2;
    const upperRate = splitOutput ? Math.min(bulkRate, beltRate / 2) : 0;
    const upper = upperRate ? arms(upperRate, machine.height) : undefined;
    const lower = arms(perMachine(output) - upperRate, machine.height - (upper?.count ?? 0));
    const upperShare = upperRate / perMachine(output);

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
      grid.place({ prototypeId, tx, ty, dir });
    const height = machine.height + 6;
    const cellWidth = machine.width + 4 + beaconSize.width;
    const pitch = cellWidth + Math.max(0, (beacon.beaconProfile?.supplyRadius ?? 0) - 2);
    let previousPole: PlacedEntity | undefined;

    for (let column = 0; column < node.ceilMachineCount; column++) {
      // Separate feeds for each machine let every ingredient use short inserters.
      // The substation above the beacon also reaches the west-side feed.
      const left = column * pitch;
      const tx = left + 2;
      const ty = 3;
      const bottom = ty + machine.height - 1;
      const eastArm = tx + machine.width;
      const outlet = eastArm + 1;
      const port = (flow: PortSpec, side: 'top' | 'bottom', offsetTile: number, fraction = 1): PortSpec => ({
        ...flow, id: `${flow.id}-${column}-${side}-${offsetTile}`, side, offsetTile, laneCount: 1,
        ratePerSec: flow.ratePerSec * fraction / node.ceilMachineCount
      });
      grid.place({ prototypeId: node.machineId, tx, ty, dir: 'N', recipeId: node.recipeId, ...(node.items && { items: node.items }) });
      grid.place({ prototypeId: beacon.id, tx: outlet + 1, ty, dir: 'N', items: beaconItems(catalog, beacon) });
      const nextPole = put(pole.id, outlet + 1, ty - poleSize.height, 'N');
      if (previousPole) powerConnections.push([previousPole.id, nextPole.id]);
      previousPole = nextPole;

      inputs.push(port(north!.flow, 'top', tx, north!.fraction), port(south!.flow, 'bottom', tx, south!.fraction));
      put(belt, tx, 0, 'S');
      put(belt, tx, height - 1, 'N');
      for (let slot = 0; slot < north!.arms.count; slot++) {
        put(belt, tx + slot, ty - 2, 'E');
        put(north!.arms.prototype.id, tx + slot, ty - 1, 'N');
      }
      for (let slot = 0; slot < south!.arms.count; slot++) {
        put(belt, tx + slot, bottom + 2, 'E');
        put(south!.arms.prototype.id, tx + slot, bottom + 1, 'S');
      }
      if (west) {
        inputs.push(port(west.flow, 'top', left, west.fraction));
        for (let y = 0; y < ty + west.arms.count; y++) put(belt, left, y, 'S');
        for (let slot = 0; slot < west.arms.count; slot++) put(west.arms.prototype.id, left + 1, ty + slot, 'W');
      }

      if (upper) {
        outputs.push(port(output, 'top', outlet, upperShare));
        for (let y = 0; y < ty + upper.count; y++) put(belt, outlet, y, 'N');
        for (let slot = 0; slot < upper.count; slot++) put(upper.prototype.id, eastArm, ty + slot, 'W');
      }
      outputs.push(port(output, 'bottom', outlet, 1 - upperShare));
      for (let y = bottom - lower.count + 1; y < height; y++) put(belt, outlet, y, 'S');
      for (let slot = 0; slot < lower.count; slot++) put(lower.prototype.id, eastArm, bottom - slot, 'W');
    }

    return withBlockPorts({
      id: block.id, label: block.label, width: (node.ceilMachineCount - 1) * pitch + cellWidth, height,
      entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }
}
