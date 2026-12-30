import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { graphStop } from './coproductStop.js';
import { buildProductionModel, productionGraphFromRates } from './linearProductionSolver.js';
import { flowTolerance, solveLinearProgram } from './simplex.js';

/** The share of fluid that cracking takes by plan too: just enough for it to be in the blueprint and drain the pipe when the rest stops. */
const crackedShare = 0.02;

/**
 * A plan in which refining does not stall: all surplus goes by cracking to the last fluid from which nothing more can be
 * made, and the port takes only that one, while a fluid taken by one recipe also has cracking. Players do the same: heavy
 * and light oil are cracked to gas when there is too much of them. Slightly more crude oil is used. `undefined` when
 * there is no such plan.
 */
export function drainedPlan(intent: ProductionIntent, catalog: IGameDataCatalog, graph: ProductionGraphIR): ProductionGraphIR | undefined {
  const model = buildProductionModel(intent, catalog);
  if (!model) return undefined;
  const { columns, items, materials, matrix, required, surplusStart, costs } = model;
  const wanted = new Set(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId));
  const crackable = new Set<string>();
  const least = new Map<number, number>();
  for (const maker of graph.nodes) {
    const together = new Set(maker.outputs.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId));
    if (together.size < 2) continue;
    for (const itemId of together) {
      const crackers = columns.flatMap(({ ingredients, results }, index) => {
        const amount = ingredients.find((flow) => flow.itemId === itemId)?.amount ?? 0;
        return amount && results.every((flow) => flow.itemId !== itemId && together.has(flow.itemId)) ? [{ index, amount }] : [];
      });
      if (!crackers.length) continue;
      crackable.add(itemId);
      const made = maker.outputs.find((flow) => flow.itemId === itemId)!.ratePerSec;
      if (!wanted.has(itemId)) least.set(crackers[0]!.index, crackedShare * made / crackers[0]!.amount);
    }
  }
  if (!crackable.size) return undefined;
  // One row per cracking: its rate minus its own reserve equals the smallest.
  const rows = [...least];
  const blank = rows.map(() => 0);
  const width = matrix[0]!.length;
  const rates = solveLinearProgram(
    [...matrix.map((row) => [...row, ...blank]), ...rows.map(([column], at) => [...Array.from({ length: width }, (_, index) => Number(index === column)), ...rows.map((_, own) => -Number(own === at))])],
    [...required, ...rows.map(([, rate]) => rate)],
    [[...Array.from({ length: width }, (_, index) => Number(index >= surplusStart && crackable.has(items[index - surplusStart]!))), ...blank], ...costs.map((row) => [...row, ...blank])]
  );
  if (items.some((itemId, index) => materials.get(itemId) && crackable.has(itemId) && rates[surplusStart + index]! >= flowTolerance)) return undefined;
  const drained = productionGraphFromRates(model, rates.slice(0, width));
  return graphStop(drained) ? undefined : drained;
}
