import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  EngineOrchestrator, beaconDensityCandidates, beaconTransmission, LinearProductionSolver, plannedMachineEffects, productionLoadout,
  productionLoadoutFor
} from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';

const catalog = new VanillaCatalog();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
};
const intent = (itemId: string, ratePerSec: number, extra: Partial<ProductionIntent['options']> = {}): ProductionIntent =>
  ({ targets: [{ itemId, ratePerSec }], options: { ...options, ...extra } });

describe('Factorio 2.0 beacon density', () => {
  it('transmits 1.5 * sqrt(n) speed modules in total', () => {
    const profile = catalog.getEntity('beacon').beaconProfile!;
    for (const n of [1, 4, 8]) expect(n * beaconTransmission(profile, n)).toBeCloseTo(1.5 * Math.sqrt(n), 9);
  });

  it.each([
    ['assembling-machine-3', 'processing-unit', [2.375, 4.25, 5.803301]],
    ['electric-furnace', 'iron-plate', [4.4, 7.4, 9.885281]]
  ] as const)('%s crafting speed with 1, 4 and 8 beacons', (machineId, recipeId, speeds) => {
    const machine = catalog.getEntity(machineId);
    const { items } = productionLoadout(catalog, machine, catalog.getRecipe(recipeId), 'beaconed-t3');
    for (const [index, n] of [1, 4, 8].entries()) {
      expect(plannedMachineEffects(catalog, machine, items, n).craftingSpeed).toBeCloseTo(speeds[index]!, 5);
    }
  });

  it('defaults to one beacon and tries denser rows first when asked', () => {
    expect(beaconDensityCandidates(intent('iron-plate', 1))).toEqual([1]);
    expect(beaconDensityCandidates(intent('iron-plate', 1, { beaconDensity: 4 }))).toEqual([4, 1]);
    expect(beaconDensityCandidates(intent('iron-plate', 1, { beaconDensity: 8 }))).toEqual([8, 4, 1]);
    expect(beaconDensityCandidates(intent('iron-plate', 1, { beaconDensity: 'auto' }))).toEqual([8, 4, 1]);
    expect(beaconDensityCandidates(intent('iron-plate', 1, { beaconDensity: 'auto', optimizationProfile: 'cheap' }))).toEqual([1]);
  });

  it('keeps 8 beacons only for fluid-free recipes', () => {
    const plant = catalog.getEntity('chemical-plant');
    const plastic = productionLoadoutFor(catalog, intent('plastic-bar', 1, { beaconDensity: 8 }), plant, catalog.getRecipe('plastic-bar'));
    expect(plastic.beaconCount).toBe(4);
    const furnace = catalog.getEntity('electric-furnace');
    const iron = productionLoadoutFor(catalog, intent('iron-plate', 1, { beaconDensity: 8 }), furnace, catalog.getRecipe('iron-plate'));
    expect(iron.beaconCount).toBe(8);
  });

  it('keeps the exact production balance with denser beacons', async () => {
    const solver = new LinearProductionSolver();
    for (const beaconDensity of [1, 4, 8] as const) {
      const graph = await solver.solve(intent('iron-plate', 30, { beaconDensity }), catalog);
      const smelter = graph.nodes.find(({ recipeId }) => recipeId === 'iron-plate')!;
      expect(smelter.beaconCount).toBe(beaconDensity);
      expect(smelter.outputs.find(({ itemId }) => itemId === 'iron-plate')!.ratePerSec).toBeCloseTo(30, 9);
      // Productivity +20% from two Prod 3 modules: 30 plates need 25 ore.
      expect(graph.rawInputs.find(({ itemId }) => itemId === 'iron-ore')!.ratePerSec).toBeCloseTo(25, 9);
    }
    const counts = await Promise.all(([1, 4, 8] as const).map(async (beaconDensity) =>
      (await solver.solve(intent('iron-plate', 30, { beaconDensity }), catalog)).nodes[0]!.ceilMachineCount));
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    expect(counts[2]).toBeLessThan(counts[0]!);
  });

  it.each([
    ['processing-unit', 2, undefined], ['processing-unit', 2, 'compact-factory']
  ] as const)('auto under the compact profile never loses to one beacon: %s %d/s %s', async (itemId, ratePerSec, layoutMode) => {
    const run = (beaconDensity: 1 | 'auto') => new EngineOrchestrator().run(
      { ...intent(itemId, ratePerSec, { beaconDensity }), ...(layoutMode && { layoutMode }) }, catalog);
    const single = (await run(1)).quality.factory;
    const auto = await run('auto');
    expect(auto.quality.factory.area).toBeLessThanOrEqual(single.area);
    expect(auto.quality.factory.profileScore).toBeGreaterThanOrEqual(single.profileScore);
    expect(auto.trace.graph.nodes.some(({ beaconCount }) => (beaconCount ?? 0) > 1)).toBe(true);
  }, 60_000);
});
