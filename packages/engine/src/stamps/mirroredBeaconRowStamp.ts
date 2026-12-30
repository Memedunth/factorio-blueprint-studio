import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import { getActiveFluidPorts, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { inserterCount, laneOutputInserters, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { halfBeltDesignLoad, placeLaneMerger } from './laneMerger.js';
import { connectPowerRows } from './rowPower.js';
import { RowFluidManifold } from './rowFluidManifold.js';
import { logisticPalette } from '../logisticPalette.js';
import { machineKind, takesRecipe } from './machineCapabilities.js';

export class MirroredBeaconRowStamp implements IStampStrategy {
  readonly id = 'mirrored-beacon-row';

  score({ nodes, inputs, outputs }: BlockSpec, { catalog }: BuildContext): number {
    const [node] = nodes;
    if (nodes.length !== 1 || node?.beaconCount !== 1 || node.ceilMachineCount < 2
      || outputs.length !== 1 || outputs[0]!.isFluid) return 0;
    const solids = inputs.filter(({ isFluid }) => !isFluid).length;
    if (solids < 1 || solids > 3) return 0;
    const machine = catalog.getEntity(node.machineId);
    const kind = machineKind(machine, catalog);
    if (kind !== 'general' && kind !== 'furnace') return 0;
    const fluids = getActiveFluidPorts(machine, catalog.getRecipe(node.recipeId), 'N');
    return fluids.length === 0 || (fluids.length === 1 && fluids[0]!.side === 'N' && fluids[0]!.role === 'input') ? 5 : 0;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext) {
    const node = block.nodes[0]!;
    const prototype = catalog.getEntity(node.machineId);
    const recipe = catalog.getRecipe(node.recipeId);
    const machine = getEntityFootprint(prototype, 'N');
    const beacon = requirePresetBeacon(catalog);
    const beaconSize = getEntityFootprint(beacon, 'N');
    const pole = logisticPalette(catalog).widePole;
    const poleSize = getEntityFootprint(pole, 'N');
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const tunnel = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const output = block.outputs[0]!;
    const perMachine = (port: PortSpec) => port.ratePerSec / node.exactMachineCount;
    const solids = block.inputs.filter(({ isFluid }) => !isFluid).sort((a, b) => b.ratePerSec - a.ratePerSec);
    const fluidInput = block.inputs.find(({ isFluid }) => isFluid);
    const manifold = new RowFluidManifold(fluidInput ? [fluidInput] : [], [], logisticPalette(catalog));
    const pad = manifold.padding('left');
    const slots = machine.width - Number(!!fluidInput);
    const long = catalog.getEntity('long-handed-inserter');
    const bankLimitFor = (load: (port: PortSpec) => number) => Math.floor(Math.min(12,
      ...solids.map((port) => load(port) * beltRate / perMachine(port)), beltRate / (2 * perMachine(output))) + 1e-9);
    // Two small ingredients share the near belt, one lane each, through a T junction at the left edge.
    // The pair replaces a long-handed far feed when it costs no machines per bank.
    const pairArms = solids.length === 2
      ? shortInserters(catalog, (perMachine(solids[0]!) + perMachine(solids[1]!)) / mixedInserterEfficiency, slots, true)
      : undefined;
    const farFits = solids.length === 2
      && inserterCount(long, perMachine(solids[1]!)) <= slots - shortInserters(catalog, perMachine(solids[0]!), slots, true).count;
    const paired = !!pairArms && pairArms.count <= slots && bankLimitFor(() => halfBeltDesignLoad) >= 1
      && (!farFits || bankLimitFor(() => halfBeltDesignLoad) >= bankLimitFor(() => 1));
    const nearPair = paired ? solids.slice() : [];
    const [near, ...rest] = paired ? [solids[0]!] : solids;
    const left = pad + (paired ? 3 : 0);
    const inArms = paired ? pairArms! : shortInserters(catalog, perMachine(near!), slots, true);
    const farIndex = rest.findIndex((port) => inserterCount(long, perMachine(port)) <= slots - inArms.count);
    const far = farIndex >= 0 ? rest.splice(farIndex, 1)[0] : undefined;
    const farArms = far ? inserterCount(long, perMachine(far)) : 0;
    const sideFeed = rest[0];
    const sideArms = sideFeed && shortInserters(catalog, perMachine(sideFeed), 1, true);
    const bankLimit = bankLimitFor(() => (paired ? halfBeltDesignLoad : 1));
    const rows = Math.ceil(node.ceilMachineCount / (2 * Math.max(1, bankLimit)));
    const columns = Math.ceil(node.ceilMachineCount / (2 * rows));
    // Each bank shares one output lane.
    const outArms = laneOutputInserters(catalog, perMachine(output), machine.width, columns * perMachine(output), beltRate / 2);
    if (inArms.count > slots || outArms.count > machine.width || bankLimit < 1
      || rest.length > 1 || (sideArms && (sideArms.count > 1
        || machine.width + 1 > (catalog.getEntity(tunnel).maxUndergroundDistance ?? 0)))) {
      throw new Error(`Insufficient belt or inserter capacity for mirrored banks in ${block.id}`);
    }

    const feedDepth = (far || paired ? 3 : 2) + (fluidInput ? 2 : 0);
    const centralHeight = Math.max(3, beaconSize.height);
    const rowPitch = 2 * (machine.height + feedDepth) + centralHeight;
    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
      grid.place({ prototypeId, tx, ty, dir });
    const putTunnel = (tx: number, ty: number, dir: PlacedEntity['dir'], undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType });
    const bore = (from: number, to: number, y: number) => {
      putTunnel(from, y, 'E', 'input');
      putTunnel(to, y, 'E', 'output');
    };
    const run = (from: number, to: number, y: number) => {
      for (let x = from; x < to; x++) put(belt, x, y, 'E');
    };
    const addPort = (ports: PortSpec[], port: PortSpec, side: 'left' | 'right', ty: number, count: number) => {
      if (side === 'left') manifold.crossBelt(side, ty, width, putTunnel);
      ports.push({ ...port, id: `${port.id}-${ty}`, offsetTile: ty, side, laneCount: 1,
        ratePerSec: port.ratePerSec * count / node.ceilMachineCount });
    };

    // Each beacon touches two machine columns across one free tile on each side.
    // The full beacon radius between groups prevents overlap even at an odd end.
    const gap = Math.max(beacon.beaconProfile?.supplyRadius ?? 0, sideFeed ? 3 : 1);
    const groups: { beaconX: number; machines: number[] }[] = [];
    let width = left + (sideFeed ? 2 : 1);
    if (columns % 2) {
      const tx = width + beaconSize.width + 1;
      groups.push({ beaconX: width, machines: [tx] });
      width = tx + machine.width + gap;
    }
    for (let column = columns % 2; column < columns; column += 2) {
      const beaconX = width + machine.width + 1;
      const right = beaconX + beaconSize.width + 1;
      groups.push({ beaconX, machines: [width, right] });
      width = right + machine.width + gap;
    }
    width -= gap - 1;

    for (let row = 0; row < rows; row++) {
      const count = Math.floor(node.ceilMachineCount / rows) + Number(row < node.ceilMachineCount % rows);
      const upperCount = Math.ceil(count / 2);
      const upperY = row * rowPitch + feedDepth;
      const centralY = upperY + machine.height;
      const lowerY = centralY + centralHeight;
      const outputY = centralY + 1;
      const xs = groups.flatMap(({ machines }) => machines).slice(0, upperCount);
      let outputStart = xs[0]! - 1;
      let previousPole: PlacedEntity | undefined;
      for (const { beaconX, machines } of groups) {
        if (machines[0]! > xs.at(-1)!) break;
        grid.place({ prototypeId: beacon.id, tx: beaconX, ty: centralY, dir: 'N', items: beaconItems(catalog, beacon) });
        const substation = put(pole.id, beaconX, centralY - poleSize.height, 'N');
        if (previousPole) powerConnections.push([previousPole.id, substation.id]);
        else rowPoles.push(substation);
        previousPole = substation;
        if (beaconX < outputStart) continue;
        const entrance = beaconX - 1;
        const exit = beaconX + beaconSize.width;
        run(outputStart, entrance, outputY);
        bore(entrance, exit, outputY);
        outputStart = exit + 1;
      }
      run(outputStart, width, outputY);
      addPort(outputs, output, 'right', outputY, count);

      for (const upper of [true, false]) {
        const rowXs = upper ? xs : xs.slice(0, count - upperCount);
        if (!rowXs.length) continue;
        const ty = upper ? upperY : lowerY;
        const outerY = upper ? ty : ty + machine.height - 1;
        const innerY = upper ? ty + machine.height - 1 : ty;
        const step = upper ? -1 : 1;
        const dir = upper ? 'N' : 'S';
        const [fluid] = getActiveFluidPorts(prototype, recipe, dir);
        const available = Array.from({ length: machine.width }, (_, dx) => dx).filter((dx) => dx !== fluid?.dx);
        const nearSlots = available.slice(0, inArms.count);
        const farSlots = available.slice(available.length - farArms);
        const last = rowXs.at(-1)!;
        const nearY = outerY + 2 * step;
        if (paired) {
          // The upper mouth of the T sits on the empty far row of an upper bank, and on the arm row of a lower one.
          addPort(inputs, nearPair[0]!, 'left', nearY - 1, rowXs.length);
          addPort(inputs, nearPair[1]!, 'left', nearY + 1, rowXs.length);
          run(placeLaneMerger(put, belt, pad, nearY), last + nearSlots.at(-1)! + 1, nearY);
        } else {
          addPort(inputs, near!, 'left', nearY, rowXs.length);
          run(left, last + nearSlots.at(-1)! + 1, nearY);
        }
        if (far) {
          addPort(inputs, far, 'left', outerY + 3 * step, rowXs.length);
          run(left, last + farSlots.at(-1)! + 1, outerY + 3 * step);
        }
        if (fluidInput && fluid) {
          const headerY = outerY + feedDepth * step;
          manifold.tap(fluidInput, headerY, rowXs.length, Math.min(ty, headerY), Math.max(ty + machine.height, headerY + 1));
          for (let x = left; x <= last + fluid.dx; x++) put(logisticPalette(catalog).pipe.id, x, headerY, 'N');
          for (const x of rowXs) {
            put(logisticPalette(catalog).pipeToGround.id, x + fluid.dx, outerY + step, oppositeDirection[dir]);
            put(logisticPalette(catalog).pipeToGround.id, x + fluid.dx, headerY - step, dir);
          }
        }
        if (sideFeed && sideArms) {
          // Feed a short side arm from the entrance of each machine crossing.
          addPort(inputs, sideFeed, 'left', outerY, rowXs.length);
          let start = left;
          for (const x of rowXs) {
            run(start, x - 2, outerY);
            if (x === last) put(belt, x - 2, outerY, 'E');
            else bore(x - 2, x + machine.width, outerY);
            start = x + machine.width + 1;
            put(sideArms.prototype.id, x - 1, outerY, 'W');
          }
        }
        for (const tx of rowXs) {
          grid.place({ prototypeId: node.machineId, tx, ty, dir: fluid ? dir : 'N',
            ...(takesRecipe(prototype) && { recipeId: node.recipeId }),
            ...(node.items && { items: node.items }) });
          for (const dx of nearSlots) put(inArms.prototype.id, tx + dx, outerY + step, dir);
          for (const dx of farSlots) put(long.id, tx + dx, outerY + step, dir);
          for (let dx = 0; dx < outArms.count; dx++) put(outArms.prototype.id, tx + dx, innerY - step, dir);
        }
      }
    }
    connectPowerRows(grid, rowPoles, Math.floor(pole.wireReach ?? 0), powerConnections);
    const height = rows * rowPitch;
    manifold.finish({ width, height, inputs, outputs }, put, undefined, catalog.fluidSegmentLimit);
    return withBlockPorts({
      id: block.id, label: block.label, width, height,
      entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }
}
