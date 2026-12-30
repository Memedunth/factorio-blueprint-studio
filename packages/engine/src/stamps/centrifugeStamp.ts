import type {
  BlockSpec, BuildContext, EntityPrototype, IGameDataCatalog, IStampStrategy, PlacedEntity, PortSpec, ProductionIntent
} from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { inserterCount, laneOutputInserters, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { connectPoles, connectPowerRows } from './rowPower.js';
import { logisticPalette } from '../logisticPalette.js';
import { machineKind, withMachineFuel } from './machineCapabilities.js';
import { effectiveBeltStackSize, maxResearchedBeltStackSize } from '../grid/beltStacks.js';
import { findSpoilageBurner, spoilageResultOf } from './spoilageSink.js';

const epsilon = 1e-9;
const maxMachinesPerRow = 12;

/**
 * A random by-product (less than one item per craft on average) that nobody asked for and the spoilage burner can burn:
 * Gleba fruit gives a seed in 2 % of its crafts. The products share one belt up to the sorting splitters, so a full
 * by-product port stops the main product too; in a ring of blocks the bioflux and then the nutrients run out, and the
 * ring dies. As players do, the surplus goes to the burner.
 */
function isBurnableByproduct(itemId: string, recipeId: string, burner: EntityPrototype, catalog: IGameDataCatalog, intent: ProductionIntent): boolean {
  const result = catalog.getRecipe(recipeId).results.find((entry) => entry.itemId === itemId);
  if (!result || result.isFluid || result.amount >= 1 || catalog.getSpoilage?.(itemId)) return false;
  if (intent.targets?.some((target) => target.itemId === itemId)) return false;
  return !!catalog.getFuelCategories?.(itemId)?.some((category) => burner.fuelCategories?.includes(category));
}

export class CentrifugeStamp implements IStampStrategy {
  readonly id = 'centrifuge';

  score(planned: BlockSpec, { catalog }: BuildContext): number {
    const block = withMachineFuel(planned, catalog);
    const [node, ...rest] = block.nodes;
    if (!node || rest.length) return 0;
    const machine = catalog.getEntity(node.machineId);
    if (block.inputs.some((p) => p.isFluid) || block.outputs.some((p) => p.isFluid)) return 0;
    // A dedicated machine without fluid boxes (vanilla: the centrifuge), often with a catalyst loop. A machine with
    // fluid boxes takes the row too when the recipe uses none of them and has several products, which the rows of
    // fluid machines do not carry (Space Age biochamber: `1s → 2s`).
    const kind = machineKind(machine, catalog);
    if (kind !== 'solid-processor' && !(kind === 'fluid-processor' && block.outputs.length > 1)) return 0;
    if ((node.beaconCount ?? 0) > 1) return 0;
    if (block.inputs.length < 1 || block.inputs.length > 2) return 0;
    // Two or three products leave on one belt that a chain of filter splitters sorts (Space Age crusher: three).
    if (block.outputs.length < 1 || block.outputs.length > 3) return 0;
    return 5;
  }

  /**
   * The block's machines at full speed; when their arms or belts cannot carry it, rows of more machines than the block
   * needs, each below full speed (as `buildMachineRowsOrPairs` does): a fast recipe can need more of an ingredient
   * than the arms of one machine move. A block the first plan carries keeps that plan.
   */
  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    const explicitStack = ctx.intent.options.beltStackSize;
    const maxStack = maxResearchedBeltStackSize(ctx.catalog);
    const primaryStack = explicitStack !== undefined ? effectiveBeltStackSize(ctx.catalog, ctx.intent) : 1;
    try {
      return this.layout(block, ctx, node.exactMachineCount, primaryStack);
    } catch (error) {
      for (let extra = 1; extra <= maxMachinesPerRow; extra++) {
        try {
          return this.layout(block, ctx, node.ceilMachineCount + extra, primaryStack);
        } catch {
          // The next plan spreads the block over one more machine.
        }
      }
      if (primaryStack === 1 && maxStack > 1) {
        try {
          return this.layout(block, ctx, node.exactMachineCount, maxStack);
        } catch {
          // Try spreading over more machines with stacked belts.
        }
        for (let extra = 1; extra <= maxMachinesPerRow; extra++) {
          try {
            return this.layout(block, ctx, node.ceilMachineCount + extra, maxStack);
          } catch {
            // Next stacked plan.
          }
        }
      }
      throw error;
    }
  }

  private layout(planned: BlockSpec, { catalog, intent }: BuildContext, designCount: number, stackSize = 1): WiredBlueprint {
    const node = planned.nodes[0]!;
    // Rows planned for more machines than the block needs place them all; each makes its share of the block.
    const machines = Math.max(node.ceilMachineCount, Math.round(designCount));
    const block = withMachineFuel(planned, catalog, machines);
    const machineProto = catalog.getEntity(node.machineId);
    const machine = getEntityFootprint(machineProto, 'N');
    const beaconCount = node.beaconCount ?? 0;
    const beacon = beaconCount === 1 ? requirePresetBeacon(catalog) : undefined;
    const beaconSize = beacon ? getEntityFootprint(beacon, 'N') : undefined;
    const poleId = logisticPalette(catalog)[beacon ? 'widePole' : 'pole'].id;
    const poleProto = catalog.getEntity(poleId);
    const poleSize = getEntityFootprint(poleProto, 'N');
    const wireReach = Math.floor(poleProto.wireReach ?? 0);

    const { beltTier } = intent.options;
    const belt = catalog.getBeltEntityId(beltTier);
    const splitterId = catalog.getSplitterEntityId(beltTier);
    const baseBeltRate = catalog.getBeltThroughput(beltTier);
    const allowStack = stackSize > 1;
    const itemStack = (port: PortSpec) => Math.min(stackSize, catalog.getStackSize?.(port.itemId) ?? stackSize);
    // A row stacked only for its output takes what one unstacked belt carries in single items. A stack of four `nutrients`
    // passed the first machine every 6.4 s and its arm caught one of them: that machine stood without fuel (62 % of the plan).
    const feedStack = (port: PortSpec, rate: number) => (intent.options.beltStackSize === undefined && rate <= baseBeltRate + epsilon ? 1 : itemStack(port));
    const portThroughput = (port: PortSpec) => baseBeltRate * itemStack(port);
    const handStackOf = (ports: readonly PortSpec[]): number | undefined => {
      if (!catalog.getStackSize || !ports.length) return undefined;
      const values = ports.map((port) => catalog.getStackSize!(port.itemId)).filter((v): v is number => v !== undefined && v > 0);
      return values.length ? Math.min(...values) : undefined;
    };
    const long = catalog.getEntity('long-handed-inserter');

    const sortedInputs = [...block.inputs].sort((a, b) => b.ratePerSec - a.ratePerSec);
    const [nearInput, farInput] = sortedInputs;
    // The last product takes what no filter names. A product that can spoil in a full machine goes last, so what it
    // turned into follows it to its own consumer (Gleba: ore among bacteria) and not to the port or burner of another.
    const turnsInto = (port: PortSpec) => {
      const result = catalog.getSpoilage?.(port.itemId)?.resultItemId;
      return result !== undefined && !block.outputs.some(({ itemId }) => itemId === result);
    };
    const outputsList = [...block.outputs.filter((port) => !turnsInto(port)), ...block.outputs.filter(turnsInto)];
    const outStack = outputsList.length ? Math.min(...outputsList.map(itemStack)) : 1;
    const outBeltRate = baseBeltRate * outStack;
    const outHandStack = handStackOf(outputsList);
    // Detect spoilable inputs/outputs and the spoilage burner for this row.
    const spoilageItemId = sortedInputs.map((port) => spoilageResultOf(catalog, port.itemId)).find(Boolean)
      ?? outputsList.map((port) => spoilageResultOf(catalog, port.itemId)).find(Boolean);
    // A planned co-product must reach its sorting port even when the heating tower can burn it: with spoilage as a product
    // the row has a tower only when that product goes to the port first and its surplus to the tower. The tower also
    // clears what spoils on the input belts (Gleba, bacteria from jelly or mash: without it the inputs jammed).
    const spoilageIsProduct = outputsList.some((port) => port.itemId === spoilageItemId);
    const candidateBurner = spoilageItemId ? findSpoilageBurner(catalog, spoilageItemId) : undefined;
    const spoilageBurner = candidateBurner && (!spoilageIsProduct || (outputsList.length > 1 && outputsList[0]!.itemId === spoilageItemId
      && !intent.targets?.some((target) => target.itemId === spoilageItemId))) ? candidateBurner : undefined;
    const spoilageBurnerSize = spoilageBurner ? getEntityFootprint(spoilageBurner, 'N') : undefined;
    const fastInserterId = spoilageBurner ? catalog.getEntity('fast-inserter').id : undefined;
    const burnsSurplus = !!spoilageBurner && outputsList.length > 1
      && (spoilageIsProduct || isBurnableByproduct(outputsList[0]!.itemId, node.recipeId, spoilageBurner, catalog, intent));
    const perMachine = (port: PortSpec) => port.ratePerSec / designCount;
    const totalOutPerMachine = outputsList.reduce((sum, port) => sum + perMachine(port), 0);

    const rowLimit = Math.floor(Math.min(
      maxMachinesPerRow,
      ...sortedInputs.map((port) => portThroughput(port) / perMachine(port)),
      (outBeltRate / 2) / totalOutPerMachine
    ) + epsilon);
    if (rowLimit < 1 || machines < 1) {
      throw new Error(`Belt throughput cannot support block ${block.id}`);
    }
    const rowCount = Math.ceil(machines / rowLimit);
    const rowSize = Math.ceil(machines / rowCount);

    // Two machines share the pole between them while the poles of neighbouring pairs stay within wire reach; a wider
    // machine (Space Age captive spawner, 5×5) gets a pole of its own east of it.
    const sharedPoles = !!beacon || 2 * machine.width + poleSize.width <= wireReach;
    const pairWidth = beacon && beaconSize
      ? 2 * machine.width + beaconSize.width + poleSize.width
      : 2 * machine.width + poleSize.width;
    const firstMachineX = beacon ? poleSize.width : 0;
    const machineXAt = (index: number): number => {
      if (!sharedPoles) return index * (machine.width + poleSize.width);
      const pair = Math.floor(index / 2);
      const inPair = index % 2;
      if (beacon && beaconSize) {
        return firstMachineX + pair * pairWidth + inPair * (machine.width + beaconSize.width);
      }
      return pair * pairWidth + inPair * (machine.width + poleSize.width);
    };
    // Arms stand on the machine's tiles that a row pole supplies: on a machine no wider than the pole's supply area
    // that is every tile from the west edge, as it always was.
    const supplyRadius = poleProto.powerSupplyRadius ?? 0;
    const supplies = (poleX: number, tx: number) =>
      2 * tx < 2 * poleX + poleSize.width + 2 * supplyRadius && 2 * (tx + 1) > 2 * poleX + poleSize.width - 2 * supplyRadius;
    const armSlots = (index: number): number[] => {
      const tx = machineXAt(index);
      const columns = Array.from({ length: machine.width }, (_, dx) => dx);
      if (beacon) return columns;
      // The pole of a pair stands east of its first machine and west of its second; an own pole stands east.
      const poleX = sharedPoles && index % 2 === 1 ? tx - poleSize.width : tx + machine.width;
      return columns.filter((dx) => supplies(poleX, tx + dx));
    };
    const slotCount = Math.min(...Array.from({ length: Math.min(rowSize, 2) }, (_, index) => armSlots(index).length));

    const farArms = farInput ? inserterCount(long, perMachine(farInput), catalog, handStackOf([farInput])) : 0;
    const nearSlotsAvail = slotCount - farArms;
    if (nearSlotsAvail < 1) throw new Error(`Insufficient inserter slots in ${block.id}`);
    const nearStack = itemStack(nearInput!);
    const nearArms = shortInserters(catalog, perMachine(nearInput!), nearSlotsAvail, !!beacon,
      allowStack && nearStack > 1, handStackOf([nearInput!]));
    if (nearArms.count + farArms > slotCount) {
      throw new Error(`Ingredient inserters cannot keep up in ${block.id}`);
    }
    const stackOutput = allowStack && outStack > 1
      && (rowSize * totalOutPerMachine > baseBeltRate / 2 + epsilon || (intent.options.beltStackSize ?? 1) > 1);
    const outLoads = outputsList.map((port) => {
      const size = catalog.getStackSize?.(port.itemId);
      return { rate: perMachine(port), ...(size !== undefined && { stackSize: size }) };
    });
    const outArms = laneOutputInserters(catalog, totalOutPerMachine, slotCount, rowSize * totalOutPerMachine, outBeltRate / 2,
      !!beacon, allowStack && outStack > 1, stackOutput, outHandStack, outLoads);
    // A stack inserter waits until its hand holds a whole belt stack. Without a filter it picked up a rare seed (2 %), waited
    // for the next ones, and the machine filled up behind it: every stacked row of `jellynut-processing` and `iron-bacteria`
    // stood within four minutes in the game. So it takes the main product alone; each other product, and what a product
    // turns into in the machine, leaves by an arm of its own. Those wait for a full stack too, but hold nothing up, and the
    // lane stays stacked.
    const mainProduct = stackOutput && outputsList.length > 1 ? outputsList.reduce((best, port) => (port.ratePerSec > best.ratePerSec ? port : best)).itemId : undefined;
    const sideItems = mainProduct === undefined ? [] : [...new Set([
      ...outputsList.map(({ itemId }) => itemId), ...outputsList.filter(turnsInto).map(({ itemId }) => catalog.getSpoilage!(itemId)!.resultItemId!)
    ])].filter((itemId) => itemId !== mainProduct);
    if (outArms.count + sideItems.length > slotCount) {
      throw new Error(`Output inserters cannot keep up in ${block.id}`);
    }

    const inputDepth = farInput ? 3 : 2;
    // One output row per product past the sorting splitters.
    const outputDepth = outputsList.length > 1 ? outputsList.length + 1 : 2;
    const beaconRadius = beacon?.beaconProfile?.supplyRadius ?? 0;
    const beaconClearance = beacon ? machine.height + 2 * beaconRadius : 0;
    const rowPitch = Math.max(beaconClearance, inputDepth + machine.height + outputDepth);

    const lastRowMaxX = machineXAt(rowSize - 1) + machine.width;
    // Before the product sorting splitters, place a furnace that burns spoilage and a splitter that cuts off `spoilage`.
    const towerOffset = spoilageBurnerSize ? spoilageBurnerSize.width + 2 : 0;
    // Each sorting splitter after the first stands one belt tile past the one before it.
    const splitterTail = 2 * outputsList.length - 1;
    const endPolePad = !beacon && (!sharedPoles || rowSize % 2 === 1) ? poleSize.width : 0;
    const beaconRightPad = beacon ? poleSize.width : 0;
    // The surplus by-product comes back down to its port two tiles east of the sorting splitter. Without this column a row
    // of an even number of machines does not fit, and `build` silently spread the block over one machine more.
    const surplusPad = burnsSurplus ? 1 : 0;
    const width = Math.max(
      sharedPoles ? firstMachineX + Math.ceil(rowSize / 2) * pairWidth + beaconRightPad : machineXAt(rowSize),
      lastRowMaxX + towerOffset + splitterTail + Math.max(endPolePad, surplusPad)
    );

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
      grid.place({ prototypeId, tx, ty, dir });
    const wire = (a: PlacedEntity, b: PlacedEntity) => powerConnections.push([a.id, b.id]);

    for (let row = 0; row < rowCount; row++) {
      const count = Math.floor(machines / rowCount) + Number(row < machines % rowCount);
      const ty = row * rowPitch + inputDepth;
      const bottom = ty + machine.height - 1;
      const machineXs = Array.from({ length: count }, (_, idx) => machineXAt(idx));
      const lastX = machineXs.at(-1)!;
      const fraction = count / machines;

      let lastPole: PlacedEntity | undefined;
      if (beacon) {
        lastPole = put(poleId, 0, ty, 'N');
        rowPoles.push(lastPole);
      }

      for (const [index, tx] of machineXs.entries()) {
        grid.place({
          prototypeId: node.machineId, tx, ty, dir: 'N', recipeId: node.recipeId,
          ...(node.items && { items: node.items })
        });
        const slots = armSlots(index);
        for (const dx of slots.slice(0, nearArms.count)) put(nearArms.prototype.id, tx + dx, ty - 1, 'N');
        for (const dx of slots.slice(nearArms.count, nearArms.count + farArms)) put(long.id, tx + dx, ty - 1, 'N');
        for (const dx of slots.slice(0, outArms.count)) {
          grid.place({ prototypeId: outArms.prototype.id, tx: tx + dx, ty: bottom + 1, dir: 'N', ...(mainProduct && { inserterFilterItemId: mainProduct }) });
        }
        for (const [at, itemId] of sideItems.entries()) {
          grid.place({ prototypeId: outArms.prototype.id, tx: tx + slots[outArms.count + at]!, ty: bottom + 1, dir: 'N', inserterFilterItemId: itemId });
        }

        if (beacon && beaconSize) {
          if (index % 2 === 0) {
            grid.place({
              prototypeId: beacon.id, tx: tx + machine.width, ty, dir: 'N', items: beaconItems(catalog, beacon)
            });
            const subX = index + 1 === count
              ? tx + machine.width + beaconSize.width
              : tx + 2 * machine.width + beaconSize.width;
            const sub = put(poleId, subX, ty, 'N');
            wire(lastPole!, sub);
            lastPole = sub;
          }
        } else if (!sharedPoles || index % 2 === 0) {
          const poleX = tx + machine.width;
          const pole = put(poleId, poleX, ty + Math.floor(machine.height / 2), 'N');
          if (lastPole) wire(lastPole, pole);
          else rowPoles.push(pole);
          lastPole = pole;
        }
      }

      const lastSlots = armSlots(count - 1);
      const nearLastX = lastX + lastSlots[nearArms.count - 1]!;
      for (let x = 0; x <= nearLastX; x++) put(belt, x, ty - 2, 'E');
      const nearPortStack = feedStack(nearInput!, nearInput!.ratePerSec * fraction);
      inputs.push({
        ...nearInput!, id: `${nearInput!.id}-${ty - 2}`, side: 'left', offsetTile: ty - 2,
        laneCount: 1, ratePerSec: nearInput!.ratePerSec * fraction,
        ...(nearPortStack > 1 && { beltStackSize: nearPortStack })
      });

      if (farInput) {
        const farLastX = lastX + lastSlots[nearArms.count + farArms - 1]!;
        for (let x = 0; x <= farLastX; x++) put(belt, x, ty - 3, 'E');
        const farPortStack = feedStack(farInput, farInput.ratePerSec * fraction);
        inputs.push({
          ...farInput, id: `${farInput.id}-${ty - 3}`, side: 'left', offsetTile: ty - 3,
          laneCount: 1, ratePerSec: farInput.ratePerSec * fraction,
          ...(farPortStack > 1 && { beltStackSize: farPortStack })
        });
      }

      const outY = bottom + 2;
      const towerX = lastX + machine.width + 1;
      const spoilSplitX = spoilageBurnerSize ? towerX + spoilageBurnerSize.width : undefined;
      if (spoilageBurner && spoilageBurnerSize && spoilageItemId && fastInserterId && spoilSplitX !== undefined) {
        put(spoilageBurner.id, towerX, ty, 'N');
        const spoilPole = put(poleId, spoilSplitX, ty, 'N');
        if (lastPole) connectPoles(grid, lastPole, spoilPole, wireReach, powerConnections);
        else rowPoles.push(spoilPole);
        lastPole = spoilPole;

        if (nearInput && spoilageResultOf(catalog, nearInput.itemId)) {
          const selfReturned = outputsList.some((port) => port.itemId === nearInput.itemId);
          const lastMachinePoleX = sharedPoles && (count - 1) % 2 === 1 ? lastX - poleSize.width : lastX + machine.width;
          const stopCovered = supplies(lastMachinePoleX, nearLastX + 1) || supplies(spoilSplitX, nearLastX + 1);
          const stopOk = !selfReturned && nearLastX + 2 <= towerX && stopCovered && (poleProto.powerSupplyRadius ?? 0) >= 3;
          if (stopOk) {
            grid.place({ prototypeId: fastInserterId, tx: nearLastX + 1, ty: ty - 2, dir: 'W', inserterFilterItemId: spoilageItemId });
            for (let x = nearLastX + 2; x <= towerX; x++) put(belt, x, ty - 2, 'E');
          } else {
            for (let x = nearLastX + 1; x <= towerX; x++) put(belt, x, ty - 2, 'E');
          }
          grid.place({ prototypeId: fastInserterId, tx: towerX, ty: ty - 1, dir: 'N', inserterFilterItemId: spoilageItemId });
        }
        if (farInput && spoilageResultOf(catalog, farInput.itemId)) {
          const farLastX = lastX + lastSlots[nearArms.count + farArms - 1]!;
          for (let x = farLastX + 1; x <= towerX + 1; x++) put(belt, x, ty - 3, 'E');
          grid.place({ prototypeId: long.id, tx: towerX + 1, ty: ty - 1, dir: 'N', inserterFilterItemId: spoilageItemId });
        }
        // As a product, spoilage is sorted by the product splitters and only its surplus comes back here.
        if (spoilageIsProduct) put(belt, spoilSplitX, outY, 'E');
        else grid.place({
          prototypeId: splitterId, tx: spoilSplitX, ty: outY - 1, dir: 'E',
          splitterOutputPriority: 'left', splitterFilterItemId: spoilageItemId
        });
        for (let y = outY - 1 - Number(spoilageIsProduct); y >= ty + 1; y--) put(belt, spoilSplitX + 1, y, 'N');
        // Only filtered spoilage and the surplus by-product reach this belt, so with a surplus the arm takes both.
        grid.place({
          prototypeId: fastInserterId, tx: spoilSplitX, ty: ty + 1, dir: 'E',
          ...(!burnsSurplus && { inserterFilterItemId: spoilageItemId })
        });
      }
      if (outputsList.length === 1) {
        const outStartX = spoilSplitX !== undefined ? spoilSplitX + 1 : machineXs[0]!;
        if (spoilSplitX !== undefined) {
          for (let x = machineXs[0]!; x < spoilSplitX; x++) put(belt, x, outY, 'E');
        }
        for (let x = outStartX; x < width; x++) put(belt, x, outY, 'E');
        outputs.push({
          ...outputsList[0]!, id: `${outputsList[0]!.id}-${outY}`, side: 'right', offsetTile: outY,
          laneCount: 1, ratePerSec: outputsList[0]!.ratePerSec * fraction,
          ...(stackOutput && { beltStackSize: outStack })
        });
      } else {
        // Splitter n sends product n north onto its own row and the rest one row south: a belt tile carries it into
        // splitter n + 1.
        const splitterX = spoilSplitX !== undefined ? spoilSplitX + 2 : lastX + machine.width + 1;
        const sorterX = (index: number) => splitterX + 2 * index;
        const sorters = outputsList.length - 1;
        for (let x = machineXs[0]!; x < splitterX; x++) {
          if (spoilSplitX !== undefined && x === spoilSplitX) continue;
          put(belt, x, outY, 'E');
        }
        for (let index = 0; index < sorters; index++) {
          grid.place({
            prototypeId: splitterId, tx: sorterX(index), ty: outY + index, dir: 'E',
            splitterOutputPriority: 'left', splitterFilterItemId: outputsList[index]!.itemId
          });
        }
        if (burnsSurplus && spoilSplitX !== undefined) {
          // The first product turns north into a splitter: east and back down to its port first, and what the port does
          // not take goes west onto the spoilage belt of the burner. The port stays where it is without the surplus.
          put(belt, splitterX + 1, outY, 'N');
          grid.place({ prototypeId: splitterId, tx: splitterX, ty: outY - 1, dir: 'N', splitterOutputPriority: 'right' });
          put(belt, splitterX, outY - 2, 'W');
          put(belt, splitterX + 1, outY - 2, 'E');
          put(belt, splitterX + 2, outY - 2, 'S');
          put(belt, splitterX + 2, outY - 1, 'S');
        }
        for (let x = splitterX + 1; x < width; x++) {
          for (const [index] of outputsList.entries()) {
            if (burnsSurplus && index === 0 && x === splitterX + 1) continue;
            const start = index ? sorterX(index - 1) : splitterX;
            if (x > start && !(index < sorters && x === sorterX(index))) put(belt, x, outY + index, 'E');
          }
        }
        for (const [index, port] of outputsList.entries()) {
          outputs.push({
            ...port, id: `${port.id}-${outY + index}`, side: 'right', offsetTile: outY + index,
            laneCount: 1, ratePerSec: port.ratePerSec * fraction,
            ...(stackOutput && { beltStackSize: outStack })
          });
        }
      }
    }

    connectPowerRows(grid, rowPoles, wireReach, powerConnections);
    const height = rowCount * rowPitch;
    const sharedCatalysts = block.inputs
      .filter((inp) => !inp.isFluid && block.outputs.some((out) => out.itemId === inp.itemId))
      .map((inp) => inp.itemId);
    const description = sharedCatalysts.length
      ? `Catalyst loop (${sharedCatalysts.join(', ')}): connect output back to input with starter catalyst.`
      : burnsSurplus
        ? `${outputsList[0]!.itemId}: the port is served first, the burner takes what it leaves, so a full port does not stop the machines.`
        : undefined;

    return withBlockPorts({
      id: block.id, label: block.label, ...(description && { description }),
      width, height, entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }
}
