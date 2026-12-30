import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildBlockSpec, createStampValidation, EngineOrchestrator, HeatedRecyclerStamp, HeatedRowStamp, LaneFlowValidationRule,
  renderGridToAscii, surfaceCatalogFor
} from '@fbs/engine';
import type { BeltTier, IStampStrategy, ProductionIntent, RecipeIngredient, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * Blocks that had no heated layout and left whole factories cold on Aquilo: rows with two solid products (uranium ore,
 * Kovarex with its catalyst loops), the rocket silo and scrap recycling with its overflow recyclers.
 */
const pipeline = createStampValidation();
const codec = new BlueprintCodec();
const base = await loadSpaceAgeCatalog();

async function row(stamp: IStampStrategy, recipeId: string, machineId: string, crafts: number, beltTier: BeltTier) {
  const recipe = base.getRecipe(recipeId);
  const machine = base.getEntity(machineId);
  const flow = ({ itemId, isFluid, amount }: RecipeIngredient) => ({ itemId, isFluid, ratePerSec: crafts * amount });
  const intent: ProductionIntent = {
    targets: [{ itemId: recipe.results[0]!.itemId, ratePerSecond: crafts }],
    options: { gameVersion: 'space-age', beltTier, outputMode: 'blueprint-book', surfaceId: 'aquilo' }
  };
  const catalog = surfaceCatalogFor(intent, base);
  const exactMachineCount = crafts * recipe.craftTimeSec / machine.craftingSpeed!;
  const block = buildBlockSpec({
    id: recipeId, recipeId, machineId, exactMachineCount, ceilMachineCount: Math.ceil(exactMachineCount - 1e-9),
    inputs: recipe.ingredients.map(flow), outputs: machine.retainsProducts ? [] : recipe.results.map(flow)
  }, undefined, intent, catalog);
  expect(stamp.score(block, { catalog, intent })).toBeGreaterThan(0);
  expect(stamp.score(block, { catalog: base, intent }), 'needs a surface that freezes').toBe(0);
  const spatial: SpatialBlueprintIR = { ...stamp.build(block, { catalog, intent }), production: block.nodes };
  const ascii = renderGridToAscii(spatial, catalog);
  expect(pipeline.run(spatial, catalog), ascii).toEqual([]);
  const encoded = codec.encode(spatial, catalog);
  expect(codec.decode(encoded).blueprint.entities).toEqual(codec.toDto(spatial, catalog).blueprint.entities);
  expect(codec.encode(stamp.build(block, { catalog, intent }), catalog)).toBe(encoded);
  expectOneHeatNetworkPerTower(spatial, ascii);
  const count = (id: string) => spatial.entities.filter(({ prototypeId }) => prototypeId === id).length;
  return { spatial, catalog, ascii, count, recipe };
}

/** Every heat pipe hangs on a tower, so none is there for show. */
function expectOneHeatNetworkPerTower({ entities }: SpatialBlueprintIR, ascii: string) {
  const pipes = new Set(entities.filter(({ prototypeId }) => prototypeId === 'heat-pipe').map(({ tx, ty }) => `${tx},${ty}`));
  const queue = entities.filter(({ prototypeId }) => prototypeId === 'heating-tower')
    .flatMap(({ tx, ty }) => [[tx + 1, ty - 1], [tx + 3, ty + 1], [tx + 1, ty + 3], [tx - 1, ty + 1]] as Array<[number, number]>);
  for (const [x, y] of queue) {
    if (pipes.delete(`${x},${y}`)) queue.push([x, y - 1], [x + 1, y], [x, y + 1], [x - 1, y]);
  }
  expect([...pipes], ascii).toEqual([]);
}

function expectPortRates(spatial: SpatialBlueprintIR, catalog: typeof base) {
  const lanes = new LaneFlowValidationRule().portLanes(spatial, catalog);
  for (const port of spatial.outputs) {
    const [right, left] = lanes(port.id);
    expect(right + left, port.id).toBeCloseTo(port.ratePerSec, 6);
  }
}

describe('Aquilo rows with several products', () => {
  it.each([['yellow', 0.1], ['yellow', 5], ['turbo', 1]] as const)('sorts uranium ore onto two warm ports: %s, %s crafts/s', async (tier, crafts) => {
    const { spatial, catalog, recipe } = await row(new HeatedRowStamp(), 'uranium-processing', 'centrifuge', crafts, tier);
    for (const { itemId, amount } of recipe.results) {
      expect(spatial.outputs.filter((port) => port.itemId === itemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(crafts * amount, 9);
    }
    expectPortRates(spatial, catalog);
  });

  it.each([['yellow', 0.005], ['yellow', 0.1], ['red', 0.4]] as const)('closes both Kovarex loops inside the heated row: %s, %s crafts/s', async (tier, crafts) => {
    const { spatial, catalog, ascii, count } = await row(new HeatedRowStamp(), 'kovarex-enrichment-process', 'centrifuge', crafts, tier);
    const total = (ports: SpatialBlueprintIR['inputs']) => ports.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    // Net ports: 41 − 40 uranium-235 leave, 5 − 2 uranium-238 enter.
    expect([...new Set(spatial.outputs.map(({ itemId }) => itemId))]).toEqual(['uranium-235']);
    expect(total(spatial.outputs)).toBeCloseTo(crafts, 9);
    expect(spatial.inputs.some(({ itemId }) => itemId === 'uranium-235')).toBe(false);
    expect(total(spatial.inputs.filter(({ itemId }) => itemId === 'uranium-238'))).toBeCloseTo(3 * crafts, 9);
    expectPortRates(spatial, catalog);
    // The seed line is the one the game stand reads.
    expect(spatial.description, ascii).toContain(`Seed per centrifuge before start (${count('centrifuge')} machine`);
    expect(spatial.description).toContain(': 40 uranium-235, 5 uranium-238 (optional');
  });

  it('powers both arm rows of a rocket silo, alone and in a row', async () => {
    for (const crafts of [0.05, 1]) {
      const { spatial, count } = await row(new HeatedRowStamp(), 'rocket-part', 'rocket-silo', crafts, 'yellow');
      expect(count('rocket-silo')).toBe(Math.ceil(crafts * 3));
      expect(spatial.outputs).toEqual([]);
      expect(spatial.entities.filter(({ prototypeId }) => prototypeId === 'rocket-silo').every(({ recipeQuality }) => recipeQuality === 'normal')).toBe(true);
    }
  });

  it.each([['yellow', 0.5], ['yellow', 7.5], ['red', 15], ['turbo', 30]] as const)('recycles scrap in the warm: %s, %s/s', async (tier, crafts) => {
    const { spatial, catalog, ascii, count, recipe } = await row(new HeatedRecyclerStamp(), 'scrap-recycling', 'recycler', crafts, tier);
    const rows = spatial.inputs.filter(({ itemId }) => itemId === 'scrap').length;
    expect(count('heating-tower')).toBe(rows);
    expect(spatial.outputs).toHaveLength(rows * recipe.results.length);
    const at = (tx: number, ty: number) => spatial.entities.find((entity) => entity.tx === tx && entity.ty === ty);
    const overflow = spatial.entities.filter(({ overflowRecycler }) => overflowRecycler);
    expect(overflow).toHaveLength(spatial.outputs.length);
    for (const { tx, ty } of overflow) {
      expect(at(tx + 1, ty - 1), ascii).toMatchObject({ dir: 'N', prototypeId: 'bulk-inserter' });
      expect(at(tx - 1, ty + 1), ascii).toMatchObject({ prototypeId: 'steel-chest' });
      expect(at(tx - 1, ty), ascii).toMatchObject({ dir: 'S', prototypeId: 'bulk-inserter' });
      expect(at(tx, ty - 2), ascii).toMatchObject({ splitterInputPriority: 'right' });
    }
    expectPortRates(spatial, catalog);
  });

  it('leaves what would spoil or jam to other stamps', () => {
    const intent: ProductionIntent = { targets: [], options: { gameVersion: 'space-age', beltTier: 'blue', outputMode: 'blueprint-book', surfaceId: 'aquilo' } };
    const catalog = surfaceCatalogFor(intent, base);
    const score = (recipeId: string, machineId: string) => {
      const recipe = base.getRecipe(recipeId);
      const flow = ({ itemId, isFluid, amount }: RecipeIngredient) => ({ itemId, isFluid, ratePerSec: amount * 0.1 });
      const block = buildBlockSpec({ id: recipeId, recipeId, machineId, exactMachineCount: 1, ceilMachineCount: 1,
        inputs: recipe.ingredients.map(flow), outputs: recipe.results.map(flow) }, undefined, intent, catalog);
      return new HeatedRowStamp().score(block, { catalog, intent });
    };
    expect(score('yumako-processing', 'assembling-machine-3')).toBe(0);
    expect(score('scrap-recycling', 'recycler')).toBe(0);
  });

  const listed: ReadonlyArray<readonly [string, number, readonly string[], ReadonlyArray<NonNullable<ProductionIntent['layoutMode']>>]> = [
    ['uranium-235', 0.1, ['uranium-238'], ['modular', 'compact-factory', 'main-bus']],
    ['uranium-238', 0.1, ['uranium-ore'], ['modular', 'compact-factory', 'main-bus']],
    ['uranium-fuel-cell', 0.1, ['iron-plate', 'uranium-238'], ['modular', 'compact-factory', 'main-bus']],
    ['rocket-part', 0.05, ['processing-unit', 'low-density-structure'], ['modular']],
    ['concrete', 0.1, ['scrap'], ['modular', 'main-bus']],
    ['holmium-plate', 0.1, ['scrap'], ['modular']],
    ['supercapacitor', 0.1, ['holmium-plate', 'superconductor', 'electronic-circuit', 'battery', 'scrap'], ['modular']]
  ];
  for (const [itemId, ratePerSecond, supplied, layouts] of listed) for (const layoutMode of layouts) {
    it(`builds ${itemId} ${ratePerSecond}/s in ${layoutMode} with what the site advises to bring`, async () => {
      const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
      const { artifact, trace } = await engine.run({
        layoutMode, targets: [{ itemId, ratePerSecond }],
        options: { gameVersion: 'space-age', beltTier: 'yellow', outputMode: 'blueprint-book', surfaceId: 'aquilo', suppliedItems: supplied.map((id) => ({ itemId: id })) }
      }, base);
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      if (layoutMode !== 'modular') expect(artifact.blocks).toHaveLength(1);
    }, 120000);
  }
});
