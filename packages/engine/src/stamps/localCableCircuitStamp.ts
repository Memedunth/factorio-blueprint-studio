import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec, ProductionNode } from '@fbs/ir';
import { beltTransferRate, inserterCount, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { halfBeltDesignLoad, placeLaneMerger } from './laneMerger.js';
import { connectPowerRows } from './rowPower.js';
import { logisticPalette } from '../logisticPalette.js';

const epsilon = 1e-9;

export function localCableGeometry(cable: ProductionNode, circuit: ProductionNode, { catalog, intent }: BuildContext) {
  const beaconCount = cable.beaconCount ?? 0;
  if (cable.recipeId !== 'copper-cable' || circuit.recipeId !== 'advanced-circuit'
    || cable.machineId !== circuit.machineId || beaconCount !== (circuit.beaconCount ?? 0)
    || beaconCount > 1 || cable.inputs.length !== 1 || cable.outputs.length !== 1
    || circuit.inputs.length !== 3 || circuit.outputs.length !== 1) return;
  const beacons = beaconCount === 1;
  const machine = getEntityFootprint(catalog.getEntity(circuit.machineId), 'N');
  // The arms on the two faces share three columns with an output collector.
  if (machine.width !== 3 || machine.height !== 3) return;
  const copper = cable.inputs.find(({ itemId }) => itemId === 'copper-plate');
  const cableDemand = circuit.inputs.find(({ itemId }) => itemId === 'copper-cable');
  const products = circuit.inputs.filter(({ itemId }) => itemId === 'electronic-circuit' || itemId === 'plastic-bar');
  if (!copper || !cableDemand || products.length !== 2 || [...cable.inputs, ...cable.outputs, ...circuit.inputs, ...circuit.outputs]
    .some(({ isFluid }) => isFluid)) return;

  const cableRate = cable.outputs[0]!.ratePerSec / cable.exactMachineCount;
  const copperRate = copper.ratePerSec / cable.exactMachineCount;
  const cablePerCircuit = cableDemand.ratePerSec / circuit.exactMachineCount;
  const productPerCircuit = circuit.outputs[0]!.ratePerSec / circuit.exactMachineCount;
  const feedRates = products.map(({ ratePerSec }) => ratePerSec / circuit.exactMachineCount);
  const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
  const capacity = Math.min(8, Math.floor(cableRate / cablePerCircuit + epsilon));
  const maximum = Math.min(capacity, circuit.ceilMachineCount);
  if (maximum < 1 || cableRate > beltRate / 2 + epsilon || copperRate > beltRate + epsilon
    || maximum * productPerCircuit > beltRate / 2 + epsilon
    || feedRates.some((rate) => rate * maximum > halfBeltDesignLoad * beltRate + epsilon)) return;
  try {
    const copperArms = shortInserters(catalog, copperRate, machine.height, beacons);
    const cableArms = shortInserters(catalog, cableRate, machine.width);
    const redCableArms = shortInserters(catalog, cablePerCircuit, machine.width);
    const redFeedArms = shortInserters(catalog, (feedRates[0]! + feedRates[1]!) / mixedInserterEfficiency, machine.width);
    const long = catalog.getEntity('long-handed-inserter');
    const outputArms = inserterCount(long, productPerCircuit);
    if (copperArms.count > machine.height || cableArms.count > machine.width || redCableArms.count > machine.width
      || redFeedArms.count + outputArms > machine.width || !beltTransferRate(cableArms.prototype)) return;
    return { machine, capacity, beacons, copperArms, cableArms, redCableArms, redFeedArms, long, outputArms };
  } catch {
    // Let segmentation retain the standalone producer when this catalog lacks the necessary arm.
    return;
  }
}

export class LocalCableCircuitStamp implements IStampStrategy {
  readonly id = 'local-cable-circuit';

  score({ nodes }: BlockSpec, ctx: BuildContext): number {
    return nodes.length === 2 && localCableGeometry(nodes[0]!, nodes[1]!, ctx) ? 3 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    const [cable, circuit] = block.nodes as [ProductionNode, ProductionNode];
    const geometry = localCableGeometry(cable, circuit, ctx);
    if (!geometry) throw new Error(`Unsupported local cable layout for ${block.id}`);
    if (!geometry.beacons && ctx.intent.layoutMode === 'compact-factory' && circuit.ceilMachineCount > geometry.capacity) {
      return this.buildSharedRows(block, ctx, geometry);
    }
    const { catalog, intent } = ctx;
    const { machine, capacity, beacons, copperArms, cableArms, redCableArms, redFeedArms, long, outputArms } = geometry;
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const pole = logisticPalette(catalog)[beacons ? 'widePole' : 'pole'];
    const beacon = beacons ? requirePresetBeacon(catalog) : undefined;
    const beaconHeight = beacon ? getEntityFootprint(beacon, 'N').height : 0;
    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const [a, b] = block.inputs.filter(({ itemId }) => itemId !== 'copper-plate');
    const copper = block.inputs.find(({ itemId }) => itemId === 'copper-plate')!;
    const output = block.outputs[0]!;
    const rows = Math.ceil(circuit.ceilMachineCount / capacity);
    const columns = Math.ceil(circuit.ceilMachineCount / rows);
    const spreadInlets = rows === 1 && copperArms.count < machine.height && ctx.intent.layoutMode === 'compact-factory';
    const firstRed = 4 + machine.width;
    const pairPitch = 2 * machine.width + 1;
    const rowHeight = machine.height + 5 + beaconHeight;
    const redX = (index: number) => beacons ? firstRed + index * machine.width
      : firstRed + Math.floor(index / 2) * pairPitch + index % 2 * (machine.width + 1);
    const beaconXs = [firstRed + 1, redX(4), redX(7)];
    const beaconWidth = beacon ? getEntityFootprint(beacon, 'N').width : 0;
    const beaconGroup = (count: number) => count <= 3 ? 0 : count <= 6 ? 1 : 2;
    const width = Math.max(redX(columns - 1) + machine.width + Number(!beacons),
      beacons ? beaconXs[beaconGroup(columns)]! + beaconWidth : 0);
    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
      grid.place({ prototypeId, tx, ty, dir });

    for (let row = 0; row < rows; row++) {
      const count = Math.floor(circuit.ceilMachineCount / rows) + Number(row < circuit.ceilMachineCount % rows);
      const top = row * rowHeight + 3;
      const bottom = top + machine.height - 1;
      const cableY = bottom + 2;
      const feedY = top - 2;
      const outputY = top - 3;
      const beaconY = cableY + 1;
      const copperX = 3;
      const putPort = (port: PortSpec, side: PortSpec['side'], offsetTile: number) => {
        const ports = side === 'right' ? outputs : inputs;
        ports.push({ ...port, id: `${port.id}-${row}`, laneCount: 1, side, offsetTile,
          ratePerSec: port.ratePerSec * count / circuit.ceilMachineCount });
      };
      if (spreadInlets) putPort(a!, 'top', 2);
      else putPort(a!, 'left', feedY - 1);
      putPort(b!, 'left', feedY + 1);
      const copperEntryY = spreadInlets ? bottom : top;
      const copperStartY = top + Number(spreadInlets);
      putPort(copper, 'left', copperEntryY);
      putPort(output, 'right', outputY);
      put(belt, 0, copperEntryY, 'E');
      for (let y = copperStartY; y <= (spreadInlets ? bottom : top + copperArms.count - 1); y++) {
        put(belt, copperX - 2, y, spreadInlets ? 'N' : 'S');
      }
      for (let offset = 0; offset < copperArms.count; offset++) {
        put(copperArms.prototype.id, copperX - 1, copperStartY + offset, 'W');
      }
      grid.place({ prototypeId: cable.machineId, tx: copperX, ty: top, dir: 'N', recipeId: cable.recipeId,
        ...(cable.items && { items: cable.items }) });
      for (let arm = 0; arm < cableArms.count; arm++) put(cableArms.prototype.id, copperX + arm, bottom + 1, 'N');
      const mixedStart = placeLaneMerger(put, belt, 0, feedY, spreadInlets);
      const lastRed = redX(count - 1);
      for (let x = mixedStart; x < lastRed + redFeedArms.count; x++) put(belt, x, feedY, 'E');
      for (let x = copperX; x < lastRed + redCableArms.count; x++) put(belt, x, cableY, 'E');
      for (let x = firstRed + redFeedArms.count; x < width; x++) put(belt, x, outputY, 'E');

      let prevPole = beacons ? put(pole.id, copperX + 2, beaconY, 'N') : put(pole.id, copperX - 1, bottom + 1, 'N');
      rowPoles.push(prevPole);
      if (beacon) {
        // The first beacon reaches the edge of the cable machine and the first three circuit machines.
        // Each following beacon begins its coverage on the next three-machine group.
        for (const x of beaconXs.slice(0, beaconGroup(count) + 1)) {
          grid.place({ prototypeId: beacon.id, tx: x, ty: beaconY, dir: 'N', items: beaconItems(catalog, beacon) });
        }
        if (count > 3) {
          const substation = put(pole.id, count > 6 ? redX(5) : redX(3), beaconY, 'N');
          powerConnections.push([prevPole.id, substation.id]);
        }
      }
      for (let column = 0; column < count; column++) {
        const x = redX(column);
        grid.place({ prototypeId: circuit.machineId, tx: x, ty: top, dir: 'N', recipeId: circuit.recipeId,
          ...(circuit.items && { items: circuit.items }) });
        for (let arm = 0; arm < redFeedArms.count; arm++) put(redFeedArms.prototype.id, x + arm, top - 1, 'N');
        for (let arm = 0; arm < redCableArms.count; arm++) put(redCableArms.prototype.id, x + arm, bottom + 1, 'S');
        for (let arm = 0; arm < outputArms; arm++) put(long.id, x + redFeedArms.count + arm, top - 1, 'S');
        if (beacons || column % 2) continue;
        const currentPole = put(pole.id, x + machine.width, top + 1, 'N');
        powerConnections.push([prevPole.id, currentPole.id]);
        prevPole = currentPole;
      }
    }

    connectPowerRows(grid, rowPoles, Math.floor(pole.wireReach ?? 0), powerConnections);
    return withBlockPorts({ id: block.id, label: block.label, width, height: rows * rowHeight,
      entities: [...grid.getEntities()], inputs, outputs, powerConnections }, catalog);
  }

  private buildSharedRows(block: BlockSpec, { catalog, intent }: BuildContext,
    { capacity, machine, copperArms, cableArms, redCableArms, long, outputArms }: NonNullable<ReturnType<typeof localCableGeometry>>) {
    const [cable, circuit] = block.nodes as [ProductionNode, ProductionNode];
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const pole = logisticPalette(catalog).pole;
    const copper = block.inputs.find(({ itemId }) => itemId === 'copper-plate')!;
    const feeds = block.inputs.filter((port) => port !== copper);
    const output = block.outputs[0]!;
    const perMachine = ({ ratePerSec }: PortSpec) => ratePerSec / circuit.exactMachineCount;
    const mixArms = inserterCount(long, feeds.reduce((sum, port) => sum + perMachine(port), 0) / mixedInserterEfficiency);
    const cellsPerRow = Math.max(1, Math.min(2, ...feeds.map((port) =>
      Math.floor(halfBeltDesignLoad * beltRate / (capacity * perMachine(port)) + epsilon)),
    Math.floor(beltRate / (capacity * perMachine(copper)) + epsilon),
    Math.floor(beltRate / (2 * capacity * perMachine(output)) + epsilon)));
    if (mixArms > machine.width || redCableArms.count + outputArms > machine.width) {
      throw new Error(`The service faces in ${block.id} cannot carry its planned flow`);
    }
    const perRow = capacity * cellsPerRow;
    const rows = Math.ceil(circuit.ceilMachineCount / perRow);
    const rowHeight = machine.height + 8;
    const xOf = (slot: number) => 6 + slot * machine.width + Math.floor((slot + 1) / 2);
    const largest = Math.min(circuit.ceilMachineCount, perRow);
    const width = xOf(largest + Math.ceil(largest / capacity) - 1) + machine.width + 1;
    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
      grid.place({ prototypeId, tx, ty, dir });
    const run = (x1: number, x2: number, y: number) => {
      for (let x = x1; x <= x2; x++) put(belt, x, y, 'E');
    };
    for (let row = 0; row < rows; row++) {
      const count = Math.min(perRow, circuit.ceilMachineCount - row * perRow);
      const top = row * rowHeight + 5;
      const bottom = top + machine.height - 1;
      const mixY = top - 3;
      const copperY = top - 2;
      const cableY = bottom + 2;
      const outputY = bottom + 3;
      const portAt = (port: PortSpec, side: 'left' | 'right', ty: number): PortSpec => ({
        ...port, id: `${port.id}-${row}`, laneCount: 1, side, offsetTile: ty,
        ratePerSec: port.ratePerSec * count / circuit.ceilMachineCount
      });
      inputs.push(portAt(feeds[0]!, 'left', mixY - 1), portAt(feeds[1]!, 'left', mixY + 1), portAt(copper, 'left', top + 1));
      outputs.push(portAt(output, 'right', outputY));
      const cells = Math.ceil(count / capacity);
      const lastRed = xOf(count + cells - 1);
      const lastCable = xOf((cells - 1) * (capacity + 1));
      const entry = placeLaneMerger(put, belt, 0, mixY);
      run(entry, lastRed + mixArms - 1, mixY);
      run(0, 3, top + 1);
      for (let y = top + 1; y > copperY; y--) put(belt, 4, y, 'N');
      run(4, lastCable + copperArms.count - 1, copperY);
      run(xOf(1) + redCableArms.count, width - 1, outputY);

      let poleBefore = put(pole.id, 5, top + 1, 'N');
      rowPoles.push(poleBefore);
      for (let slot = 0; slot < count + cells; slot++) {
        const x = xOf(slot);
        const isCable = slot % (capacity + 1) === 0;
        const node = isCable ? cable : circuit;
        grid.place({ prototypeId: node.machineId, tx: x, ty: top, dir: 'N', recipeId: node.recipeId,
          ...(node.items && { items: node.items }) });
        if (isCable) {
          for (let arm = 0; arm < copperArms.count; arm++) put(copperArms.prototype.id, x + arm, top - 1, 'N');
          for (let arm = 0; arm < cableArms.count; arm++) put(cableArms.prototype.id, x + arm, bottom + 1, 'N');
          const endSlot = Math.min(slot + capacity, count + cells - 1);
          run(x, xOf(endSlot) + redCableArms.count - 1, cableY);
        } else {
          for (let arm = 0; arm < mixArms; arm++) put(long.id, x + arm, top - 1, 'N');
          for (let arm = 0; arm < redCableArms.count; arm++) put(redCableArms.prototype.id, x + arm, bottom + 1, 'S');
          for (let arm = 0; arm < outputArms; arm++) put(long.id, x + redCableArms.count + arm, bottom + 1, 'N');
        }
        if (slot % 2) continue;
        const poleAfter = put(pole.id, x + machine.width, top + 1, 'N');
        powerConnections.push([poleBefore.id, poleAfter.id]);
        poleBefore = poleAfter;
      }
    }
    connectPowerRows(grid, rowPoles, Math.floor(pole.wireReach ?? 0), powerConnections);
    return withBlockPorts({ id: block.id, label: block.label, width, height: rows * rowHeight,
      entities: [...grid.getEntities()], inputs, outputs, powerConnections }, catalog);
  }
}
