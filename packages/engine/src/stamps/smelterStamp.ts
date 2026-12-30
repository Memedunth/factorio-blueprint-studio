import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { laneOutputInserters, shortInserters } from '../grid/inserterGeometry.js';
import { withBlockPorts } from './blockPorts.js';
import { logisticPalette } from '../logisticPalette.js';
import { machineKind } from './machineCapabilities.js';

const INSERTER = 'fast-inserter';

export class SmelterStamp implements IStampStrategy {
  readonly id = 'smelter';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const node = block.nodes[0];
    if (block.nodes.length !== 1 || !node || machineKind(catalog.getEntity(node.machineId), catalog) !== 'furnace') return 0;
    const recipe = catalog.getRecipe(node.recipeId);
    if (recipe.ingredients.length !== 1 || recipe.results.length !== 1) return 0;
    return [...block.inputs, ...block.outputs].some((port) => port.isFluid) ? 0 : 1;
  }

  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const { intent, catalog } = ctx;
    const node = block.nodes[0]!;
    const ore = block.inputs[0]!;
    const fuel = block.inputs[1];
    const output = block.outputs[0]!;
    if (!fuel && catalog.getEntity(node.machineId).burnerPowerKW !== undefined) {
      throw new Error(`Missing fuel demand for ${node.machineId}`);
    }

    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const underground = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
    const furnace = getEntityFootprint(catalog.getEntity(node.machineId), 'N');
    const beltTile = getEntityFootprint(catalog.getEntity(belt), 'S');
    const inserter = getEntityFootprint(catalog.getEntity(INSERTER), 'W');
    const polePrototype = logisticPalette(catalog).pole;
    const pole = getEntityFootprint(polePrototype, 'N');
    for (const footprint of [beltTile, inserter, pole]) {
      if (footprint.width !== 1 || footprint.height !== 1) throw new Error('Smelter stamp requires one-tile belts, inserters and poles');
    }
    const fuelBeltWidth = fuel ? beltTile.width : 0;
    const bankWidth = furnace.width + 2 * inserter.width + beltTile.width + fuelBeltWidth;
    const columnWidth = 2 * bankWidth + beltTile.width;
    const poleRow = inserter.height;
    const rowPitch = Math.max(furnace.height, poleRow + pole.height);
    const supplyRadius = polePrototype.powerSupplyRadius ?? 0;
    const wireReach = polePrototype.wireReach ?? 0;
    const suppliedTileOffset = Math.ceil(supplyRadius + pole.width / 2) - 1;
    const innerPolesOnly = !!fuel && furnace.width + inserter.width <= suppliedTileOffset;
    const shareOutputPoles = !fuel && 2 * beltTile.width <= suppliedTileOffset;
    const maxPolePitch = innerPolesOnly
      ? Math.min(wireReach, 2 * suppliedTileOffset + rowPitch)
      : Math.min(wireReach, 2 * supplyRadius - pole.height);
    const rowsPerPole = Math.max(1, Math.floor(maxPolePitch / rowPitch));
    const poleOffsetY = innerPolesOnly ? Math.floor((rowsPerPole - 1) * rowPitch / 2) : poleRow;
    const throughput = catalog.getBeltThroughput(intent.options.beltTier);
    const inputArms = shortInserters(catalog, (ore.ratePerSec + (fuel?.ratePerSec ?? 0)) / node.exactMachineCount, 1);
    const laneThroughput = throughput / 2;
    if (inputArms.count > 1) throw new Error(`Insufficient inserter slots in ${block.id}`);
    // Each bank side-loads onto one output lane. The mixed input also has one lane per item.
    const machinesPerBank = Math.floor(Math.min(
      laneThroughput * node.exactMachineCount / output.ratePerSec,
      (fuel ? laneThroughput : throughput) * node.exactMachineCount / ore.ratePerSec,
      fuel ? laneThroughput * node.exactMachineCount / fuel.ratePerSec : Infinity
    ) + 1e-9);
    if (!(machinesPerBank >= 1) || node.ceilMachineCount < 1) {
      throw new Error(`Belt throughput cannot support block ${block.id}`);
    }
    const columns = Math.ceil(node.ceilMachineCount / (2 * machinesPerBank));
    const longestColumn = Math.ceil(node.ceilMachineCount / columns);
    // A bank shares one lane of the output belt.
    const perMachineOutput = output.ratePerSec / node.exactMachineCount;
    const outputArms = laneOutputInserters(catalog, perMachineOutput, 1, Math.ceil(longestColumn / 2) * perMachineOutput, laneThroughput, false);
    if (outputArms.count > 1) throw new Error(`Insufficient inserter slots in ${block.id}`);
    const compactSeams = innerPolesOnly && columns > 1;
    const columnPitch = compactSeams ? columnWidth - 2 * fuelBeltWidth : columnWidth + beltTile.width;
    const mixRow = beltTile.height;
    const seamCrossingRow = 4 * beltTile.height;
    const inletHeight = compactSeams ? seamCrossingRow + 2 * beltTile.height : fuel ? 2 * beltTile.height : 0;
    const height = inletHeight + Math.ceil(longestColumn / 2) * rowPitch;
    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const firstRowPoles: PlacedEntity[] = [];

    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
      grid.place({ prototypeId, tx, ty, dir });
    const runBelt = (x: number, startRow: number, endRow = height) => {
      for (let y = startRow; y < endRow; y += beltTile.height) put(belt, x, y, 'S');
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
      const center = column * columnPitch + bankWidth;
      runBelt(center, inletHeight);
      outputs.push(portAt(output, center, count));

      for (const side of [-1, 1]) {
        const bankCount = side === -1 ? Math.ceil(count / 2) : Math.floor(count / 2);
        if (bankCount === 0) continue;
        const outInserterX = center + side * beltTile.width;
        const furnaceX = side === -1 ? outInserterX - furnace.width : outInserterX + inserter.width;
        const inInserterX = side === -1 ? furnaceX - inserter.width : furnaceX + furnace.width;
        const mixedX = inInserterX + side * inserter.width;
        const seamOnLeft = compactSeams && side === -1 && column > 0;
        const seamOnRight = compactSeams && side === 1 && column + 1 < columns;
        const oreX = mixedX + side * fuelBeltWidth * (seamOnLeft ? 3 : 1);
        // Factorio's inserter direction points towards pickup, away from the drop tile.
        const pickup = side === -1 ? 'W' : 'E';

        inputs.push(portAt(ore, oreX, bankCount));
        if (fuel) inputs.push(portAt(fuel, inInserterX, bankCount));

        if (seamOnLeft) {
          // Feed this bank's ore across the previous bank after its earlier merge goes underground.
          runBelt(oreX, 0, seamCrossingRow);
          runBelt(inInserterX, 0, seamCrossingRow);
          for (let tx = oreX; tx < mixedX; tx += beltTile.width) put(belt, tx, seamCrossingRow, 'E');
          put(belt, inInserterX, seamCrossingRow, 'W');
          runBelt(mixedX, seamCrossingRow);
        } else if (fuel) {
          put(belt, oreX, 0, 'S');
          put(belt, inInserterX, 0, 'S');
          put(belt, oreX, mixRow, side === -1 ? 'E' : 'W');
          put(belt, inInserterX, mixRow, pickup);
          if (seamOnRight) {
            runBelt(mixedX, mixRow, seamCrossingRow - beltTile.height);
            grid.place({ prototypeId: underground, tx: mixedX, ty: seamCrossingRow - beltTile.height, dir: 'S', undergroundType: 'input' });
            grid.place({ prototypeId: underground, tx: mixedX, ty: seamCrossingRow + beltTile.height, dir: 'S', undergroundType: 'output' });
            runBelt(mixedX, inletHeight);
          } else {
            runBelt(mixedX, mixRow);
          }
        } else {
          runBelt(mixedX, 0);
        }

        let lastInputPole: PlacedEntity | undefined;
        let lastOutputPole: PlacedEntity | undefined;
        for (let row = 0; row < bankCount; row++) {
          const y = inletHeight + row * rowPitch;
          grid.place({ prototypeId: node.machineId, tx: furnaceX, ty: y, dir: 'N', ...(node.items && { items: node.items }) });
          put(inputArms.prototype.id, inInserterX, y, pickup);
          put(outputArms.prototype.id, outInserterX, y, pickup);
          if (row % rowsPerPole !== 0) continue;
          const poleY = Math.min(y + poleOffsetY, height - pole.height);
          if (!shareOutputPoles || side === -1) {
            // The inner pole covers both unloaders across the shared output belt.
            const outputPole = put(polePrototype.id, outInserterX, poleY, 'N');
            if (lastOutputPole) powerConnections.push([lastOutputPole.id, outputPole.id]);
            else firstRowPoles.push(outputPole);
            lastOutputPole = outputPole;
          }
          if (!innerPolesOnly) {
            const inputPole = put(polePrototype.id, inInserterX, poleY, 'N');
            if (lastInputPole) powerConnections.push([lastInputPole.id, inputPole.id]);
            else firstRowPoles.push(inputPole);
            lastInputPole = inputPole;
          }
        }
      }
    }

    firstRowPoles.sort((a, b) => a.tx - b.tx);
    for (let i = 1; i < firstRowPoles.length; i++) {
      powerConnections.push([firstRowPoles[i - 1]!.id, firstRowPoles[i]!.id]);
    }

    const { width } = grid.getBounds();
    return withBlockPorts({
      id: block.id, label: block.label, width, height, entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }
}
