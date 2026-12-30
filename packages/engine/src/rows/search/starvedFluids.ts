import type { IGameDataCatalog, ProductionGraphIR } from '@fbs/ir';
import { controlledCrackingFluid } from '../../stamps/crackingControl.js';
import { fluidReserves } from './fluidReserves.js';
import { fluidReach } from '../../validators/fluidReach.js';

/** Port share still considered rounding. */
const slack = 1e-3;

/**
 * Fluids the graph gives outside that its own recipes with speed headroom would take before the port
 * (`FLUID_PORT_STARVED`). Cracking is not counted: a condition holds it back (`fluidReserves`).
 */
export function starvedFluids(graph: ProductionGraphIR, catalog: IGameDataCatalog): string[] {
  const { nodes, edges } = graph;
  const held = new Set(fluidReserves(graph).map(({ recipe }) => recipe));
  const leaving = new Map<string, number>();
  const open = new Set<string>();
  for (const { itemId, isFluid, ratePerSec, toNodeId } of edges) if (toNodeId === 'FINAL_OUTPUT' || toNodeId === 'SURPLUS_OUTPUT') {
    open.add(itemId);
    if (isFluid) leaving.set(itemId, (leaving.get(itemId) ?? 0) + ratePerSec);
  }
  const reach = fluidReach(nodes, open, ({ ceilMachineCount }) => ceilMachineCount);
  return [...leaving].filter(([itemId, promised]) => {
    let [supply, taken] = [0, 0];
    for (const { recipeId, inputs, outputs } of nodes) {
      for (const flow of outputs) if (flow.itemId === itemId) supply += flow.ratePerSec * reach.maker(recipeId, itemId);
      if (held.has(recipeId) && controlledCrackingFluid(catalog, recipeId) === itemId) continue;
      for (const flow of inputs) if (flow.itemId === itemId) taken += flow.ratePerSec * reach.taker(recipeId);
    }
    return taken > 0 && taken + promised > supply * (1 + slack);
  }).map(([itemId]) => itemId);
}
