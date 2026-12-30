import { EngineOrchestrator } from '@fbs/engine';
import type { BlockSpec, IGameDataCatalog, PortSpec, ProductionIntent } from '@fbs/ir';

/** Solid inputs of the block by decreasing rate (slots `in0…`) and the single solid output (`out`). */
export function slotPorts(block: BlockSpec): { inputs: PortSpec[]; output: PortSpec } {
  const inputs = block.inputs.filter((port) => !port.isFluid)
    .sort((a, b) => b.ratePerSec - a.ratePerSec || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  const outputs = block.outputs.filter((port) => !port.isFluid);
  if (outputs.length !== 1) throw new Error(`Block ${block.id} must have exactly one solid output`);
  return { inputs, output: outputs[0]! };
}

/** Probe block: the same `BlockSpec` the engine builds for a request in book mode. */
export async function probeBlock(catalog: IGameDataCatalog, intent: ProductionIntent, itemId: string): Promise<BlockSpec> {
  const { trace } = await new EngineOrchestrator().run(intent, catalog);
  const block = trace.plan.blocks.find((spec) => spec.nodes.length === 1
    && spec.nodes[0]!.outputs.some((output) => output.itemId === itemId));
  if (!block) throw new Error(`Probe intent has no single-recipe block producing ${itemId}`);
  return block;
}
