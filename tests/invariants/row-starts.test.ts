import { describe, expect, it } from 'vitest';
import { EngineOrchestrator, LinearProductionSolver, createRowSearchStrategy, createStampValidation, jointSearcher, rowLibrary } from '@fbs/engine';
import type { RowSearcher } from '@fbs/engine';
import { VanillaCatalog } from '@fbs/data';
import type { ProductionIntent } from '@fbs/ir';
import { rowStarts } from '../../packages/engine/src/rows/library/rowStarts.generated';
import { buildRowProblem } from '../../packages/engine/src/rows/model';
import { reachOf } from '../../packages/engine/src/rows/replay';
import { recordedPartition } from '../../packages/engine/src/rows/search/recordedSplits';
import { adaptStart, adaptable, recipesOf } from '../../packages/engine/src/rows/search/rowStarts';
import { loadSearchKernel } from '../../tools/row-composer/src/searchKernel';
import { runStarts } from '../../tools/row-composer/src/starts';

const catalog = new VanillaCatalog();
const searchKernel = loadSearchKernel();
const red = (targets: Record<string, number>): ProductionIntent => ({
  layoutMode: 'compact-factory', targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })),
  options: {
    gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', optimizationProfile: 'compact',
    beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3
  }
});
const compose = async (intent: ProductionIntent, options: Parameters<typeof createRowSearchStrategy>[0]) => (await new EngineOrchestrator({
  layoutStrategies: [createRowSearchStrategy({ steps: 3_000, seeds: [3, 9], budget: 60_000, ...options })], layoutStrategiesExclusive: true
}).run(intent, catalog)).artifact.blocks[0]!.spatial;
const errorsOf = (blueprint: Parameters<ReturnType<typeof createStampValidation>['run']>[0]) =>
  createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error');

describe('initial layouts of the live search (`npm run rows:starts`)', () => {
  it('the file matches what the generator gives', async () => {
    const { ok, text } = await runStarts(catalog, true);
    expect(ok, text).toBe(true);
  }, 120_000);

  it('a recorded workshop adapts to a problem with more or fewer machines', async () => {
    const intent = red({ 'electronic-circuit': 7 });
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const starts = rowStarts.starts.filter(({ recipes, tier }) => tier === 'red' && recipes.join() === recipesOf(graph).join());
    expect(starts.length).toBeGreaterThan(0);
    for (const ratePerSecond of [3, 7, 9]) {
      const own = red({ 'electronic-circuit': ratePerSecond });
      const problem = buildRowProblem(await new LinearProductionSolver().solve(own, catalog), own, catalog, rowLibrary.prototypes, true);
      for (const start of starts.filter((one) => adaptable(one, problem))) {
        const { placement } = adaptStart(start, problem, reachOf(problem, catalog))!;
        expect(placement.rows.flat().sort((a, b) => a - b)).toEqual(problem.units.map(({ id }) => id));
      }
    }
  });

  it('a recorded split is recalculated for another flow and for a part of the recipes', async () => {
    const split = rowStarts.splits.find(({ item, tier }) => item === 'utility-science-pack' && tier === 'red')!;
    for (const [item, rate] of [['utility-science-pack', 1.3], ['flying-robot-frame', 0.6]] as const) {
      const graph = await new LinearProductionSolver().solve(red({ [item]: rate }), catalog);
      const { workshops, links } = recordedPartition(split, graph, catalog.getBeltThroughput('red') * 0.45)!;
      for (const node of graph.nodes) {
        expect(workshops.reduce((sum, { copies, shares }) => sum + copies * (shares[node.recipeId] ?? 0), 0), node.recipeId).toBeCloseTo(1, 6);
      }
      // The link belt carries exactly what the consumer workshop lacks.
      for (const { itemId, to } of links) {
        const { graph: own, copies } = workshops.find(({ id }) => id === to)!;
        const needed = copies * own!.nodes.flatMap(({ inputs }) => inputs).reduce((sum, flow) => sum + (flow.itemId === itemId ? flow.ratePerSec : 0), 0);
        expect(links.filter((link) => link.itemId === itemId && link.to === to).reduce((sum, link) => sum + link.belts * link.rate, 0)).toBeCloseTo(needed, 6);
      }
    }
  });

  it('a belt of a recorded split carries as much as in the record, and the number of copies can be set', async () => {
    const usual = catalog.getBeltThroughput('red') * 0.45;
    const split = rowStarts.splits.filter(({ item, tier, load }) => item === 'processing-unit' && tier === 'red' && load > usual).sort((a, b) => b.load - a.load)[0]!;
    const graph = await new LinearProductionSolver().solve(red({ [split.item]: split.rate }), catalog);
    const belts = (load: number) => recordedPartition({ ...split, load }, graph, usual)!.links.reduce((sum, link) => sum + link.belts, 0);
    expect(belts(split.load)).toBeLessThan(belts(0));
    const [first] = split.workshops;
    const { workshops } = recordedPartition(split, graph, usual, { [first!.id]: first!.copies + 1 })!;
    expect(workshops.find(({ id }) => id === first!.id)!.copies).toBe(first!.copies + 1);
  });

  it('from a recorded workshop a small budget composes a factory no larger than from scratch', async () => {
    const intent = red({ 'chemical-science-pack': 0.6 });
    const [warm, cold] = [await compose(intent, {}), await compose(intent, { recorded: false }).catch(() => undefined)];
    expect(errorsOf(warm)).toEqual([]);
    expect(warm.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(0.6, 6);
    expect(warm.width * warm.height).toBeLessThanOrEqual(cold ? cold.width * cold.height : Infinity);
  }, 120_000);

  it('recipes that do not compose together go to different workshops', async () => {
    let refused = 0;
    const lines: string[] = [];
    const picky: RowSearcher = { search: (problem, reach, run) => {
      const recipes = new Set(problem.machines.map(({ kind }) => kind.recipeId));
      if (recipes.has('iron-gear-wheel') && recipes.has('inserter')) return (refused++, { evaluated: 1 });
      return jointSearcher.search(problem, reach, run);
    }, polish: jointSearcher.polish! };
    const intent = red({ 'fast-inserter': 0.6 });
    const factory = await compose({ ...intent, options: { ...intent.options, modulePreset: 'none', beltTier: 'yellow', assemblerTier: 2, suppliedItems: [{ itemId: 'iron-plate' }, { itemId: 'copper-plate' }] } },
      { searcher: picky, recorded: false, budget: 200_000, trace: (line) => lines.push(line) });
    expect(refused).toBeGreaterThan(0);
    expect(lines.some((line) => line.includes('recut'))).toBe(true);
    expect(errorsOf(factory)).toEqual([]);
  }, 120_000);

  it.skipIf(!searchKernel)('rocket parts stay in the silo: there is no port, and the request is met', async () => {
    const { production, outputs } = await compose(red({ 'rocket-part': 0.07 }), { searchKernel: searchKernel!, budget: 400_000 });
    expect(outputs).toEqual([]);
    expect(production!.find(({ recipeId }) => recipeId === 'rocket-part')!.outputs[0]!.ratePerSec).toBeCloseTo(0.07, 6);
  }, 240_000);
});
