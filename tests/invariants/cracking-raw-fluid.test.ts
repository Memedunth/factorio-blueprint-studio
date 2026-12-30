import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import {
  BlueprintCodec, ChemicalPlantStamp, createStampValidation, renderGridToAscii, surfaceCatalogFor
} from '@fbs/engine';
import { controlledCrackingFluid } from '../../packages/engine/src/stamps/crackingControl.js';
import type { BlockSpec, BuildContext, IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Cracking where the cracked fluid is a surface raw material (Fulgora: heavy oil from the ocean, water from ice), on
 * the committed Space Age data set. Cracking control (a tank and a pump with a condition) balances a fluid that
 * processing gives together with others; here there is nothing to balance, and the rule used to take control of water,
 * the first in the ingredient list, while the control tank overlapped the heavy oil collector (`NO_OVERLAP`,
 * `FLUID_FLOW_MIX`, `FLUID_NETWORK_DISCONNECTED`).
 * The block without control: 0 errors of `ValidationPipeline`, codec round-trip, the same bytes twice, ASCII.
 */
let base: DatasetCatalog;
const codec = new BlueprintCodec();
const validation = createStampValidation();
const stamp = new ChemicalPlantStamp();

beforeAll(async () => {
  base = await loadSpaceAgeCatalog();
});

function intentOn(surfaceId: string): ProductionIntent {
  return { targets: [], options: { gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId } };
}

/** A block of one recipe in a chemical plant for `rate` of the first product/s: inputs on the left, products on the right. */
function blockOf(catalog: IGameDataCatalog, recipeId: string, rate: number): BlockSpec {
  const recipe = catalog.getRecipe(recipeId);
  const machine = catalog.getEntity('chemical-plant');
  const crafts = rate / recipe.results[0]!.amount;
  const exact = crafts * recipe.craftTimeSec / machine.craftingSpeed!;
  const flow = ({ itemId, isFluid, amount }: RecipePrototypeFlow) => ({ itemId, isFluid, ratePerSec: amount * crafts });
  const node: ProductionNode = {
    id: recipe.id, recipeId: recipe.id, machineId: machine.id, exactMachineCount: exact,
    ceilMachineCount: Math.max(1, Math.ceil(exact - 1e-9)), inputs: recipe.ingredients.map(flow), outputs: recipe.results.map(flow)
  };
  const port = (side: 'left' | 'right') => (flow: ProductionNode['inputs'][number], index: number) =>
    ({ id: `${side}-${index}`, ...flow, laneCount: 1, side });
  return { id: recipe.id, label: recipe.id, nodes: [node], inputs: node.inputs.map(port('left')), outputs: node.outputs.map(port('right')), tags: [] };
}
type RecipePrototypeFlow = ReturnType<IGameDataCatalog['getRecipe']>['ingredients'][number];

const build = (block: BlockSpec, ctx: BuildContext): SpatialBlueprintIR => ({ ...stamp.build(block, ctx), production: block.nodes });
const shape = ({ entities }: SpatialBlueprintIR) => entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir]);

describe('cracking whose cracked fluid is a raw fluid of the surface', () => {
  it('controls only a fluid that a recipe makes together with other fluids', () => {
    const on = (surfaceId: string, recipeId: string) => controlledCrackingFluid(surfaceCatalogFor(
      { ...intentOn(surfaceId), targets: [{ itemId: 'light-oil', ratePerSecond: 1 }] }, base), recipeId);
    expect(on('fulgora', 'heavy-oil-cracking')).toBeUndefined();
    expect(on('fulgora', 'electrolyte')).toBeUndefined();
    expect(on('nauvis', 'heavy-oil-cracking')).toBe('heavy-oil');
    expect(on('nauvis', 'light-oil-cracking')).toBe('light-oil');
    const vanilla = new VanillaCatalog();
    expect(controlledCrackingFluid(vanilla, 'heavy-oil-cracking')).toBe('heavy-oil');
    expect(controlledCrackingFluid(vanilla, 'light-oil-cracking')).toBe('light-oil');
  });

  describe.each([0.1, 1, 3.17, 30])('Fulgora heavy-oil-cracking at %s light oil/s', (rate) => {
    let ctx: BuildContext;
    let spatial: SpatialBlueprintIR;
    beforeAll(() => {
      const intent = { ...intentOn('fulgora'), targets: [{ itemId: 'light-oil', ratePerSecond: rate }] };
      ctx = { catalog: surfaceCatalogFor(intent, base), intent };
      spatial = build(blockOf(ctx.catalog, 'heavy-oil-cracking', rate), ctx);
    });

    it('0 errors and no cracking control', () => {
      expect(stamp.score(blockOf(ctx.catalog, 'heavy-oil-cracking', rate), ctx)).toBeGreaterThan(0);
      expect(validation.run(spatial, ctx.catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(spatial.entities.filter(({ prototypeId }) => prototypeId === 'storage-tank' || prototypeId === 'pump')).toEqual([]);
    });

    it('codec round-trip and the same bytes twice', () => {
      expect(shape(codec.fromDto(codec.decode(codec.encode(spatial, ctx.catalog)), ctx.catalog))).toEqual(shape(spatial));
      expect(JSON.stringify(build(blockOf(ctx.catalog, 'heavy-oil-cracking', rate), ctx))).toBe(JSON.stringify(spatial));
    });

    it('ASCII', () => {
      expect(renderGridToAscii(spatial, ctx.catalog)).toMatchSnapshot();
    });
  });
});
