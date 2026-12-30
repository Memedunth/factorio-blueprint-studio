import type { IGameDataCatalog, ProductionEdge, ProductionGraphIR, ProductionNode, ValidationIssue } from '@fbs/ir';
import { isSpoilageNode } from '../surfaces/spoilage.js';

/** Diagnostic code of a spoilage step that has no layout yet. */
export const spoilageStepIssueCode = 'SPOILAGE_STEP_NOT_BUILT';

/** Spoilage step nodes of the graph, in its order. */
export function spoilageStepNodes(graph: ProductionGraphIR, catalog: IGameDataCatalog): ProductionNode[] {
  return graph.nodes.filter((node) => isSpoilageNode(node, catalog));
}

/**
 * The graph without spoilage steps - what the stamps build. A flow from a machine into a spoilage step becomes a factory
 * output (`FINAL_OUTPUT`), a flow from a step to a machine an input (`RAW_INPUT`, added to `rawInputs` after the existing
 * ones, in edge order). A flow that only passes through the buffer (raw or supplied straight into the step, the step
 * straight into a target or surplus) leaves the stamps nothing to build: its edge is dropped, and what was supplied into
 * the step is removed from `rawInputs`. Without spoilage steps the same graph is returned.
 */
export function withoutSpoilageSteps(graph: ProductionGraphIR, catalog: IGameDataCatalog): ProductionGraphIR {
  const steps = new Set(spoilageStepNodes(graph, catalog).map(({ id }) => id));
  if (steps.size === 0) return graph;
  const edges: ProductionEdge[] = [];
  let rawInputs = graph.rawInputs.map((flow) => ({ ...flow }));
  for (const edge of graph.edges) {
    const from = steps.has(edge.fromNodeId);
    const to = steps.has(edge.toNodeId);
    if (from && (to || edge.toNodeId === 'SURPLUS_OUTPUT' || edge.toNodeId === 'FINAL_OUTPUT')) continue;
    if (to && edge.fromNodeId === 'RAW_INPUT') {
      const raw = rawInputs.find(({ itemId }) => itemId === edge.itemId);
      if (raw) raw.ratePerSec = Number((raw.ratePerSec - edge.ratePerSec).toPrecision(14));
      rawInputs = rawInputs.filter(({ ratePerSec }) => ratePerSec > 1e-9);
    } else if (to) {
      edges.push({ ...edge, toNodeId: 'FINAL_OUTPUT' });
    } else if (from) {
      edges.push({ ...edge, fromNodeId: 'RAW_INPUT' });
      const raw = rawInputs.find(({ itemId }) => itemId === edge.itemId);
      if (raw) raw.ratePerSec = Number((raw.ratePerSec + edge.ratePerSec).toPrecision(14));
      else rawInputs.push({ itemId: edge.itemId, ratePerSec: edge.ratePerSec, isFluid: edge.isFluid });
    } else {
      edges.push(edge);
    }
  }
  return { nodes: graph.nodes.filter(({ id }) => !steps.has(id)), edges, rawInputs };
}

const rate = (value: number) => Number(value.toPrecision(6));

/**
 * Diagnostics of a spoilage step: what spoils, into what, at what rate and how many items wait at once (the node's
 * `exactMachineCount` is rate × spoil time). In a book it is a warning: the blocks before and after the step are built,
 * the item leaves the book as an output and returns as an input. The single-blueprint composer (`compact-factory`,
 * `main-bus`) does not bridge the gap: there it is an error.
 */
export function spoilageStepIssue(node: ProductionNode, catalog: IGameDataCatalog, severity: ValidationIssue['severity']): ValidationIssue {
  const recipe = catalog.getRecipe(node.recipeId);
  const input = node.inputs[0];
  const output = node.outputs[0];
  const what = input && output ? `${input.itemId} spoils into ${output.itemId} at ${rate(output.ratePerSec)}/s` : recipe.id;
  return {
    code: spoilageStepIssueCode, severity, blockId: node.id,
    message: `${what}: about ${rate(node.exactMachineCount)} ${input?.itemId ?? 'items'} wait ${rate(recipe.craftTimeSec)} s to spoil; `
      + (catalog.getStackSize ? 'compact-factory does not support spoilage buffers' : 'missing stack sizes for the spoilage buffer')
      + (severity === 'warning' ? `: the book stops at ${input?.itemId ?? 'the item'} and starts again from ${output?.itemId ?? 'its result'}` : '')
  };
}
