import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines, VanillaCatalog } from '@fbs/data';
import { LinearProductionSolver, SPOILABLE_FUEL_LINE_MARGIN, spoilableMachineFuelRate } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import {
  SPOILABLE_CATALYST_CRAFT_SHARE, SPOILABLE_FUEL_BATCH_SHARE, SPOILAGE_MADE_FUEL_FRESHNESS
} from '../../packages/engine/src/solvers/spoilableFuel.js';

const spaceAge = await loadSpaceAgeCatalog();
const vanilla = new VanillaCatalog();

describe('spoilable fuel floor and margin', () => {
  it('uses nominal rate at or above slotFill/spoilTimeSec, and floor + 0.4 * nominal below it', () => {
    const floor = 5 / 300;
    expect(spoilableMachineFuelRate(floor, 5, 300)).toBeCloseTo(floor, 12);
    expect(spoilableMachineFuelRate(0.25, 5, 300)).toBeCloseTo(0.25, 12);
    expect(spoilableMachineFuelRate(0.008, 5, 300)).toBeCloseTo(floor + 0.4 * 0.008, 12);
    expect(spoilableMachineFuelRate(0, 5, 300)).toBeCloseTo(floor, 12);
  });

  it('converges identically in Linear and HiGHS solvers for agricultural-science-pack without fake outputs', async () => {
    for (const ratePerSecond of [0.1, 1]) {
      const intent: ProductionIntent = {
        targets: [{ itemId: 'agricultural-science-pack', ratePerSecond }],
        options: { gameVersion: 'space-age', beltTier: 'red', outputMode: 'single-blueprint', surfaceId: 'gleba' }
      };
      const linear = await new LinearProductionSolver().solve(intent, spaceAge);
      const highs = await new HighsProductionSolver().solve(intent, spaceAge);

      // No fake FINAL_OUTPUT for nutrients.
      expect(linear.edges.some((e) => e.toNodeId === 'FINAL_OUTPUT' && e.itemId === 'nutrients')).toBe(false);
      expect(highs.edges.some((e) => e.toNodeId === 'FINAL_OUTPUT' && e.itemId === 'nutrients')).toBe(false);

      // pentapod-egg has a single merged nutrients input (ingredient + fuel + margin).
      for (const graph of [linear, highs]) {
        const egg = graph.nodes.find((n) => n.recipeId === 'pentapod-egg')!;
        expect(egg.inputs.filter((i) => i.itemId === 'nutrients')).toHaveLength(1);
        const sci = graph.nodes.find((n) => n.recipeId === 'agricultural-science-pack')!;
        const sciFuel = sci.inputs.find((i) => i.itemId === 'nutrients')!.ratePerSec;
        const sciNomPer = (sci.exactMachineCount * 0.25) / sci.ceilMachineCount;
        const sciExpected = sci.ceilMachineCount * spoilableMachineFuelRate(sciNomPer, 5, 300) * SPOILABLE_FUEL_LINE_MARGIN;
        expect(sciFuel).toBeCloseTo(sciExpected, 9);
      }

      // Linear and HiGHS agree on raw inputs and nutrients output.
      const rawLinear = new Map(linear.rawInputs.map((r) => [r.itemId, r.ratePerSec]));
      const rawHighs = new Map(highs.rawInputs.map((r) => [r.itemId, r.ratePerSec]));
      expect([...rawHighs.keys()].sort()).toEqual([...rawLinear.keys()].sort());
      for (const [itemId, rate] of rawLinear) {
        expect(rawHighs.get(itemId)).toBeCloseTo(rate, 8);
      }
    }
  });

  it('leaves vanilla plans completely unaffected (no spoilable items)', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'red', outputMode: 'single-blueprint', furnaceTier: 'steel' }
    };
    const graph = await new LinearProductionSolver().solve(intent, vanilla);
    expect(graph.rawInputs.find((r) => r.itemId === 'iron-ore')?.ratePerSec).toBeCloseTo(30, 9);
  });

  // The stand, 2026-12-22: `electronic-circuit` on a Gleba main bus made nothing at any rate until its plan kept these rules.
  const planOf = (itemId: string, ratePerSecond: number) => new HighsProductionSolver().solve({
    layoutMode: 'main-bus', targets: [{ itemId, ratePerSecond }],
    options: {
      gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'gleba',
      preferredMachines: [...(spaceAgePreferredMachines as Readonly<Record<string, readonly string[]>>).gleba!]
    }
  }, spaceAge);
  const recipes = (graph: Awaited<ReturnType<typeof planOf>>) => graph.nodes.map(({ recipeId }) => recipeId);

  it('grows bacteria only where the loop crafts often enough to keep them from spoiling', async () => {
    for (const rate of [0.1, 0.3]) {
      const slow = recipes(await planOf('electronic-circuit', rate));
      expect(slow).toEqual(expect.arrayContaining(['iron-bacteria', 'copper-bacteria']));
      expect(slow.filter((id) => id.endsWith('-cultivation'))).toEqual([]);
    }
    const fast = await planOf('electronic-circuit', 1);
    for (const id of ['iron-bacteria-cultivation', 'copper-bacteria-cultivation']) {
      const { recipeId, exactMachineCount, ceilMachineCount, machineId } = fast.nodes.find((node) => node.recipeId === id)!;
      const perMachine = exactMachineCount / ceilMachineCount * spaceAge.getEntity(machineId).craftingSpeed! / spaceAge.getRecipe(recipeId).craftTimeSec;
      expect(perMachine).toBeGreaterThanOrEqual(1 / (60 * SPOILABLE_CATALYST_CRAFT_SHARE));
    }
  });

  it('makes the fuel from one source and at least one batch per third of its life', async () => {
    const graph = await planOf('electronic-circuit', 1);
    const sources = graph.nodes.filter(({ outputs }) => outputs.some(({ itemId }) => itemId === 'nutrients'));
    expect(sources.map(({ recipeId }) => recipeId)).toEqual(['nutrients-from-bioflux']);
    const made = sources[0]!.outputs.find(({ itemId }) => itemId === 'nutrients')!.ratePerSec;
    const batch = 60; // 40 and the +50 % of a biochamber
    expect(batch / made).toBeLessThanOrEqual(300 * SPOILABLE_FUEL_BATCH_SHARE + 1e-6);
  });

  it('doubles the margin of nutrients made from spoilage, which come out half spoiled', async () => {
    const graph = await planOf('electronic-circuit', 0.1);
    expect(recipes(graph)).toContain('nutrients-from-spoilage');
    const { inputs, exactMachineCount } = graph.nodes.find(({ recipeId }) => recipeId === 'jellynut-processing')!;
    const margin = 1 + (SPOILABLE_FUEL_LINE_MARGIN - 1) / SPOILAGE_MADE_FUEL_FRESHNESS;
    expect(inputs.find(({ itemId }) => itemId === 'nutrients')!.ratePerSec).toBeCloseTo(exactMachineCount * 0.25 * margin, 9);
  });

  it('adds no fuel when the target alone keeps the batches frequent', async () => {
    const graph = await new HighsProductionSolver().solve({
      targets: [{ itemId: 'nutrients', ratePerSecond: 1 }],
      options: { gameVersion: 'space-age', beltTier: 'red', outputMode: 'single-blueprint', surfaceId: 'gleba', suppliedItems: [{ itemId: 'bioflux' }] }
    }, spaceAge);
    const { recipeId, inputs } = graph.nodes.find(({ outputs }) => outputs.some(({ itemId }) => itemId === 'nutrients'))!;
    expect(recipeId).toBe('nutrients-from-bioflux');
    expect(inputs.find(({ itemId }) => itemId === 'nutrients')!.ratePerSec).toBeLessThan(0.05);
  });
});
