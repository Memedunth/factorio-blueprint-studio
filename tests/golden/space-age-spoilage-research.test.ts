import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { buildProductionModel, LinearProductionSolver, spoilageMachineId, totalProductivity } from '@fbs/engine';
import type { IProductionSolver, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * The spoilage step and recipe productivity from research against the 2.1.25 prototype numbers to 1e-6.
 * The expectations are computed here by hand; the test first pins the prototype numbers they are computed from.
 *
 * Spoilage: a bacterium spoils into ore 1:1 in `spoil_ticks / 60` s, without a machine. A flow of `r` items/s that wait
 * `T` s holds `r · T` items in the buffer (Little's law); this is the `exactMachineCount` of the step node.
 * Research (`EffectReceiver::productivity_limits` in `prototype-api.json`): productivity =
 * `min(maximum_productivity = 3, max(0, max(-0.8, base_effect + modules) + Σ change · level))`.
 */
const catalog = await loadSpaceAgeCatalog();
const solvers: Array<[string, IProductionSolver]> = [['HiGHS', new HighsProductionSolver()], ['LP', new LinearProductionSolver()]];
type Options = ProductionIntent['options'];
const base: Options = { gameVersion: 'space-age', beltTier: 'red', assemblerTier: 3, outputMode: 'blueprint-book' };
const close = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(1e-6);
const node = (graph: ProductionGraphIR, recipeId: string) => {
  const found = graph.nodes.find((entry) => entry.recipeId === recipeId);
  if (!found) throw new Error(`No ${recipeId} in ${graph.nodes.map(({ recipeId: id }) => id).join(', ')}`);
  return found;
};
const rateOf = (flows: ProductionGraphIR['nodes'][number]['inputs'], itemId: string) =>
  flows.filter((entry) => entry.itemId === itemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);

describe('ore from bacteria on Gleba', () => {
  it('pins the prototype numbers', () => {
    for (const [bacteria, ore] of [['iron-bacteria', 'iron-ore'], ['copper-bacteria', 'copper-ore']] as const) {
      expect(catalog.getSpoilage(bacteria)).toEqual({ spoilTimeSec: 60, resultItemId: ore });
      const cultivation = catalog.getRecipe(`${bacteria}-cultivation`);
      expect([cultivation.craftTimeSec, cultivation.ingredients.map(({ itemId, amount }) => [itemId, amount]),
        cultivation.results.map(({ itemId, amount }) => [itemId, amount])])
        .toEqual([4, [[bacteria, 1], ['bioflux', 1]], [[bacteria, 4]]]);
    }
    const biochamber = catalog.getEntity('biochamber');
    expect([biochamber.craftingSpeed, biochamber.baseProductivity, biochamber.burnerPowerKW, catalog.getFuelValueMJ('nutrients')])
      .toEqual([2, 0.5, 500, 2]);
    // The profile makes exactly two spoilages a production step.
    expect(catalog.listSpoilageSteps().map(({ id, craftTimeSec, ingredients, results }) =>
      [id, craftTimeSec, ingredients[0]!.itemId, results[0]!.itemId])).toEqual([
      ['iron-bacteria-spoiling', 60, 'iron-bacteria', 'iron-ore'], ['copper-bacteria-spoiling', 60, 'copper-bacteria', 'copper-ore']
    ]);
  });

  for (const [name, solver] of solvers) {
    for (const [bacteria, ore] of [['iron-bacteria', 'iron-ore'], ['copper-bacteria', 'copper-ore']] as const) {
      for (const rate of [1, 0.37]) {
        it(`${name}: ${rate} ${ore}/s on Gleba comes from ${bacteria} that spoils`, async () => {
          const graph = await solver.solve({ targets: [{ itemId: ore, ratePerSec: rate }], options: { ...base, surfaceId: 'gleba' } }, catalog);
          // There is no ore on Gleba: the only raw material is the harvest.
          expect(graph.rawInputs.map(({ itemId }) => itemId).sort()).toEqual(['jellynut', 'yumako']);
          const spoiling = node(graph, `${bacteria}-spoiling`);
          expect(spoiling.machineId).toBe(spoilageMachineId);
          close(rateOf(spoiling.inputs, bacteria), rate);
          close(rateOf(spoiling.outputs, ore), rate);
          // Buffer: r bacteria/s × 60 s.
          close(spoiling.exactMachineCount, rate * 60);
          expect(spoiling.ceilMachineCount).toBe(Math.ceil(rate * 60 - 1e-9));
          // Cultivation in a biochamber: a craft takes 1 bacterium and 1 bioflux, gives 4 · (1 + 0.5) = 6, net 5. r / 5 crafts,
          // (r / 5) · 4 s / speed 2 machines, fuel 500 kW / 2 MJ = 0.25 nutrients/s per machine.
          const cultivation = node(graph, `${bacteria}-cultivation`);
          expect(cultivation.machineId).toBe('biochamber');
          close(cultivation.exactMachineCount, rate / 5 * 4 / 2);
          close(rateOf(cultivation.inputs, 'bioflux'), rate / 5);
          // A 25 % margin on the external fuel line; a machine that burns less than the floor of 5 / 300 gets `5 / 300 + 0.4 · x`.
          // A batch of 40 · 1.5 = 60 nutrients at least once per 300 / 3 = 100 s, that is 0.6/s. The machines would burn
          // less, so the rate N is split proportionally between cultivation, bioflux (r / 5 + N / 12 bioflux/s, 2/s per
          // machine) and the nutrient maker (N / 60 machines, without margin).
          // Ingredient freshness: mash spoils in 180 s and a machine holds two crafts, so a bioflux craft happens at least
          // once per 180 / 2 / 2 = 45 s: 6 / 45 bioflux/s. Without r / 5 for cultivation the rest goes into nutrients: 5 per
          // batch of 60. For r = 0.37 that is 60 · (6 / 45 - 0.074) / 5 = 0.712 instead of 0.6; for r = 1 cultivation takes
          // more, so 0.6 stays.
          const made = Math.max(0.6, 60 * (6 / 45 - rate / 5) / 5);
          close(made, rate === 1 ? 0.6 : 0.712);
          const burn = (machines: number) => machines * 0.25 >= 5 / 300 - 1e-12 ? machines * 0.25 : 5 / 300 + 0.4 * machines * 0.25;
          const grown = 1.25 * burn(rate / 5 * 4 / 2);
          const burned = grown + 1.25 * burn((rate / 5 + made / 12) / 2) + burn(made / 60);
          expect(burned).toBeLessThan(made);
          close(rateOf(cultivation.inputs, 'nutrients'), made * grown / burned);
          close(rateOf(cultivation.outputs, bacteria), rate / 5 * 6);
          expect(graph.edges.find(({ fromNodeId, toNodeId }) => fromNodeId === cultivation.id && toNodeId === spoiling.id)?.ratePerSec)
            .toBeCloseTo(rate, 9);
        });
      }
    }
  }
});

describe('recipe productivity from research', () => {
  const levels = (level: number) => ({ constraints: { technologyLevels: { 'steel-plate-productivity': level } } });

  it('pins the prototype numbers', () => {
    expect(catalog.getTechnology('steel-plate-productivity')).toMatchObject({
      maxLevel: 'infinite',
      effects: [
        { type: 'change-recipe-productivity', modifier: 0.1, target: 'steel-plate' },
        { type: 'change-recipe-productivity', modifier: 0.1, target: 'casting-steel' }
      ]
    });
    const steel = catalog.getRecipe('steel-plate');
    expect([steel.craftTimeSec, steel.ingredients[0], steel.results[0], steel.allowProductivity])
      .toEqual([16, { itemId: 'iron-plate', amount: 5, isFluid: false }, { itemId: 'steel-plate', amount: 1, isFluid: false }, true]);
    const casting = catalog.getRecipe('casting-steel');
    expect([casting.craftTimeSec, casting.ingredients[0], casting.results[0], casting.allowProductivity])
      .toEqual([3.2, { itemId: 'molten-iron', amount: 30, isFluid: true }, { itemId: 'steel-plate', amount: 1, isFluid: false }, true]);
    expect([catalog.getEntity('electric-furnace').craftingSpeed, catalog.getEntity('electric-furnace').baseProductivity]).toEqual([2, undefined]);
    expect([catalog.getEntity('foundry').craftingSpeed, catalog.getEntity('foundry').baseProductivity]).toEqual([4, 0.5]);
    // Of 18 research effects only `scrap-recycling` takes a recipe closed to module productivity.
    const targets = catalog.listTechnologies().flatMap(({ effects }) => effects ?? [])
      .filter(({ type }) => type === 'change-recipe-productivity').map(({ target }) => target!);
    expect(targets).toHaveLength(18);
    expect(targets.filter((id) => !catalog.getRecipe(id).allowProductivity)).toEqual(['scrap-recycling']);
  });

  // `allow_productivity: false` closes modules but not research: `scrap-recycling-productivity` applies to scrap recycling.
  // Craft 0.2 s, recycler 0.5: 0.4 machines per craft/s, output of every result × (1 + 0.1 · L), limit 3.
  for (const [level, productivity] of [[0, 0], [2, 0.2], [40, 3]] as const) {
    it(`scrap-recycling closed to modules takes research productivity at level ${level}`, () => {
      const recipe = catalog.getRecipe('scrap-recycling');
      expect([recipe.allowProductivity, recipe.craftTimeSec, catalog.getEntity('recycler').craftingSpeed]).toEqual([false, 0.2, 0.5]);
      const model = buildProductionModel({
        targets: [{ itemId: 'holmium-ore', ratePerSec: 1 }],
        options: { ...base, surfaceId: 'fulgora', constraints: { technologyLevels: { 'scrap-recycling-productivity': level } } }
      }, catalog)!;
      const column = model.columns.find(({ recipe: { id } }) => id === 'scrap-recycling')!;
      close(column.machinesPerCraft, 0.4);
      for (const [index, result] of column.results.entries()) close(result.amount, recipe.results[index]!.amount * (1 + productivity));
    });
  }

  it('the formula: research after the limits, then the cap of 3', () => {
    const furnace = catalog.getEntity('electric-furnace');
    const foundry = catalog.getEntity('foundry');
    close(totalProductivity(furnace, 0, 0.3), 0.3);
    close(totalProductivity(foundry, 0, 0.3), 0.8);
    close(totalProductivity(furnace, 0, 3.5), 3);
    close(totalProductivity(foundry, 0, 2.6), 3);
    // The -0.8 limit applies before research: -1.2 from modules becomes -0.8, and +1 from research gives 0.2 (without the limit, 0).
    close(totalProductivity(furnace, -1.2, 1), 0.2);
  });

  // steel-plate in an electric furnace (no built-in bonus): 1 steel/s, craft 16 s, speed 2. Productivity p = 0.1 · L
  // up to 3 inclusive: 1 / (1 + p) crafts, 8 / (1 + p) machines, 5 / (1 + p) iron.
  for (const [name, solver] of solvers) {
    for (const [level, productivity] of [[0, 0], [1, 0.1], [7, 0.7], [30, 3], [35, 3]] as const) {
      it(`${name}: steel-plate in an electric furnace at research level ${level}`, async () => {
        const graph = await solver.solve({
          targets: [{ itemId: 'steel-plate', ratePerSec: 1 }],
          options: { ...base, furnaceTier: 'electric', surfaceId: 'nauvis', ...levels(level) }
        }, catalog);
        const steel = node(graph, 'steel-plate');
        expect(steel.machineId).toBe('electric-furnace');
        close(steel.exactMachineCount, 8 / (1 + productivity));
        close(rateOf(steel.inputs, 'iron-plate'), 5 / (1 + productivity));
        close(rateOf(steel.outputs, 'steel-plate'), 1);
      });
    }
  }

  // casting-steel in a foundry (+50 % built in): craft 3.2 s, speed 4, 30 molten iron per steel. p = min(3, 0.5 + 0.1 · L):
  // 0.8 machines per craft/s, 1 + p steel per craft.
  for (const [level, productivity] of [[0, 0.5], [1, 0.6], [25, 3], [26, 3], [40, 3]] as const) {
    it(`casting-steel in a foundry at research level ${level} (with built-in productivity)`, () => {
      const model = buildProductionModel({
        targets: [{ itemId: 'steel-plate', ratePerSec: 1 }], options: { ...base, surfaceId: 'vulcanus', ...levels(level) }
      }, catalog)!;
      const column = model.columns.find(({ recipe }) => recipe.id === 'casting-steel')!;
      expect(column.machineId).toBe('foundry');
      close(column.machinesPerCraft, 0.8);
      close(column.results[0]!.amount, 1 + productivity);
      close(column.ingredients.find(({ itemId }) => itemId === 'molten-iron')!.amount, 30);
    });
  }

  it('without technology levels (or with an empty record) the plan is the plan of 13.1', async () => {
    const request = (extra: Partial<Options>): ProductionIntent =>
      ({ targets: [{ itemId: 'steel-plate', ratePerSec: 1 }], options: { ...base, furnaceTier: 'electric', surfaceId: 'nauvis', ...extra } });
    for (const [, solver] of solvers) {
      const plain = await solver.solve(request({}), catalog);
      expect(await solver.solve(request({ constraints: { technologyLevels: {} } }), catalog)).toEqual(plain);
      expect(await solver.solve(request(levels(0)), catalog)).toEqual(plain);
      // A level of a technology that takes no recipe of the plan does not change the plan.
      expect(await solver.solve(request({ constraints: { technologyLevels: { 'rocket-fuel-productivity': 5 } } }), catalog)).toEqual(plain);
    }
  });
});
