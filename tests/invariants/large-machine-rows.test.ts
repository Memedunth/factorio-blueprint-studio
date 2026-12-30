import { describe, expect, it } from 'vitest';
import { DatasetCatalog, vanillaDataset, vanillaProfile } from '@fbs/data';
import type { CatalogDataset, DatasetEntity, DatasetFluidBox, DatasetRecipe } from '@fbs/data';
import {
  BlueprintCodec, CentrifugeStamp, ChemicalPlantStamp, createStampValidation, getEntityFootprint, OilRefineryStamp,
  renderGridToAscii
} from '@fbs/engine';
import type { BlockSpec, BuildContext, IStampStrategy, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { recipeRowDirection } from '../../packages/engine/src/stamps/machineCapabilities.js';

/**
 * Rows of machines of any size and fluid box layout. The synthetic machines repeat the footprints and boxes of Space
 * Age 2.1.25 machines (foundry 5×5, cryogenic plant 5×5 with three boxes per side, crusher 2×3, electromagnetic plant
 * 4×4 with boxes on all sides) but live in the vanilla data set: the test does not need the Space Age dump, which CI
 * does not have. Every block: 0 errors of `ValidationPipeline`, codec round-trip, the same result twice and an ASCII
 * snapshot (reviewed by hand).
 */
type Box = [dx: number, dy: number, side: 'N' | 'E' | 'S' | 'W', flow: 'input' | 'output' | 'input-output',
  production: 'input' | 'output' | 'input-output'];
const boxes = (list: Box[]): DatasetFluidBox[] => list.map(([dx, dy, side, flow, production]) =>
  ({ production, volume: 1000, connections: [{ dx, dy, side, flow }] }));
const machine = (id: string, width: number, height: number, speed: number, fluidBoxes: Box[] = []): DatasetEntity => ({
  id, type: 'assembling-machine', width, height, craftingCategories: [id], craftingSpeed: speed, moduleSlots: 4,
  energy: { type: 'electric', usageKW: 1000 },
  ...(fluidBoxes.length && { fluidBoxes: boxes(fluidBoxes), fluidBoxesOffWhenNoFluidRecipe: true as const })
});
const machines: DatasetEntity[] = [
  // Foundry: two inputs on the south (x = 1, 3), two outputs on the north.
  machine('test-foundry', 5, 5, 4, [[1, 4, 'S', 'input', 'input'], [3, 4, 'S', 'input', 'input'],
    [1, 0, 'N', 'output', 'output'], [3, 0, 'N', 'output', 'output']]),
  // Cryogenic plant: three inputs on the south (x = 0, 2, 4), three outputs on the north.
  machine('test-cryo', 5, 5, 2, [[0, 4, 'S', 'input', 'input'], [2, 4, 'S', 'input', 'input'], [4, 4, 'S', 'input', 'input'],
    [0, 0, 'N', 'output', 'output'], [2, 0, 'N', 'output', 'output'], [4, 0, 'N', 'output', 'output']]),
  // A 5×5 machine with inputs on the north: a chemical plant row with middle poles.
  machine('test-north', 5, 5, 2, [[1, 0, 'N', 'input', 'input'], [3, 0, 'N', 'input', 'input'],
    [1, 4, 'S', 'output', 'output'], [3, 4, 'S', 'output', 'output']]),
  machine('test-crusher', 2, 3, 1),
  // Electromagnetic plant: one box on each side, all connections "input-output", as in the Space Age catalog.
  // The catalog takes the box role from its `production`.
  machine('test-em', 4, 4, 2, [[0, 2, 'W', 'input-output', 'input'], [3, 1, 'E', 'input-output', 'input'],
    [2, 3, 'S', 'input-output', 'output'], [1, 0, 'N', 'input-output', 'output']]),
  // The same, but the box `production` does not give a role either: the engine does not guess the product.
  machine('test-em-open', 4, 4, 2, [[0, 2, 'W', 'input-output', 'input-output'], [3, 1, 'E', 'input-output', 'input-output'],
    [2, 3, 'S', 'input-output', 'input-output'], [1, 0, 'N', 'input-output', 'input-output']]),
  // The same, but the connections give the box role: the product leaves from the western box of a rotated row.
  machine('test-em-typed', 4, 4, 2, [[0, 2, 'W', 'input', 'input'], [3, 1, 'E', 'input', 'input'],
    [2, 3, 'S', 'output', 'output'], [1, 0, 'N', 'output', 'output']])
];
type Flow = [id: string, amount: number, fluid?: true];
const recipe = (id: string, category: string, time: number, ingredients: Flow[], results: Flow[]): DatasetRecipe => ({
  id, categories: [category], time,
  ingredients: ingredients.map(([itemId, amount, fluid]) => ({ id: itemId, amount, ...(fluid && { fluid }) })),
  results: results.map(([itemId, amount, fluid]) => ({ id: itemId, amount, ...(fluid && { fluid }) }))
});
const recipes: DatasetRecipe[] = [
  recipe('test-cast-plate', 'test-foundry', 3.2, [['water', 20, true]], [['iron-plate', 2]]),
  recipe('test-cast-mixed', 'test-foundry', 2, [['stone', 1], ['water', 10, true]], [['iron-plate', 1], ['steam', 10, true]]),
  recipe('test-melt', 'test-foundry', 2, [['iron-ore', 5], ['stone', 1]], [['crude-oil', 50, true]]),
  recipe('test-cast-gear', 'test-foundry', 1, [['iron-plate', 2], ['copper-plate', 1], ['water', 10, true]], [['iron-gear-wheel', 1]]),
  recipe('test-cast-four', 'test-foundry', 4, [['iron-plate', 4], ['copper-plate', 3], ['steel-plate', 2], ['coal', 1],
    ['water', 20, true]], [['engine-unit', 1]]),
  recipe('test-mix', 'test-foundry', 2, [['iron-ore', 2], ['coal', 1], ['water', 20, true], ['crude-oil', 20, true]], [['heavy-oil', 20, true]]),
  recipe('test-cryo-plastic', 'test-cryo', 1, [['coal', 1], ['water', 10, true], ['petroleum-gas', 20, true]], [['plastic-bar', 2]]),
  recipe('test-cryo-three', 'test-cryo', 2, [['water', 10, true], ['crude-oil', 10, true], ['light-oil', 10, true]], [['lubricant', 10, true]]),
  recipe('test-cryo-battery', 'test-cryo', 4, [['iron-plate', 1], ['copper-plate', 1], ['water', 20, true]],
    [['battery', 1], ['steam', 10, true]]),
  recipe('test-north-gear', 'test-north', 1, [['iron-plate', 2], ['copper-plate', 1], ['water', 10, true]], [['iron-gear-wheel', 1]]),
  recipe('test-north-cast', 'test-north', 2, [['water', 20, true]], [['iron-plate', 2]]),
  recipe('test-crush-three', 'test-crusher', 5, [['stone', 1]], [['iron-ore', 10], ['copper-ore', 4], ['stone', 0.1]]),
  recipe('test-crush-two', 'test-crusher', 2, [['stone', 1]], [['iron-ore', 20], ['stone', 0.3]]),
  recipe('test-em-circuit', 'test-em', 0.5, [['iron-plate', 1], ['copper-cable', 3]], [['electronic-circuit', 1]]),
  recipe('test-em-acid', 'test-em', 3, [['electronic-circuit', 4], ['advanced-circuit', 2], ['sulfuric-acid', 5, true]], [['processing-unit', 1]]),
  recipe('test-em-two-fluids', 'test-em', 2, [['iron-plate', 1], ['copper-plate', 1], ['water', 10, true], ['crude-oil', 10, true]],
    [['battery', 1]]),
  recipe('test-em-fluid-product', 'test-em', 5, [['stone', 1], ['water', 10, true], ['crude-oil', 10, true]], [['heavy-oil', 10, true]]),
  recipe('test-em-open-product', 'test-em-open', 5, [['stone', 1], ['water', 10, true], ['crude-oil', 10, true]], [['heavy-oil', 10, true]]),
  recipe('test-em-five', 'test-em-typed', 30, [['iron-plate', 1], ['copper-plate', 1], ['steel-plate', 1], ['coal', 1],
    ['stone', 2], ['water', 10, true]], [['electronic-circuit', 1], ['steam', 5, true]])
];
const dataset: CatalogDataset = {
  ...vanillaDataset, entities: [...vanillaDataset.entities, ...machines], recipes: [...vanillaDataset.recipes, ...recipes]
};
const catalog = new DatasetCatalog(dataset, { ...vanillaProfile, version: 'large-machine-rows' });
const intent: ProductionIntent = {
  targets: [], options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book' }
};
const ctx: BuildContext = { catalog, intent };
const validation = createStampValidation();
const codec = new BlueprintCodec();

function blockOf(recipeId: string, ratePerSec: number): BlockSpec {
  const recipe = catalog.getRecipe(recipeId);
  const [prototype] = catalog.getMachinesForRecipe(recipe);
  const crafts = ratePerSec / recipe.results[0]!.amount;
  const exact = crafts * recipe.craftTimeSec / prototype!.craftingSpeed!;
  const node: ProductionNode = {
    id: recipe.id, recipeId: recipe.id, machineId: prototype!.id, exactMachineCount: exact, ceilMachineCount: Math.max(1, Math.ceil(exact - 1e-9)),
    inputs: recipe.ingredients.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts })),
    outputs: recipe.results.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts }))
  };
  const port = (side: 'left' | 'right') => ({ itemId, isFluid, ratePerSec }: ProductionNode['inputs'][number], index: number) =>
    ({ id: `${side}-${index}`, itemId, isFluid, ratePerSec, laneCount: 1, side });
  return { id: recipe.id, label: recipe.id, nodes: [node], inputs: node.inputs.map(port('left')), outputs: node.outputs.map(port('right')), tags: [] };
}

const build = (stamp: IStampStrategy, block: BlockSpec): SpatialBlueprintIR => ({ ...stamp.build(block, ctx), production: block.nodes });
const shape = ({ entities }: SpatialBlueprintIR) => entities.map(({ prototypeId, tx, ty, dir, recipeId }) => [prototypeId, tx, ty, dir, recipeId]);
const rows = ({ entities }: SpatialBlueprintIR, machineId: string) =>
  new Set(entities.filter(({ prototypeId }) => prototypeId === machineId).map(({ ty }) => ty)).size;
const errors = (spatial: SpatialBlueprintIR) => validation.run(spatial, catalog).filter(({ severity }) => severity === 'error');

/** The largest rate (to 1 %) whose block still fits one row of machines. */
function largestOneRowRate(stamp: IStampStrategy, recipeId: string): number {
  const machineId = blockOf(recipeId, 1).nodes[0]!.machineId;
  const oneRow = (rate: number) => {
    try {
      return rows(build(stamp, blockOf(recipeId, rate)), machineId) === 1;
    } catch {
      return false;
    }
  };
  let low = 0.01;
  let high = 0.02;
  while (oneRow(high) && high < 1e4) [low, high] = [high, high * 2];
  while (high / low > 1.01) {
    const middle = Math.sqrt(low * high);
    if (oneRow(middle)) low = middle;
    else high = middle;
  }
  return Math.floor(low * 100) / 100;
}

const cases: Array<[label: string, stamp: IStampStrategy, recipeId: string]> = [
  ['foundry 0s+1f→1s (casting)', new OilRefineryStamp(), 'test-cast-plate'],
  ['foundry 1s+1f→1s+1f', new OilRefineryStamp(), 'test-cast-mixed'],
  ['foundry 2s→1f', new OilRefineryStamp(), 'test-melt'],
  ['foundry 2s+1f→1s', new OilRefineryStamp(), 'test-cast-gear'],
  ['foundry 4s+1f→1s', new OilRefineryStamp(), 'test-cast-four'],
  ['foundry 2s+2f→1f', new OilRefineryStamp(), 'test-mix'],
  ['cryogenic plant 1s+2f→1s', new OilRefineryStamp(), 'test-cryo-plastic'],
  ['cryogenic plant 0s+3f→1f', new OilRefineryStamp(), 'test-cryo-three'],
  ['cryogenic plant 2s+1f→1s+1f', new OilRefineryStamp(), 'test-cryo-battery'],
  ['5×5 north inlets, medium poles 2s+1f→1s', new ChemicalPlantStamp(), 'test-north-gear'],
  ['5×5 north inlets, medium poles 0s+1f→1s', new ChemicalPlantStamp(), 'test-north-cast'],
  ['crusher 2×3 1s→3s', new CentrifugeStamp(), 'test-crush-three'],
  ['crusher 2×3 1s→2s', new CentrifugeStamp(), 'test-crush-two'],
  ['electromagnetic plant 2s→1s (boxes off)', new ChemicalPlantStamp(), 'test-em-circuit'],
  ['electromagnetic plant 2s+1f→1s (turned east)', new ChemicalPlantStamp(), 'test-em-acid'],
  ['electromagnetic plant 2s+2f→1s (inlets north and south)', new ChemicalPlantStamp(), 'test-em-two-fluids'],
  ['electromagnetic plant 5s+1f→1s+1f (west product port)', new ChemicalPlantStamp(), 'test-em-five']
];

describe('rows of large machines', () => {
  it('the synthetic machines keep their sizes and turn as their ports ask', () => {
    expect(getEntityFootprint(catalog.getEntity('test-foundry'), 'S')).toMatchObject({ width: 5, height: 5 });
    expect(getEntityFootprint(catalog.getEntity('test-crusher'), 'E')).toMatchObject({ width: 3, height: 2 });
    const turn = (recipeId: string) => {
      const recipe = catalog.getRecipe(recipeId);
      return recipeRowDirection(catalog.getMachinesForRecipe(recipe)[0]!, recipe);
    };
    expect(turn('test-em-circuit')).toBe('N');
    expect(turn('test-em-acid')).toBe('E');
    expect(turn('test-em-two-fluids')).toBe('E');
    expect(turn('test-em-five')).toBe('E');
  });

  describe.each(cases)('%s', (_, stamp, recipeId) => {
    const largest = largestOneRowRate(stamp, recipeId);
    const rates = [0.01, 1.01, 3.17, 7.83, largest];

    it.each(rates)('%s/s: 0 errors, codec round-trip, same bytes twice', { timeout: 60_000 }, (rate) => {
      const block = blockOf(recipeId, rate);
      expect(stamp.score(block, ctx)).toBeGreaterThan(0);
      const spatial = build(stamp, block);
      expect(errors(spatial)).toEqual([]);
      expect(shape(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog))).toEqual(shape(spatial));
      expect(JSON.stringify(build(stamp, blockOf(recipeId, rate)))).toBe(JSON.stringify(spatial));
    });

    it('one row carries up to the largest rate', () => {
      const machineId = blockOf(recipeId, 1).nodes[0]!.machineId;
      expect(largest).toBeGreaterThan(0.01);
      expect(rows(build(stamp, blockOf(recipeId, largest)), machineId)).toBe(1);
    });

    it('ASCII at 3.17/s', () => {
      expect(renderGridToAscii(build(stamp, blockOf(recipeId, 3.17)), catalog)).toMatchSnapshot();
    });
  });

  it('declines a fluid product whose box the catalog leaves open', () => {
    // `input-output` boxes with no `production`: the catalog does not say which one the game fills with the product.
    expect(() => new ChemicalPlantStamp().build(blockOf('test-em-open-product', 1), ctx))
      .toThrow(/does not say which fluid box/);
  });

  it('builds a fluid product from the box whose production the dataset names (13.4)', () => {
    const machine = catalog.getEntity('test-em');
    expect(machine.fluidBoxes!.map(({ side, role }) => `${side}:${role}`)).toEqual(['W:input', 'E:input', 'S:output', 'N:output']);
    expect(errors(build(new ChemicalPlantStamp(), blockOf('test-em-fluid-product', 1)))).toEqual([]);
  });
});
