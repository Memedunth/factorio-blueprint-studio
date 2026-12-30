import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beltTransferRate, laneOutputInserters, shortInserters } from '../grid/inserterGeometry.js';
import { withBlockPorts } from './blockPorts.js';
import { logisticPalette } from '../logisticPalette.js';
import { isGeneralMachine } from './machineCapabilities.js';


export class BasicAssemblerStamp implements IStampStrategy {
  readonly id = 'basic-assembler';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const node = block.nodes[0];
    if (block.nodes.length !== 1 || !node || !isGeneralMachine(catalog.getEntity(node.machineId), catalog)) return 0;
    const recipe = catalog.getRecipe(node.recipeId);
    if (recipe.ingredients.length < 1 || recipe.ingredients.length > 2 || recipe.results.length !== 1) return 0;
    if (block.inputs.length !== recipe.ingredients.length || block.outputs.length !== recipe.results.length) return 0;
    return [...block.inputs, ...block.outputs].some((port) => port.isFluid) ? 0 : 1;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    // Keep the higher-volume ingredient on the outside feed so its belt never needs to cross a branch.
    const [primary, secondary] = [...block.inputs].sort((a, b) => b.ratePerSec - a.ratePerSec);
    const output = block.outputs[0]!;
    if (!primary) throw new Error(`Missing ingredient demand for ${block.id}`);
    const { beltTier } = intent.options;
    const belt = catalog.getBeltEntityId(beltTier);
    const underground = catalog.getUndergroundBeltEntityId(beltTier);
    const machine = getEntityFootprint(catalog.getEntity(node.machineId), 'N');
    const beltTile = getEntityFootprint(catalog.getEntity(belt), 'S');
    const tunnel = getEntityFootprint(catalog.getEntity(underground), 'E');
    const standardInserter = catalog.getEntity('inserter');
    const fastInserter = catalog.getEntity('fast-inserter');
    const arm = getEntityFootprint(standardInserter, 'E');
    const fastArm = getEntityFootprint(fastInserter, 'E');
    const polePrototype = logisticPalette(catalog).pole;
    const pole = getEntityFootprint(polePrototype, 'N');
    for (const footprint of [beltTile, tunnel, arm, fastArm, pole]) {
      if (footprint.width !== 1 || footprint.height !== 1) throw new Error('Assembler stamp requires one-tile belts, inserters and poles');
    }

    const throughput = catalog.getBeltThroughput(beltTier);
    // Each bank gets a full belt per ingredient and drops onto one lane of the shared output.
    const machinesPerBank = Math.floor(node.exactMachineCount * Math.min(
      throughput / (2 * output.ratePerSec),
      ...block.inputs.map((port) => throughput / port.ratePerSec)
    ) + 1e-9);
    if (!(machinesPerBank >= 1) || node.ceilMachineCount < 1) {
      throw new Error(`Belt throughput cannot support block ${block.id}`);
    }
    const columns = Math.ceil(node.ceilMachineCount / (2 * machinesPerBank));
    const longestBank = Math.ceil(node.ceilMachineCount / (2 * columns));

    const machineX = beltTile.width + arm.width;
    const innerArmX = machineX + machine.width;
    const innerBeltX = innerArmX + arm.width;
    const bankWidth = innerBeltX + (secondary ? beltTile.width + tunnel.width : 0);
    const columnWidth = 2 * bankWidth + beltTile.width;
    const rowPitch = machine.height + arm.height + beltTile.height;
    // A one-input bank fits two machines around a single pole, with a spacer row between them.
    const height = secondary ? longestBank * rowPitch
      : longestBank * machine.height + Math.ceil(longestBank / 2) * pole.height;
    const standardRate = beltTransferRate(standardInserter);
    const planArms = (port: PortSpec, slots: number) => {
      const rate = port.ratePerSec / node.exactMachineCount;
      if (rate <= standardRate) return { id: standardInserter.id, count: 1 };
      const { prototype, count } = shortInserters(catalog, rate, slots);
      if (count > slots) throw new Error(`Insufficient inserter slots in ${block.id}`);
      return { id: prototype.id, count };
    };
    const primaryArms = planArms(primary, machine.height);
    const secondaryArms = secondary && planArms(secondary, machine.height);
    const outputSlots = secondary ? machine.width - pole.width : machine.height;
    const outputRate = output.ratePerSec / node.exactMachineCount;
    // A bank shares one lane of the output belt: once it is busy, single-item arms near their limit find no gaps.
    const laneArms = laneOutputInserters(catalog, outputRate, outputSlots, longestBank * outputRate, throughput / 2);
    const outputArms = outputRate <= standardRate || laneArms.count > outputSlots ? planArms(output, outputSlots)
      : { id: laneArms.prototype.id, count: laneArms.count };

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    let previousBankPole: PlacedEntity | undefined;

    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
      grid.place({ prototypeId, tx, ty, dir });
    const beltRun = (tx: number, start = 0) => {
      for (let ty = start; ty < height; ty++) put(belt, tx, ty, 'S');
    };
    const portAt = (port: PortSpec, offsetTile: number, count: number): PortSpec => ({
      ...port,
      id: `${port.id}-${offsetTile}`,
      offsetTile,
      laneCount: 1,
      ratePerSec: port.ratePerSec * count / node.ceilMachineCount
    });

    for (let column = 0; column < columns; column++) {
      const count = Math.floor(node.ceilMachineCount / columns) + Number(column < node.ceilMachineCount % columns);
      const center = column * columnWidth + bankWidth;
      beltRun(center, secondary ? machine.height : 0);
      outputs.push(portAt(output, center, count));

      for (const side of [-1, 1]) {
        const bankCount = side === -1 ? Math.ceil(count / 2) : Math.floor(count / 2);
        if (bankCount === 0) continue;
        const x = (offset: number) => center + side * (bankWidth - offset);
        const outside = side === -1 ? 'W' : 'E';
        const inside = side === -1 ? 'E' : 'W';
        beltRun(x(0));
        inputs.push(portAt(primary, x(0), bankCount));
        if (secondary) {
          beltRun(x(innerBeltX));
          inputs.push(portAt(secondary, x(innerBeltX), bankCount));
        }

        let lastPole: PlacedEntity | undefined;
        for (let row = 0; row < bankCount; row++) {
          const ty = secondary ? row * rowPitch : row * machine.height + Math.ceil(row / 2) * pole.height;
          const tx = Math.min(x(machineX), x(machineX + machine.width - 1));
          grid.place({ prototypeId: node.machineId, tx, ty, dir: 'N', recipeId: node.recipeId, ...(node.items && { items: node.items }) });
          const innerArms = secondaryArms ?? outputArms;
          // Inserters face the pickup tile. The inner arm unloads onto the shared belt for one-input recipes.
          for (let armIndex = 0; armIndex < primaryArms.count; armIndex++) {
            put(primaryArms.id, x(beltTile.width), ty + Math.floor((machine.height - primaryArms.count) / 2) + armIndex, outside);
          }
          for (let armIndex = 0; armIndex < innerArms.count; armIndex++) {
            put(innerArms.id, x(innerArmX), ty + Math.floor((machine.height - innerArms.count) / 2) + armIndex, secondary ? inside : outside);
          }

          if (secondary) {
            const branchY = ty + machine.height + arm.height;
            // The product branch crosses beneath the continuous inner feed belt.
            for (let dx = machine.width - pole.width - outputArms.count; dx < machine.width; dx++) {
              const bx = x(machineX + dx);
              put(belt, bx, branchY, inside);
              if (dx < machine.width - pole.width) put(outputArms.id, bx, branchY - arm.height, 'N');
            }
            grid.place({ prototypeId: underground, tx: x(innerArmX), ty: branchY, dir: inside, undergroundType: 'input' });
            grid.place({ prototypeId: underground, tx: x(innerBeltX + beltTile.width), ty: branchY, dir: inside, undergroundType: 'output' });
          } else if (row % 2 !== 0) {
            continue;
          }

          const poleOffset = secondary ? innerArmX - pole.width : machineX + Math.floor(machine.width / 2);
          const nextPole = put(polePrototype.id, x(poleOffset), ty + machine.height, 'N');
          const neighbour = lastPole ?? previousBankPole;
          if (neighbour) powerConnections.push([neighbour.id, nextPole.id]);
          if (!lastPole) previousBankPole = nextPole;
          lastPole = nextPole;
        }
      }
    }

    const { width } = grid.getBounds();
    return withBlockPorts({
      id: block.id, label: block.label, width, height, entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }
}
