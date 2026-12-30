import { describe, expect, it } from 'vitest';
import { DatasetCatalog, vanillaDataset, vanillaProfile } from '@fbs/data';
import type { CatalogDataset, DatasetEntity, DatasetFluidBox, DatasetRecipe } from '@fbs/data';
import {
  BlueprintCodec, burnerFuel, CentrifugeStamp, ChemicalPlantStamp, createStampValidation, DoubleSidedChemicalPlantStamp,
  getEntityFootprint, LaneFlowValidationRule, OilRefineryStamp, renderGridToAscii
} from '@fbs/engine';
import type { BlockSpec, BuildContext, IStampStrategy, PlacedEntity, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { inserterEndpoints, tileKey } from '../../packages/engine/src/grid/beltNetwork.js';
import { directionStep } from '../../packages/engine/src/grid/fluidGeometry.js';
import { withMachineFuel } from '../../packages/engine/src/stamps/machineCapabilities.js';

/**
 * Machines with a fuel energy source that are not furnaces. The synthetic machines repeat the Space Age 2.1.25
 * biochamber (3×3, fuel, fluid inputs on the north and outputs on the south, off without a fluid recipe) and spawner
 * (5×5, fuel, no fluid boxes, a recipe without ingredients), plus a 3×3 with fluid inputs on the south (refinery row).
 * They live in the vanilla data set, so the fuel is the default `coal` (4 MJ): the test does not need the Space Age
 * dump, which CI does not have.
 *
 * A block carries fuel as an input, as the solver plans it (`fuelDemand`): fuel for a fraction of machines. For every
 * stamp that takes such machines: 0 errors of `ValidationPipeline`, fuel reaches every machine (by lane flow, not just
 * by the absence of errors), codec round-trip, the same result twice, an ASCII snapshot (reviewed by hand).
 */
type Box = [dx: number, dy: number, side: 'N' | 'E' | 'S' | 'W', flow: 'input' | 'output'];
const boxes = (list: Box[]): DatasetFluidBox[] => list.map(([dx, dy, side, flow]) =>
  ({ production: flow, volume: 1000, connections: [{ dx, dy, side, flow }] }));
const burner = (id: string, width: number, height: number, speed: number, usageKW: number, fluidBoxes: Box[] = []): DatasetEntity => ({
  id, type: 'assembling-machine', width, height, craftingCategories: [id], craftingSpeed: speed, moduleSlots: 0,
  energy: { type: 'burner', usageKW, fuelCategories: ['chemical'], effectivity: 1 },
  ...(fluidBoxes.length && { fluidBoxes: boxes(fluidBoxes), fluidBoxesOffWhenNoFluidRecipe: true as const })
});
const machines: DatasetEntity[] = [
  // Biochamber: two inputs on the north (x = 0, 2), two outputs on the south.
  burner('test-chamber', 3, 3, 2, 500, [[0, 0, 'N', 'input'], [2, 0, 'N', 'input'], [2, 2, 'S', 'output'], [0, 2, 'S', 'output']]),
  // The same machine with inputs on the south: the row is flipped (refinery).
  burner('test-south-chamber', 3, 3, 2, 500, [[0, 2, 'S', 'input'], [2, 2, 'S', 'input'], [1, 0, 'N', 'output']]),
  // Spawner: 5×5, no fluid boxes.
  burner('test-spawner', 5, 5, 1, 100)
];
type Flow = [id: string, amount: number, fluid?: true];
const recipe = (id: string, category: string, time: number, ingredients: Flow[], results: Flow[]): DatasetRecipe => ({
  id, categories: [category], time,
  ingredients: ingredients.map(([itemId, amount, fluid]) => ({ id: itemId, amount, ...(fluid && { fluid }) })),
  results: results.map(([itemId, amount, fluid]) => ({ id: itemId, amount, ...(fluid && { fluid }) }))
});
const recipes: DatasetRecipe[] = [
  recipe('test-chamber-one', 'test-chamber', 2, [['iron-ore', 2]], [['iron-plate', 1]]),
  recipe('test-chamber-two', 'test-chamber', 6, [['iron-plate', 3], ['copper-plate', 2]], [['electronic-circuit', 1]]),
  recipe('test-chamber-fluid', 'test-chamber', 15, [['iron-plate', 1], ['stone', 30], ['water', 60, true]], [['stone-brick', 2]]),
  // Ingredients in the order of the game's cracking recipes (water first): the cracking control stands at the second.
  recipe('test-chamber-crack','test-chamber', 2, [['water', 30, true], ['heavy-oil', 40, true]], [['light-oil', 30, true]]),
  recipe('test-chamber-split', 'test-chamber', 1, [['stone', 1]], [['iron-ore', 1], ['copper-ore', 2]]),
  recipe('test-chamber-cast', 'test-chamber', 1, [['water', 20, true]], [['iron-plate', 2]]),
  recipe('test-south-brick', 'test-south-chamber', 2, [['stone', 2], ['water', 10, true]], [['stone-brick', 1]]),
  recipe('test-spawn', 'test-spawner', 10, [], [['wood', 1]])
];
const dataset: CatalogDataset = {
  ...vanillaDataset, entities: [...vanillaDataset.entities, ...machines], recipes: [...vanillaDataset.recipes, ...recipes]
};
const catalog = new DatasetCatalog(dataset, { ...vanillaProfile, version: 'burner-machine-rows' });
const intent: ProductionIntent = {
  targets: [], options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book' }
};
const ctx: BuildContext = { catalog, intent };
const validation = createStampValidation();
const laneFlow = new LaneFlowValidationRule();
const codec = new BlueprintCodec();

/** A block of one recipe at `ratePerSec` of its first product; with `planFuel` its fuel is an input, as the solver plans it. */
function blockOf(recipeId: string, ratePerSec: number, planFuel = true): BlockSpec {
  const recipe = catalog.getRecipe(recipeId);
  const [prototype] = catalog.getMachinesForRecipe(recipe);
  const crafts = ratePerSec / recipe.results[0]!.amount;
  const exact = crafts * recipe.craftTimeSec / prototype!.craftingSpeed!;
  const node: ProductionNode = {
    id: recipe.id, recipeId: recipe.id, machineId: prototype!.id, exactMachineCount: exact, ceilMachineCount: Math.max(1, Math.ceil(exact - 1e-9)),
    inputs: recipe.ingredients.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts })),
    outputs: recipe.results.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts }))
  };
  const fuel = burnerFuel(prototype!, catalog);
  if (planFuel && fuel) node.inputs.push({ itemId: fuel.itemId, isFluid: false, ratePerSec: fuel.perSecond * exact });
  const port = (side: 'left' | 'right') => ({ itemId, isFluid, ratePerSec }: ProductionNode['inputs'][number], index: number) =>
    ({ id: `${side}-${index}`, itemId, isFluid, ratePerSec, laneCount: 1, side });
  return { id: recipe.id, label: recipe.id, nodes: [node], inputs: node.inputs.map(port('left')), outputs: node.outputs.map(port('right')), tags: [] };
}

const build = (stamp: IStampStrategy, block: BlockSpec): SpatialBlueprintIR => ({ ...stamp.build(block, ctx), production: block.nodes });
const shape = ({ entities }: SpatialBlueprintIR) => entities.map(({ prototypeId, tx, ty, dir, recipeId }) => [prototypeId, tx, ty, dir, recipeId]);
const machinesOf = ({ entities }: SpatialBlueprintIR, machineId: string) => entities.filter(({ prototypeId }) => prototypeId === machineId);
const rows = (spatial: SpatialBlueprintIR, machineId: string) => new Set(machinesOf(spatial, machineId).map(({ ty }) => ty)).size;
const errors = (spatial: SpatialBlueprintIR) => validation.run(spatial, catalog).filter(({ severity }) => severity === 'error');

/** Fuel per second that the stationary lane flow hands to the arms of each machine, keyed by machine entity ID. */
function fuelDelivered(spatial: SpatialBlueprintIR, fuelId: string): Map<number, number> {
  laneFlow.validate(spatial, catalog);
  const tiles = new Map<string, PlacedEntity>();
  for (const entity of spatial.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
  }
  const machineId = spatial.production![0]!.machineId;
  const delivered = new Map(machinesOf(spatial, machineId).map(({ id }) => [id, 0]));
  for (const arm of spatial.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'inserter')) {
    const [pickup, drop] = inserterEndpoints(arm, tiles);
    if (!pickup || !drop || !delivered.has(drop.id)) continue;
    // `used` is what is taken at the tile and downstream of it: the arm takes the difference to the next tile.
    const [dx, dy] = directionStep[pickup.dir];
    const used = (tx: number, ty: number) => LaneFlowValidationRule.flowAt(spatial, tx, ty, fuelId)?.used ?? 0;
    delivered.set(drop.id, delivered.get(drop.id)! + used(pickup.tx, pickup.ty) - used(pickup.tx + dx, pickup.ty + dy));
  }
  return delivered;
}

/** The largest rate (to 1 %) whose block still fits one row of machines. */
function largestOneRowRate(stamp: IStampStrategy, recipeId: string): number {
  const machineId = blockOf(recipeId, 1).nodes[0]!.machineId;
  const oneRow = (rate: number) => {
    try {
      const block = blockOf(recipeId, rate);
      return stamp.score(block, ctx) > 0 && rows(build(stamp, block), machineId) === 1;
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

const cases: Array<[label: string, stamp: IStampStrategy, recipeId: string, rates?: number[]]> = [
  ['3×3 burner 1s→1s', new ChemicalPlantStamp(), 'test-chamber-one'],
  ['3×3 burner 2s→1s', new ChemicalPlantStamp(), 'test-chamber-two'],
  ['3×3 burner 2s+1f→1s', new ChemicalPlantStamp(), 'test-chamber-fluid'],
  ['3×3 burner 0s+2f→1f (cracking control)', new ChemicalPlantStamp(), 'test-chamber-crack'],
  ['3×3 burner 1s→2s', new CentrifugeStamp(), 'test-chamber-split'],
  ['3×3 burner, south inlets 1s+1f→1s', new OilRefineryStamp(), 'test-south-brick'],
  // The double-sided row takes a block only past half a belt of product (red: 15/s).
  ['3×3 burner 0s+1f→1s (double-sided)', new DoubleSidedChemicalPlantStamp(), 'test-chamber-cast', [15.01, 23.7]],
  ['5×5 burner 0s→1s', new CentrifugeStamp(), 'test-spawn']
];

describe('rows of burner machines', () => {
  it('the synthetic machines burn coal and keep their sizes', () => {
    expect(burnerFuel(catalog.getEntity('test-chamber'), catalog)).toEqual({ itemId: 'coal', perSecond: 0.125 });
    expect(burnerFuel(catalog.getEntity('test-spawner'), catalog)).toEqual({ itemId: 'coal', perSecond: 0.025 });
    expect(getEntityFootprint(catalog.getEntity('test-spawner'), 'N')).toMatchObject({ width: 5, height: 5 });
  });

  it('leaves blocks of electric machines and blocks that carry their fuel as they are', () => {
    const electric = { ...blockOf('test-chamber-one', 1, false), nodes: [{ ...blockOf('test-chamber-one', 1, false).nodes[0]!, machineId: 'chemical-plant' }] };
    expect(withMachineFuel(electric, catalog)).toBe(electric);
    const planned = blockOf('test-chamber-one', 1);
    expect(withMachineFuel(planned, catalog)).toBe(planned);
    const bare = blockOf('test-chamber-one', 1, false);
    expect(withMachineFuel(bare, catalog).inputs.at(-1)).toMatchObject({ itemId: 'coal', isFluid: false, ratePerSec: 0.125 });
  });

  describe.each(cases)('%s', (_, stamp, recipeId, fixedRates) => {
    const largest = fixedRates ? undefined : largestOneRowRate(stamp, recipeId);
    const rates = fixedRates ?? [0.01, 1.01, 3.17, 7.83, largest!];

    it.each(rates)('%s/s: 0 errors, fuel reaches every machine, codec round-trip, same bytes twice', { timeout: 60_000 }, (rate) => {
      const block = blockOf(recipeId, rate);
      expect(stamp.score(block, ctx)).toBeGreaterThan(0);
      const spatial = build(stamp, block);
      expect(errors(spatial)).toEqual([]);
      const fuel = block.inputs.find(({ itemId }) => itemId === 'coal')!;
      const delivered = fuelDelivered(spatial, fuel.itemId);
      expect(delivered.size).toBeGreaterThan(0);
      for (const rate of delivered.values()) expect(rate).toBeGreaterThan(0);
      const total = [...delivered.values()].reduce((sum, rate) => sum + rate, 0);
      expect(total).toBeCloseTo(fuel.ratePerSec, 6);
      expect(shape(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog))).toEqual(shape(spatial));
      expect(JSON.stringify(build(stamp, blockOf(recipeId, rate)))).toBe(JSON.stringify(spatial));
    });

    it('a block without its fuel gets the fuel of its machine: 0 errors, fuel reaches every machine', () => {
      const block = blockOf(recipeId, rates[1]!, false);
      expect(block.inputs.some(({ itemId }) => itemId === 'coal')).toBe(false);
      const spatial = build(stamp, block);
      expect(errors(spatial)).toEqual([]);
      expect(spatial.inputs.some(({ itemId }) => itemId === 'coal')).toBe(true);
      for (const rate of fuelDelivered(spatial, 'coal').values()) expect(rate).toBeGreaterThan(0);
    });

    if (largest !== undefined) {
      it('one row carries up to the largest rate', () => {
        const machineId = blockOf(recipeId, 1).nodes[0]!.machineId;
        expect(largest).toBeGreaterThan(0.01);
        expect(rows(build(stamp, blockOf(recipeId, largest)), machineId)).toBe(1);
      });
    }

    it('ASCII at 3.17/s', () => {
      const rate = fixedRates?.[0] ?? 3.17;
      expect(renderGridToAscii(build(stamp, blockOf(recipeId, rate)), catalog)).toMatchSnapshot();
    });
  });
});
