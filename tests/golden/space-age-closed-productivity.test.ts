import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import { LinearProductionSolver, machineEffects, recipeProductivity } from '@fbs/engine';
import type { IGameDataCatalog, IProductionSolver, ProductionGraphIR, ProductionIntent, TechnologyPrototype } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * Built-in productivity on recipes closed to productivity. The expectations are computed here by hand from the 2.1.25
 * prototype numbers, not taken from the engine.
 *
 * Rule (`prototype-api.json` 2.1.25): `RecipePrototype::allow_productivity` is one of the module effect restrictions of
 * a recipe (`allow_speed`, `allow_consumption`…; the message `item-limitation.productivity-effect`;
 * `LuaRecipePrototype::allowed_effects` is "allowed module effects"), and `EffectTypeLimitation` limits the effects of
 * modules and beacons. The built-in machine bonus (`EffectReceiver::base_effect`) and research
 * (`change-recipe-productivity`) are not modules and apply to a closed recipe too. Closed recipe:
 * `min(3, max(0, max(-0.8, base_effect) + research)))`; open: with modules as well. Measured in the game: the
 * `electromagnetic-plant` recipe in an electromagnetic plant gave 1.500/s on the inputs of a plan for 1.010/s without
 * the bonus, that is +50 %.
 *
 * Four cases × foundry and electromagnetic plant: recipe open / closed × machine with / without a bonus × with / without
 * research. The data set has no research on closed recipes of the foundry and the plant (of 18 effects only
 * `scrap-recycling` is closed), so a test technology on top of the catalog adds it.
 */
const spaceAge = await loadSpaceAgeCatalog();
const testTechnology = 'test-closed-recipe-productivity';
/** Space Age catalog with one infinite technology of +10 % per level on `targets`. */
function withResearch(catalog: IGameDataCatalog, targets: readonly string[]): IGameDataCatalog {
  const technology: TechnologyPrototype = {
    id: testTechnology, prerequisites: [], unlocksRecipes: [], maxLevel: 'infinite',
    effects: targets.map((target) => ({ type: 'change-recipe-productivity', modifier: 0.1, target }))
  };
  const wrapped = Object.create(catalog) as IGameDataCatalog;
  wrapped.listTechnologies = () => [...catalog.listTechnologies!(), technology];
  wrapped.getTechnology = (id: string) => (id === testTechnology ? technology : catalog.getTechnology!(id));
  return wrapped;
}
const catalog = withResearch(spaceAge, [
  'casting-pipe', 'transport-belt', 'electromagnetic-plant', 'speed-module', 'electronic-circuit', 'casting-iron'
]);
const solvers: Array<[string, IProductionSolver]> = [['HiGHS', new HighsProductionSolver()], ['LP', new LinearProductionSolver()]];

type Options = ProductionIntent['options'];
const base: Options = { gameVersion: 'space-age', beltTier: 'red', assemblerTier: 3, outputMode: 'blueprint-book' };
const close = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(1e-6);
const research = (level: number): Options => ({ ...base, constraints: { technologyLevels: { [testTechnology]: level } } });
/** The plant inputs are supplied, as on the in-game test stand: otherwise the plan pulls the whole Fulgora chain, while only the machine is measured. */
const emInputs = ['holmium-plate', 'steel-plate', 'processing-unit', 'refined-concrete'].map((itemId) => ({ itemId }));
const node = (graph: ProductionGraphIR, recipeId: string) => {
  const found = graph.nodes.find((entry) => entry.recipeId === recipeId);
  if (!found) throw new Error(`No ${recipeId} in ${graph.nodes.map(({ recipeId: id }) => id).join(', ')}`);
  return found;
};
const flow = (flows: ProductionGraphIR['nodes'][number]['inputs'], itemId: string) =>
  flows.filter((entry) => entry.itemId === itemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);

/**
 * Cases: recipe, machine, surface, research level, module preset and the output of one machine computed by hand:
 * `craftingSpeed / craftTimeSec × amount × (1 + productivity)`.
 */
interface Case { name: string; recipe: string; item: string; machine: string; surface: string; level: number; perMachine: number; modules?: 'prod-only' }
const cases: Case[] = [
  // Foundry: speed 4, bonus 0.5.
  // Closed `casting-pipe` (1 s, 1 pipe): 4 crafts/s × 1.5 = 6 pipes/s.
  { name: 'foundry, closed, no research', recipe: 'casting-pipe', item: 'pipe', machine: 'foundry', surface: 'vulcanus', level: 0, perMachine: 4 * 1.5 },
  // Research on top of the bonus: 0.5 + 0.3 = 0.8 → 7.2/s; level 40: 0.5 + 4 clipped to 3 → 16/s.
  { name: 'foundry, closed, research 3', recipe: 'casting-pipe', item: 'pipe', machine: 'foundry', surface: 'vulcanus', level: 3, perMachine: 4 * 1.8 },
  { name: 'foundry, closed, research 40 (cap 3)', recipe: 'casting-pipe', item: 'pipe', machine: 'foundry', surface: 'vulcanus', level: 40, perMachine: 4 * 4 },
  // Closed `transport-belt` (0.5 s, 2 belts) in a foundry: 8 crafts × 2 × 1.5 = 24/s; productivity modules cannot be
  // inserted and add nothing.
  { name: 'foundry, closed, prod modules ignored', recipe: 'transport-belt', item: 'transport-belt', machine: 'foundry', surface: 'vulcanus', level: 0, perMachine: 8 * 2 * 1.5, modules: 'prod-only' },
  // The same recipe in a machine without a bonus (`assembling-machine-3`, 1.25): 2.5 crafts × 2 = 5/s; with research 2, × 1.2.
  { name: 'assembler, closed, no research', recipe: 'transport-belt', item: 'transport-belt', machine: 'assembling-machine-3', surface: 'vulcanus', level: 0, perMachine: 2.5 * 2 },
  { name: 'assembler, closed, research 2', recipe: 'transport-belt', item: 'transport-belt', machine: 'assembling-machine-3', surface: 'vulcanus', level: 2, perMachine: 2.5 * 2 * 1.2 },
  // Open `casting-iron` (3.2 s, 2 plates): 1.25 crafts × 2 × 1.5 = 3.75/s; with research 2, × 1.7.
  { name: 'foundry, open, no research', recipe: 'casting-iron', item: 'iron-plate', machine: 'foundry', surface: 'vulcanus', level: 0, perMachine: 1.25 * 2 * 1.5 },
  { name: 'foundry, open, research 2', recipe: 'casting-iron', item: 'iron-plate', machine: 'foundry', surface: 'vulcanus', level: 2, perMachine: 1.25 * 2 * 1.7 },
  // Electromagnetic plant: speed 2, bonus 0.5.
  // Closed `electromagnetic-plant` (10 s, 1 plant): 0.2 crafts × 1.5 = 0.3/s, the case measured in the game.
  { name: 'EM plant, closed, no research (measured)', recipe: 'electromagnetic-plant', item: 'electromagnetic-plant', machine: 'electromagnetic-plant', surface: 'fulgora', level: 0, perMachine: 0.2 * 1.5 },
  { name: 'EM plant, closed, research 5', recipe: 'electromagnetic-plant', item: 'electromagnetic-plant', machine: 'electromagnetic-plant', surface: 'fulgora', level: 5, perMachine: 0.2 * 2 },
  // Closed `speed-module` (15 s): in the plant 2/15 × 1.5 = 0.2/s; in `assembling-machine-3` 1/12, with research 2, × 1.2.
  { name: 'EM plant, closed, prod modules ignored', recipe: 'speed-module', item: 'speed-module', machine: 'electromagnetic-plant', surface: 'fulgora', level: 0, perMachine: 2 / 15 * 1.5, modules: 'prod-only' },
  { name: 'assembler, closed speed-module, no research', recipe: 'speed-module', item: 'speed-module', machine: 'assembling-machine-3', surface: 'fulgora', level: 0, perMachine: 1.25 / 15 },
  { name: 'assembler, closed speed-module, research 2', recipe: 'speed-module', item: 'speed-module', machine: 'assembling-machine-3', surface: 'fulgora', level: 2, perMachine: 1.25 / 15 * 1.2 },
  // Open `electronic-circuit` (0.5 s): in the plant 4 × 1.5 = 6/s, with research 3, 4 × 1.8; in `assembling-machine-3` 2.5/s.
  { name: 'EM plant, open, no research', recipe: 'electronic-circuit', item: 'electronic-circuit', machine: 'electromagnetic-plant', surface: 'nauvis', level: 0, perMachine: 4 * 1.5 },
  { name: 'EM plant, open, research 3', recipe: 'electronic-circuit', item: 'electronic-circuit', machine: 'electromagnetic-plant', surface: 'nauvis', level: 3, perMachine: 4 * 1.8 },
  { name: 'assembler, open, no research', recipe: 'electronic-circuit', item: 'electronic-circuit', machine: 'assembling-machine-3', surface: 'nauvis', level: 0, perMachine: 2.5 }
];

describe('built-in productivity on recipes closed to productivity', () => {
  it('pins the prototype numbers the hand calculations use', () => {
    const entity = (id: string) => spaceAge.getEntity(id);
    expect([entity('foundry').craftingSpeed, entity('foundry').baseProductivity]).toEqual([4, 0.5]);
    expect([entity('electromagnetic-plant').craftingSpeed, entity('electromagnetic-plant').baseProductivity]).toEqual([2, 0.5]);
    expect([entity('assembling-machine-3').craftingSpeed, entity('assembling-machine-3').baseProductivity]).toEqual([1.25, undefined]);
    const recipe = (id: string) => {
      const { craftTimeSec, allowProductivity, results } = spaceAge.getRecipe(id);
      return [craftTimeSec, allowProductivity ?? false, results[0]!.amount];
    };
    expect(recipe('casting-pipe')).toEqual([1, false, 1]);
    expect(recipe('transport-belt')).toEqual([0.5, false, 2]);
    expect(recipe('casting-iron')).toEqual([3.2, true, 2]);
    expect(recipe('electromagnetic-plant')).toEqual([10, false, 1]);
    expect(recipe('speed-module')).toEqual([15, false, 1]);
    expect(recipe('electronic-circuit')).toEqual([0.5, true, 1]);
    expect(spaceAge.getRecipe('electromagnetic-plant').ingredients).toEqual([
      { itemId: 'holmium-plate', amount: 150, isFluid: false }, { itemId: 'steel-plate', amount: 50, isFluid: false },
      { itemId: 'processing-unit', amount: 50, isFluid: false }, { itemId: 'refined-concrete', amount: 50, isFluid: false }
    ]);
  });

  it('the formula: a closed recipe takes the base effect and research, not modules', () => {
    const foundry = spaceAge.getEntity('foundry');
    const closed = { allowProductivity: false };
    const open = { allowProductivity: true };
    const modules = [{ id: { name: 'productivity-module-3' }, items: { in_inventory: [0, 1, 2, 3].map((stack) => ({ inventory: foundry.moduleInventory!, stack })) } }];
    close(recipeProductivity(closed, machineEffects(spaceAge, foundry)), 0.5);
    close(recipeProductivity(closed, machineEffects(spaceAge, foundry, modules)), 0.5);
    close(recipeProductivity(open, machineEffects(spaceAge, foundry, modules)), 0.9);
    close(recipeProductivity(closed, machineEffects(spaceAge, foundry, modules, [], 0.3)), 0.8);
    close(recipeProductivity(closed, machineEffects(spaceAge, foundry, undefined, [], 4)), 3);
    const assembler = spaceAge.getEntity('assembling-machine-3');
    expect(recipeProductivity(closed, machineEffects(spaceAge, assembler))).toBe(0);
    close(recipeProductivity(closed, machineEffects(spaceAge, assembler, undefined, [], 0.2)), 0.2);
    // Vanilla: there are no machines with a bonus, and without research the effects are the same object.
    const vanilla = new VanillaCatalog();
    const effects = machineEffects(vanilla, vanilla.getEntity('assembling-machine-3'));
    expect(effects).toEqual({ craftingSpeed: 1.25, productivity: 0, consumption: 1 });
    expect(recipeProductivity(closed, effects)).toBe(0);
  });

  for (const [name, solver] of solvers) {
    for (const { name: label, recipe, item, machine, surface, level, perMachine, modules } of cases) {
      it(`${name}: ${label}`, async () => {
        const options: Options = {
          ...research(level), surfaceId: surface, preferredMachines: [machine], ...(modules && { modulePreset: modules }),
          ...(recipe === 'electromagnetic-plant' && { suppliedItems: emInputs })
        };
        const graph = await solver.solve({ targets: [{ itemId: item, ratePerSec: perMachine }], options }, catalog);
        const made = node(graph, recipe);
        expect(made.machineId).toBe(machine);
        close(made.exactMachineCount, 1);
        close(flow(made.outputs, item), perMachine);
        // Inputs are per craft, not per output: productivity does not change them.
        const crafts = spaceAge.getEntity(machine).craftingSpeed! / spaceAge.getRecipe(recipe).craftTimeSec;
        for (const ingredient of spaceAge.getRecipe(recipe).ingredients) close(flow(made.inputs, ingredient.itemId), crafts * ingredient.amount);
      });
    }

    it(`${name}: the measured stand, electromagnetic-plant 1.01/s on Fulgora`, async () => {
      const options: Options = { ...base, surfaceId: 'fulgora', preferredMachines: ['electromagnetic-plant'], suppliedItems: emInputs };
      // Request 1.01/s: 1.01 / 0.3 = 3.3667 machines, 1.01 / 1.5 · 150 = 101 holmium-plate/s.
      const planned = node(await solver.solve({ targets: [{ itemId: 'electromagnetic-plant', ratePerSec: 1.01 }], options }, catalog), 'electromagnetic-plant');
      close(planned.exactMachineCount, 1.01 / 0.3);
      close(flow(planned.inputs, 'holmium-plate'), 101);
      close(flow(planned.inputs, 'steel-plate'), 1.01 / 1.5 * 50);
      // The stand fed 151.52 holmium-plate/s and 50.48/s of the rest into 6 machines and got 1.500/s. The plan for the same
      // inputs is 151.5 / 150 · 1.5 = 1.515/s on 5.05 machines; the measured 1.500 is 1.0 % lower (stand tolerance 2.5 %).
      const stand = node(await solver.solve({ targets: [{ itemId: 'electromagnetic-plant', ratePerSec: 1.515 }], options }, catalog), 'electromagnetic-plant');
      close(stand.exactMachineCount, 5.05);
      close(flow(stand.inputs, 'holmium-plate'), 151.5);
      expect(Math.abs(1.5 / 1.515 - 1)).toBeLessThan(0.025);
    });
  }
});
