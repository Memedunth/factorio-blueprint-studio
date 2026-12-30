import { isSpoilageNode } from '@fbs/engine';
import type { FactoryPlanIR, IGameDataCatalog } from '@fbs/ir';

/**
 * Space Age spoilage steps: a graph node without a machine (`machineId: ''`) in which an item waits until it spoils into
 * another one (bacteria → ore). The interface shows it as items waiting, not as machines.
 */
export interface SpoilageStep {
  recipeId: string;
  /** The item that spoils. */
  fromItemId: string;
  /** The item it spoils into. */
  toItemId: string;
  /** Spoil time from the catalog (`getSpoilage`), otherwise the pseudo-recipe's time. */
  spoilTimeSec: number;
}

/** A spoilage step in a plan block: how many items wait at once and at what rate the result comes out. */
export interface SpoilageBlock extends SpoilageStep {
  /** Items waiting: the node's `exactMachineCount` (rate × spoil time). */
  waiting: number;
  ratePerSec: number;
}

const cache = new WeakMap<IGameDataCatalog, ReadonlyMap<string, SpoilageStep>>();

/** Spoilage steps of the catalog by pseudo-recipe ID; empty in a set without spoilage (vanilla). */
export function spoilageStepsOf(catalog: IGameDataCatalog): ReadonlyMap<string, SpoilageStep> {
  let steps = cache.get(catalog);
  if (!steps) {
    const found = new Map<string, SpoilageStep>();
    for (const recipe of catalog.listSpoilageSteps?.() ?? []) {
      const from = recipe.ingredients[0]?.itemId;
      const to = recipe.results[0]?.itemId;
      if (from === undefined || to === undefined) continue;
      found.set(recipe.id, {
        recipeId: recipe.id, fromItemId: from, toItemId: to,
        spoilTimeSec: catalog.getSpoilage?.(from)?.spoilTimeSec ?? recipe.craftTimeSec
      });
    }
    steps = found;
    cache.set(catalog, steps);
  }
  return steps;
}

/** Plan blocks that are spoilage steps, by block ID. */
export function spoilageBlocksOf(plan: FactoryPlanIR | undefined, catalog: IGameDataCatalog): ReadonlyMap<string, SpoilageBlock> {
  const blocks = new Map<string, SpoilageBlock>();
  const steps = spoilageStepsOf(catalog);
  if (!plan || !steps.size) return blocks;
  for (const block of plan.blocks) {
    const node = block.nodes.find((candidate) => isSpoilageNode(candidate, catalog));
    const step = node && steps.get(node.recipeId);
    if (!node || !step) continue;
    blocks.set(block.id, {
      ...step, waiting: node.exactMachineCount,
      ratePerSec: node.outputs.find(({ itemId }) => itemId === step.toItemId)?.ratePerSec ?? 0
    });
  }
  return blocks;
}
