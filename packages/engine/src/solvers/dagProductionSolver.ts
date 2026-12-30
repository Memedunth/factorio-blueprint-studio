import type {
  IGameDataCatalog,
  IProductionSolver,
  ProductionEdge,
  ProductionGraphIR,
  ProductionIntent,
  ProductionNode
} from '@fbs/ir';
import { LinearProductionSolver } from './linearProductionSolver.js';
import { fuelDemand, productionMachineId } from './machineSelection.js';
import { productionTargets } from './productionTargets.js';
import { suppliedItemIds } from './suppliedItems.js';

export class DagProductionSolver implements IProductionSolver {
  readonly id = 'dag-solver-v1';

  async solve(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<ProductionGraphIR> {
    const recipeRates = new Map<string, number>();
    const rawInputs = new Map<string, { ratePerSec: number; isFluid: boolean }>();
    const active = new Set<string>();
    const supplied = suppliedItemIds(intent, catalog);
    const producersOf = (itemId: string) => (supplied.has(itemId) ? [] : catalog.getRecipesProducing(itemId));

    const addDemand = (itemId: string, ratePerSec: number, isFluid: boolean): boolean => {
      if (ratePerSec <= 1e-9) return true;
      const producers = producersOf(itemId);
      const recipe = producers[0];
      if (!recipe) {
        const prev = rawInputs.get(itemId);
        rawInputs.set(itemId, { ratePerSec: (prev?.ratePerSec ?? 0) + ratePerSec, isFluid });
        return true;
      }
      if (active.has(itemId) || producers.length > 1 || recipe.results.length !== 1) return false;
      const primary = recipe.results[0]!;
      const craftsPerSec = ratePerSec / primary.amount;
      recipeRates.set(recipe.id, (recipeRates.get(recipe.id) ?? 0) + craftsPerSec);
      const machineId = productionMachineId(recipe, intent, catalog);
      const drain = catalog.getEntity(machineId).sciencePackDrainRate ?? 1;
      active.add(itemId);
      const canExpand = recipe.ingredients.every((ing) => addDemand(ing.itemId, craftsPerSec * ing.amount * drain, ing.isFluid));
      active.delete(itemId);
      return canExpand;
    };

    const targets = productionTargets(intent);
    if (!targets.every((t) => addDemand(t.itemId, t.ratePerSec, false))) {
      return new LinearProductionSolver().solve(intent, catalog);
    }

    const visited = new Set<string>();
    const topoOrder: string[] = [];
    const visit = (recipeId: string): void => {
      if (visited.has(recipeId) || !recipeRates.has(recipeId)) return;
      visited.add(recipeId);
      const recipe = catalog.getRecipe(recipeId);
      for (const ing of recipe.ingredients) {
        const prod = producersOf(ing.itemId)[0];
        if (prod && recipeRates.has(prod.id)) visit(prod.id);
      }
      topoOrder.push(recipeId);
    };
    for (const recipeId of recipeRates.keys()) visit(recipeId);

    const nodes: ProductionNode[] = topoOrder.map((recipeId) => {
      const recipe = catalog.getRecipe(recipeId);
      const craftsPerSec = recipeRates.get(recipeId)!;
      const machineId = productionMachineId(recipe, intent, catalog);
      const machine = catalog.getEntity(machineId);
      const speed = machine.craftingSpeed ?? 1;
      const exactMachineCount = (craftsPerSec * recipe.craftTimeSec) / speed;
      const drain = machine.sciencePackDrainRate ?? 1;
      const inputs = recipe.ingredients.map((i) => ({
        itemId: i.itemId, ratePerSec: craftsPerSec * i.amount * drain, isFluid: i.isFluid
      }));
      const fuel = fuelDemand(machine, intent, catalog);
      if (fuel) {
        const ratePerSec = exactMachineCount * fuel.perSecond;
        inputs.push({ itemId: fuel.itemId, ratePerSec, isFluid: false });
        const previous = rawInputs.get(fuel.itemId);
        rawInputs.set(fuel.itemId, { ratePerSec: (previous?.ratePerSec ?? 0) + ratePerSec, isFluid: false });
      }
      return {
        id: recipeId,
        recipeId,
        machineId,
        exactMachineCount,
        ceilMachineCount: Math.ceil(exactMachineCount - 1e-9),
        inputs,
        outputs: recipe.results.map((r) => ({ itemId: r.itemId, ratePerSec: craftsPerSec * r.amount, isFluid: r.isFluid }))
      };
    });

    const edges: ProductionEdge[] = [];
    for (const node of nodes) {
      for (const inp of node.inputs) {
        const prod = producersOf(inp.itemId)[0];
        edges.push({
          fromNodeId: prod && recipeRates.has(prod.id) ? prod.id : 'RAW_INPUT',
          toNodeId: node.id,
          itemId: inp.itemId,
          ratePerSec: inp.ratePerSec,
          isFluid: inp.isFluid
        });
      }
    }
    for (const target of targets) {
      const producer = catalog.getRecipesProducing(target.itemId)[0];
      if (target.ratePerSec > 0 && producer && recipeRates.has(producer.id)) {
        const output = producer.results.find((result) => result.itemId === target.itemId)!;
        edges.push({
          fromNodeId: producer.id, toNodeId: 'FINAL_OUTPUT',
          itemId: target.itemId, ratePerSec: target.ratePerSec, isFluid: output.isFluid
        });
      }
    }

    return {
      nodes,
      edges,
      rawInputs: Array.from(rawInputs.entries()).map(([itemId, v]) => ({ itemId, ratePerSec: v.ratePerSec, isFluid: v.isFluid }))
    };
  }
}
