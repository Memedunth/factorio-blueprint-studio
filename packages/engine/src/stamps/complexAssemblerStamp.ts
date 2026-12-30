import type { BlockSpec, BuildContext, IStampStrategy, PortSpec } from '@fbs/ir';
import { buildMachineRows } from './machineRowLayout.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { beltTransferRate, inserterCount, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { FluidRowLayout } from './fluidRowLayout.js';
import { halfBeltDesignLoad, pairSolidFeeds } from './laneMerger.js';
import { isGeneralMachine } from './machineCapabilities.js';

export class ComplexAssemblerStamp implements IStampStrategy {
  readonly id = 'complex-assembler';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const node = block.nodes[0];
    if (block.nodes.length !== 1 || !node || !isGeneralMachine(catalog.getEntity(node.machineId), catalog)) return 0;
    const items = block.inputs.filter((port) => !port.isFluid).length;
    if (items > 4 || block.outputs.filter((port) => !port.isFluid).length > 1) return 0;
    return items >= 3 || [...block.inputs, ...block.outputs].some((port) => port.isFluid) ? 2 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    return buildMachineRows(block, ctx);
  }
}

export class HalfBeltAssemblerStamp implements IStampStrategy {
  readonly id = 'half-belt-assembler';

  score({ nodes, inputs, outputs }: BlockSpec, { catalog }: BuildContext): number {
    if (nodes.length !== 1 || !isGeneralMachine(catalog.getEntity(nodes[0]!.machineId), catalog)) return 0;
    const solids = inputs.filter(({ isFluid }) => !isFluid).length;
    return solids >= 2 && solids <= 4 && outputs.length === 1 && !outputs[0]!.isFluid ? 2 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    const sharedBeacons = block.nodes[0]!.beaconCount === 1;
    if (!sharedBeacons && block.inputs.every(({ isFluid }) => !isFluid)) {
      const straight = this.buildStraight(block, ctx);
      if (straight) return straight;
    }
    return buildMachineRows(block, ctx, { halfBelt: true, sharedBeacons,
      ...(sharedBeacons && { widePole: true }) });
  }

  private buildStraight(block: BlockSpec, ctx: BuildContext) {
    const { catalog, intent } = ctx;
    const node = block.nodes[0]!;
    const output = block.outputs[0]!;
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const perMachine = ({ ratePerSec }: PortSpec) => ratePerSec / node.exactMachineCount;
    const rowLimit = Math.floor(Math.min(12, ...block.inputs.map((port) => beltRate / perMachine(port)),
      beltRate / (2 * perMachine(output))) + 1e-9);
    if (rowLimit < 1) return;
    const rows = Math.ceil(node.ceilMachineCount / rowLimit);
    const rowSize = Math.ceil(node.ceilMachineCount / rows);
    const inputs = [...block.inputs].sort((a, b) => b.ratePerSec - a.ratePerSec);
    const { pairs, singles } = pairSolidFeeds(inputs, (port) => port.ratePerSec * rowSize / node.ceilMachineCount, beltRate);
    if (!pairs[0] || singles.length > 1) return;
    const north = pairs[0];
    const south = pairs[1] ?? singles;
    const layout = new FluidRowLayout(block, ctx, rowSize, 3);
    const slots = layout.machine.width;
    const standard = catalog.getEntity('inserter');
    const short = (rate: number) => rate <= beltTransferRate(standard)
      ? { prototype: standard, count: 1 } : shortInserters(catalog, rate, slots);
    const inlet = (ports: readonly PortSpec[]) => short(
      ports.reduce((sum, port) => sum + perMachine(port), 0) / (ports.length === 2 ? mixedInserterEfficiency : 1));
    const upper = inlet(north);
    const lower = south.length ? inlet(south) : undefined;
    const long = catalog.getEntity('long-handed-inserter');
    const unload = lower
      ? { prototype: long, count: inserterCount(long, perMachine(output)) }
      : short(perMachine(output));
    if (upper.count > slots || (lower?.count ?? 0) + unload.count > slots) return;
    const rowHeight = layout.machine.height + (lower ? 6 : 5);
    for (let row = 0; row < rows; row++) {
      const count = Math.floor(node.ceilMachineCount / rows) + Number(row < node.ceilMachineCount % rows);
      const fraction = count / node.ceilMachineCount;
      const top = row * rowHeight + 3;
      const bottom = top + layout.machine.height - 1;
      const xs = layout.addMachines(top, count, 'N');
      const last = xs.at(-1)!;
      layout.mixedInputBelt(north[0], north[1], top - 2, last + upper.count - 1, fraction);
      if (south.length === 2) layout.mixedInputBelt(south[0]!, south[1]!, bottom + 2, last + lower!.count - 1, fraction);
      if (south.length === 1) layout.inputBelt(south[0]!, bottom + 2, last + lower!.count - 1, south[0]!.ratePerSec * fraction);
      layout.outputBelt(output, bottom + (lower ? 3 : 2), xs[0]! + (lower?.count ?? 0), output.ratePerSec * fraction);
      for (const x of xs) {
        for (let arm = 0; arm < upper.count; arm++) layout.put(upper.prototype.id, x + arm, top - 1, 'N');
        if (lower) for (let arm = 0; arm < lower.count; arm++) layout.put(lower.prototype.id, x + arm, bottom + 1, 'S');
        for (let arm = 0; arm < unload.count; arm++) layout.put(unload.prototype.id, x + (lower?.count ?? 0) + arm, bottom + 1, 'N');
      }
    }
    return layout.finish(rows * rowHeight);
  }
}

export class CompactFluidAssemblerStamp implements IStampStrategy {
  readonly id = 'compact-fluid-assembler';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const [node] = block.nodes;
    if (block.nodes.length !== 1 || !node || block.outputs.length !== 1 || block.outputs[0]!.isFluid
      || block.inputs.filter((port) => !port.isFluid).length !== 2) return 0;
    const machine = catalog.getEntity(node.machineId);
    if (!isGeneralMachine(machine, catalog)) return 0;
    const ports = getActiveFluidPorts(machine, catalog.getRecipe(node.recipeId), 'N');
    return ports.length === 1 && ports[0]!.side === 'N' && ports[0]!.role === 'input' ? 3 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    const { catalog, intent } = ctx;
    const node = block.nodes[0]!;
    const machine = catalog.getEntity(node.machineId);
    const [fluid] = getActiveFluidPorts(machine, catalog.getRecipe(node.recipeId), 'N');
    const solids = block.inputs.filter((port) => !port.isFluid).sort((a, b) => b.ratePerSec - a.ratePerSec);
    const near = solids[0]!;
    const far = solids[1]!;
    const output = block.outputs[0]!;
    const fast = catalog.getEntity('fast-inserter');
    const long = catalog.getEntity('long-handed-inserter');
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const rate = (total: number) => total / node.exactMachineCount;
    const nearArms = Math.ceil(rate(near.ratePerSec) / beltTransferRate(fast) - 1e-9);
    const farArms = Math.ceil(rate(far.ratePerSec) / beltTransferRate(long) - 1e-9);
    const unloaders = Math.ceil(rate(output.ratePerSec) / beltTransferRate(long) - 1e-9);
    const rowLimit = Math.floor(Math.min(12, beltRate / rate(near.ratePerSec),
      beltRate / rate(far.ratePerSec), beltRate / (2 * rate(output.ratePerSec))) + 1e-9);
    if (rowLimit < 1) throw new Error(`Insufficient belt capacity in ${block.id}`);
    const rows = Math.ceil(node.ceilMachineCount / rowLimit);
    const rowSize = Math.ceil(node.ceilMachineCount / rows);
    const mixedArms = Math.ceil((rate(near.ratePerSec) + rate(far.ratePerSec))
      / (mixedInserterEfficiency * beltTransferRate(fast)) - 1e-9);
    const mixed = mixedArms <= machine.baseWidth && solids.every((port) =>
      port.ratePerSec * rowSize / node.ceilMachineCount <= halfBeltDesignLoad * beltRate + 1e-9);
    const layout = new FluidRowLayout(block, ctx, rowSize, mixed ? 3 : 0);
    const slots = Array.from({ length: layout.machine.width }, (_, dx) => dx);
    const nearSlots = slots.slice(0, mixed ? mixedArms : nearArms);
    const farSlots = slots.slice(nearArms, nearArms + farArms);
    const unloadSlots = slots.filter((dx) => dx !== fluid!.dx).slice(0, unloaders);
    if ((!mixed && nearArms + farArms > slots.length) || unloadSlots.length < unloaders) {
      throw new Error(`Insufficient inserter slots in ${block.id}`);
    }

    const rowHeight = layout.machine.height + 6;
    for (let row = 0; row < rows; row++) {
      const top = row * rowHeight + 3;
      const bottom = top + layout.machine.height - 1;
      const count = Math.floor(node.ceilMachineCount / rows) + Number(row < node.ceilMachineCount % rows);
      const fraction = count / node.ceilMachineCount;
      const xs = layout.addMachines(top, count, 'N');
      layout.fluidHeaders(top, xs, 'N');
      if (mixed) {
        layout.mixedInputBelt(near, far, bottom + 2, xs.at(-1)! + nearSlots.at(-1)!, fraction);
      } else {
        layout.inputBelt(near, bottom + 2, xs.at(-1)! + nearSlots.at(-1)!, near.ratePerSec * fraction);
        layout.inputBelt(far, bottom + 3, xs.at(-1)! + farSlots.at(-1)!, far.ratePerSec * fraction);
      }
      layout.outputBelt(output, top - 3, xs[0]! + unloadSlots[0]!, output.ratePerSec * fraction);
      for (const x of xs) {
        for (const dx of nearSlots) layout.put(fast.id, x + dx, bottom + 1, 'S');
        if (!mixed) for (const dx of farSlots) layout.put(long.id, x + dx, bottom + 1, 'S');
        for (const dx of unloadSlots) layout.put(long.id, x + dx, top - 1, 'S');
      }
    }
    return layout.finish(rows * rowHeight);
  }
}
