import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, loadSpaceAgeDataset, scrapRecyclingRecipes, VanillaCatalog } from '@fbs/data';
import type { CatalogDataset, DatasetCatalog } from '@fbs/data';
import {
  BlueprintCodec, createStampValidation, getEntityFootprint, LaneFlowValidationRule, RecyclerSortingStamp, renderGridToAscii
} from '@fbs/engine';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';
import type { BeltTier, BlockSpec, BuildContext, IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Recycler and scrap on the committed Space Age data set (`packages/data/src/generated/space-age.json`), without the dump.
 * - the profile gives the solver exactly the sorting of scrap products, and recycling an item into itself stays hidden;
 * - on Fulgora the plan takes `scrap-recycling`, and products the target does not ask for go to surplus (`SURPLUS_OUTPUT`);
 * - the `RecyclerSortingStamp` stamp: 0 errors of `ValidationPipeline`, every product on its own port at the planned
 *   rate (lane flow), no belts or chests next to the machine, codec round-trip, the same bytes twice, ASCII.
 */
let dataset: CatalogDataset;
let catalog: DatasetCatalog;
const codec = new BlueprintCodec();
const validation = createStampValidation();

beforeAll(async () => {
  dataset = await loadSpaceAgeDataset();
  catalog = await loadSpaceAgeCatalog();
});

function intentFor(beltTier: BeltTier): ProductionIntent {
  return { targets: [], options: { gameVersion: 'space-age', beltTier, outputMode: 'blueprint-book' } };
}

/** A block of one recipe for `crafts` crafts/s in the first machine of the catalog: inputs on the left, products on the right. */
function blockOf(source: IGameDataCatalog, recipeId: string, crafts: number): BlockSpec {
  const recipe = source.getRecipe(recipeId);
  const machine = source.getMachinesForRecipe(recipe)[0]!;
  const exact = crafts * recipe.craftTimeSec / machine.craftingSpeed!;
  const node: ProductionNode = {
    id: recipe.id, recipeId: recipe.id, machineId: machine.id, exactMachineCount: exact,
    ceilMachineCount: Math.max(1, Math.ceil(exact - 1e-9)),
    inputs: recipe.ingredients.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts })),
    outputs: recipe.results.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts }))
  };
  const port = (side: 'left' | 'right') => ({ itemId, isFluid, ratePerSec }: ProductionNode['inputs'][number], index: number) =>
    ({ id: `${side}-${index}`, itemId, isFluid, ratePerSec, laneCount: 1, side });
  return { id: recipe.id, label: recipe.id, nodes: [node], inputs: node.inputs.map(port('left')), outputs: node.outputs.map(port('right')), tags: [] };
}

const stamp = new RecyclerSortingStamp();
const build = (block: BlockSpec, ctx: BuildContext): SpatialBlueprintIR => ({ ...stamp.build(block, ctx), production: block.nodes });
const shape = ({ entities }: SpatialBlueprintIR) => entities.map(({ prototypeId, tx, ty, dir, splitterFilterItemId }) =>
  [prototypeId, tx, ty, dir, splitterFilterItemId ?? null]);

/** Tiles next to the machines (corners included) that hold a belt, splitter, chest or another machine. */
function busyNeighbours(spatial: SpatialBlueprintIR, source: IGameDataCatalog, machineId: string): string[] {
  const owner = new Map<string, string>();
  for (const entity of spatial.entities) {
    const { width, height } = getEntityFootprint(source.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) owner.set(`${entity.tx + dx},${entity.ty + dy}`, entity.prototypeId);
  }
  const busy: string[] = [];
  for (const machine of spatial.entities.filter(({ prototypeId }) => prototypeId === machineId)) {
    const { width, height } = getEntityFootprint(source.getEntity(machineId), machine.dir);
    for (let x = machine.tx - 1; x <= machine.tx + width; x++) {
      for (let y = machine.ty - 1; y <= machine.ty + height; y++) {
        if (x >= machine.tx && x < machine.tx + width && y >= machine.ty && y < machine.ty + height) continue;
        const id = owner.get(`${x},${y}`);
        if (id === undefined) continue;
        const { category } = source.getEntity(id);
        if (category !== 'inserter' && category !== 'power-pole') busy.push(`${x},${y}:${id}`);
      }
    }
  }
  return busy;
}

describe('scrap recycling', () => {
  describe('Fulgora overflow', () => {
    function onFulgora(crafts: number, tier: BeltTier = 'red', recipe = 'scrap-recycling') {
      const intent = intentFor(tier);
      intent.options.surfaceId = 'fulgora';
      return build(blockOf(catalog, recipe, crafts), { catalog, intent });
    }

    it('uses hidden self-returns for physical capacity without exposing them to the solver', () => {
      const steel = catalog.getRecyclingRecipe('steel-plate')!;
      expect(steel.results).toEqual([{ itemId: 'steel-plate', amount: 0.25, isFluid: false }]);
      expect(catalog.getRecipesProducing('steel-plate')).not.toContain(steel);
      // 0.5 crafts/s × 75% net consumption / 4% steel in scrap. One more scrap/s needs another row.
      const limit = catalog.getEntity('recycler').craftingSpeed! / steel.craftTimeSec * (1 - steel.results[0]!.amount)
        / catalog.getRecipe('scrap-recycling').results.find((r) => r.itemId === 'steel-plate')!.amount;
      expect(onFulgora(limit).inputs).toHaveLength(1);
      expect(onFulgora(limit + 1).inputs.length).toBeGreaterThan(1);
    });

    it.each([['yellow', 2.5], ['red', 7.5], ['blue', 10], ['turbo', 30]] as const)(
      '%s belts at %s/s give every product a priority port and a powered, isolated return path', (tier, rate) => {
        const bp = onFulgora(rate, tier);
        const loops = bp.entities.filter((e) => e.overflowRecycler);
        expect(loops).toHaveLength(12 * bp.inputs.length);
        expect(bp.outputs).toHaveLength(loops.length);
        const at = (x: number, y: number) => bp.entities.find((e) => e.tx === x && e.ty === y);
        for (const [index, unit] of loops.entries()) {
          expect(unit.dir).toBe('W');
          const x = unit.tx;
          const y = bp.outputs[index]!.offsetTile!;
          expect(at(x - 3, y)).toMatchObject({ dir: 'E', splitterOutputPriority: 'left' });
          expect(at(x, y + 1)).toMatchObject({ dir: 'E', splitterInputPriority: 'right' });
          expect(at(x + 1, y + 2)).toMatchObject({ dir: 'N', prototypeId: 'bulk-inserter' });
          expect(at(x - 1, y + 2)?.dir).toBe('E');
          expect(at(x - 1, y + 3)).toMatchObject({ dir: 'S', prototypeId: 'bulk-inserter' });
          expect(at(x - 1, y + 4)?.prototypeId).toBe('steel-chest');
        }
        expect(validation.run(bp, catalog)).toEqual([]);
        const lanes = new LaneFlowValidationRule().portLanes(bp, catalog);
        for (const port of bp.outputs) expect(lanes(port.id)[0] + lanes(port.id)[1]).toBeCloseTo(port.ratePerSec, 8);
        const encoded = codec.encode(bp, catalog);
        const decoded = codec.fromDto(codec.decode(encoded), catalog);
        expect(decoded.entities).toEqual(bp.entities.map(({ overflowRecycler: _internal, ...entity }) => entity));
        expect(codec.encode(onFulgora(rate, tier), catalog)).toBe(encoded);
        const ascii = renderGridToAscii(bp, catalog);
        expect(ascii.match(/CFFFF/g)).toHaveLength(loops.length);
        if (rate === 7.5) expect(ascii.split('\n').slice(7, 14)).toEqual([
          '>>>>>>>>>vP........',
          '.........SS........',
          '.........v>>S>>>>>>',
          '.........v..S>>S>..',
          '.........v....>SIP.',
          '.........v....IFFFF',
          '.........SS...CFFFF'
        ]);
      });

    const wasm = loadValidatorsModule();
    it.skipIf(!wasm)('counts only the primary machines as production in both validator backends', () => {
      const bp = onFulgora(7.5);
      const pipeline = createStampValidation(createWasmValidatorKernel(wasm!));
      expect(pipeline.run(bp, catalog)).toEqual([]);
      bp.entities = bp.entities.filter((e) => e.prototypeId !== 'recycler' || e.overflowRecycler);
      for (const rules of [validation, pipeline]) {
        expect(rules.run(bp, catalog).map(({ code }) => code)).toContain('THROUGHPUT_PRODUCTION');
      }
    });

    it('also protects multi-product recycling downstream, leaving single outputs alone', () => {
      const battery = onFulgora(1, 'red', 'battery-recycling');
      expect(battery.entities.filter((e) => e.overflowRecycler)).toHaveLength(2);
      expect(validation.run(battery, catalog)).toEqual([]);
      expect(onFulgora(1, 'red', 'iron-gear-wheel-recycling').entities.some((e) => e.overflowRecycler)).toBe(false);
    });
  });

  it('the profile un-hides exactly the recycling that takes scrap products apart', () => {
    const recipes = new Map(dataset.recipes.map((recipe) => [recipe.id, recipe]));
    const found: string[] = [];
    const seen = new Set<string>();
    const queue = recipes.get('scrap-recycling')!.results.map(({ id }) => id);
    while (queue.length) {
      const itemId = queue.shift()!;
      if (seen.has(itemId)) continue;
      seen.add(itemId);
      const recycling = dataset.recipes.find(({ categories, ingredients, hidden }) =>
        hidden && categories.includes('recycling') && ingredients.length === 1 && ingredients[0]!.id === itemId);
      if (!recycling || recycling.results.every(({ id }) => id === itemId)) continue;
      found.push(recycling.id);
      queue.push(...recycling.results.map(({ id }) => id));
    }
    expect([...scrapRecyclingRecipes].sort()).toEqual(found.sort());
    expect(catalog.getRecipesProducing('iron-plate').map(({ id }) => id)).toContain('iron-gear-wheel-recycling');
    // Recycling an item into itself only destroys it: the solver does not see it, like the rest of hidden recycling.
    expect(catalog.getRecipesProducing('steel-plate').map(({ id }) => id)).not.toContain('steel-plate-recycling');
    const visible = dataset.recipes.filter(({ id, categories }) => categories.includes('recycling')
      && catalog.getRecipesProducing(catalog.getRecipe(id).results[0]!.itemId).some((recipe) => recipe.id === id));
    expect(visible.map(({ id }) => id).sort()).toEqual(['scrap-recycling', ...scrapRecyclingRecipes].sort());
  });

  it('takes scrap products apart only on Fulgora', async () => {
    const { SurfaceScope } = await import('@fbs/engine');
    const conditions = catalog.getRecipe('iron-gear-wheel-recycling').surfaceConditions;
    expect(conditions?.map(({ property }) => property)).toEqual(Object.keys(dataset.planets!.find(({ id }) => id === 'fulgora')!.surfaceProperties).sort());
    expect(catalog.getRecipe('scrap-recycling').surfaceConditions).toBeUndefined();
    for (const surface of catalog.listSurfaces()) {
      const scope = new SurfaceScope(catalog, surface);
      const usable = scope.usableProducers('iron-plate').map(({ id }) => id).filter((id) => id.endsWith('-recycling'));
      expect([surface.id, usable]).toEqual([surface.id, surface.id === 'fulgora'
        ? ['iron-gear-wheel-recycling', 'electronic-circuit-recycling', 'battery-recycling'] : []]);
    }
  });

  it('Fulgora: a plan takes the products it asks for and leaves the others as surplus', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'holmium-ore', ratePerSecond: 1 }],
      options: { gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'fulgora' }
    };
    const graph = await new HighsProductionSolver().solve(intent, catalog);
    const node = graph.nodes.find(({ recipeId }) => recipeId === 'scrap-recycling')!;
    expect(node.inputs).toEqual([{ itemId: 'scrap', ratePerSec: expect.closeTo(100, 6) as number, isFluid: false }]);
    expect(graph.rawInputs).toEqual([{ itemId: 'scrap', ratePerSec: expect.closeTo(100, 6) as number, isFluid: false }]);
    for (const { itemId, ratePerSec } of node.outputs) {
      const leaving = graph.edges.filter((edge) => edge.fromNodeId === node.id && edge.itemId === itemId);
      expect(leaving.reduce((sum, edge) => sum + edge.ratePerSec, 0)).toBeCloseTo(ratePerSec, 6);
      expect(leaving.map(({ toNodeId }) => toNodeId)).toEqual([itemId === 'holmium-ore' ? 'FINAL_OUTPUT' : 'SURPLUS_OUTPUT']);
    }
    expect(node.outputs).toHaveLength(12);
  });

  it('declines vanilla furnace blocks and the machines of other stamps', () => {
    const vanilla = new VanillaCatalog();
    const ctx: BuildContext = { catalog: vanilla, intent: intentFor('red') };
    for (const recipeId of ['iron-plate', 'copper-plate', 'steel-plate', 'stone-brick']) {
      expect(stamp.score(blockOf(vanilla, recipeId, 1), ctx)).toBe(0);
    }
    const spaceAge: BuildContext = { catalog, intent: intentFor('red') };
    expect(stamp.score(blockOf(catalog, 'tungsten-carbide', 1), spaceAge)).toBe(0);
  });

  const cases: Array<[tier: BeltTier, crafts: number]> = [['red', 1], ['red', 3.17], ['turbo', 1], ['turbo', 3.17], ['red', 30]];
  describe.each(cases)('scrap-recycling on %s belts at %s scrap/s', (tier, crafts) => {
    let ctx: BuildContext;
    let block: BlockSpec;
    let spatial: SpatialBlueprintIR;
    beforeAll(() => {
      ctx = { catalog, intent: intentFor(tier) };
      block = blockOf(catalog, 'scrap-recycling', crafts);
      spatial = build(block, ctx);
    });

    it('0 errors, every product on its own port at the planned rate', () => {
      expect(stamp.score(block, ctx)).toBeGreaterThan(0);
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const lanes = new LaneFlowValidationRule().portLanes(spatial, catalog);
      const delivered = new Map<string, number>();
      for (const port of spatial.outputs) {
        const [right, left] = lanes(port.id);
        expect(right + left).toBeCloseTo(port.ratePerSec, 9);
        delivered.set(port.itemId, (delivered.get(port.itemId) ?? 0) + right + left);
      }
      expect([...delivered.keys()]).toEqual(block.outputs.map(({ itemId }) => itemId));
      for (const { itemId, ratePerSec } of block.outputs) expect(delivered.get(itemId)).toBeCloseTo(ratePerSec, 9);
      const rows = new Set(spatial.entities.filter(({ prototypeId }) => prototypeId === 'recycler').map(({ ty }) => ty)).size;
      expect(spatial.outputs).toHaveLength(12 * rows);
    });

    it('keeps belts, chests and machines off every tile next to a recycler', () => {
      expect(busyNeighbours(spatial, catalog, 'recycler')).toEqual([]);
    });

    it('codec round-trip and the same bytes twice', () => {
      expect(shape(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog))).toEqual(shape(spatial));
      expect(JSON.stringify(build(blockOf(catalog, 'scrap-recycling', crafts), ctx))).toBe(JSON.stringify(spatial));
    });

    it('ASCII', () => {
      expect(renderGridToAscii(spatial, catalog)).toMatchSnapshot();
    });
  });

  it.each([['iron-gear-wheel-recycling', 20], ['battery-recycling', 3.17], ['electronic-circuit-recycling', 0.05], ['copper-cable-recycling', 300]])(
    '%s at %s items/s: 0 errors and its products on their own ports', (recipeId, crafts) => {
      const ctx: BuildContext = { catalog, intent: intentFor('red') };
      const block = blockOf(catalog, recipeId, crafts);
      expect(stamp.score(block, ctx)).toBeGreaterThan(0);
      const spatial = build(block, ctx);
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(busyNeighbours(spatial, catalog, 'recycler')).toEqual([]);
      const lanes = new LaneFlowValidationRule().portLanes(spatial, catalog);
      for (const port of spatial.outputs) expect(lanes(port.id)[0] + lanes(port.id)[1]).toBeCloseTo(port.ratePerSec, 9);
    });
});
