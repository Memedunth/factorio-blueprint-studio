import { describe, expect, it } from 'vitest';
import {
  BlueprintCodec, EngineOrchestrator, createRowSearchStrategy, createStampValidation, jointSearcher, LinearProductionSolver, rowLibrary
} from '@fbs/engine';
import type { RowSearcher } from '@fbs/engine';
import { VanillaCatalog } from '@fbs/data';
import type { ProductionIntent } from '@fbs/ir';
import { loadSearchKernel } from '../../tools/row-composer/src/searchKernel';
import { buildRowProblem } from '../../packages/engine/src/rows/model';

const catalog = new VanillaCatalog();
const small: ProductionIntent = {
  layoutMode: 'compact-factory', targets: [{ itemId: 'automation-science-pack', ratePerSecond: 0.3 }],
  options: {
    gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book', modulePreset: 'none', optimizationProfile: 'compact',
    beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, suppliedItems: [{ itemId: 'iron-plate' }, { itemId: 'copper-plate' }]
  }
};
/** Node build (`npm run rows:wasm`); without it the comparison with the kernel is skipped. */
const searchKernel = loadSearchKernel();
/** Small counters: one short run per workshop. */
const quick = { steps: 3_000, seeds: [3, 9], budget: 60_000 };
const engine = (searcher?: RowSearcher) => new EngineOrchestrator({
  layoutStrategies: [createRowSearchStrategy({ ...quick, ...(searcher && { searcher }) })], layoutStrategiesExclusive: true
});

describe('live row search', () => {
  it('builds a clean factory for a request without a library record, the same bytes every time', async () => {
    const { artifact, trace } = await engine().run(small, catalog);
    const { spatial } = artifact.blocks[0]!;
    expect(Object.values(trace.selectedStamps)[0]!.stampId).toBe('layout:rows-search');
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const codec = new BlueprintCodec();
    expect(codec.decode(artifact.blueprintString).blueprint.entities).toHaveLength(spatial.entities.length);
    expect(codec.decode(codec.encode(spatial, catalog)).blueprint.entities).toEqual(codec.toDto(spatial, catalog).blueprint.entities);
    expect(spatial.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(0.3, 6);
    expect((await engine().run(small, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
  });

  it('gives a fluid product at the requested rate, with the cracking of its refinery', async () => {
    const gas = { ...small, targets: [{ itemId: 'petroleum-gas', ratePerSecond: 10 }] };
    const { spatial } = (await engine().run(gas, catalog)).artifact.blocks[0]!;
    expect(spatial.outputs.map(({ itemId, isFluid }) => [itemId, isFluid])).toEqual([['petroleum-gas', true]]);
    expect(spatial.outputs[0]!.ratePerSec).toBeCloseTo(10, 6);
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it('takes any searcher behind the interface, and a searcher that finds nothing is a miss', async () => {
    const runs: number[] = [];
    const counted: RowSearcher = { search: (problem, reach, run) => (runs.push(run.seed), jointSearcher.search(problem, reach, run)) };
    const { artifact } = await engine(counted).run(small, catalog);
    expect(runs.length).toBeGreaterThan(0);
    expect(artifact.blueprintString).toBe((await engine().run(small, catalog)).artifact.blueprintString);
    await expect(engine({ search: () => ({ evaluated: 0 }) }).run(small, catalog)).rejects.toMatchObject({ trace: { issues: [{ code: 'LAYOUT_STRATEGY_MISS' }] } });
  });

  const beaconed: ProductionIntent = {
    layoutMode: 'compact-factory', targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }],
    options: {
      gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', optimizationProfile: 'compact',
      beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3
    }
  };
  const run = (intent: ProductionIntent, options: Parameters<typeof createRowSearchStrategy>[0]) => new EngineOrchestrator({
    layoutStrategies: [createRowSearchStrategy({ ...quick, ...options })], layoutStrategiesExclusive: true
  }).run(intent, catalog);

  it.skipIf(!searchKernel).each([['plain', small], ['with rows of beacons', beaconed]] as const)('draws the same factory on the Rust kernel: %s', { timeout: 60_000 }, async (_, intent) => {
    const expected = await run(intent, {});
    const actual = await run(intent, { searchKernel: searchKernel! });
    expect(actual.artifact.blueprintString).toBe(expected.artifact.blueprintString);
    const { spatial } = actual.artifact.blocks[0]!;
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it('stops when asked: nothing found is a miss, otherwise the factory of the workshops found so far', async () => {
    await expect(run(small, { stop: () => true })).rejects.toMatchObject({ trace: { issues: [{ code: 'LAYOUT_STRATEGY_MISS' }] } });
    let runs = 0;
    let found = false;
    const searcher: RowSearcher = { search: (problem, reach, own) => {
      const outcome = jointSearcher.search(problem, reach, own);
      runs++;
      found ||= !!outcome.found;
      return outcome;
    } };
    await run(small, { searcher });
    const whole = runs;
    [runs, found] = [0, false];
    const { artifact } = await run(small, { searcher, stop: () => found });
    expect(runs).toBeLessThan(whole);
    expect(createStampValidation().run(artifact.blocks[0]!.spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it.skipIf(!searchKernel)('arranges the found workshops in columns within the limits, never larger than the stack', async () => {
    const frames = { ...small, targets: [{ itemId: 'low-density-structure', ratePerSecond: 1 }] };
    const run = async (arrangement?: { effort: number }) => (await new EngineOrchestrator({
      layoutStrategies: [createRowSearchStrategy({ ...quick, searchKernel: searchKernel!, budget: 140_000, recorded: false, ...(arrangement && { arrangement }) })], layoutStrategiesExclusive: true
    }).run(frames, catalog)).artifact.blocks[0]!.spatial;
    const [stack, columns] = [await run(), await run({ effort: 0.5 })];
    const ratio = ({ width, height }: { width: number; height: number }) => Math.max(width / height, height / width);
    expect(columns.width * columns.height).toBeLessThan(stack.width * stack.height);
    expect(ratio(columns)).toBeLessThanOrEqual(Math.max(4, ratio(stack)));
    expect(createStampValidation().run(columns, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(columns.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(1, 6);
  }, 60_000);

  it('as a challenger replaces the usual factory only with a smaller one', async () => {
    const usual = await new EngineOrchestrator().run(small, catalog);
    const size = ({ width, height }: { width: number; height: number }) => width * height;
    const won = await new EngineOrchestrator({ layoutChallengers: [createRowSearchStrategy(quick)] }).run(small, catalog);
    expect(size(won.artifact.blocks[0]!.spatial)).toBeLessThan(size(usual.artifact.blocks[0]!.spatial));
    const kept = await new EngineOrchestrator({ layoutChallengers: [createRowSearchStrategy({ ...quick, searcher: { search: () => ({ evaluated: 0 }) } })] }).run(small, catalog);
    expect(kept.artifact.blueprintString).toBe(usual.artifact.blueprintString);
  });

  it('direct pairs split into modules still promise the whole product at their ports', async () => {
    const intent: ProductionIntent = { ...small, targets: [{ itemId: 'fast-transport-belt', ratePerSecond: 1.5 }], options: { ...small.options, beltTier: 'red', assemblerTier: 3 } };
    const problem = buildRowProblem(await new LinearProductionSolver().solve(intent, catalog), intent, catalog, rowLibrary.prototypes);
    const product = problem.nets.filter(({ toOutside }) => toOutside);
    expect(product.length).toBeGreaterThan(1);
    expect(product.every(({ rate }) => rate > 0)).toBe(true);
    expect(product.reduce((sum, { rate }) => sum + rate, 0)).toBeCloseTo(1.5, 6);
  });
});
