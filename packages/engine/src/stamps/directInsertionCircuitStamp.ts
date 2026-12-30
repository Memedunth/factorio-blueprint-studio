import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec, ProductionNode } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { beltTransferRate } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { withBlockPorts } from './blockPorts.js';
import { logisticPalette } from '../logisticPalette.js';

const epsilon = 1e-9;

export function directInsertionGeometry(cable: ProductionNode, circuit: ProductionNode, { catalog, intent }: BuildContext) {
  if (intent.options.optimizationProfile === 'cheap' || cable.machineId !== circuit.machineId
    || cable.recipeId !== 'copper-cable' || circuit.recipeId !== 'electronic-circuit') return;
  const machine = getEntityFootprint(catalog.getEntity(circuit.machineId), 'N');
  const fast = catalog.getEntity('fast-inserter');
  const long = catalog.getEntity('long-handed-inserter');
  const pole = logisticPalette(catalog).pole;
  const directRate = fast.directItemsPerSecond ?? 0;
  const copper = cable.inputs.find((flow) => flow.itemId === 'copper-plate');
  const iron = circuit.inputs.find((flow) => flow.itemId === 'iron-plate');
  const wire = circuit.inputs.find((flow) => flow.itemId === 'copper-cable');
  const product = circuit.outputs.find((flow) => flow.itemId === 'electronic-circuit');
  if (!copper || !iron || !wire || !product || cable.inputs.length !== 1 || cable.outputs.length !== 1
    || circuit.inputs.length !== 2 || circuit.outputs.length !== 1
    || [...cable.inputs, ...cable.outputs, ...circuit.inputs, ...circuit.outputs].some((flow) => flow.isFluid)
    || machine.height % 2 !== 1 || !directRate || !beltTransferRate(fast) || !beltTransferRate(long)) return;
  const cableRate = cable.outputs[0]!.ratePerSec / cable.exactMachineCount;
  const halfCircuitCable = wire.ratePerSec / (2 * circuit.exactMachineCount);
  if (Math.abs(cableRate - 4 * halfCircuitCable / 3) > epsilon) return;
  const arms = (rate: number, capacity: number) => Math.ceil(rate / capacity - epsilon);
  const outerArms = arms(cableRate, directRate);
  const innerArms = arms(halfCircuitCable * 2 / 3, directRate);
  const singleArms = arms(halfCircuitCable, directRate);
  const singleArmId = singleArms * directRate < cableRate - epsilon ? 'bulk-inserter' : fast.id;
  const copperRate = copper.ratePerSec / cable.exactMachineCount;
  const ironRate = iron.ratePerSec / circuit.exactMachineCount;
  const productRate = product.ratePerSec / circuit.exactMachineCount;
  const copperArms = arms(copperRate, beltTransferRate(fast));
  const ironArms = arms(ironRate, beltTransferRate(fast));
  const outputArms = arms(productRate, beltTransferRate(long));
  const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
  const groupsPerRow = Math.floor(Math.min(beltRate / (3 * copperRate), beltRate / (2 * ironRate),
    beltRate / (4 * productRate)) + epsilon);
  if (Math.max(outerArms, innerArms, singleArms) >= machine.height || Math.max(copperArms, ironArms, outputArms) > machine.width
    || groupsPerRow < 1 || (pole.powerSupplyRadius ?? 0) <= Math.max(machine.width, (machine.height + 1) / 2)
    || (pole.wireReach ?? 0) < Math.max(machine.height + 5, 2 * (machine.width + 1))) return;
  return { machine, fast, long, outerArms, innerArms, singleArms, singleArmId, copperArms, ironArms, outputArms, groupsPerRow };
}

export class DirectInsertionCircuitStamp implements IStampStrategy {
  readonly id = 'direct-insertion-circuit';

  score(block: BlockSpec, ctx: BuildContext): number {
    const [cable, circuit] = block.nodes;
    return block.nodes.length === 2 && cable && circuit && directInsertionGeometry(cable, circuit, ctx) ? 1 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const [cable, circuit] = block.nodes as [ProductionNode, ProductionNode];
    const geometry = directInsertionGeometry(cable, circuit, ctx);
    if (!geometry) throw new Error(`Unsupported direct insertion layout for ${block.id}`);
    const { machine, fast, long, groupsPerRow, outerArms, innerArms, singleArms, singleArmId, copperArms, ironArms, outputArms } = geometry;
    if (machine.width === 3 && machine.height === 3 && copperArms === 1 && ironArms + outputArms <= machine.width
      && innerArms === 1 && singleArms === 1 && (logisticPalette(ctx.catalog).pole.wireReach ?? 0) >= 3 * machine.width) {
      return this.buildStacked(block, ctx, geometry);
    }
    const { catalog, intent } = ctx;
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const grid = new TileGrid(catalog);
    const poleId = logisticPalette(catalog).pole.id;
    const powerConnections: Array<[number, number]> = [];
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const pitch = machine.width + 1;
    const rowHeight = machine.height + 5;
    const perRow = groupsPerRow * 2;
    const rowCount = Math.ceil(circuit.ceilMachineCount / perRow);
    const groups = (count: number) => Math.floor(count / 2) * 5 + count % 2 * 3;
    const width = groups(Math.min(perRow, circuit.ceilMachineCount)) * pitch - 1;
    let previousRowPole: PlacedEntity | undefined;

    for (let row = 0; row < rowCount; row++) {
      const count = Math.min(perRow, circuit.ceilMachineCount - row * perRow);
      const outputY = row * rowHeight;
      const copperY = outputY + 1;
      const machineY = outputY + 3;
      const ironY = outputY + rowHeight - 1;
      const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
        grid.place({ prototypeId, tx, ty, dir });
      const beltSpan = (y: number, first: number, last: number) => {
        for (let x = first; x <= last; x++) put(belt, x, y, 'E');
      };
      const totalSlots = groups(count);
      beltSpan(copperY, 0, (totalSlots - 1) * pitch + copperArms - 1);
      beltSpan(ironY, 0, (totalSlots - 2) * pitch + ironArms - 1);
      beltSpan(outputY, pitch, width - 1);
      const fraction = count / circuit.ceilMachineCount;
      for (const port of block.inputs) inputs.push(rowPort(port, 'left', port.itemId === 'iron-plate' ? ironY : copperY, fraction));
      for (const port of block.outputs) outputs.push(rowPort(port, 'right', outputY, fraction));

      let firstPole: PlacedEntity | undefined;
      let lastPole: PlacedEntity | undefined;
      for (let slot = 0; slot < totalSlots; slot++) {
        const groupSlot = slot % 5;
        const paired = slot < Math.floor(count / 2) * 5;
        const node = groupSlot % 2 === 0 ? cable : circuit;
        const x = slot * pitch;
        grid.place({ prototypeId: node.machineId, tx: x, ty: machineY, dir: 'N', recipeId: node.recipeId });
        if (node === cable) {
          for (let dx = 0; dx < copperArms; dx++) put(fast.id, x + dx, machineY - 1, 'N');
        } else {
          for (let dx = 0; dx < ironArms; dx++) put(fast.id, x + dx, ironY - 1, 'S');
          for (let dx = 0; dx < outputArms; dx++) put(long.id, x + dx, machineY - 1, 'S');
        }

        if (slot === totalSlots - 1 || groupSlot === 4) continue;
        const poleY = machineY + Math.floor(machine.height / 2);
        const gapX = x + machine.width;
        const pole = put(poleId, gapX, poleY, 'N');
        if (lastPole) powerConnections.push([lastPole.id, pole.id]);
        firstPole ??= pole;
        lastPole = pole;
        const arms = paired && (groupSlot === 0 || groupSlot === 3) ? outerArms : innerArms;
        const slots = Array.from({ length: machine.height }, (_, dy) => machineY + dy).filter((ty) => ty !== poleY);
        for (const ty of slots.slice(0, paired ? arms : singleArms)) {
          put(paired ? fast.id : singleArmId, gapX, ty, node === cable ? 'W' : 'E');
        }
      }
      if (previousRowPole) powerConnections.push([previousRowPole.id, firstPole!.id]);
      previousRowPole = firstPole;
    }

    return withBlockPorts({
      id: block.id, label: block.label, width, height: rowHeight * rowCount,
      entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }

  private buildStacked(block: BlockSpec, { catalog, intent }: BuildContext,
    geometry: NonNullable<ReturnType<typeof directInsertionGeometry>>): WiredBlueprint {
    const [cable, circuit] = block.nodes as [ProductionNode, ProductionNode];
    const { machine, fast, long, outerArms, singleArmId, groupsPerRow, ironArms, outputArms } = geometry;
    const unitWidth = 3 * machine.width;
    const rowHeight = 2 * machine.height + 6;
    const units = Math.ceil(circuit.ceilMachineCount / 2);
    // Choose the widest row that keeps the last row full.
    let columns = Math.min(units, groupsPerRow);
    while (units % columns !== 0) columns--;
    const perRow = columns * 2;
    const width = Math.min(unitWidth * columns, (3 * units - circuit.ceilMachineCount % 2) * machine.width);
    const grid = new TileGrid(catalog);
    const poleId = logisticPalette(catalog).pole.id;
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    let previousRowPole: PlacedEntity | undefined;

    for (let row = 0; row < units / columns; row++) {
      const count = Math.min(perRow, circuit.ceilMachineCount - row * perRow);
      const y = row * rowHeight;
      const circuitY = y + machine.height + 3;
      const ironY = y + rowHeight - 2;
      const outputY = ironY + 1;
      const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
        grid.place({ prototypeId, tx, ty, dir });
      let prior: PlacedEntity | undefined;
      let lastCopper = 0;
      let lastIron = 0;
      for (let unit = 0; unit < Math.ceil(count / 2); unit++) {
        const x = unit * unitWidth;
        const paired = 2 * unit + 1 < count;
        const poleX = x + machine.width + 1;
        const topPole = put(poleId, poleX, y + 1, 'N');
        const bottomPole = put(poleId, poleX, circuitY + 1, 'N');
        powerConnections.push([topPole.id, bottomPole.id]);
        if (prior) powerConnections.push([prior.id, topPole.id]);
        else {
          if (previousRowPole) powerConnections.push([previousRowPole.id, topPole.id]);
          previousRowPole = bottomPole;
        }
        prior = topPole;
        for (let index = 0; index < (paired ? 3 : 2); index++) {
          const tx = x + index * machine.width;
          grid.place({ prototypeId: cable.machineId, tx, ty: y + 2, dir: 'N', recipeId: cable.recipeId });
          lastCopper = tx + Number(index !== 1);
          put(fast.id, lastCopper, y + 1, 'N');
        }
        // Each circuit overlaps two tiles of its dedicated cable assembler and one of the shared assembler.
        const circuitXs = paired ? [x + 1, x + 2 * machine.width - 1] : [x + 1];
        for (const [index, tx] of circuitXs.entries()) {
          grid.place({ prototypeId: circuit.machineId, tx, ty: circuitY, dir: 'N', recipeId: circuit.recipeId });
          const directSlots = index === 0 ? [tx, tx + 1, tx + 2] : [tx + 2, tx + 1, tx];
          const inserter = paired ? fast.id : singleArmId;
          for (const dx of directSlots.slice(0, paired ? outerArms : 1)) put(inserter, dx, circuitY - 1, 'N');
          put(inserter, directSlots[2]!, circuitY - 1, 'N');
          for (let dx = 0; dx < ironArms; dx++) put(fast.id, tx + dx, ironY - 1, 'S');
          for (let dx = 0; dx < outputArms; dx++) put(long.id, tx + ironArms + dx, ironY - 1, 'N');
          lastIron = tx + ironArms - 1;
        }
      }
      for (let x = 0; x <= lastCopper; x++) put(belt, x, y, 'E');
      for (let x = 0; x <= lastIron; x++) put(belt, x, ironY, 'E');
      for (let x = 1 + ironArms; x < width; x++) put(belt, x, outputY, 'E');
      const fraction = count / circuit.ceilMachineCount;
      for (const port of block.inputs) inputs.push(rowPort(port, 'left', port.itemId === 'iron-plate' ? ironY : y, fraction));
      for (const port of block.outputs) outputs.push(rowPort(port, 'right', outputY, fraction));
    }
    return withBlockPorts({
      id: block.id, label: block.label, width, height: rowHeight * units / columns,
      entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }
}

function rowPort(port: PortSpec, side: 'left' | 'right', y: number, fraction: number): PortSpec {
  return { ...port, id: `${port.id}-${y}`, side, offsetTile: y, laneCount: 1, ratePerSec: port.ratePerSec * fraction };
}
