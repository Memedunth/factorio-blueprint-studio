import type { BlockSpec, BuildContext, CardinalDir, IGameDataCatalog, IStampStrategy } from '@fbs/ir';
import { buildMachineRowsOrPairs } from './machineRowLayout.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { FluidRowLayout } from './fluidRowLayout.js';
import { beltTransferRate, laneOutputInserters } from '../grid/inserterGeometry.js';
import { controlledCrackingFluid } from './crackingControl.js';
import { fluidProcessorDirection, machineKind, northInletDirection, recipeRowDirection, withMachineFuel } from './machineCapabilities.js';

/**
 * A special machine with fluid boxes whose input fluids enter from the north (vanilla: chemical plant). A machine whose
 * input fluid boxes are on different sides (Space Age: electromagnetic plant) is rotated by the row for the recipe
 * (`recipeRowDirection`).
 */
export class ChemicalPlantStamp implements IStampStrategy {
  readonly id = 'chemical-plant';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const node = block.nodes[0];
    if (block.nodes.length !== 1 || !node || !rowDirection(block, catalog)) return 0;
    // Two faces carry up to a near pair and a far feed each.
    const items = withMachineFuel(block, catalog).inputs.filter((port) => !port.isFluid).length;
    return items <= 6 && block.outputs.filter((port) => !port.isFluid).length <= 1 ? 2 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    const direction = rowDirection(block, ctx.catalog);
    return buildMachineRowsOrPairs(block, ctx, { controlledFluid: controlledCrackingFluid(ctx.catalog, block.nodes[0]!.recipeId),
      ...(direction !== 'N' && { direction }) });
  }
}

/** `N` for a machine whose inlets all face north, the recipe's own turn for one whose inlets face several sides. */
function rowDirection({ nodes: [node] }: BlockSpec, catalog: IGameDataCatalog): CardinalDir | undefined {
  if (!node) return undefined;
  const machine = catalog.getEntity(node.machineId);
  if (machineKind(machine, catalog) !== 'fluid-processor') return undefined;
  const inlets = northInletDirection(machine);
  if (inlets) return inlets === 'N' ? 'N' : undefined;
  return recipeRowDirection(machine, catalog.getRecipe(node.recipeId));
}

export class DoubleSidedChemicalPlantStamp implements IStampStrategy {
  readonly id = 'double-sided-chemical-plant';

  score(planned: BlockSpec, ctx: BuildContext): number {
    const block = withMachineFuel(planned, ctx.catalog);
    const [node] = block.nodes;
    if (block.nodes.length !== 1 || !node || block.outputs.length !== 1 || block.outputs[0]!.isFluid
      || block.inputs.filter((port) => !port.isFluid).length > 1) return 0;
    const { catalog, intent } = ctx;
    const machine = catalog.getEntity(node.machineId);
    if (fluidProcessorDirection(machine, catalog) !== 'N' || !machine.rotatable) return 0;
    const ports = getActiveFluidPorts(machine, catalog.getRecipe(node.recipeId), 'N');
    return ports.every((port) => port.side === 'N' && port.role === 'input')
      && block.outputs[0]!.ratePerSec > catalog.getBeltThroughput(intent.options.beltTier) / 2 ? 3 : 0;
  }

  build(planned: BlockSpec, ctx: BuildContext) {
    const { catalog, intent } = ctx;
    const block = withMachineFuel(planned, catalog);
    const node = block.nodes[0]!;
    const output = block.outputs[0]!;
    const solid = block.inputs.find((port) => !port.isFluid);
    const perMachine = output.ratePerSec / node.exactMachineCount;
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const long = catalog.getEntity('long-handed-inserter');
    const inputArms = solid ? Math.ceil(solid.ratePerSec / node.exactMachineCount / beltTransferRate(long) - 1e-9) : 0;
    const laneRate = Math.min(beltRate / 2, perMachine * 12,
      solid ? beltRate * output.ratePerSec / solid.ratePerSec : Infinity);
    const bankCount = Math.ceil(output.ratePerSec / (2 * laneRate) - 1e-9);
    const bankRate = output.ratePerSec / bankCount;
    const count = Math.ceil(bankRate / (2 * perMachine) - 1e-9);
    const layout = new FluidRowLayout(block, ctx, count);
    // Each side of a bank shares one lane of the output belt.
    const { prototype: outputArm, count: outputArms } = laneOutputInserters(catalog, perMachine, layout.machine.width, count * perMachine, beltRate / 2);
    const depth = Math.max(solid ? 3 : 0, 2 * block.inputs.filter((port) => port.isFluid).length);
    const bankHeight = 2 * (depth + layout.machine.height) + 3;
    const bankStride = bankHeight - Number(!!solid && solid.ratePerSec / bankCount <= beltRate);
    const feeds = new Map<number, { lastX: number; rate: number }>();
    if (outputArms > layout.machine.width) throw new Error(`Insufficient output slots in ${block.id}`);

    for (let bank = 0; bank < bankCount; bank++) {
      const upper = bank * bankStride + depth;
      const center = upper + layout.machine.height + 1;
      layout.outputBelt(output, center, layout.firstMachineX, bankRate);
      for (const dir of ['N', 'S'] as const) {
        const top = dir === 'N' ? upper : center + 2;
        const step = dir === 'N' ? -1 : 1;
        const outer = dir === 'N' ? top : top + layout.machine.height - 1;
        const xs = layout.addMachines(top, count, dir);
        layout.fluidHeaders(top, xs, dir);
        for (const x of xs) {
          for (let dx = 0; dx < outputArms; dx++) layout.put(outputArm.id, x + dx, center + step, dir);
        }
        if (solid) {
          const ports = getActiveFluidPorts(catalog.getEntity(node.machineId), catalog.getRecipe(node.recipeId), dir);
          const slots = Array.from({ length: layout.machine.width }, (_, dx) => dx)
            .filter((dx) => !ports.some((port) => port.dx === dx)).slice(0, inputArms);
          if (slots.length < inputArms || ports.length > 1) throw new Error(`Insufficient feed slots in ${block.id}`);
          const feedY = outer + 3 * step;
          const previous = feeds.get(feedY);
          feeds.set(feedY, {
            lastX: Math.max(previous?.lastX ?? 0, xs.at(-1)! + slots.at(-1)!),
            rate: (previous?.rate ?? 0) + solid.ratePerSec / (2 * bankCount)
          });
          for (const x of xs) {
            for (const dx of slots) layout.put(long.id, x + dx, outer + step, dir);
          }
        }
      }
    }
    if (solid) {
      for (const [y, { lastX, rate }] of feeds) layout.inputBelt(solid, y, lastX, rate);
    }
    return layout.finish((bankCount - 1) * bankStride + bankHeight);
  }
}
