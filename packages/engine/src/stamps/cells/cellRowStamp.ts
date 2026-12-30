import type { BlockSpec, BuildContext, IStampStrategy, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../../codec/blueprintCodec.js';
import type { CellLibrary } from './cellLibrary.js';
import { analyzeCell, buildCellBlock, cellRates, fluidSlot, inputSlot, outputSlot } from './cellModel.js';
import type { CellBlockSlots } from './cellModel.js';

/**
 * A general machine row stamp from the cell library. The cell was found by the search in `tools/cell-synth`; the stamp
 * only substitutes the block's items into the slots, checks the rates against the catalog and expands the rows. The
 * machine count is from `ceilMachineCount` to `ceilMachineCount + extraMachines` of the cell: an extra machine sometimes
 * fills the lanes exactly and reduces the number of ports. The smallest area is chosen, on a tie fewer machines, then
 * library order.
 */
export class CellRowStamp implements IStampStrategy {
  readonly id = 'cell-row';
  private readonly chosen = new WeakMap<BlockSpec, WiredBlueprint | null>();

  constructor(private readonly library: CellLibrary) {}

  score(block: BlockSpec, ctx: BuildContext): number {
    return this.layout(block, ctx) ? 1 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const layout = this.layout(block, ctx);
    if (!layout) throw new Error(`No cell fits block ${block.id}`);
    return layout;
  }

  private layout(block: BlockSpec, ctx: BuildContext): WiredBlueprint | undefined {
    if (this.chosen.has(block)) return this.chosen.get(block) ?? undefined;
    const found = this.search(block, ctx);
    this.chosen.set(block, found ?? null);
    return found;
  }

  private search(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint | undefined {
    const node = block.nodes[0];
    if (block.nodes.length !== 1 || !node || node.ceilMachineCount < 1) return undefined;
    if (block.outputs.some((port) => port.isFluid) || block.outputs.length !== 1) return undefined;
    const recipe = catalog.getRecipe(node.recipeId);
    // Fluids go into the machine's fluid boxes in the order of the recipe ingredients, so slots `f0…` are in that order too.
    const fluids = recipe.ingredients.filter(({ isFluid }) => isFluid)
      .map(({ itemId }) => block.inputs.find((port) => port.isFluid && port.itemId === itemId));
    if (fluids.some((port) => !port) || fluids.length !== block.inputs.filter((port) => port.isFluid).length) return undefined;
    const inputs = block.inputs.filter((port) => !port.isFluid)
      .sort((a, b) => b.ratePerSec - a.ratePerSec || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
    const output = block.outputs[0]!;
    const slots: CellBlockSlots = { [outputSlot]: { port: output as PortSpec } };
    inputs.forEach((port, index) => {
      slots[inputSlot(index)] = { port };
    });
    fluids.forEach((port, index) => {
      slots[fluidSlot(index)] = { port: port! };
    });
    let best: { blueprint: WiredBlueprint; area: number; machines: number } | undefined;
    for (const cell of this.library.cells) {
      const { signature } = cell;
      if (signature.machineId !== node.machineId || signature.recipeCategory !== recipe.category
        || signature.solidInputs !== inputs.length || signature.fluidInputs !== fluids.length
        || signature.beltTier !== intent.options.beltTier
        || signature.beaconsPerMachine !== (node.beaconCount ?? 0)) continue;
      for (let machines = node.ceilMachineCount; machines <= node.ceilMachineCount + cell.extraMachines; machines++) {
        const rates = cellRates(inputs, output, node.exactMachineCount, node.ceilMachineCount, machines);
        const analysis = analyzeCell(cell, catalog, rates);
        if (analysis.issues.length > 0 || analysis.maxMachinesPerRow < 1) continue;
        const built = buildCellBlock(cell, catalog, {
          id: block.id, label: block.label, machineCount: machines, ceilMachineCount: node.ceilMachineCount,
          recipeId: node.recipeId, ...(node.items && { items: node.items }), slots, maxMachinesPerRow: analysis.maxMachinesPerRow
        });
        if (built.issues.length > 0) continue;
        const area = built.blueprint.width * built.blueprint.height;
        if (!best || area < best.area || (area === best.area && machines < best.machines)) {
          best = { blueprint: built.blueprint, area, machines };
        }
      }
    }
    return best?.blueprint;
  }
}
