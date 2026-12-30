import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { asCompactBlueprint, BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { ValidatorKernelFactory } from '@fbs/engine';
import type { BlockLink, FactoryPlanIR, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { blockRings, ringDescription, ringSeeds } from '../../packages/engine/src/assemblers/blockRings.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/**
 * A plan whose blocks feed each other in a ring (Gleba: nutrients burn in the biochambers that make bioflux, and
 * nutrients are made from bioflux) has no producer-before-consumer order on the Main Bus. `blockRings` finds the rings,
 * `buildSuperblocks` composes each as one superblock, and `ringSeeds` names what starts it.
 */
const spaceAge = await loadSpaceAgeCatalog();
const codec = new BlueprintCodec();
const validation = createStampValidation();

const link = (fromBlockId: string, toBlockId: string, itemId: string, ratePerSec = 1): BlockLink =>
  ({ fromBlockId, toBlockId, itemId, isFluid: false, ratePerSec, laneCount: 1 });
const synthetic = (ids: readonly string[], links: BlockLink[]): Pick<FactoryPlanIR, 'blocks' | 'links'> =>
  ({ blocks: ids.map((id) => ({ id, label: id, nodes: [], inputs: [], outputs: [], tags: [] })), links });

describe('rings of blocks in a plan', () => {
  it('finds each ring once, sorted, and leaves self-links, external ends and chains out', () => {
    const plan = synthetic(['e', 'c', 'a', 'b', 'd', 'x', 'y'], [
      link('RAW_INPUT', 'a', 'ore'), link('a', 'b', 'p'), link('b', 'c', 'q'), link('c', 'a', 'r'), link('c', 'd', 'r'),
      link('d', 'd', 'loop'), link('d', 'e', 's'), link('e', 'FINAL_OUTPUT', 't'),
      link('x', 'y', 'u'), link('y', 'x', 'v'), link('e', 'SURPLUS_OUTPUT', 'w')
    ]);
    expect(blockRings(plan)).toEqual([['a', 'b', 'c'], ['x', 'y']]);
    // The same rings whatever the order of blocks and links.
    expect(blockRings({ blocks: [...plan.blocks].reverse(), links: [...plan.links].reverse() })).toEqual([['a', 'b', 'c'], ['x', 'y']]);
    // A plan without a ring: none (the Main Bus then builds exactly as before).
    expect(blockRings(synthetic(['a', 'b', 'c'], [link('a', 'b', 'p'), link('b', 'c', 'q'), link('a', 'c', 'p'), link('c', 'c', 'loop')]))).toEqual([]);
  });

  it('fuel in every burner that burns what the Gleba ring makes, and no other seed when that fuel cuts the ring', () => {
    const node = (recipeId: string) => ({
      id: recipeId, recipeId, machineId: 'biochamber', exactMachineCount: 0.1, ceilMachineCount: 1,
      inputs: [...spaceAge.getRecipe(recipeId).ingredients.map(({ itemId, isFluid }) => ({ itemId, isFluid, ratePerSec: 1 })),
        { itemId: 'nutrients', isFluid: false, ratePerSec: 0.025 }],
      outputs: spaceAge.getRecipe(recipeId).results.map(({ itemId, isFluid }) => ({ itemId, isFluid, ratePerSec: 1 }))
    });
    const ring = ['bioflux', 'jellynut-processing', 'nutrients-from-bioflux', 'yumako-processing'];
    const plan: Pick<FactoryPlanIR, 'blocks' | 'links'> = {
      blocks: ring.map((id) => ({ id, label: id, nodes: [node(id)], inputs: [], outputs: [], tags: [] })),
      links: [
        link('bioflux', 'nutrients-from-bioflux', 'bioflux'), link('nutrients-from-bioflux', 'yumako-processing', 'nutrients'),
        link('nutrients-from-bioflux', 'jellynut-processing', 'nutrients'), link('nutrients-from-bioflux', 'bioflux', 'nutrients'),
        link('yumako-processing', 'bioflux', 'yumako-mash'), link('jellynut-processing', 'bioflux', 'jelly')
      ]
    };
    expect(blockRings(plan)).toEqual([ring]);
    const machines: Pick<SpatialBlueprintIR, 'entities'> = {
      entities: ring.map((recipeId, id) => ({ id: id + 1, prototypeId: 'biochamber', recipeId, tx: 0, ty: 3 * id, dir: 'N' as const }))
    };
    // Every biochamber burns nutrients, which the ring makes: seed what an inserter holds in the burner
    // fuel slot (5, from `catalog.defaults.burnerFuelSlotFill`) instead of 75. Fuel in every burner already cuts the ring.
    const seeds = ringSeeds(ring, plan, machines, spaceAge);
    expect(seeds).toEqual(ring.map((recipeId) => ({ machineId: 'biochamber', recipeId, machines: 1, itemId: 'nutrients', count: 5, fuel: true })));
    expect(ringDescription(ring, seeds, spaceAge)).toBe([
      'Ring of blocks (bioflux, jellynut-processing, nutrients-from-bioflux, yumako-processing): they feed each other, so the ring starts only from a seed.',
      ...ring.map((recipeId) => `Seed per biochamber of ${recipeId} before start (1 machine): 5 nutrients in the fuel slot.`),
      'nutrients spoils in 300 s: fuel standing on a belt or in a machine longer than that is spoilage, which no burner takes; if a machine runs dry, clear the spoilage and seed it again.'
    ].join('\n'));
  });

  it('seeds the smallest cut of a ring of electric machines, for one pass round the ring', () => {
    // Iron plates make gears and gears recycle back into plates: no burner, so the cut is the seed.
    const node = (recipeId: string, machineId: string) => ({
      id: recipeId, recipeId, machineId, exactMachineCount: 0.5, ceilMachineCount: 1,
      inputs: spaceAge.getRecipe(recipeId).ingredients.map(({ itemId, isFluid }) => ({ itemId, isFluid, ratePerSec: 1 })),
      outputs: spaceAge.getRecipe(recipeId).results.map(({ itemId, isFluid }) => ({ itemId, isFluid, ratePerSec: 1 }))
    });
    const ring = ['gears', 'recycling'];
    const plan: Pick<FactoryPlanIR, 'blocks' | 'links'> = {
      blocks: [
        { id: 'gears', label: 'gears', nodes: [node('iron-gear-wheel', 'assembling-machine-2')], inputs: [], outputs: [], tags: [] },
        { id: 'recycling', label: 'recycling', nodes: [node('iron-gear-wheel-recycling', 'recycler')], inputs: [], outputs: [], tags: [] }
      ],
      links: [link('gears', 'recycling', 'iron-gear-wheel'), link('recycling', 'gears', 'iron-plate')]
    };
    expect(blockRings(plan)).toEqual([ring]);
    const seeds = ringSeeds(ring, plan, { entities: [] }, spaceAge);
    expect(seeds.every(({ fuel }) => !fuel)).toBe(true);
    expect(seeds).toMatchSnapshot();
    expect(ringDescription(ring, seeds, spaceAge).split('\n').at(-1)).toBe('If the ring runs dry, seed it again.');
  });
});

/**
 * The agricultural science pack on Gleba in `main-bus`, as the site plans it (HiGHS, the surface's machines); without
 * ring superblocks it failed with `Cyclic dependency detected between superblocks`. 0 errors, the validation pipeline
 * on the blueprint, codec round-trip, the same bytes twice, the ring's seed in the description, an ASCII snapshot
 * (reviewed by hand) and, with the Rust validators built (`npm run validators:wasm`), the same issues and bytes on them.
 */
const intentAt = (ratePerSecond: number, layoutMode: 'main-bus' | 'compact-factory' = 'main-bus'): ProductionIntent => ({
  layoutMode,
  targets: [{ itemId: 'agricultural-science-pack', ratePerSecond }],
  options: {
    gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'gleba',
    preferredMachines: [...(spaceAgePreferredMachines as Readonly<Record<string, readonly string[]>>).gleba!]
  }
});
const orchestrator = (validatorKernel?: ValidatorKernelFactory) =>
  new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), ...(validatorKernel && { validatorKernel }) });
const shape = ({ entities }: SpatialBlueprintIR) => entities.map(({ prototypeId, tx, ty, dir, recipeId, undergroundType, splitterOutputPriority, splitterFilterItemId }) =>
  [prototypeId, tx, ty, dir, recipeId ?? null, undergroundType ?? null, splitterOutputPriority ?? null, splitterFilterItemId ?? null]);

/**
 * The same in `compact-factory` (the ring then has no superblock of its own, and its description must still name the
 * seed), and fuel for every biochamber in the description.
 */
const cases = (['main-bus', 'compact-factory'] as const).flatMap((layout) => [0.1, 1].map((rate) => [layout, rate] as const));

describe('agricultural-science-pack from a ring of blocks', () => {
  it.each(cases)('%s %s/s: builds, 0 errors, codec, same bytes, seeds in the description, ASCII', { timeout: 300_000 }, async (layout, rate) => {
    const { trace, artifact } = await orchestrator().run(intentAt(rate, layout), spaceAge);
    expect(blockRings(trace.plan).length).toBe(1);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(trace.issues.filter(({ code }) => code === 'CATALYST_GROSS_PORTS')).toEqual([]);
    expect(artifact.blocks).toHaveLength(1);
    const spatial = artifact.blocks[0]!.spatial;
    for (const { nodes } of trace.plan.blocks) {
      for (const { recipeId } of nodes) expect(spatial.entities.some((entity) => entity.recipeId === recipeId)).toBe(true);
    }
    expect(validation.run(spatial, spaceAge).filter(({ severity }) => severity === 'error')).toEqual([]);
    const decoded = codec.fromDto(codec.decode(artifact.blueprintString), spaceAge);
    expect(shape(decoded)).toEqual(shape(spatial));
    expect((await orchestrator().run(intentAt(rate, layout), spaceAge)).artifact.blueprintString).toBe(artifact.blueprintString);
    expect(spatial.description).toContain('Ring of blocks (bioflux, jellynut-processing, nutrients-from-bioflux, yumako-processing)');
    expect(spatial.description!.split('\n').filter((line) => line.startsWith('Ring of blocks'))).toHaveLength(1);
    // Every recipe of the blueprint runs in a biochamber that burns nutrients: each has a 5-nutrient fuel seed.
    // The cold-start electric assembler (`nutrients-from-spoilage`) is auxiliary and not in the planned biochamber recipes.
    const recipes = [...new Set(spatial.entities.flatMap(({ recipeId }) => recipeId && recipeId !== 'nutrients-from-spoilage' ? [recipeId] : []))].sort();
    for (const recipeId of recipes) {
      expect(spatial.description).toMatch(new RegExp(`^Seed per biochamber of ${recipeId} before start \\(\\d+ machines?\\): 5 nutrients in the fuel slot\\.$`, 'm'));
    }
    expect(spatial.description).not.toContain('bioflux in');
    // Heating towers strip spoilage, cold-start assembler revives the ring from spoilage.
    expect(spatial.entities.some((entity) => entity.prototypeId === 'heating-tower')).toBe(true);
    expect(spatial.entities.some((entity) => entity.recipeId === 'nutrients-from-spoilage')).toBe(true);
    // Zero non-spoilage-filter splitters on the nutrients flow line, and at most one outgoing nutrients flow
    // per block (a single continuous pass-through chain across all consumer blocks instead of a splitter tree).
    const nutrientsSplitters = spatial.entities.filter((entity) =>
      entity.prototypeId.endsWith('splitter') && entity.splitterFilterItemId === 'nutrients'
    );
    expect(nutrientsSplitters).toEqual([]);
    const compact = asCompactBlueprint(spatial);
    expect(compact).toBeDefined();
    const nutrientsOutByBlock = new Map<string, number>();
    for (const flow of compact!.composition.beltFlows) {
      if (flow.source.resourceId !== 'nutrients') continue;
      const fromBlock = flow.source.id.split('/')[0]!;
      nutrientsOutByBlock.set(fromBlock, (nutrientsOutByBlock.get(fromBlock) ?? 0) + 1);
    }
    expect([...nutrientsOutByBlock.values()].every((count) => count <= 1)).toBe(true);
    expect(nutrientsOutByBlock.size).toBe(5);
    expect(`${spatial.width}x${spatial.height}, ${spatial.entities.length} entities\n${renderGridToAscii(spatial, spaceAge)}`).toMatchSnapshot();
  });

  const wasm = loadValidatorsModule();
  it.skipIf(!wasm).each(cases)('%s %s/s: the same issues and bytes on the Rust validators', { timeout: 300_000 }, async (layout, rate) => {
    const expected = await orchestrator().run(intentAt(rate, layout), spaceAge);
    const actual = await orchestrator(createWasmValidatorKernel(wasm!)).run(intentAt(rate, layout), spaceAge);
    expect(JSON.stringify(actual.trace.issues)).toBe(JSON.stringify(expected.trace.issues));
    expect(actual.artifact.blueprintString).toBe(expected.artifact.blueprintString);
  });
});
